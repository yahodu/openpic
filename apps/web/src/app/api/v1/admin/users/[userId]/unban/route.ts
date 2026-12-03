import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/admin/users/{userId}/unban` — lift the abuse control (OP-144 §5,
 * contract §9.1 + §9.2, ADR-1007 §D7).
 *
 * Clearing the ban restores the session the account already holds, and the
 * `admin.user.unbanned` row records why. It is audited but not reason-gated: an
 * unban cannot lock anyone out.
 */

/** The Better Auth `user` collection (schema §13.1). */
const USER_COLLECTION = "user";

/** The unban body; the reason is optional. */
const unbanBodySchema = z.object({ reason: z.string().optional() });

/** The unban answer. */
const unbanResponseSchema = z.object({
  id: z.string(),
  banned: z.boolean(),
  banExpires: z.iso.datetime().nullable(),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/users/:userId/unban",
  section: "§9.2",
  action: "admin.user.unbanned",
  reason: "optional",
  body: unbanBodySchema,
  response: unbanResponseSchema,
  mutate: async ({ session, request }) => {
    const repo = platformRepo(getDb());
    const userId = pathObjectId(request, 1);

    const user = (await repo.collection(USER_COLLECTION).findOne({ _id: userId }, { session })) as {
      readonly banned?: unknown;
    } | null;
    if (user === null) {
      throw appError("not_found");
    }

    await repo.collection(USER_COLLECTION).updateOne(
      { _id: userId },
      {
        $set: {
          banned: false,
          banReason: null,
          banExpires: null,
          updatedAt: systemClock.now(),
        },
      },
      { session }
    );

    return {
      body: { id: userId.toHexString(), banned: false, banExpires: null },
      target: { kind: "user", id: userId.toHexString() },
      before: { banned: user.banned === true },
      after: { banned: false },
    };
  },
});
