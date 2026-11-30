import { describe, expect, it } from "vitest";

import { PAYMENT_ADAPTER_KEYS } from "@/server/payments/payment-provider";
import { SEED_PLANS } from "@/server/plans/plans.values";

/**
 * Characterization pin — the adapter key stamped in the seeded plan catalogue
 * (OP-142, ADR-0999 K2/K4; review F4 of PR #1003).
 *
 * The catalogue records which adapter owns an opaque plan reference, at
 * `prices[].externalRefs[].provider` in `plans.values.ts`. ADR-0999 K4 allows
 * the vendor value in catalogue data, and K2 freezes the stored key to the
 * registered adapter keys, because that value discriminates the two webhook
 * unique indexes and is the only record of which adapter owns a ref.
 *
 * Nothing validates the stamped value on the way in: `externalRefSchema` in
 * `plans.ts` declares `provider: z.string().min(1)`, so a typo — or a value
 * left behind by a `PaymentAdapterKey` rename — parses and reaches stored data
 * that the payment layer can no longer resolve. The schema is deliberately
 * **not** tightened here: what a stored plan document may carry is a contract
 * decision, not a test card's. This spec guards the **data** instead — every
 * `provider` value the catalogue holds must be a member of
 * `PAYMENT_ADAPTER_KEYS`, imported from the payment port rather than restated.
 *
 * The pin is green on the trunk by construction: it characterizes the seed, it
 * does not ask for new behaviour. When it goes red, the catalogue is stamping a
 * key the payment port cannot resolve — a real data defect, to be fixed in the
 * data, never by relaxing this spec.
 *
 * Mutation probe (the pin discriminates, it does not merely execute): changing
 * one stamp in `plans.values.ts` to `"cashfee"` reddens the second case below
 * with that path and value in the diff; reverting greens the file again.
 *
 * Contract expected of the implementation (`@/server/plans/plans.values`):
 *
 *   SEED_PLANS: readonly Plan[]  — the catalogue `seedPlans` writes by default.
 */

/** One `provider` value found in the catalogue, with where it sat. */
interface ProviderStamp {
  /** Dotted location, e.g. `starter.prices.0.externalRefs.0.provider`. */
  readonly path: string;
  /** The stamped value, exactly as the catalogue holds it. */
  readonly provider: string;
}

/**
 * Collect every string `provider` value of a catalogue value, descending
 * through objects and arrays, so a stamp added on a field other than
 * `prices[].externalRefs` is covered too instead of silently skipped.
 *
 * @param value - The value to walk.
 * @param path - Dotted location of `value` within the catalogue.
 * @param into - The accumulator the stamps are appended to.
 */
function collectProviderStamps(value: unknown, path: string, into: ProviderStamp[]): void {
  if (Array.isArray(value)) {
    const entries: readonly unknown[] = value;
    for (const [index, entry] of entries.entries()) {
      collectProviderStamps(entry, `${path}.${String(index)}`, into);
    }
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }

  for (const [key, entry] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    const entryPath = path === "" ? key : `${path}.${key}`;
    if (key === "provider" && typeof entry === "string") {
      into.push({ path: entryPath, provider: entry });
    } else {
      collectProviderStamps(entry, entryPath, into);
    }
  }
}

/**
 * Every provider stamp the seeded catalogue holds, walked once for both cases.
 *
 * The walk is rooted at each plan's `key`, so a failure names the plan — e.g.
 * `starter.prices.0.externalRefs.0.provider` — instead of a bare index.
 */
const STAMPS: readonly ProviderStamp[] = (() => {
  const stamps: ProviderStamp[] = [];
  for (const plan of SEED_PLANS) {
    collectProviderStamps(plan, plan.key, stamps);
  }
  return stamps;
})();

describe("seeded plan catalogue — stamped payment adapter keys", () => {
  it("stamps at least one provider on prices[].externalRefs, so the key pin is not vacuous", () => {
    // Arrange — the pin below asserts over STAMPS; a catalogue that stamps no
    // price ref would make it pass without checking a single value.
    const externalRefStamps = STAMPS.filter((stamp) => stamp.path.includes(".externalRefs."));

    // Assert — today's catalogue stamps the priced tiers.
    expect(
      externalRefStamps.length,
      "the catalogue stamps no prices[].externalRefs provider, so the adapter-key pin checks nothing"
    ).toBeGreaterThan(0);
  });

  it("stamps every provider with a member of PAYMENT_ADAPTER_KEYS", () => {
    // Arrange — the declared key set, read from the payment port (K3).
    const declaredKeys: readonly string[] = PAYMENT_ADAPTER_KEYS;

    // Act — the stamps the payment layer cannot resolve.
    const undeclared = STAMPS.filter((stamp) => !declaredKeys.includes(stamp.provider));

    // Assert — an empty list is the contract; an entry names the catalogue path
    // and the value no registered adapter declares.
    expect(undeclared).toEqual([]);
  });
});
