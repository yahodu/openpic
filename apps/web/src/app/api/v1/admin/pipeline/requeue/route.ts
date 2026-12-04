import { randomUUID } from "node:crypto";

import { ObjectId } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { resetProcessingForReprocess, type ProcessingState } from "@/server/images/reprocess";
import { enqueueWork } from "@/server/queue/enqueue-work";
import { getWorkQueue } from "@/server/queue/get-work-queue";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { getRequestContext } from "@/server/runtime/request-context";
import { getPlatformSettings } from "@/server/settings/platform-settings";

/**
 * `POST /api/v1/admin/pipeline/requeue` — the operator's one retry lever
 * (OP-148 §2, contract §9.6; schema §18.2; ADR-1015).
 *
 * A requeue is **bounded and audited**: it reaches only work that needs a retry
 * (this event's `failed` rows and every `stalled` row whose lease already
 * lapsed), it takes at most `limit` of them, and the admitted call writes one
 * `audit_logs` row. A `queued` row is already waiting, a `processing` row with a
 * live lease is held by a worker, and a `done` row is finished — touching any of
 * them would duplicate or destroy work.
 *
 * The reset is the shipped reprocess reset (`resetProcessingForReprocess`) and
 * the enqueue is the shipped {@link enqueueWork}, so a broker refusal leaves the
 * row `queued` with no `queueRef` for the sweep (§18.1), exactly as a user's
 * reprocess does.
 */

/** The scopes §9.6 accepts. */
const REQUEUE_SCOPES = ["event", "dead_letter", "stalled"] as const;

/** §9.6's example cap: at most this many rows per call. */
const REQUEUE_LIMIT_MAX = 1_000;

/** The requeue body; §9.1's reason is required and validated by the wrapper. */
const requeueBodySchema = z
  .object({
    scope: z.enum(REQUEUE_SCOPES),
    eventId: z
      .string()
      .regex(/^[0-9a-f]{24}$/i)
      .optional(),
    limit: z.number().int().positive().max(REQUEUE_LIMIT_MAX),
    reason: z.string().optional(),
  })
  .refine((body) => body.scope !== "event" || body.eventId !== undefined, {
    message: "An event-scoped requeue requires eventId.",
    path: ["eventId"],
  });

/** The `event_images` fields one requeue pass reads. */
interface RequeueWorkRow {
  readonly _id: ObjectId;
  readonly tenantId: string;
  readonly eventId: ObjectId;
  readonly processing?: ProcessingState;
}

/**
 * The rows a scope may retry (§18.2).
 *
 * @param scope - The admitted scope.
 * @param eventId - The event for `scope: "event"`, otherwise `null`.
 * @param now - The request instant, so "stalled" means "lease already lapsed".
 * @returns The driver filter.
 */
function eligibleFilter(
  scope: (typeof REQUEUE_SCOPES)[number],
  eventId: ObjectId | null,
  now: Date
): Record<string, unknown> {
  const stalled = {
    "processing.status": "processing",
    "processing.leaseExpiresAt": { $lt: now },
  };
  switch (scope) {
    case "event":
      return {
        eventId,
        deletedAt: null,
        $or: [{ "processing.status": "failed" }, stalled],
      };
    case "stalled":
      return { deletedAt: null, ...stalled };
    case "dead_letter":
      // §18.2's bounded retries make an exhausted `failed` row unretryable.
      return {
        deletedAt: null,
        "processing.status": "failed",
        $expr: { $gte: ["$processing.attempts", "$processing.maxAttempts"] },
      };
  }
}

export const POST = defineAdminMutation({
  route: "/api/v1/admin/pipeline/requeue",
  section: "§9.6",
  action: "admin.pipeline.requeued",
  reason: "required",
  body: requeueBodySchema,
  response: z.object({ requeuedCount: z.number().int().nonnegative() }),
  mutate: async ({ session, body }) => {
    const db = getDb();
    const now = systemClock.now();
    const eventId = body.eventId === undefined ? null : new ObjectId(body.eventId);
    const collection = platformRepo(db).collection(COLLECTIONS.eventImages);

    const rows = (await collection
      .find(eligibleFilter(body.scope, eventId, now))
      .limit(body.limit)
      .toArray()) as unknown as readonly RequeueWorkRow[];

    const spaceKey = (await getPlatformSettings({ db })).face.activeSpaceKey;
    const traceId = getRequestContext()?.requestId ?? randomUUID();

    for (const row of rows) {
      const processing = resetProcessingForReprocess(row.processing, now);
      await collection.updateOne({ _id: row._id }, { $set: { processing } }, { session });
      await enqueueWork({
        db,
        queue: getWorkQueue(),
        collection: COLLECTIONS.eventImages,
        session,
        work: {
          kind: "event_image",
          id: row._id.toHexString(),
          tenantId: row.tenantId,
          eventId: row.eventId.toHexString(),
          spaceKey,
          traceId,
          priority: processing.priority === "high" ? "high" : "normal",
        },
      });
    }

    return {
      body: { requeuedCount: rows.length },
      status: 202,
      target: { kind: "pipeline", id: body.eventId ?? body.scope },
      before: {},
      after: {
        scope: body.scope,
        eventId: body.eventId ?? null,
        limit: body.limit,
        requeuedCount: rows.length,
      },
    };
  },
});
