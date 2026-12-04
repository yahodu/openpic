import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `DELETE /api/v1/admin/notification-suppressions/{id}` — remove a suppression
 * (OP-147 §4, contract §9.5, schema §19.6; ADR-1011 §D7/§D8).
 *
 * The row is really removed: the resolver already ignores an expired row, but
 * the `hard_bounce` warning tells the operator that future mail is now
 * permitted, which is only true of a row that is gone. §9.1's reason is
 * required and the removal writes one audit row carrying the removed row's own
 * facts (never the digest).
 */

/** The §9.5 sentence a removed `hard_bounce` row is flagged with. */
const HARD_BOUNCE_WARNING = "Re-sending to a hard-bounced address damages sender reputation.";

/** The delete body: §9.1's reason. */
const deleteBodySchema = z.object({ reason: z.string().optional() });

/** The delete answer. */
const deleteResponseSchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
  warning: z.string().optional(),
});

export const DELETE = defineAdminMutation({
  route: "/api/v1/admin/notification-suppressions/:id",
  section: "§9.5",
  action: "admin.notification_suppression.deleted",
  reason: "required",
  body: deleteBodySchema,
  response: deleteResponseSchema,
  mutate: async ({ session, request }) => {
    const db = getDb();
    const id = pathObjectId(request);

    const raw: unknown = await platformRepo(db)
      .collection(COLLECTIONS.notificationSuppressions)
      .findOne({ _id: id }, { session });
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
    if (row === null) {
      throw appError("not_found");
    }

    await platformRepo(db)
      .collection(COLLECTIONS.notificationSuppressions)
      .deleteOne({ _id: id }, { session });

    const reason = typeof row.reason === "string" ? row.reason : "";
    const hex = id.toHexString();

    return {
      body: {
        id: hex,
        deleted: true,
        ...(reason === "hard_bounce" ? { warning: HARD_BOUNCE_WARNING } : {}),
      },
      target: { kind: "notification_suppression", id: hex },
      before: {
        channel: row.channel,
        reason: row.reason,
        scope: row.scope,
      },
      after: {},
    };
  },
});
