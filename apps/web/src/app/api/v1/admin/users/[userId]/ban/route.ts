import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { assertLastAdminTransition } from "@/server/admin/last-admin";
import { pathObjectId } from "@/server/admin/path-param";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/admin/users/{userId}/ban` — the abuse control (OP-144 §5,
 * contract §9.1 + §9.2, ADR-1007 §D7).
 *
 * The ban writes `banned / banReason / banExpires` on the Better Auth user row
 * and keeps the account's sessions, so the account's **next** request is
 * `423 account_banned` on the session it already holds — a deleted session would
 * answer `401` and be indistinguishable from a signed-out browser. It is
 * deliberately not delegated to Better Auth's `banUser`, which deletes sessions
 * and refuses a self-target. The last-active-admin guard and the write are
 * serialised (§D9).
 */

/** The Better Auth `user` collection (schema §13.1). */
const USER_COLLECTION = "user";

/** The ban body. `reason` stays optional so §9.1's gate answers `reason_required`. */
const banBodySchema = z.object({
  reason: z.string().optional(),
  expiresAt: z.iso.datetime().optional(),
});

/** The ban answer. */
const banResponseSchema = z.object({
  id: z.string(),
  banned: z.boolean(),
  banExpires: z.iso.datetime().nullable(),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/users/:userId/ban",
  section: "§9.2",
  action: "admin.user.banned",
  reason: "required",
  body: banBodySchema,
  response: banResponseSchema,
  serialise: true,
  mutate: async ({ session, body, reason, request }) => {
    const db = getDb();
    const userId = pathObjectId(request, 1);
    const repo = platformRepo(db);

    const user = (await repo.collection(USER_COLLECTION).findOne({ _id: userId }, { session })) as {
      readonly banned?: unknown;
    } | null;
    if (user === null) {
      throw appError("not_found");
    }
    if (reason === null) {
      // The declaration requires a reason; the gate above already refused `null`.
      throw appError("reason_required");
    }

    await assertLastAdminTransition(db, { targetUserId: userId, change: "ban" });

    const banExpires = body.expiresAt === undefined ? null : new Date(body.expiresAt);
    await repo.collection(USER_COLLECTION).updateOne(
      { _id: userId },
      {
        $set: {
          banned: true,
          banReason: reason,
          banExpires,
          updatedAt: systemClock.now(),
        },
      },
      { session }
    );

    return {
      body: {
        id: userId.toHexString(),
        banned: true,
        banExpires: banExpires?.toISOString() ?? null,
      },
      target: { kind: "user", id: userId.toHexString() },
      before: { banned: user.banned === true },
      after: { banned: true },
    };
  },
});
