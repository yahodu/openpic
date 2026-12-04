import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { planSchema } from "@/server/plans/plans";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/plans` — the pricing console's catalogue read (OP-145 F1,
 * contract §9.3 + §0.15, schema §14.1; ADR-1009).
 *
 * A platform admin reads the **full stored plan documents** — including each
 * price's `externalRefs` and lifecycle, the one exception §0.15 makes for the
 * never-return table, and the reason this read exists at all (the operator must
 * be able to see and fix a vendor ref).
 *
 *   - **active** tiers by default, ascending `tierRank`; `?includeInactive=true`
 *     adds the retired (`active: false`) tiers, which are never deleted
 *     (§9.3 — a grandfathered subscription still points at one);
 *   - every document is served through {@link planSchema}, so the driver's
 *     `_id` and any stored extra key on an `externalRefs` entry never reach the
 *     wire: a ref is exactly `{provider, env, kind, id}`;
 *   - `entitlements` are the stored specs, with no `display` (that synthesis is
 *     the public §3.1 projection's concern).
 *
 * A read, so no `reason`, no `If-Match` and no audit row — but still the
 * `admin` label (§9.1: platform role plus a 2FA-verified session).
 */

/** The list envelope, one full stored plan document per entry. */
const adminPlanListSchema = z.object({ data: z.array(planSchema) });

export const GET = defineRoute({
  route: "/api/v1/admin/plans",
  response: adminPlanListSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const includeInactive = new URL(ctx.request.url).searchParams.get("includeInactive") === "true";

    const documents = await platformRepo(getDb())
      .collection(COLLECTIONS.plans)
      .find(includeInactive ? {} : { active: true })
      .sort({ tierRank: 1 })
      .toArray();

    return { body: { data: documents.map((document) => planSchema.parse(document)) } };
  },
});
