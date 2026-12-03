import { describe, expect, it } from "vitest";

import {
  notificationTypeInvariantViolations,
  notificationTypePatchUpdate,
} from "@/server/admin/notification-type-patch";
import { SEED_NOTIFICATION_TYPES } from "@/server/notifications/notification-types.values";
import type { ChannelGroup, NotificationType } from "@/server/notifications/notification-types";

/**
 * U1 — the routing-patch validator (OP-146 §2, contract §9.4, schema §19.1;
 * ADR-1010 §D1/§D2).
 *
 * Contract §9.4 makes the routing matrix **editable but not breakable**: the
 * only writable fields are `channelGroups[].enabled`,
 * `channelGroups[].optOutAllowed`, `severity`, `respectQuietHours`, `throttle`,
 * `dedupe` and `enabled`; `typeKey`, `category` and `audiences` are **not
 * editable** ("audience is a validation guard — changing it would let an
 * attendee-only type route to a platform admin"); and the catalogue invariants
 * are enforced again on the merged result — `in_app` is never opt-outable, a
 * transactional type is never opt-outable, and the OTP mobile type stays pinned
 * to `sms` (schema §19.1, design §4.1).
 *
 * Those rules are the whole safety story of the admin routing editor, so they
 * are pinned on the pure functions rather than inferred from a route test: a
 * validator that *silently ignored* `audiences` would answer `200` to a request
 * that asked to widen a type's audience and changed nothing, and a validator
 * that accepted `in_app: { optOutAllowed: true }` would let an operator ship a
 * settings screen that offers to switch off the in-app badge.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/notification-type-patch` exports two pure functions.
 *
 * ### `notificationTypePatchUpdate(body)`
 *
 * Takes the parsed PATCH body (`Readonly<Record<string, unknown>>`) and answers
 * one of:
 *
 *   - `{ ok: true, patch }` — the writable subset, carrying **only** the fields
 *     the caller supplied (`channelGroups`, `severity`, `respectQuietHours`,
 *     `throttle`, `dedupe`, `enabled`). `reason` is the admin mutation's own
 *     field (§9.1) and is accepted but never echoed into `patch`. A supplied
 *     `channelGroups` is the **complete** array that replaces the stored one;
 *   - `{ ok: false, code: "forbidden_field", fields }` — whenever an immutable
 *     identity field (`typeKey`, `category`, `audiences`) is present **at all**,
 *     even when it repeats the stored value: the rule is about the field, not a
 *     diff against storage. `fields` names every offending key in ascending
 *     order;
 *   - `{ ok: false, code: "validation_failed", fields }` — for any other key the
 *     whitelist does not carry, an editable field of the wrong type (nested
 *     values are checked with the shipped `channelGroupSchema`,
 *     `throttleSchema`, `dedupeSchema` and `notificationSeveritySchema`, and the
 *     **top-level** field name is reported), or a body with no editable field at
 *     all. `fields` is sorted ascending.
 *
 * Precedence: `forbidden_field` outranks `validation_failed`, so a body that
 * carries `audiences` **and** an unknown key answers `forbidden_field` — the
 * reason the operator needs to read.
 *
 * ### `notificationTypeInvariantViolations(candidate)`
 *
 * Takes the **merged** routing document (`current` with `patch` applied) and
 * returns the field paths that break an invariant, in `channelGroups` order and
 * at most one entry per path (so a transactional type whose `in_app` group is
 * also opt-outable reports the path once):
 *
 *   - a group with `optOutAllowed: true` where the group is `in_app`, or where
 *     the type is `transactional` → `channelGroups[<index>].optOutAllowed`;
 *   - the `auth.otp.mobile.requested` type's `mobile` group with `candidates`
 *     other than exactly `["sms"]` → `channelGroups[<index>].candidates`;
 *   - anything else → `[]`.
 *
 * Both functions are pure: no I/O, no clock, no database.
 */

/** One seeded routing document, by `typeKey`; a missing key fails the fixture loudly. */
function seededType(typeKey: string): NotificationType {
  const found = SEED_NOTIFICATION_TYPES.find((candidate) => candidate.typeKey === typeKey);
  if (found === undefined) {
    throw new Error(`the seeded catalogue has no "${typeKey}" type`);
  }
  return found;
}

/** The stored groups of a seeded type, as fresh objects a case may edit. */
function groupsOf(type: NotificationType): ChannelGroup[] {
  return type.channelGroups.map((group) => ({ ...group }));
}

/**
 * The seeded type with one group's fields replaced.
 *
 * @param typeKey - The seeded type to start from.
 * @param group - Which routing group to edit.
 * @param patch - The fields to replace on that group.
 * @returns A copy of the document; the input is untouched.
 */
