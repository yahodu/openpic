import { describe, expect, it } from "vitest";

import { providerRefSchema } from "@/server/billing/one-time-charge";

/**
 * Unit contract — ADR-0999 **K2/K3 regression guard**: deriving the two zod
 * enums from `PAYMENT_ADAPTER_KEYS` must not move the accepted set.
 *
 * K2 keeps the persisted value `"cashfree" | "memory"` (no migration, no wire
 * change), and K3 changes only *how* the enum is declared. So the stored-ref
 * schema must still accept exactly one ref per registered adapter key, and must
 * still reject anything else — a derivation that narrowed to one key, or
 * widened to `z.string()`, would silently change what a stored document may
 * carry.
 *
 * This case is green before the change and must stay green after it. It is
 * deliberately not the RED: it is the guard that the GREEN's derivation does
 * not move the accepted set. `ACCEPTED_ADAPTER_KEYS` duplicates the literal
 * tuple on purpose — `payment-adapter-key-declaration.test.ts` pins
 * `PAYMENT_ADAPTER_KEYS` deep-equal to it, so the pair is welded: change either
 * side and one of the two specs fails.
 *
 * @see docs/adr/ADR-0999-adapter-key-and-logging-facade.md
 */

/** The accepted adapter keys, as the port must declare them (K2). */
const ACCEPTED_ADAPTER_KEYS = ["cashfree", "memory"] as const;

/** Keys the stored-ref schema must keep rejecting. */
const REJECTED_ADAPTER_KEYS = ["stripe", "Cashfree", ""] as const;

/**
 * One stored provider reference (§11.1) with the given `provider` value.
 *
 * @param provider - The value under test.
 * @returns The ref the schema validates.
 */
const makeRef = (provider: string): unknown => ({
  provider,
  env: "sandbox",
  kind: "subscription",
  id: "sub_test_001",
});

describe("providerRefSchema — the accepted provider set does not move", () => {
  it.each(ACCEPTED_ADAPTER_KEYS)("accepts a stored ref for the %s adapter", (provider) => {
    expect(providerRefSchema.safeParse(makeRef(provider)).success).toBe(true);
  });

  it.each(REJECTED_ADAPTER_KEYS)("rejects the %j provider value", (provider) => {
    expect(providerRefSchema.safeParse(makeRef(provider)).success).toBe(false);
  });
});
