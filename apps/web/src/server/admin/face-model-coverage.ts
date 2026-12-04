/**
 * The face-model promotion gate's arithmetic (OP-148 §4, contract §9.6).
 *
 * A guard is where the want breaks: the gate refuses a model swap whose space
 * has not finished embedding, and it must refuse for exactly the reason it
 * reports. So the number the operator sees in `409 backfill_incomplete` and the
 * number the gate compares are one value produced here, never two computations
 * that could disagree (ADR-1015).
 */

/** §9.6's "≥99.9 %" promotion threshold, as a percentage. */
export const PROMOTION_COVERAGE_THRESHOLD_PERCENT = 99.9;

/**
 * The backfill coverage of one embedding space.
 *
 * `imageFaces` documents whose `spaceKeys` contain the candidate space, over the
 * collection's total, as a percentage rounded half-up to two decimals. A
 * collection with no faces answers `100`: nothing is left to backfill, so an
 * empty platform is not blocked from seeding its first space.
 *
 * @param covered - `imageFaces` documents already embedded in the space.
 * @param total - Every `imageFaces` document.
 * @returns The coverage percentage the refusal reports and the gate compares.
 */
export function backfillCoveragePercent(covered: number, total: number): number {
  if (total === 0) {
    return 100;
  }
  return Math.round((covered / total) * 100 * 100) / 100;
}

/**
 * Whether a coverage percentage clears §9.6's threshold.
 *
 * Inclusive: exactly `99.9` promotes, `99.89` does not.
 *
 * @param percent - A value from {@link backfillCoveragePercent}.
 * @returns `true` when the promotion may proceed.
 */
export function meetsPromotionCoverage(percent: number): boolean {
  return percent >= PROMOTION_COVERAGE_THRESHOLD_PERCENT;
}
