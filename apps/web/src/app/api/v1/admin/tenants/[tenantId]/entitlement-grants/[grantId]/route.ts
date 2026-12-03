import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `DELETE /api/v1/admin/tenants/{tenantId}/entitlement-grants/{grantId}` — close
 * a grant's window, never delete the row (OP-145 §7, contract §9.3, schema
 * §14.2; ADR-1008 §D5).
 *
 * The grant's audit trail is the reason it exists, so a revoke sets
 * `validUntil = now`: the document survives with its `_id`, and the shipped
 * `isGrantActive` (`validFrom <= now < validUntil`) drops it, so the tenant's
 * §3.5 read falls back from `plan.limit + Σ delta` to `plan.limit`.
 */

/** The revoke body: §9.1 still asks the operator for a reason. */
const revokeGrantBodySchema = z.object({ reason: z.string().optional() });

/** The revoke answer. */
const revokedGrantSchema = z.object({ id: z.string(), validUntil: z.iso.datetime() });

export const DELETE = defineAdminMutation({
  route: "/api/v1/admin/tenants/:tenantId/entitlement-grants/:grantId",
  section: "§9.3",
  action: "admin.entitlement_grant.revoked",
  reason: "required",
  body: revokeGrantBodySchema,
  response: revokedGrantSchema,
  mutate: async ({ session, request }) => {
    const db = getDb();
    const grantId = pathObjectId(request);
    const tenantHex = pathObjectId(request, 2).toHexString();

    const now = systemClock.now();
    const result = await platformRepo(db)
      .collection(COLLECTIONS.entitlementGrants)
      .updateOne({ _id: grantId, tenantId: tenantHex }, { $set: { validUntil: now } }, { session });
    if (result.matchedCount === 0) {
      throw appError("not_found");
    }

    const id = grantId.toHexString();
    return {
      body: { id, validUntil: now.toISOString() },
      target: { kind: "tenant", id: tenantHex },
      before: { grantId: id, validUntil: null },
      after: { grantId: id, validUntil: now.toISOString() },
    };
  },
});
