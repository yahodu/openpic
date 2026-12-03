/**
 * The price patch whitelist (OP-145 §4, contract §9.3, schema §14.1;
 * ADR-1008 §D2).
 *
 * A price is immutable in the only field that costs money: live subscriptions
 * and historical invoices point at the `priceKey` they were sold under, so a
 * "price change" is a new price, and an in-place `amountMinor` edit rewrites
 * history for every customer already on it. `active` and `validUntil` stay
 * writable, because that is how a price is retired.
 *
 * The whitelist **refuses** rather than silently ignores: an implementation
 * that copies the two known fields and drops the rest would answer `200` to a
 * request that asked to change a price and changed nothing — the worst shape,
 * because the operator believes the price moved.
 */

/** A writable price field set: only the fields the caller supplied. */
export interface PricePatchUpdate {
  readonly active?: boolean;
  readonly validUntil?: Date | null;
}

/** The outcome of reading one untrusted PATCH body. */
export type PricePatchResult =
  | { readonly ok: true; readonly update: PricePatchUpdate }
  | { readonly ok: false; readonly code: "price_amount_immutable"; readonly fields: string[] }
  | { readonly ok: false; readonly code: "validation_failed"; readonly fields: string[] };

/** The fields this route may write; `reason` is the admin mutation's own (§9.1). */
const WRITABLE_FIELDS: ReadonlySet<string> = new Set(["active", "validUntil", "reason"]);

/**
 * Read an untrusted price PATCH body into the writable subset or a refusal.
 *
 * `amountMinor` is refused whenever it is present at all — even when it repeats
 * the stored amount — because the rule is about the field, not a diff against
 * storage. That refusal outranks every other one, so the operator reads the
 * reason that blocks the request. Every other offending path is named in
 * ascending alphabetical order, and a body with no writable field at all is a
 * `validation_failed` with an empty `fields` list.
 *
 * `validUntil` must arrive as a `Date` or `null`: the route's body schema owns
 * the ISO-string coercion, and a string persisted here would never compare
 * against `now` in `isGrantActive`.
 *
 * @param body - The parsed request body, before any narrowing.
 * @returns The writable subset, or the refusal the route must transport.
 */
export function pricePatchUpdate(body: Readonly<Record<string, unknown>>): PricePatchResult {
  if (Object.hasOwn(body, "amountMinor")) {
    return { ok: false, code: "price_amount_immutable", fields: ["amountMinor"] };
  }

  const fields = Object.keys(body).filter((field) => !WRITABLE_FIELDS.has(field));
  const update: { active?: boolean; validUntil?: Date | null } = {};

  const active = body.active;
  if (Object.hasOwn(body, "active")) {
    if (typeof active === "boolean") {
      update.active = active;
    } else {
      fields.push("active");
    }
  }

  const validUntil = body.validUntil;
  if (Object.hasOwn(body, "validUntil")) {
    if (validUntil === null || validUntil instanceof Date) {
      update.validUntil = validUntil;
    } else {
      fields.push("validUntil");
    }
  }

  if (fields.length > 0) {
    return { ok: false, code: "validation_failed", fields: fields.sort() };
  }
  if (Object.keys(update).length === 0) {
    return { ok: false, code: "validation_failed", fields: [] };
  }
  return { ok: true, update };
}
