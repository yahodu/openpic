import { describe, expect, it } from "vitest";

import {
  HEARTBEAT_INTERVAL_SECONDS,
  MISSED_INTERVALS_BEFORE_UNHEALTHY,
  classifyWorkerHealth,
} from "@/server/admin/worker-health";

/**
 * U2 — the worker liveness classification (OP-148 §1, contract §9.6 / §10.3.2).
 *
 * §10.3.2 fixes the rule in one sentence: *"Missing heartbeats for > 3 intervals
 * surface in `/admin/pipeline/health`"*, and the same endpoint's example shows
 * each worker as `"status": "healthy"`. The heartbeat is sent every **30 s**
 * (§10.3.2's `Every 30 s`), so the classifier compares the age of the last
 * recorded heartbeat against three intervals and answers one of two statuses —
 * the worker row the health endpoint serves, never a threshold hidden in the
 * route.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/worker-health` exports:
 *
 *   - `HEARTBEAT_INTERVAL_SECONDS` — the literal `30` (§10.3.2);
 *   - `MISSED_INTERVALS_BEFORE_UNHEALTHY` — the literal `3` (§10.3.2's
 *     "> 3 intervals");
 *   - `classifyWorkerHealth(lastSeenAt, now): "healthy" | "unhealthy"` — the
 *     status of a `workerHeartbeats` row read at `now`.
 *
 * ## Assumptions recorded in ADR-1015
 *
 * "More than 3 intervals" is read as **strictly greater than 90 s**, so a
 * heartbeat exactly 90 s old is still `healthy` and 90 001 ms is `unhealthy` —
 * the boundary §10.3.2's `>` gives, and the one that keeps a worker that is
 * merely one scheduling tick late from showing as down. A last-seen instant in
 * the future (clock skew between the worker host and the API) is `healthy`,
 * because a negative age has missed nothing.
 */

/** A fixed "now" so every case is a pure function call. */
const NOW = new Date("2026-12-04T12:00:00.000Z");

/** An instant `milliseconds` before {@link NOW}. */
function millisecondsAgo(milliseconds: number): Date {
  return new Date(NOW.getTime() - milliseconds);
}

describe("U2: classifying a worker from its last heartbeat", () => {
  it("U2: a worker that reported within three intervals is healthy", () => {
    expect(classifyWorkerHealth(millisecondsAgo(0), NOW)).toBe("healthy");
    expect(classifyWorkerHealth(millisecondsAgo(10_000), NOW)).toBe("healthy");
    expect(classifyWorkerHealth(millisecondsAgo(89_000), NOW)).toBe("healthy");
  });

  it("U2: a heartbeat exactly three intervals old is still healthy", () => {
    expect(HEARTBEAT_INTERVAL_SECONDS).toBe(30);
    expect(MISSED_INTERVALS_BEFORE_UNHEALTHY).toBe(3);

    expect(classifyWorkerHealth(millisecondsAgo(90_000), NOW)).toBe("healthy");
  });

  it("U2: a heartbeat older than three intervals is unhealthy", () => {
    expect(classifyWorkerHealth(millisecondsAgo(90_001), NOW)).toBe("unhealthy");
    expect(classifyWorkerHealth(millisecondsAgo(5 * 60_000), NOW)).toBe("unhealthy");
  });

  it("U2: a last heartbeat stamped in the future is healthy, not down", () => {
    expect(classifyWorkerHealth(new Date(NOW.getTime() + 5_000), NOW)).toBe("healthy");
  });
});
