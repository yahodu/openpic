import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { FACE_MODELS_COLLECTION } from "@/server/admin/face-models";
import { classifyWorkerHealth } from "@/server/admin/worker-health";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { getWorkQueue } from "@/server/queue/get-work-queue";
import type { QueueKey, QueuePriority } from "@/server/queue/envelope";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { addDays } from "@/server/runtime/time";
import { getPlatformSettings } from "@/server/settings/platform-settings";

/**
 * `GET /api/v1/admin/pipeline/health` — is the worker keeping up? (OP-148 §1,
 * contract §9.6; schema §18.2, §20.4; ADR-1015).
 *
 * The operator's single read of the pipeline: each physical queue's backlog
 * through the `WorkQueue` port, one row per worker from `workerHeartbeats`
 * (unhealthy once it misses more than three 30 s intervals, §10.3.2), the
 * `eventImages` work tally, the leases the sweep still owes, the two
 * `platformSettings.pipeline` SLA thresholds and the active face space.
 *
 * A read: no `reason`, no audit row — but still the `admin` label (§9.1). The
 * breach itself is not emitted here; `admin.queue.backlog` stays cron-driven
 * (§9.6), so a page load can never become a notification storm.
 */

/** The two physical queues §10.4 drains, high priority first. */
const PHYSICAL_QUEUES: readonly {
  readonly queueKey: QueueKey;
  readonly priority: QueuePriority;
}[] = [
  { queueKey: "q:selfie", priority: "high" },
  { queueKey: "q:image", priority: "normal" },
];

/** One queue's §9.6 row. */
const queueRowSchema = z.object({
  queueKey: z.string(),
  priority: z.string(),
  depth: z.number().int().nonnegative(),
  oldestAgeSeconds: z.number().nonnegative(),
  provider: z.string(),
});

/** One worker's §9.6 row; the two operational extras ride along when reported. */
const workerRowSchema = z.object({
  workerId: z.string(),
  lastHeartbeatAt: z.string(),
  status: z.enum(["healthy", "unhealthy"]),
  inFlight: z.number().optional(),
  throughputPerMin: z.number().optional(),
});

/** The §9.6 body. */
const healthResponseSchema = z.object({
  queues: z.array(queueRowSchema),
  workers: z.array(workerRowSchema),
  work: z.object({
    queued: z.number().int().nonnegative(),
    processing: z.number().int().nonnegative(),
    failedLast24h: z.number().int().nonnegative(),
    deadLettered: z.number().int().nonnegative(),
  }),
  leases: z.object({
    expiredAwaitingSweep: z.number().int().nonnegative(),
    lastSweepAt: z.string().nullable(),
  }),
  sla: z.object({
    breached: z.boolean(),
    backlogWarnDepth: z.number().int(),
    backlogWarnAgeMinutes: z.number().int(),
  }),
  vectorSearch: z.object({
    activeSpaceKey: z.string(),
    indexName: z.string(),
    status: z.string(),
    exactSearch: z.boolean(),
  }),
});

/** The `workerHeartbeats` fields this read uses (§10.3.2). */
interface StoredHeartbeat {
  readonly workerId: string;
  readonly lastSeenAt: Date;
  readonly inFlight?: number;
  readonly throughputPerMin?: number;
}

/** The one registry field the vector-search block names. */
interface StoredVectorIndex {
  readonly vectorIndexName?: unknown;
}

export const GET = defineRoute({
  route: "/api/v1/admin/pipeline/health",
  response: healthResponseSchema,
  auth: adminAuthStage(),
  handler: async () => {
    const db = getDb();
    const now = systemClock.now();
    const queue = getWorkQueue();
    const settings = await getPlatformSettings({ db });
    const work = platformRepo(db).collection(COLLECTIONS.eventImages);

    const queues = await Promise.all(
      PHYSICAL_QUEUES.map(async (physical) => {
        const stats = await queue.stats(physical.queueKey);
        return {
          queueKey: physical.queueKey,
          priority: physical.priority,
          depth: stats.depth,
          oldestAgeSeconds:
            stats.oldestEnqueuedAt === null
              ? 0
              : Math.max(0, Math.floor((now.getTime() - stats.oldestEnqueuedAt.getTime()) / 1_000)),
          provider: queue.provider,
        };
      })
    );

    const [
      heartbeats,
      queued,
      processing,
      failedLast24h,
      deadLettered,
      expiredAwaitingSweep,
      registryRow,
    ] = await Promise.all([
      platformRepo(db).collection(COLLECTIONS.workerHeartbeats).find({}).toArray(),
      work.countDocuments({ "processing.status": "queued" }),
      work.countDocuments({ "processing.status": "processing" }),
      work.countDocuments({
        "processing.status": "failed",
        "processing.finishedAt": { $gte: addDays(now, -1) },
      }),
      // §18.2 retries are bounded, so a failed row that spent its attempt budget
      // can never run again: that is the dead-letter set.
      work.countDocuments({
        "processing.status": "failed",
        $expr: { $gte: ["$processing.attempts", "$processing.maxAttempts"] },
      }),
      work.countDocuments({
        "processing.status": "processing",
        "processing.leaseExpiresAt": { $lt: now },
      }),
      platformRepo(db)
        .collection(FACE_MODELS_COLLECTION)
        .findOne({ spaceKey: settings.face.activeSpaceKey }),
    ]);

    const workers = (heartbeats as unknown as readonly StoredHeartbeat[]).map((row) => ({
      workerId: row.workerId,
      lastHeartbeatAt: row.lastSeenAt.toISOString(),
      status: classifyWorkerHealth(row.lastSeenAt, now),
      ...(typeof row.inFlight === "number" ? { inFlight: row.inFlight } : {}),
      ...(typeof row.throughputPerMin === "number"
        ? { throughputPerMin: row.throughputPerMin }
        : {}),
    }));

    const index = registryRow as StoredVectorIndex | null;

    return {
      body: {
        queues,
        workers,
        work: { queued, processing, failedLast24h, deadLettered },
        leases: {
          expiredAwaitingSweep,
          // shortcut: the sweep keeps no run record, so nothing stores its last
          // instant; null until a sweep-run row exists.
          lastSweepAt: null,
        },
        sla: {
          breached: queues.some(
            (entry) =>
              entry.depth > settings.pipeline.backlogWarnDepth ||
              entry.oldestAgeSeconds > settings.pipeline.backlogWarnAgeMinutes * 60
          ),
          backlogWarnDepth: settings.pipeline.backlogWarnDepth,
          backlogWarnAgeMinutes: settings.pipeline.backlogWarnAgeMinutes,
        },
        vectorSearch: {
          activeSpaceKey: settings.face.activeSpaceKey,
          indexName: typeof index?.vectorIndexName === "string" ? index.vectorIndexName : "",
          // shortcut: no Atlas Admin API client exists in this app, so the index
          // status cannot be read; wire it when the Atlas API key lands.
          status: "unknown",
          exactSearch: settings.face.exactSearch,
        },
      },
    };
  },
});
