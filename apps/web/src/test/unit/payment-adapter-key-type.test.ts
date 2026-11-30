import { describe, expect, it } from "vitest";

import type { PaymentAdapterKey, ProviderRef } from "@/server/payments/payment-provider";

/**
 * Unit contract — ADR-0999 **K3**: the type names the adapter key.
 *
 * `PaymentProviderKey` is renamed `PaymentAdapterKey` because the value names
 * the *registered adapter* (ADR-0998 D2), not a domain concept. The rename is
 * carried by the port: `ProviderRef.provider` and `NormalizedProviderEvent.provider`
 * are typed with it, so every stored ref compiles against this type.
 *
 * The observable of this pin is `tsc`, not the assertion below: on the RED
 * tree the import fails with
 * `TS2305: Module '"@/server/payments/payment-provider"' has no exported member 'PaymentAdapterKey'`
 * and the case never runs. No cast, no `as never`, no `@ts-expect-error` — the
 * pin is the real type or it is red.
 *
 * @see docs/adr/ADR-0999-adapter-key-and-logging-facade.md
 */

/** An adapter key, typed by the renamed union — the compile-time half of the pin. */
const adapterKey: PaymentAdapterKey = "cashfree";

/** A stored ref whose `provider` is that type (schema §11.1). */
const subscriptionRef: ProviderRef = {
  provider: adapterKey,
  env: "sandbox",
  kind: "subscription",
  id: "sub_test_001",
};

describe("PaymentAdapterKey — the renamed adapter-key type", () => {
  it("resolves from the payment port and admits a registered adapter key", () => {
    expect(adapterKey).toBe("cashfree");
  });

  it("types the provider field of a stored ref", () => {
    expect(subscriptionRef.provider).toBe("cashfree");
  });
});
