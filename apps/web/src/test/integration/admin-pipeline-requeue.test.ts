import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as requeuePipelineWork } from "@/app/api/v1/admin/pipeline/requeue/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { entriesSince, outboxLength } from "../helpers/selfie-flow";

/**
 * I2 — the bounded pipeline requeue (OP-148 §2, contract §9.6 / §18.1;
 * schema §18.2; ADR-1015).
 *
 * §9.6 gives the operator one lever when the worker falls behind or a batch
 * fails: `POST /admin/pipeline/requeue { scope, eventId?, limit, reason }` →
 * `202 { requeuedCount }`. The acceptance criterion is what the route must
 * **not** do as much as what it does: *"Requeue is bounded and audited."* The
 * retry must therefore reach only the rows that need it — this event's
 * `failed` rows and the `stalled` ones whose lease already lapsed — never a
 * `queued` row (already waiting), a `processing` row whose lease is still live
 * (a worker holds it), a `done` row, or another event's rows; and `limit` must
 * cap how many of the eligible rows are re-enqueued.
 *
 * The re-enqueue itself is observed where the worker would see it: the memory
 * `WorkQueue`'s outbox (`QUEUE_PROVIDER=memory` in the harness) and the rows'
 * durable `processing` state, which is what §18.1's sweep reads.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/pipeline/requeue/route` exports `POST` (admin mutation:
 * `reason` required → `422 reason_required` when absent) answering
 * `202 { "requeuedCount": n }`. For `scope: "event"`:
 *
 *   - **eligible**: this event's rows with `processing.status === "failed"`, and
 *     this event's `processing` rows whose `processing.leaseExpiresAt` is in the
 *     past (stalled);
 *   - at most `limit` rows are taken; each is reset to `queued` exactly as the
 *     shipped reprocess reset does (`attempts: 0`, `leaseExpiresAt: null`,
 *     `workerId: null`) and enqueued on `q:image` with an `event_image`
 *     envelope naming the row;
 *   - every other row is left byte-identical;
 *   - one `audit_logs` row records the admitted call.
 *
 * `scope` `dead_letter` and `stalled` are deliberately not pinned here (see
 * ADR-1015): the card's I2 names the event scope, and the dead-letter set needs
 * a definition the contract does not give.
 */

/** The failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

/** The `202` answer. */
interface RequeueBody {
  readonly requeuedCount: number;
}

/** One seeded work row and the values a case compares after the call. */
interface SeededRow {
  readonly id: ObjectId;
  readonly status: string;
}

let app: TestApp;
let admin: AdminCaller;
let client: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op148-requeue" });
  admin = await signInPlatformAdmin(app, "op148-requeue-admin");
  const signedIn = await app.signIn(makeIdentity("op148-requeue-client"));
  client = { cookie: signedIn.cookie, userId: signedIn.userId, identity: signedIn.identity };
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  for (const name of [COLLECTIONS.eventImages, COLLECTIONS.auditLogs]) {
    await app.db.collection(name).deleteMany({});
  }
});

/**
 * Seed one `event_images` row in a chosen pipeline state (§18.2).
 *
 * @param eventId - The event the row belongs to.
 * @param status - The `processing.status` value.
 * @param options - A lease instant for a claimed row, and a stored broker
 *   pointer for a row that is already queued.
 * @returns The row's id and status.
 */
async function seedRow(
  eventId: ObjectId,
  status: string,
  options: {
    readonly leaseExpiresAt?: Date;
    readonly queueRef?: {
      readonly queueKey: string;
      readonly provider: string;
      readonly messageId: string;
    };
  } = {}
): Promise<SeededRow> {
  const _id = new ObjectId();
  const now = new Date();
  await app.db.collection(COLLECTIONS.eventImages).insertOne({
    _id,
    tenantId: new ObjectId().toHexString(),
    eventId,
    assetId: new ObjectId(),
    uploadedByUserId: null,
    uploadBatchId: new ObjectId(),
    sequence: 1,
    processing: {
      status,
      priority: "normal",
      attempts: status === "queued" ? 0 : 3,
      maxAttempts: 5,
      leaseExpiresAt: options.leaseExpiresAt ?? null,
      workerId: options.leaseExpiresAt === undefined ? null : "w-leaseholder",
      queuedAt: now,
      startedAt: options.leaseExpiresAt === undefined ? null : now,
      finishedAt: status === "done" ? now : null,
      durationMs: null,
      lastError:
        status === "failed"
          ? { code: "processing_failed", message: "worker failed", at: now, retryable: true }
          : null,
      queueRef: options.queueRef ?? null,
      modelKeys: {},
    },
  });
  return { id: _id, status };
}

/** Read one stored row's `processing` state. */
async function processingOf(id: ObjectId): Promise<Record<string, unknown>> {
  const row = await app.db.collection(COLLECTIONS.eventImages).findOne({ _id: id });
  if (row === null) {
    throw new Error(`the work row ${id.toHexString()} disappeared`);
  }
  return row.processing as Record<string, unknown>;
}

/** A `POST /api/v1/admin/pipeline/requeue` request (`null` cookie = anonymous). */
function requeueRequest(body: unknown, cookie: string | null = admin.cookie): Request {
  return adminRequest("/api/v1/admin/pipeline/requeue", {
    method: "POST",
    ...(cookie === null ? {} : { cookie }),
    body,
    idempotencyKey: true,
  });
}

