import { describe, expect, it } from "vitest";

import {
  PROMOTION_COVERAGE_THRESHOLD_PERCENT,
  backfillCoveragePercent,
  meetsPromotionCoverage,
} from "@/server/admin/face-model-coverage";

/**
 * U1 — the promotion gate's arithmetic and its 99.9 % boundary (OP-148 §4,
 * contract §9.6, schema §17.2).
 *
 * §9.6 makes one number the whole safety argument for a model swap: the new
 * embedding space's **backfill coverage** — `imageFaces` documents whose
 * `spaceKeys` contain the new key, over the collection's total — must reach
 * 99.9 % before `POST /admin/face-models/{modelKey}/promote` will flip
 * `platformSettings.face.activeSpaceKey`. Below it the promotion is refused with
 * `409 backfill_incomplete` carrying `{ coveragePercent, required: 99.9 }`, so
 * the percentage is an operator-facing number *and* the gate's input; both come
 * from one pure module so they can never disagree.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/face-model-coverage` exports:
 *
 *   - `PROMOTION_COVERAGE_THRESHOLD_PERCENT` — the literal `99.9` (§9.6);
 *   - `backfillCoveragePercent(covered, total): number` — `covered / total` as a
 *     percentage rounded **half-up to two decimals**, the value the `409` body
 *     reports (`99.8`, `99.95`, `33.33`). A `total` of `0` answers `100`: a
 *     collection with no faces has nothing left to backfill, so an empty
 *     platform must not be blocked from seeding its first space;
 *   - `meetsPromotionCoverage(percent): boolean` — `percent >= 99.9`, inclusive.
 *     The comparison is on the same two-decimal value the refusal reports, so a
 *     coverage of exactly `99.9` promotes and `99.89` does not.
 *
 * ## Assumptions recorded in ADR-1015
 *
 * The two-decimal precision and the empty-collection answer are this card's
 * decisions: §9.6 names the threshold and the payload key, not the rounding or
 * the `0 / 0` case. The gate is deliberately inclusive at exactly 99.9 % — "≥99.9 %"
 * is the contract's own phrasing.
 */

describe("U1: the backfill coverage behind a face-model promotion", () => {
  it("U1: reports the covered share of the collection as a two-decimal percentage", () => {
    expect(backfillCoveragePercent(499, 500)).toBe(99.8);
    expect(backfillCoveragePercent(1_999, 2_000)).toBe(99.95);
    expect(backfillCoveragePercent(999, 1_000)).toBe(99.9);
    expect(backfillCoveragePercent(1, 3)).toBe(33.33);
    expect(backfillCoveragePercent(1_000, 1_000)).toBe(100);
    expect(backfillCoveragePercent(0, 500)).toBe(0);
  });

  it("U1: treats a collection with no faces as fully covered", () => {
    expect(backfillCoveragePercent(0, 0)).toBe(100);
    expect(meetsPromotionCoverage(backfillCoveragePercent(0, 0))).toBe(true);
  });

  it("U1: the 99.9% threshold is inclusive and everything below it is refused", () => {
    expect(PROMOTION_COVERAGE_THRESHOLD_PERCENT).toBe(99.9);

    expect(meetsPromotionCoverage(99.9)).toBe(true);
    expect(meetsPromotionCoverage(99.95)).toBe(true);
    expect(meetsPromotionCoverage(100)).toBe(true);

    expect(meetsPromotionCoverage(99.89)).toBe(false);
    expect(meetsPromotionCoverage(99.8)).toBe(false);
    expect(meetsPromotionCoverage(0)).toBe(false);
  });
});
