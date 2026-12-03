import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import {
  notificationTypeInvariantViolations,
  notificationTypePatchUpdate,
} from "@/server/admin/notification-type-patch";
import { pathSegment } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { ifMatchSatisfied, strongETag } from "@/server/http/etag";
import { appError } from "@/server/http/errors";
import { notificationTypeSchema } from "@/server/notifications/notification-types";
import { platformRepo } from "@/server/repos";

/**
 * `PATCH /api/v1/admin/notification-types/{typeKey}` — the routing editor
 * (OP-146 §2, contract §9.4, schema §19.1; ADR-1010 §D1/§D2/§D4).
 *
 * Only the seven writable fields may change; identity fields are refused, the
 * invariants are re-checked on the merged document, and the write is versioned
 * with `If-Match` on the type's `version` as a strong ETag. The conditional
 * `findOneAndUpdate` on `version` is what admits exactly one of two racing
 * writers — a read-then-write would answer `200` twice.
 */

/** The PATCH body: every key stays loosely typed so the validator can refuse it by name. */
const patchTypeBodySchema = z.looseObject({});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/notification-types/:typeKey",
  section: "§9.4",
  action: "admin.notification_type.modified",
  reason: "required",
  body: patchTypeBodySchema,
  response: notificationTypeSchema,
  mutate: async ({ session, body, actor, request }) => {
    const db = getDb();
    const typeKey = pathSegment(request);
    const types = platformRepo(db).collection(COLLECTIONS.notificationTypes);

    const row = await types.findOne({ typeKey }, { session });
    if (row === null) {
      throw appError("not_found");
    }
    const type = notificationTypeSchema.parse(row);

    const currentETag = strongETag(type.version);
    if (request.headers.get("if-match") === null) {
      throw appError("precondition_required", { details: { header: "If-Match" } });
    }
    if (!ifMatchSatisfied(request, currentETag)) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    const update = notificationTypePatchUpdate(body);
    if (!update.ok) {
      throw appError(update.code, { details: { fields: update.fields } });
    }

    const merged = { ...type, ...update.patch };
    const violations = notificationTypeInvariantViolations(merged);
    if (violations.length > 0) {
      throw appError("validation_failed", { details: { fields: [...violations] } });
    }

    const version = type.version + 1;
    const stored = await types.findOneAndUpdate(
      { typeKey, version: type.version },
      { $set: { ...update.patch, version, updatedByUserId: actor } },
      { returnDocument: "after", session }
    );
    if (stored === null) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    return {
      body: notificationTypeSchema.parse(stored),
      target: { kind: "notification_type", id: typeKey },
      before: { version: type.version, enabled: type.enabled },
      after: { version, enabled: merged.enabled },
    };
  },
});
