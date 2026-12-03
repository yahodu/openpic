import type { Entitlement, Plan } from "@/server/plans/plans";

/**
 * The plan-version bump rule (OP-145 §3, contract §9.3, schema §14.3;
 * ADR-1008 §D1).
 *
 * `plans.version` is the entitlement snapshot a live subscription records as
 * `subscribedPlanVersion`, so a bump re-versions the catalogue for every
 * existing customer. It therefore moves **only** when the stored entitlements
 * change: a copy edit (`name`, `description`, `marketingFeatures`) must not
 * bump it, and a limit change must.
 *
 * Equality is structural, not serialized and not referential: the PATCH body's
 * JSON key order belongs to the client, so a `JSON.stringify` comparison would
 * re-version on a hand-written request, and the route rebuilds the document
 * from that body, so a reference check would bump on every PATCH. An absent
 * optional `enabled` is **not** equal to an explicit one, because schema §14.1
 * makes the flag a stored fact for a feature entitlement.
 */

/**
 * Whether two stored entitlement maps differ in what they entitle.
 *
 * @param previous - The plan's stored `entitlements` map.
 * @param next - The map the request asks for.
 * @returns `true` when a key was added or removed, or a shared spec's `limit`,
 *   `resetPeriod`, `scope`, `enforcement` or `enabled` changed.
 */
export function entitlementsChanged(
  previous: Plan["entitlements"],
  next: Plan["entitlements"]
): boolean {
  const previousEntries = Object.entries(previous);
  const nextSpecs = new Map(Object.entries(next));
  if (previousEntries.length !== nextSpecs.size) {
    return true;
  }
  return previousEntries.some(([key, before]) => {
    const after = nextSpecs.get(key);
    return after === undefined || !sameSpec(before, after);
  });
}

/**
 * Whether two entitlement specs are structurally equal.
 *
 * @param previous - The stored spec.
 * @param next - The requested spec.
 * @returns `true` when every stored field matches (an absent `enabled` is a
 *   value, not a default).
 */
function sameSpec(previous: Entitlement, next: Entitlement): boolean {
  return (
    previous.limit === next.limit &&
    previous.resetPeriod === next.resetPeriod &&
    previous.scope === next.scope &&
    previous.enforcement === next.enforcement &&
    previous.enabled === next.enabled
  );
}