function withGroup(
  typeKey: string,
  group: ChannelGroup["group"],
  patch: Partial<ChannelGroup>
): NotificationType {
  const type = seededType(typeKey);
  return {
    ...type,
    channelGroups: type.channelGroups.map((candidate) =>
      candidate.group === group ? { ...candidate, ...patch } : { ...candidate }
    ),
  };
}

/** A non-transactional type whose `email` group is lawfully opt-outable. */
const MATCHES = "attendee.matches.new";

/** A transactional type: no group of it may ever be opt-outable. */
const NEW_DEVICE = "auth.signin.new_device";

describe("notificationTypePatchUpdate — the writable subset (§9.4)", () => {
  it("U1: carries `enabled: false` and drops the admin `reason`", () => {
    expect(notificationTypePatchUpdate({ enabled: false, reason: "pause this type" })).toEqual({
      ok: true,
      patch: { enabled: false },
    });
  });

  it("U1: carries a `severity` change", () => {
    expect(notificationTypePatchUpdate({ severity: "important" })).toEqual({
      ok: true,
      patch: { severity: "important" },
    });
  });

  it("U1: carries a `respectQuietHours` change", () => {
    expect(notificationTypePatchUpdate({ respectQuietHours: false })).toEqual({
      ok: true,
      patch: { respectQuietHours: false },
    });
  });

  it("U1: carries a `throttle` policy", () => {
    expect(notificationTypePatchUpdate({ throttle: { strategy: "none" } })).toEqual({
      ok: true,
      patch: { throttle: { strategy: "none" } },
    });
  });

  it("U1: carries a `dedupe` rule, clearing it with `null`s", () => {
    expect(
      notificationTypePatchUpdate({ dedupe: { keyTemplate: null, windowHours: null } })
    ).toEqual({ ok: true, patch: { dedupe: { keyTemplate: null, windowHours: null } } });
  });

  it("U1: carries a replacement `channelGroups` array", () => {
    const groups = groupsOf(seededType(MATCHES));

    expect(notificationTypePatchUpdate({ channelGroups: groups })).toEqual({
      ok: true,
      patch: { channelGroups: groups },
    });
  });

  it("U1: carries several editable fields together", () => {
    expect(notificationTypePatchUpdate({ enabled: false, severity: "informational" })).toEqual({
      ok: true,
      patch: { enabled: false, severity: "informational" },
    });
  });
});

/** Identity fields the whitelist must refuse, and the fields it must name. */
const FORBIDDEN_BODIES: ReadonlyArray<readonly [string, Record<string, unknown>, string[]]> = [
  ["`audiences`", { audiences: ["organizer"] }, ["audiences"]],
  ["`category`", { category: "platform_ops" }, ["category"]],
  ["`typeKey`", { typeKey: "auth.admin.signin" }, ["typeKey"]],
  [
    "`audiences` and `typeKey`",
    { typeKey: "auth.admin.signin", audiences: ["platform_admin"] },
    ["audiences", "typeKey"],
  ],
];

describe("notificationTypePatchUpdate — identity fields are refused, never ignored (§9.4)", () => {
  it.each(FORBIDDEN_BODIES)("U1: refuses %s with `forbidden_field`", (_label, body, fields) => {
    expect(notificationTypePatchUpdate(body)).toEqual({
      ok: false,
      code: "forbidden_field",
      fields,
    });
  });

  it("U1: refuses a repeated identity value too — the rule is the field, not a diff", () => {
    // Re-sending the stored audiences changes nothing, but accepting it would
    // mean the editor is allowed to write the field at all.
    const stored = seededType(MATCHES).audiences;

    expect(notificationTypePatchUpdate({ audiences: stored })).toEqual({
      ok: false,
      code: "forbidden_field",
      fields: ["audiences"],
    });
  });

  it("U1: the forbidden refusal outranks an unknown field beside it", () => {
    expect(notificationTypePatchUpdate({ audiences: [], nickname: "x" })).toEqual({
      ok: false,
      code: "forbidden_field",
      fields: ["audiences"],
    });
  });
});

