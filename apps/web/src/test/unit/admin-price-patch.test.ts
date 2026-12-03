import { describe, expect, it } from "vitest";

import { pricePatchUpdate } from "@/server/admin/price-patch";

/**
 * U2 — the price patch whitelist (OP-145 §4, contract §9.3, schema §14.1;
 * ADR-1008 §D2).
 *
 * A price is immutable in the only field that costs money. Contract §9.3:
 * `PATCH /admin/plans/{key}/prices/{priceKey}` accepts **`active` and
 * `validUntil` only**, and "a price change is a new `priceKey` →
 * `422 price_amount_immutable`" — because live subscriptions and historical
 * invoices point at the `priceKey` they were sold under, so editing
 * `amountMinor` in place rewrites history for every customer already on it.
 *
 * The route needs one rule that decides, from an untrusted body, which fields
 * may be written. That rule is `pricePatchUpdate`, pinned here rather than
 * inferred from the route: a whitelist that *silently ignores* `amountMinor`
 * would answer `200` to a request that asked to change a price and changed
 * nothing — the worst of both worlds, since the operator believes the price
 * moved.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/price-patch` exports
 * `pricePatchUpdate(body: Readonly<Record<string, unknown>>)` answering one of:
 *
 *   - `{ ok: true, update: { active?, validUntil? } }` — the writable subset,
 *     carrying **only** the fields the caller supplied. `reason` is the admin
 *     mutation's own field (§9.1), never a stored price field, so it is accepted
 *     in the body and never echoed into `update`;
 *   - `{ ok: false, code: "price_amount_immutable", fields: ["amountMinor"] }` —
 *     whenever `amountMinor` is present at all (the field is immutable, so even
 *     re-sending the current amount is refused rather than guessed at);
 *   - `{ ok: false, code: "validation_failed", fields: [...] }` — for any other
 *     field the whitelist does not carry, a field of the wrong type, or a body
 *     with no writable field at all. `fields` names every offending path in
 *     ascending alphabetical order, so the refusal is deterministic.
 *
 * Precedence: the immutability refusal outranks the generic one, so a body that
 * carries `amountMinor` **and** another unknown field still answers
 * `price_amount_immutable` — the reason the operator needs to read.
 *
 * `validUntil` must arrive as a `Date` (or `null`): the route's body schema
 * coerces the ISO string, and a string reaching this function is a refusal
 * rather than something that would be persisted as a string and never compare
 * against `now`.
 */

/** An instant the cases reuse, so no assertion depends on the wall clock. */
const VALID_UNTIL = new Date("2026-12-31T23:59:59.000Z");

/** Bodies the whitelist must refuse generically, and the fields it must name. */
const REFUSED_FIELDS: ReadonlyArray<readonly [string, Record<string, unknown>, string[]]> = [
  ["currency", { currency: "USD" }, ["currency"]],
  ["priceKey", { priceKey: "starter-monthly-inr-2" }, ["priceKey"]],
  ["billingCycle", { billingCycle: "yearly" }, ["billingCycle"]],
  ["taxBehavior", { taxBehavior: "exclusive" }, ["taxBehavior"]],
  ["trialDays", { trialDays: 30 }, ["trialDays"]],
  ["externalRefs", { externalRefs: [] }, ["externalRefs"]],
  ["an unknown field", { amount: 59900 }, ["amount"]],
];

describe("pricePatchUpdate — the writable subset", () => {
  it("U2: carries a retirement's `active: false` and drops the admin `reason`", () => {
    const result = pricePatchUpdate({ active: false, reason: "retire the yearly price" });

    expect(result).toEqual({ ok: true, update: { active: false } });
  });

  it("U2: carries `active: true`", () => {
    expect(pricePatchUpdate({ active: true })).toEqual({ ok: true, update: { active: true } });
  });

  it("U2: carries an end-of-window instant", () => {
    expect(pricePatchUpdate({ validUntil: VALID_UNTIL })).toEqual({
      ok: true,
      update: { validUntil: VALID_UNTIL },
    });
  });

  it("U2: carries a cleared end-of-window as `null`", () => {
    expect(pricePatchUpdate({ validUntil: null })).toEqual({
      ok: true,
      update: { validUntil: null },
    });
  });

  it("U2: carries both writable fields together", () => {
    expect(pricePatchUpdate({ active: false, validUntil: VALID_UNTIL })).toEqual({
      ok: true,
      update: { active: false, validUntil: VALID_UNTIL },
    });
  });
});

describe("pricePatchUpdate — the amount is immutable", () => {
  it("U2: refuses an amount change with `price_amount_immutable` naming the field", () => {
    expect(pricePatchUpdate({ amountMinor: 59900, reason: "raise the price" })).toEqual({
      ok: false,
      code: "price_amount_immutable",
      fields: ["amountMinor"],
    });
  });

  it("U2: refuses the amount even when it repeats the stored one", () => {
    // The whitelist is a rule about the field, not a diff against storage: a
    // pure function cannot read the stored price, and "same value, so allow it"
    // would make the refusal depend on a race with another admin's write.
    expect(pricePatchUpdate({ amountMinor: 0 })).toEqual({
      ok: false,
      code: "price_amount_immutable",
      fields: ["amountMinor"],
    });
  });

  it("U2: the immutability refusal outranks an unknown field beside it", () => {
    expect(pricePatchUpdate({ currency: "USD", amountMinor: 59900 })).toEqual({
      ok: false,
      code: "price_amount_immutable",
      fields: ["amountMinor"],
    });
  });

  it("U2: the immutability refusal outranks a writable field beside it", () => {
    expect(pricePatchUpdate({ active: false, amountMinor: 59900 })).toEqual({
      ok: false,
      code: "price_amount_immutable",
      fields: ["amountMinor"],
    });
  });
});

describe("pricePatchUpdate — every other field is refused, never ignored", () => {
  it.each(REFUSED_FIELDS)("U2: refuses %s with `validation_failed`", (_label, body, fields) => {
    expect(pricePatchUpdate(body)).toEqual({ ok: false, code: "validation_failed", fields });
  });

  it("U2: names every offending field in ascending order", () => {
    expect(pricePatchUpdate({ trialDays: 30, currency: "USD", priceKey: "x" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["currency", "priceKey", "trialDays"],
    });
  });

  it("U2: refuses a `validUntil` that is not a Date", () => {
    // JSON carries the instant as a string; the route's schema owns the
    // coercion. A string that reaches the whitelist must not be persisted.
    expect(pricePatchUpdate({ validUntil: "2026-12-31T23:59:59.000Z" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["validUntil"],
    });
  });

  it("U2: refuses a wrongly-typed `active`", () => {
    expect(pricePatchUpdate({ active: "false" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["active"],
    });
  });

  it("U2: refuses a body with no writable field at all", () => {
    expect(pricePatchUpdate({})).toEqual({ ok: false, code: "validation_failed", fields: [] });
  });

  it("U2: refuses a body that carries only the admin `reason`", () => {
    expect(pricePatchUpdate({ reason: "no actual change" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: [],
    });
  });
});
