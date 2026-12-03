import type { Document } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { buildAdminSearchRegex } from "@/server/admin/search-query";
import {
  projectTenantRow,
  subscriptionsByTenant,
  tenantRowSchema,
} from "@/server/admin/tenant-dto";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/tenants` — the cross-tenant search list (OP-144 §1,
 * contract §9.1 + §9.2, ADR-1007 §D3).
 *
 * A platform admin searches every workspace by name or slug, filtered by the
 * workspace's own `status` and by the active plan key, with the counters and the
 * subscription facts beside the status. `q` is escaped before it becomes a
 * regex (§D1), and the read crosses tenants through `platformRepo`, the
 * deliberately unscoped door — the tenant-scoped repository is untouched.
 *
 * `tenants.status` and `subscriptions.status` are reported separately: the two
 * are different controls (§9.2).
 */

/** The list envelope. */
const tenantsPageSchema = z.object({
  data: z.array(tenantRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

export const GET = defineRoute({
  route: "/api/v1/admin/tenants",
  response: tenantsPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    if (cursor !== null && !/^[0-9a-f]{24}$/i.test(cursor.i)) {
      throw appError("invalid_cursor");
    }

    const and: Document[] = [];

    const search = buildAdminSearchRegex(params.get("q") ?? "");
    if (search !== null) {
      and.push({ $or: [{ name: search }, { slug: search }] });
    }

    const status = params.get("status");
    if (status !== null && status !== "") {
      and.push({ status });
    }

    const planKey = params.get("planKey");
    if (planKey !== null && planKey !== "") {
      // `subscriptions.tenantId` is the hex string every tenant-scoped row carries.
      const subscribed = (await platformRepo(db)
        .collection(COLLECTIONS.subscriptions)
        .find({ activePlanKey: planKey }, { projection: { tenantId: 1 } })
        .toArray()) as readonly { readonly tenantId?: unknown }[];
      and.push({
        _id: {
          $in: subscribed.flatMap((row) =>
            typeof row.tenantId === "string" && /^[0-9a-f]{24}$/i.test(row.tenantId)
              ? [new ObjectId(row.tenantId)]
              : []
          ),
        },
      });
    }

    if (cursor !== null) {
      and.push({ _id: { $gt: new ObjectId(cursor.i) } });
    }

    const rows = (await platformRepo(db)
      .collection(COLLECTIONS.tenants)
      .find(and.length === 0 ? {} : { $and: and })
      .sort({ _id: 1 })
      .limit(limit + 1)
      .toArray()) as readonly Record<string, unknown>[];

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String(row._id),
      i: String(row._id),
    }));
    const subscriptions = await subscriptionsByTenant(
      db,
      page.items.map((row) => String(row._id))
    );

    return {
      body: {
        data: page.items.map((row) =>
          projectTenantRow(row, subscriptions.get(String(row._id)) ?? null)
        ),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