describe("I2: the bounded, audited pipeline requeue (§9.6)", () => {
  it("I2: re-enqueues this event's failed and stalled rows and nothing else", async () => {
    const eventId = new ObjectId();
    const otherEvent = new ObjectId();
    const failed = await seedRow(eventId, "failed");
    const stalled = await seedRow(eventId, "processing", {
      leaseExpiresAt: new Date(Date.now() - 5 * 60_000),
    });
    const live = await seedRow(eventId, "processing", {
      leaseExpiresAt: new Date(Date.now() + 5 * 60_000),
    });
    const queued = await seedRow(eventId, "queued", {
      queueRef: { queueKey: "q:image", provider: "memory", messageId: "memory-already" },
    });
    const done = await seedRow(eventId, "done");
    const foreign = await seedRow(otherEvent, "failed");

    const liveBefore = await processingOf(live.id);
    const queuedBefore = await processingOf(queued.id);
    const doneBefore = await processingOf(done.id);
    const foreignBefore = await processingOf(foreign.id);
    const outboxBefore = outboxLength();

    const response = await requeuePipelineWork(
      requeueRequest({
        scope: "event",
        eventId: eventId.toHexString(),
        limit: 10,
        reason: "worker fell behind",
      })
    );
    const body = (await response.json()) as RequeueBody;

    expect(response.status).toBe(202);
    expectContractResponse(response, body);
    expect(body.requeuedCount).toBe(2);

    const enqueued = entriesSince(outboxBefore);
    expect(enqueued).toHaveLength(2);
    expect(enqueued.map((entry) => entry.queueKey)).toEqual(["q:image", "q:image"]);
    expect(enqueued.map((entry) => entry.envelope.kind)).toEqual(["event_image", "event_image"]);
    expect(enqueued.map((entry) => entry.envelope.id).sort()).toEqual(
      [failed.id.toHexString(), stalled.id.toHexString()].sort()
    );

    for (const row of [failed, stalled]) {
      expect(await processingOf(row.id)).toMatchObject({
        status: "queued",
        attempts: 0,
        leaseExpiresAt: null,
        workerId: null,
        lastError: null,
        queueRef: { queueKey: "q:image", provider: "memory" },
      });
      const pointer = (await processingOf(row.id)).queueRef as { readonly messageId: string };
      expect(pointer.messageId).toMatch(/^memory-\d+$/);
    }

    expect(await processingOf(live.id)).toEqual(liveBefore);
    expect(await processingOf(queued.id)).toEqual(queuedBefore);
    expect(await processingOf(done.id)).toEqual(doneBefore);
    expect(await processingOf(foreign.id)).toEqual(foreignBefore);
  });

  it("I2: re-enqueues no more rows than the limit asks for", async () => {
    const eventId = new ObjectId();
    await seedRow(eventId, "failed");
    await seedRow(eventId, "failed");
    await seedRow(eventId, "processing", {
      leaseExpiresAt: new Date(Date.now() - 5 * 60_000),
    });
    const outboxBefore = outboxLength();

    const response = await requeuePipelineWork(
      requeueRequest({
        scope: "event",
        eventId: eventId.toHexString(),
        limit: 1,
        reason: "one at a time",
      })
    );
    const body = (await response.json()) as RequeueBody;

    expect(response.status).toBe(202);
    expect(body.requeuedCount).toBe(1);
    expect(entriesSince(outboxBefore)).toHaveLength(1);

    const stillEligible = await app.db.collection(COLLECTIONS.eventImages).countDocuments({
      eventId,
      $or: [
        { "processing.status": "failed" },
        { "processing.status": "processing", "processing.leaseExpiresAt": { $lt: new Date() } },
      ],
    });
    expect(stillEligible).toBe(2);
  });

  it("I2: records the admitted requeue in the audit log", async () => {
    const eventId = new ObjectId();
    await seedRow(eventId, "failed");

    const response = await requeuePipelineWork(
      requeueRequest({
        scope: "event",
        eventId: eventId.toHexString(),
        limit: 10,
        reason: "audited retry",
      })
    );

    expect(response.status).toBe(202);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });

  it("I2: refuses an event-scoped requeue with no eventId as a validation failure", async () => {
    const response = await requeuePipelineWork(
      requeueRequest({ scope: "event", limit: 10, reason: "missing target" })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I2: refuses a requeue with no reason", async () => {
    const eventId = new ObjectId();
    const failed = await seedRow(eventId, "failed");
    const outboxBefore = outboxLength();

    const response = await requeuePipelineWork(
      requeueRequest({ scope: "event", eventId: eventId.toHexString(), limit: 10 })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("reason_required");
    expect(entriesSince(outboxBefore)).toHaveLength(0);
    expect(await processingOf(failed.id)).toMatchObject({ status: "failed", attempts: 3 });
  });

  it("I2: refuses an unauthenticated caller with 401 authentication_required", async () => {
    const response = await requeuePipelineWork(
      requeueRequest(
        { scope: "event", eventId: new ObjectId().toHexString(), limit: 10, reason: "x" },
        null
      )
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("authentication_required");
  });

  it("I2: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const response = await requeuePipelineWork(
      requeueRequest(
        { scope: "event", eventId: new ObjectId().toHexString(), limit: 10, reason: "x" },
        client.cookie
      )
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details?.requiredRole).toBe("admin");
  });
});
