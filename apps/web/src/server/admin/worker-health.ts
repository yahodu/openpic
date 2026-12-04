/**
 * The worker liveness classifier (OP-148 §1, contract §9.6 / §10.3.2).
 *
 * `/admin/pipeline/health` answers "is the worker keeping up?" with one row per
 * `workerHeartbeats` document and a `healthy` / `unhealthy` status. §10.3.2
 * fixes the only rule that row cannot infer — *"Missing heartbeats for > 3
 * intervals surface in `/admin/pipeline/health`"* — and the heartbeat is sent
 * every 30 s, so the status is purely "is the last report older than three
 * intervals?". Keeping it here, not in the route, is what lets the reader and
 * any later caller share one boundary (ADR-1015).
 */

/** §10.3.2's heartbeat cadence, in seconds. */
export const HEARTBEAT_INTERVAL_SECONDS = 30;

/** §10.3.2's "> 3 intervals" missed-heartbeat allowance. */
export const MISSED_INTERVALS_BEFORE_UNHEALTHY = 3;

/** What a worker's last report says about it. */
export type WorkerHealthStatus = "healthy" | "unhealthy";

/** The age, in ms, at which a worker is considered to have missed too much. */
const UNHEALTHY_AFTER_MS = HEARTBEAT_INTERVAL_SECONDS * MISSED_INTERVALS_BEFORE_UNHEALTHY * 1_000;

/**
 * Classify one worker from the instant of its last heartbeat.
 *
 * The boundary is strict (`>`): a report exactly three intervals old is still
 * `healthy`, so a worker one scheduling tick late never shows as down. A
 * last-seen instant in the future (clock skew between the worker host and the
 * API) has missed nothing and is `healthy`.
 *
 * @param lastSeenAt - The stored `lastSeenAt` of its `workerHeartbeats` row.
 * @param now - The instant the health read is taken at.
 * @returns The status the health row publishes.
 */
export function classifyWorkerHealth(lastSeenAt: Date, now: Date): WorkerHealthStatus {
  return now.getTime() - lastSeenAt.getTime() > UNHEALTHY_AFTER_MS ? "unhealthy" : "healthy";
}
