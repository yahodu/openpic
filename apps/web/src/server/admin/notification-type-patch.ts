import { z } from "zod";

import {
  channelGroupSchema,
  dedupeSchema,
  notificationSeveritySchema,
  throttleSchema,
  type ChannelGroup,
  type NotificationDedupe,
  type NotificationSeverity,
  type NotificationThrottle,
  type NotificationType,
} from "@/server/notifications/notification-types";

/**
 * The routing-patch validator (OP-146 §2, contract §9.4, schema §19.1;
 * ADR-1010 §D1/§D2).
 *
 * The admin routing editor may change only the seven writable fields; the three
 * identity fields (`typeKey`, `category`, `audiences`) are refused whenever they
 * are present at all, because accepting them would let an editor widen a type's
 * audience. A body that names anything else, or a writable field of the wrong
 * shape, is refused rather than silently ignored — a `200` that changed nothing
 * is worse than a refusal, because the operator believes it worked.
 *
 * Both functions are pure: no I/O, no clock, no database.
 */

/** The writable subset of a routing document; `reason` is the admin gate's own. */
export interface NotificationTypePatch {
  readonly channelGroups?: ChannelGroup[];
  readonly severity?: NotificationSeverity;
  readonly respectQuietHours?: boolean;
  readonly throttle?: NotificationThrottle;
  readonly dedupe?: NotificationDedupe;
  readonly enabled?: boolean;
}

/** The outcome of reading one untrusted PATCH body. */
export type NotificationTypePatchResult =
  | { readonly ok: true; readonly patch: NotificationTypePatch }
  | { readonly ok: false; readonly code: "forbidden_field"; readonly fields: string[] }
  | { readonly ok: false; readonly code: "validation_failed"; readonly fields: string[] };

/** The identity fields §9.4 makes immutable through the admin API. */
const IDENTITY_FIELDS: ReadonlySet<string> = new Set(["typeKey", "category", "audiences"]);

/** Every field the route may write; `reason` is the admin mutation's own (§9.1). */
const WRITABLE_FIELDS: ReadonlySet<string> = new Set([
  "channelGroups",
  "severity",
  "respectQuietHours",
  "throttle",
  "dedupe",
  "enabled",
  "reason",
]);

/** The replacement-array schema for a supplied `channelGroups`. */
const channelGroupsSchema = z.array(channelGroupSchema);

/**
 * Read an untrusted routing PATCH body into the writable subset or a refusal.
 *
 * `forbidden_field` outranks `validation_failed`, so a body carrying `audiences`
 * beside an unknown key still reports the identity field — the reason that
 * blocks the request.
 *
 * @param body - The parsed request body, before any narrowing.
 * @returns The writable subset (only supplied fields), or the refusal.
 */
export function notificationTypePatchUpdate(
  body: Readonly<Record<string, unknown>>
): NotificationTypePatchResult {
  const forbidden = [...IDENTITY_FIELDS].filter((field) => Object.hasOwn(body, field)).sort();
  if (forbidden.length > 0) {
    return { ok: false, code: "forbidden_field", fields: forbidden };
  }

  const fields: string[] = [];
  const patch: {
    channelGroups?: ChannelGroup[];
    severity?: NotificationSeverity;
    respectQuietHours?: boolean;
    throttle?: NotificationThrottle;
    dedupe?: NotificationDedupe;
    enabled?: boolean;
  } = {};

  for (const [field, value] of Object.entries(body)) {
    switch (field) {
      case "reason":
        break;
      case "channelGroups": {
        const parsed = channelGroupsSchema.safeParse(value);
        if (parsed.success) {
          patch.channelGroups = parsed.data;
        } else {
          fields.push(field);
        }
        break;
      }
      case "severity": {
        const parsed = notificationSeveritySchema.safeParse(value);
        if (parsed.success) {
          patch.severity = parsed.data;
        } else {
          fields.push(field);
        }
        break;
      }
      case "respectQuietHours":
        if (typeof value === "boolean") {
          patch.respectQuietHours = value;
        } else {
          fields.push(field);
        }
        break;
      case "enabled":
        if (typeof value === "boolean") {
          patch.enabled = value;
        } else {
          fields.push(field);
        }
        break;
      case "throttle": {
        const parsed = throttleSchema.safeParse(value);
        if (parsed.success) {
          patch.throttle = parsed.data;
        } else {
          fields.push(field);
        }
        break;
      }
      case "dedupe": {
        const parsed = dedupeSchema.safeParse(value);
        if (parsed.success) {
          patch.dedupe = parsed.data;
        } else {
          fields.push(field);
        }
        break;
      }
      default:
        if (!WRITABLE_FIELDS.has(field)) {
          fields.push(field);
        }
    }
  }

  if (fields.length > 0) {
    return { ok: false, code: "validation_failed", fields: fields.sort() };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, code: "validation_failed", fields: [] };
  }
  return { ok: true, patch };
}

/** The one type whose `mobile` group is pinned to `sms` (design §4.1). */
const OTP_MOBILE_TYPE_KEY = "auth.otp.mobile.requested";

/**
 * Report the routing invariants a merged candidate document breaks (§19.1).
 *
 * A group may be opted out of unless it is `in_app` or the type is
 * `transactional`; the OTP mobile type keeps exactly `["sms"]` as its candidates.
 * Field paths are reported in `channelGroups` order, at most once per path.
 *
 * @param candidate - The stored document with the patch applied.
 * @returns The offending `channelGroups[<i>].<field>` paths, or `[]`.
 */
export function notificationTypeInvariantViolations(
  candidate: Pick<NotificationType, "typeKey" | "transactional" | "channelGroups">
): readonly string[] {
  const paths: string[] = [];

  candidate.channelGroups.forEach((group, index) => {
    if (group.optOutAllowed && (group.group === "in_app" || candidate.transactional)) {
      paths.push(`channelGroups[${String(index)}].optOutAllowed`);
    }

    const pinnedToSms =
      candidate.typeKey === OTP_MOBILE_TYPE_KEY &&
      group.group === "mobile" &&
      !(group.candidates?.length === 1 && group.candidates[0] === "sms");
    if (pinnedToSms) {
      paths.push(`channelGroups[${String(index)}].candidates`);
    }
  });

  return paths;
}
