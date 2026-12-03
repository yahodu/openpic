import type { Document, ObjectId } from "mongodb";
import { ObjectId as ObjectIdValue } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { buildAdminSearchRegex } from "@/server/admin/search-query";
import { adminUserRowSchema, profilesByUserId, projectUserRow } from "@/server/admin/user-dto";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/users` — the account search list (OP-144 §4, contract
 * §9.1 + §9.2 + §0.13, ADR-1007 §D5).
 *
 * A platform admin searches every account by display name or stored address,
 * filtered by platform role and account status. The **list masks** the contact
 * (§0.13) and matches `q` against the stored values server-side, so an address
 * search never matches only its own mask; the unmasked contact exists only
 * behind the audited detail read (`[userId]/route.ts`).
 */

/** The Better Auth `user` collection (schema §13.1). */
const USER_COLLECTION = "user";

/** The list envelope. */
const usersPageSchema = z.object({
  data: z.array(adminUserRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

/**
 * The accounts whose profile matches a `userProfiles` filter.
 *
 * @param db - The database handle.
 * @param filter - The profile fields to match.
 * @returns The matching account ids.
 */
async function profileUserIds(db: ReturnType<typeof getDb>, filter: Document): Promise<ObjectId[]> {
  const rows = (await platformRepo(db)
    .collection(COLLECTIONS.userProfiles)
    .find(filter, { projection: { userId: 1 } })
    .toArray()) as readonly { readonly userId?: unknown }[];
  return rows.flatMap((row) => (row.userId instanceof ObjectIdValue ? [row.userId] : []));
}

export const GET = defineRoute({
  route: "/api/v1/admin/users",
  response: usersPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    if (cursor !== null && !/^[0-9a-f]{24}$/i.test(cursor.i)) {
      throw appError("invalid_cursor");
    }

    const and: Document[] = [];

    // The role and status of an account live on its profile; the address lives
    // on the Better Auth user row, so each half is resolved by its own query.
    const profileFilter: Document = {};
    const platformRole = params.get("platformRole");
    if (platformRole !== null && platformRole !== "") {
      profileFilter.platformRole = platformRole;
    }
    const status = params.get("status");
    if (status !== null && status !== "") {
      profileFilter.status = status;
    }
    if (Object.keys(profileFilter).length > 0) {
      and.push({ _id: { $in: await profileUserIds(db, profileFilter) } });
    }

    const search = buildAdminSearchRegex(params.get("q") ?? "");
    if (search !== null) {
      const named = await profileUserIds(db, { ...profileFilter, displayName: search });
      and.push({ $or: [{ email: search }, { _id: { $in: named } }] });
    }

    if (cursor !== null) {
      and.push({ _id: { $gt: new ObjectIdValue(cursor.i) } });
    }

    const rows = (await platformRepo(db)
      .collection(USER_COLLECTION)
      .find(and.length === 0 ? {} : { $and: and })
      .sort({ _id: 1 })
      .limit(limit + 1)
      .toArray()) as readonly { readonly _id?: unknown }[];

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String(row._id),
      i: String(row._id),
    }));
    const profiles = await profilesByUserId(
      db,
      page.items.flatMap((row) => (row._id instanceof ObjectIdValue ? [row._id] : []))
    );

    return {
      body: {
        data: page.items.map((row) =>
          projectUserRow(row, profiles.get(String(row._id)) ?? null, true)
        ),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
