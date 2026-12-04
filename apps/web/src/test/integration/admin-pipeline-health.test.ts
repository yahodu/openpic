import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as readPipelineHealth } from "@/app/api/v1/admin/pipeline/health/route";
import { COLLECTIONS } from "@/server/db/collections";
import { queueEnvelopeSchema, type QueueEnvelope } from "@/server/queue/envelope";
import { getWorkQueue } from "@/server/queue/get-work-queue";
import {
  invalidatePlatformSettings,
  seedPlatformSettings,
} from "@/server/settings/platform-settings";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I3 — queue and pipeline health (OP-148 §1, contract §9.6; schema §18.2,
 * §20.4; ADR-0829 §3, ADR-1015).
 *
 * §9.6's `GET /admin/pipeline/health` is the operator's single answer to "is the
 * worker keeping up?", and its example fixes the six blocks: per-queue **depth
 * and oldest age**, one row per **worker** with a `healthy` / `unhealthy`
 * status, the `work` tally, the `leases` sweep state, the `sla` thresholds and
 * the `vectorSearch` space. §10.3.2 supplies the one rule the worker block
 * cannot infer: *"Missing heartbeats for > 3 intervals surface in
 * `/admin/pipeline/health`"* — the intervals being the 30 s heartbeat, so a row
 * older than 90 s is **`unhealthy`** while one inside the window is `healthy`.
 *
 * The row the route reads is the one the shipped heartbeat already writes
 * (`workerHeartbeats`, `lastSeenAt`, TTL 7 days), so these cases seed the stored
 * shape the internal route produces rather than a hand-rolled dashboard input.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/pipeline/health/route` exports `GET` (the `admin` label,
 * read-only, no `reason`, no audit row) answering `200` with §9.6's body:
 *
 * ```json
 * { "queues": [{ "queueKey": "q:image", "priority": "normal", "depth": 2,
 *                "oldestAgeSeconds": 120, "provider": "memory" }],
 *   "workers": [{ "workerId": "w-stale", "lastHeartbeatAt": "…",
 *                 "status": "unhealthy" }],
 *   "work": { "queued": 2, "processing": 2, "failedLast24h": 1, "deadLettered": 0 },
 *   "leases": { "expiredAwaitingSweep": 1, "lastSweepAt": null },
 *   "sla": { "breached": false, "backlogWarnDepth": 5000, "backlogWarnAgeMinutes": 15 },
 *   "vectorSearch": { "activeSpaceKey": "arcface_r100_512",
 *                     "indexName": "imageFaces_vec_arcface_r100_512",
 *                     "status": "unknown", "exactSearch": true } }
 * ```
 *
 *   - `queues` carries one entry per physical queue key (`q:selfie`, `q:image`),
 *     read through the `WorkQueue` port — the key is the port's `QueueKey`, not
 *     the contract example's display label, because that is what `stats(queueKey)`
 *     is asked for;
 *   - `workers` carries `lastHeartbeatAt` as the stored `lastSeenAt` in ISO form
 *     and `status` from the pure classifier (`@/server/admin/worker-health`); the
 *     case matches those three fields, so §9.6's `inFlight` and
 *     `throughputPerMin` are allowed to ride along;
 *   - `work` counts `status` values on the work rows: `queued` and `processing`
 *     are the two this card pins; the failed/dead-letter tallies are the
 *     GREEN's business;
 *   - `leases.expiredAwaitingSweep` counts claimed rows whose lease already
 *     lapsed;
 *   - `sla` echoes the two `platformSettings.pipeline` thresholds and says
 *     whether either is breached (nothing is breached here: the seeded backlog
 *     is two rows and seconds old);
 *   - `vectorSearch.status` is `"unknown"` without an Atlas handle — the test
 *     environment has none — and `indexName` is the active registry row's
 *     `vectorIndexName`.
 *
 * ## Assumptions recorded in ADR-1015
 *
 * The queue key spelling (`q:image`) and the `work`/`leases` counting rule are
 * this card's decisions; §9.6's example labels the queues `selfie`/`image` but
 * the GREEN card's `stats(queueKey)` speaks the port's `QueueKey`.
 */

/** The active recognition space the settings singleton seeds. */
const ACTIVE_SPACE_KEY = "arcface_r100_512";

/** The Atlas index name the active registry row declares. */
const ACTIVE_VECTOR_INDEX = `imageFaces_vec_${ACTIVE_SPACE_KEY}`;

/** How stale a heartbeat is in the "missed three intervals" case. */
const STALE_HEARTBEAT_AGE_MS = 5 * 60_000;

/** The §9.6 health body, as these cases read it. */
interface HealthBody {
  readonly queues: ReadonlyArray<{
    readonly queueKey: string;
    readonly priority: string;
    readonly depth: number;
    readonly oldestAgeSeconds: number;
    readonly provider: string;
  }>;
  readonly workers: ReadonlyArray<{
    readonly workerId: string;
    readonly lastHeartbeatAt: string;
    readonly status: string;
  }>;
  readonly work: {
    readonly queued: number;
    readonly processing: number;
    readonly failedLast24h: number;
    readonly deadLettered: number;
  };
  readonly leases: {
    readonly expiredAwaitingSweep: number;
    readonly lastSweepAt: string | null;
  };
  readonly sla: {
    readonly breached: boolean;
    readonly backlogWarnDepth: number;
    readonly backlogWarnAgeMinutes: number;
  };
  readonly vectorSearch: {
    readonly activeSpaceKey: string;
    readonly indexName: string;
    readonly status: string;
    readonly exactSearch: boolean;
  };
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

let app: TestApp;
let admin: AdminCaller;
let client: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op148-health" });
  admin = await signInPlatformAdmin(app, "op148-health-admin");
  const signedIn = await app.signIn(makeIdentity("op148-health-client"));
  client = { cookie: signedIn.cookie, userId: signedIn.userId, identity: signedIn.identity };
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  for (const name of [
    COLLECTIONS.workerHeartbeats,
    COLLECTIONS.eventImages,
    COLLECTIONS.auditLogs,
    "faceModels",
    "imageFaces",
  ]) {
    await app.db.collection(name).deleteMany({});
  }
  await app.db
    .collection<{ readonly _id: string }>("platformSettings")
    .deleteMany({ _id: "singleton" });
  invalidatePlatformSettings();
});

/**
 * One queue entry from a health body, failing loudly when the queue is absent.
 *
 * @param body - The health body.
 * @param queueKey - The physical queue key to read.
 * @returns The entry.
 */
function queueEntry(body: HealthBody, queueKey: string): HealthBody["queues"][number] {
  const entry = body.queues.find((candidate) => candidate.queueKey === queueKey);
  if (entry === undefined) {
    throw new Error(`the health body has no ${queueKey} queue: ${JSON.stringify(body.queues)}`);
  }
  return entry;
}

/**
 * One queue's depth in a health body, 0 when the key is absent.
 *
 * @param body - The health body.
 * @param queueKey - The physical queue key to read.
 * @returns The reported depth.
 */
function queueDepth(body: HealthBody, queueKey: string): number {
  return body.queues.find((candidate) => candidate.queueKey === queueKey)?.depth ?? 0;
}

/** A `GET /api/v1/admin/pipeline/health` request as `caller` sends it. */
function healthRequest(cookie?: string): Request {
  return adminRequest("/api/v1/admin/pipeline/health", {
    method: "GET",
    ...(cookie === undefined ? {} : { cookie }),
  });
}

/** Read the health body, asserting the §0.12 headers and the §0.6 envelope. */
async function readHealth(cookie: string = admin.cookie): Promise<HealthBody> {
  const response = await readPipelineHealth(healthRequest(cookie));
  const body = (await response.json()) as HealthBody;
  expect(response.status).toBe(200);
  expectContractResponse(response, body);
  return body;
}

/**
 * Seed one `workerHeartbeats` row in the shape the heartbeat route writes.
 *
 * @param workerId - The worker's identity.
 * @param lastSeenAt - The instant of its last report.
 */
async function seedWorker(workerId: string, lastSeenAt: Date): Promise<void> {
  await app.db.collection(COLLECTIONS.workerHeartbeats).insertOne({
    workerId,
    version: "1.4.2",
    lastSeenAt,
    firstSeenAt: new Date(lastSeenAt.getTime() - 60_000),
    expireAt: new Date(lastSeenAt.getTime() + 7 * 24 * 60 * 60 * 1000),
  });
}

/**
 * Seed one `event_images` row in the pipeline state a case needs (§18.2).
 *
 * @param status - The `processing.status` value.
 * @param leaseExpiresAt - The lease instant, when the row is claimed.
 * @returns The row's id.
 */
async function seedImage(status: string, leaseExpiresAt: Date | null = null): Promise<ObjectId> {
  const _id = new ObjectId();
  const now = new Date();
  await app.db.collection(COLLECTIONS.eventImages).insertOne({
    _id,
    tenantId: new ObjectId().toHexString(),
    eventId: new ObjectId(),
    assetId: new ObjectId(),
    uploadedByUserId: null,
    uploadBatchId: new ObjectId(),
    sequence: 1,
    processing: {
      status,
      priority: "normal",
      attempts: status === "queued" ? 0 : 1,
      maxAttempts: 5,
      leaseExpiresAt,
      workerId: leaseExpiresAt === null ? null : "w-leaseholder",
      queuedAt: now,
      startedAt: leaseExpiresAt === null ? null : now,
      finishedAt: status === "done" || status === "failed" ? now : null,
      durationMs: null,
      lastError:
        status === "failed"
          ? { code: "processing_failed", message: "worker failed", at: now, retryable: true }
          : null,
      modelKeys: {},
    },
  });
  return _id;
}

/** One §10.4 envelope for the queue-depth case. */
function envelope(id: ObjectId, enqueuedAt: Date): QueueEnvelope {
  return queueEnvelopeSchema.parse({
    v: 1,
    kind: "event_image",
    id: id.toHexString(),
    tenantId: new ObjectId().toHexString(),
    eventId: new ObjectId().toHexString(),
    priority: "normal",
    spaceKey: ACTIVE_SPACE_KEY,
    enqueuedAt: enqueuedAt.toISOString(),
    attempt: 0,
    traceId: "req_op148_health",
  });
}

describe("I3: the pipeline health read (§9.6)", () => {
  it("I3: shows a worker that missed more than three intervals as unhealthy", async () => {
    const freshAt = new Date(Date.now() - 10_000);
    const staleAt = new Date(Date.now() - STALE_HEARTBEAT_AGE_MS);
    await seedWorker("w-fresh", freshAt);
    await seedWorker("w-stale", staleAt);

    const body = await readHealth();

    expect(body.workers.map((worker) => worker.workerId).sort()).toEqual(["w-fresh", "w-stale"]);

    const stale = body.workers.find((worker) => worker.workerId === "w-stale");
    expect(stale).toMatchObject({
      workerId: "w-stale",
      lastHeartbeatAt: staleAt.toISOString(),
      status: "unhealthy",
    });

    const fresh = body.workers.find((worker) => worker.workerId === "w-fresh");
    expect(fresh).toMatchObject({
      workerId: "w-fresh",
      lastHeartbeatAt: freshAt.toISOString(),
      status: "healthy",
    });
  });

  it("I3: reports each queue's depth, oldest age, priority and provider", async () => {
    // The in-memory outbox is not cleared between cases, so each queue's depth
    // is measured against this case's own baseline rather than zero.
    const before = await readHealth();
    const queue = getWorkQueue();
    const oldest = new Date(Date.now() - 120_000);

    await queue.enqueue(envelope(new ObjectId(), oldest), "q:image");
    await queue.enqueue(envelope(new ObjectId(), new Date()), "q:image");
    await queue.enqueue(
      {
        ...envelope(new ObjectId(), new Date()),
        kind: "selfie",
        priority: "high",
      },
      "q:selfie"
    );

    const body = await readHealth();

    expect(body.queues.map((entry) => entry.queueKey).sort()).toEqual(["q:image", "q:selfie"]);

    const image = queueEntry(body, "q:image");
    expect(image).toMatchObject({
      queueKey: "q:image",
      priority: "normal",
      depth: queueDepth(before, "q:image") + 2,
      provider: "memory",
    });
    expect(image.oldestAgeSeconds).toBeGreaterThanOrEqual(120);
    expect(image.oldestAgeSeconds).toBeLessThan(180);

    expect(queueEntry(body, "q:selfie")).toMatchObject({
      queueKey: "q:selfie",
      priority: "high",
      depth: queueDepth(before, "q:selfie") + 1,
      provider: "memory",
    });
  });

  it("I3: counts queued and processing work and the leases the sweep still owes", async () => {
    await seedImage("queued");
    await seedImage("queued");
    await seedImage("processing", new Date(Date.now() + 5 * 60_000));
    await seedImage("processing", new Date(Date.now() - 5 * 60_000));
    await seedImage("done");
    await seedImage("failed");

    const body = await readHealth();

    expect(body.work.queued).toBe(2);
    expect(body.work.processing).toBe(2);
    expect(body.leases.expiredAwaitingSweep).toBe(1);
    expect(body.sla).toMatchObject({
      breached: false,
      backlogWarnDepth: 5_000,
      backlogWarnAgeMinutes: 15,
    });
  });

  it("I3: names the active face space and reports an unknown vector index without Atlas", async () => {
    await seedPlatformSettings({ db: app.db });
    await app.db
      .collection<{ readonly _id: string }>("platformSettings")
      .updateOne(
        { _id: "singleton" },
        { $set: { "face.activeSpaceKey": ACTIVE_SPACE_KEY, "face.exactSearch": true } }
      );
    await app.db.collection("faceModels").insertOne({
      _id: new ObjectId(),
      modelKey: "insightface-antelopev2-2026-03",
      role: "recognition",
      spaceKey: ACTIVE_SPACE_KEY,
      vectorPath: `vectors.${ACTIVE_SPACE_KEY}`,
      dimensions: 512,
      similarity: "dotProduct",
      vectorIndexName: ACTIVE_VECTOR_INDEX,
      source: { repo: "hf://openpic/antelopev2", revision: "a91f2c" },
      thresholds: { match: 0.38, strongMatch: 0.55, reviewFloor: 0.3 },
      status: "active",
      activatedAt: new Date("2026-03-01T00:00:00.000Z"),
      retiredAt: null,
    });
    invalidatePlatformSettings();

    const body = await readHealth();

    expect(body.vectorSearch).toMatchObject({
      activeSpaceKey: ACTIVE_SPACE_KEY,
      indexName: ACTIVE_VECTOR_INDEX,
      status: "unknown",
      exactSearch: true,
    });
  });

  it("I3: refuses an unauthenticated caller with 401 authentication_required", async () => {
    const response = await readPipelineHealth(healthRequest());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("authentication_required");
  });

  it("I3: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const response = await readPipelineHealth(healthRequest(client.cookie));
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details?.requiredRole).toBe("admin");
  });
});
