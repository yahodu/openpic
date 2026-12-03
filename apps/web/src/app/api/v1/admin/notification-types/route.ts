import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { notificationTypeSchema } from "@/server/notifications/notification-types";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/notification-types` — the admin routing catalogue (OP-146
 * §1, contract §9.4; ADR-1010).
 *
 * The public `/api/v1/notification-types` hides disabled rows; the admin editor
 * must show and re-enable them, so this read serves every stored row. Rows are
 * projected through the schema, which drops `_id` (§0.15).
 */

/** The catalogue envelope. */
const catalogueSchema = z.object({ data: z.array(notificationTypeSchema) });

export const GET = defineRoute({
  route: "/api/v1/admin/notification-types",
  response: catalogueSchema,
  auth: adminAuthStage(),
  handler: async () => {
    const rows = await platformRepo(getDb())
      .collection(COLLECTIONS.notificationTypes)
      .find({})
      .toArray();

    const data = rows.flatMap((row) => {
      const parsed = notificationTypeSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });

    return { body: { data } };
  },
});
