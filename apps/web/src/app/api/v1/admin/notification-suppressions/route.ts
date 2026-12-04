import { ObjectId } from "mongodb";
import { z } from "zod";

import { contactHashPrefix } from "@/server/admin/dispatch-forensics";
import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/notification-suppressions` — the do-not-send list
 * (OP-147 §3, contract §9.5, schema §19.6).
 *
 * Newest-first on `createdAt`, filtered by `channel`/`reason`. A row publishes
 * six characters of the digest after the stored `sha256:` scheme and never the
 * digest, the source or the address.
 */

/** The list row. */
const suppressionRowSchema = z.object({
  id: z.string(),
  channel: z.string(),
  reason: z.string(),
  scope: z.string(),
  contactHashPrefix: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
});

/** The list envelope. */
const suppressionPageSchema = z.object({
  data: z.array(suppressionRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

export const GET = defineRoute({
  route: "/api/v1/admin/notification-suppressions",
  response: suppressionPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);

    const filter: Record<string, unknown> = {};
    const channel = params.get("channel");
    if (channel !== null && channel !== "") {
      filter.channel = channel;
    }
    const reason = params.get("reason");
    if (reason !== null && reason !== "") {
      filter.reason = reason;
    }

    const conditions: Record<string, unknown>[] = [filter];
    if (cursor !== null) {
      if (!/^[0-9a-f]{24}$/i.test(cursor.i)) {
        throw appError("invalid_cursor");
      }
      const keyedAt = new Date(Number(cursor.c));
      if (Number.isNaN(keyedAt.getTime())) {
        throw appError("invalid_cursor");
      }
      conditions.push({
        $or: [
          { createdAt: { $lt: keyedAt } },
          { createdAt: keyedAt, _id: { $lt: new ObjectId(cursor.i) } },
        ],
      });
    }

    const rows = await platformRepo(getDb())
      .collection(COLLECTIONS.notificationSuppressions)
      .find(conditions.length === 1 ? filter : { $and: conditions }, {
        projection: { contactHash: 1, channel: 1, reason: 1, scope: 1, createdAt: 1, expiresAt: 1 },
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String((row.createdAt as Date).getTime()),
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map((row) => ({
          id: String(row._id),
          channel: String(row.channel ?? ""),
          reason: String(row.reason ?? ""),
          scope: String(row.scope ?? ""),
          contactHashPrefix: contactHashPrefix(
            typeof row.contactHash === "string" ? row.contactHash : null
          ),
          createdAt: (row.createdAt as Date).toISOString(),
          expiresAt: row.expiresAt instanceof Date ? row.expiresAt.toISOString() : null,
        })),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
