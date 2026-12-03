import { describe, expect, it } from "vitest";

import { entitlementsChanged } from "@/server/admin/plan-version";
import type { Entitlement, Plan } from "@/server/plans/plans";

/**
 * U1 — the entitlement diff detector for plan version bumps (OP-145 §3,
 * contract §9.3, schema §14.1; ADR-1008 §D1).
 *
 * `PATCH /admin/plans/{key}` bumps a plan's `version` **when its entitlements
 * change** — and only then. `version` is the snapshot a live subscription
 * records as `subscribedPlanVersion` (schema §14.3: "the entitlement snapshot
 * they bought — protects grandfathered customers"), so a bump is a promise to
 * every existing customer and must not happen for a copy edit. A detector that
 * is *too eager* re-versions the catalogue on a description fix; one that is
 * *too lazy* silently changes what current customers are entitled to. Both are
 * production incidents, so the pure predicate is pinned on its own rather than
 * inferred from a route test.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/plan-version` exports
 * `entitlementsChanged(previous, next): boolean`, where both arguments are a
 * plan's `entitlements` map (`Plan["entitlements"]`, i.e.
 * `Record<string, Entitlement>` from `@/server/plans/plans`):
 *
 *   - `true` when the two maps are **not structurally equal** — a key added or
 *     removed, or any stored field (`limit`, `resetPeriod`, `scope`,
 *     `enforcement`, `enabled`) added, removed or changed on a shared key;
 *   - `false` when they are structurally equal.
 *
 * Equality is **structural, not serialized**: key insertion order is not a
 * change (a PATCH body's JSON key order is the client's, not a policy edit), and
 * an absent optional `enabled` is not equal to an explicit one. The comparison
 * must not depend on object identity either: the route builds a fresh document
 * from the request, so a reference check would bump the version on every PATCH.
 *
 * This module is pure: no I/O, no clock, no database.
 */

/** One stored entitlement spec (schema §14.1), with the common fields filled. */
function spec(overrides: Partial<Entitlement> = {}): Entitlement {
  return {
    limit: 10,
    resetPeriod: "monthly",
    scope: "tenant",
    enforcement: "hard",
    ...overrides,
  };
}

/** A one-plan entitlement map, as a plan document stores it. */
function entitlements(entries: Readonly<Record<string, Entitlement>>): Plan["entitlements"] {
  return { ...entries };
}

describe("entitlementsChanged — structurally equal maps are not a version bump", () => {
  it("U1: reports false for a map compared with itself", () => {
    const current = entitlements({ "events.active": spec() });

    expect(entitlementsChanged(current, current)).toBe(false);
  });

  it("U1: reports false for two equal maps that are separate objects", () => {
    // The route rebuilds the document from the request body, so a reference
    // comparison would bump the version on every PATCH — including a copy edit.
    expect(
      entitlementsChanged(
        entitlements({ "events.active": spec() }),
        entitlements({ "events.active": spec() })
      )
    ).toBe(false);
  });

  it("U1: reports false when only the entitlement keys' insertion order differs", () => {
    const previous = entitlements({
      "events.active": spec(),
      "storage.bytes": spec({ limit: 73400320000, resetPeriod: "lifetime" }),
    });
    const next = entitlements({
      "storage.bytes": spec({ limit: 73400320000, resetPeriod: "lifetime" }),
      "events.active": spec(),
    });

    expect(entitlementsChanged(previous, next)).toBe(false);
  });

  it("U1: reports false when only a spec's own field order differs", () => {
    // A serialization comparison (`JSON.stringify`) would call this a change and
    // re-version every plan on a hand-written body whose keys arrive in another
    // order.
    const previous: Plan["entitlements"] = {
      "events.active": {
        limit: 10,
        resetPeriod: "monthly",
        scope: "tenant",
        enforcement: "hard",
      },
    };
    const next: Plan["entitlements"] = {
      "events.active": {
        enforcement: "hard",
        scope: "tenant",
        resetPeriod: "monthly",
        limit: 10,
      },
    };

    expect(entitlementsChanged(previous, next)).toBe(false);
  });

  it("U1: reports false for two empty maps", () => {
    expect(entitlementsChanged({}, {})).toBe(false);
  });
});

/** Spec pairs the detector must call a change, with the field they differ in. */
const CHANGED_SPECS: ReadonlyArray<readonly [string, Entitlement, Entitlement]> = [
  ["the limit", spec({ limit: 10 }), spec({ limit: 25 })],
  ["the limit becoming unlimited", spec({ limit: 10 }), spec({ limit: null })],
  ["the reset period", spec({ resetPeriod: "monthly" }), spec({ resetPeriod: "yearly" })],
  ["the usage scope", spec({ scope: "tenant" }), spec({ scope: "event" })],
  ["the enforcement", spec({ enforcement: "hard" }), spec({ enforcement: "soft" })],
  [
    "a feature gate being switched off",
    spec({ limit: null, enforcement: "feature", enabled: true }),
    spec({ limit: null, enforcement: "feature", enabled: false }),
  ],
];

describe("entitlementsChanged — a changed entitlement set is a version bump", () => {
  it.each(CHANGED_SPECS)("U1: reports true when %s changes", (_label, previous, next) => {
    const before = entitlements({ "events.active": previous });
    const after = entitlements({ "events.active": next });

    expect(entitlementsChanged(before, after)).toBe(true);
  });

  it("U1: reports true when a feature gate's explicit flag is dropped", () => {
    // `enabled` is optional in storage and required for a feature entitlement
    // (schema §14.1), so "absent" is a stored fact, not a default that equals
    // `false`.
    const previous = entitlements({
      "events.video": spec({ limit: null, enforcement: "feature", enabled: false }),
    });
    const next = entitlements({ "events.video": spec({ limit: null, enforcement: "feature" }) });

    expect(entitlementsChanged(previous, next)).toBe(true);
  });

  it("U1: reports true when an entitlement key is added", () => {
    const previous = entitlements({ "events.active": spec() });
    const next = entitlements({
      "events.active": spec(),
      "storage.bytes": spec({ resetPeriod: "lifetime" }),
    });

    expect(entitlementsChanged(previous, next)).toBe(true);
  });

  it("U1: reports true when an entitlement key is removed", () => {
    const previous = entitlements({
      "events.active": spec(),
      "storage.bytes": spec({ resetPeriod: "lifetime" }),
    });
    const next = entitlements({ "events.active": spec() });

    expect(entitlementsChanged(previous, next)).toBe(true);
  });

  it("U1: reports true when a key is renamed but its spec is unchanged", () => {
    // The entitlement key is what the service looks a limit up by, so a rename
    // changes what every subscriber is entitled to even though the values match.
    const previous = entitlements({ "events.active": spec() });
    const next = entitlements({ "events.live": spec() });

    expect(entitlementsChanged(previous, next)).toBe(true);
  });

  it("U1: reports true when a map gains its first entitlement", () => {
    expect(entitlementsChanged({}, entitlements({ "events.active": spec() }))).toBe(true);
  });

  it("U1: reports true when the last entitlement is removed", () => {
    expect(entitlementsChanged(entitlements({ "events.active": spec() }), {})).toBe(true);
  });
});