/** Bodies the whitelist must refuse generically, and the fields it must name. */
const REFUSED_BODIES: ReadonlyArray<readonly [string, Record<string, unknown>, string[]]> = [
  ["an unknown key", { nickname: "matches" }, ["nickname"]],
  ["`transactional`", { transactional: true }, ["transactional"]],
  ["`retainBody`", { retainBody: false }, ["retainBody"]],
  ["`actionable`", { actionable: true }, ["actionable"]],
  ["`version`", { version: 7 }, ["version"]],
  ["an unknown `severity`", { severity: "urgent" }, ["severity"]],
  ["a non-boolean `enabled`", { enabled: "false" }, ["enabled"]],
  ["a `channelGroups` that is not an array", { channelGroups: "in_app" }, ["channelGroups"]],
  ["an unknown throttle strategy", { throttle: { strategy: "later" } }, ["throttle"]],
];

describe("notificationTypePatchUpdate — every other field is refused (§9.4)", () => {
  it.each(REFUSED_BODIES)("U1: refuses %s with `validation_failed`", (_label, body, fields) => {
    expect(notificationTypePatchUpdate(body)).toEqual({
      ok: false,
      code: "validation_failed",
      fields,
    });
  });

  it("U1: names every offending field in ascending order", () => {
    expect(notificationTypePatchUpdate({ version: 7, actionable: true, nickname: "x" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["actionable", "nickname", "version"],
    });
  });

  it("U1: refuses a body with no editable field at all", () => {
    expect(notificationTypePatchUpdate({})).toEqual({
      ok: false,
      code: "validation_failed",
      fields: [],
    });
  });

  it("U1: refuses a body that carries only the admin `reason`", () => {
    // A PATCH that changes nothing must not answer `200` and bump the version.
    expect(notificationTypePatchUpdate({ reason: "no actual change" })).toEqual({
      ok: false,
      code: "validation_failed",
      fields: [],
    });
  });
});

describe("notificationTypeInvariantViolations — the routing invariants (§9.4)", () => {
  it("U1: reports nothing for an unedited seeded type", () => {
    expect(notificationTypeInvariantViolations(seededType(MATCHES))).toEqual([]);
    expect(notificationTypeInvariantViolations(seededType(NEW_DEVICE))).toEqual([]);
    expect(notificationTypeInvariantViolations(seededType("auth.otp.mobile.requested"))).toEqual(
      []
    );
  });

  it("U1: reports nothing for a lawful opt-out on a non-transactional type", () => {
    // `attendee.matches.new` may lawfully be opted out of by email: only
    // `in_app` is universally locked.
    const candidate = withGroup(MATCHES, "email", { optOutAllowed: true });

    expect(notificationTypeInvariantViolations(candidate)).toEqual([]);
  });

  it("U1: reports the `in_app` group becoming opt-outable", () => {
    const candidate = withGroup(MATCHES, "in_app", { optOutAllowed: true });

    expect(notificationTypeInvariantViolations(candidate)).toEqual([
      "channelGroups[0].optOutAllowed",
    ]);
  });

  it("U1: reports a transactional type's group becoming opt-outable", () => {
    const candidate = withGroup(NEW_DEVICE, "email", { optOutAllowed: true });

    expect(notificationTypeInvariantViolations(candidate)).toEqual([
      "channelGroups[1].optOutAllowed",
    ]);
  });

  it("U1: reports each violating group once, in document order", () => {
    // A transactional type whose `in_app` group is *also* opt-outable violates
    // both rules on one path; the refusal must not name it twice.
    const withoutInApp = withGroup(NEW_DEVICE, "in_app", { optOutAllowed: true });
    const candidate = {
      ...withoutInApp,
      channelGroups: withoutInApp.channelGroups.map((group) => ({
        ...group,
        optOutAllowed: true,
      })),
    };

    expect(notificationTypeInvariantViolations(candidate)).toEqual([
      "channelGroups[0].optOutAllowed",
      "channelGroups[1].optOutAllowed",
      "channelGroups[2].optOutAllowed",
    ]);
  });

  it("U1: reports the OTP mobile type leaving `sms` for WhatsApp", () => {
    const candidate = withGroup("auth.otp.mobile.requested", "mobile", {
      candidates: ["whatsapp", "sms"],
    });

    expect(notificationTypeInvariantViolations(candidate)).toEqual(["channelGroups[2].candidates"]);
  });

  it("U1: accepts the OTP mobile type restated as `sms` alone", () => {
    const candidate = withGroup("auth.otp.mobile.requested", "mobile", { candidates: ["sms"] });

    expect(notificationTypeInvariantViolations(candidate)).toEqual([]);
  });

  it("U1: reports a non-OTP mobile type changing its candidate order freely", () => {
    // Only the OTP type is pinned to `sms`; every other type may prefer WhatsApp.
    const candidate = withGroup("auth.2fa.enabled", "mobile", { candidates: ["sms", "whatsapp"] });

    expect(notificationTypeInvariantViolations(candidate)).toEqual([]);
  });
});
