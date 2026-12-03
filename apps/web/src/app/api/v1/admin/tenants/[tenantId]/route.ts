import type { Document } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage, defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import {
  assertTenantStatusTransition,
  isTenantStatus,
  TENANT_STATUSES,
} from "@/server/admin/tenant-status";
import { projectTenantRow, subscriptionOf, tenantRowSchema } from "@/server/admin/tenant-dto";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET`/`PATCH /api/v1/admin/tenants/{tenantId}` — one workspace, for support
 * (OP-144 §2/§3, contract §9.1 + §9.2, ADR-1007 §D4).
 *
 * The detail answers the subscription, the grants, the recent charges and the
 * recent `admin.tenant.*` audit rows in parallel. The PATCH takes
 * `{status?, name?, billingContactUserId?, reason}` and answers the tenant row:
 * a status change is the **abuse control** and touches no `subscriptions` field,
 * which is what keeps suspension and a billing downgrade apart (§9.2). `closed`
 * is terminal (§D2), and §9.1's `reason` gate plus the audit row are the
 * wrapper's.
 */

/** One manual entitlement grant (schema §14.2), without its `_id`. */
const grantSchema = z.object({
  id: z.string(),
  entitlementKey: z.string(),
  delta: z.number(),
  overrideLimit: z.number().nullable(),
  validFrom: z.iso.datetime().nullable(),
  validUntil: z.iso.datetime().nullable(),
  source: z.record(z.string(), z.unknown()),
});

/** One billing-ledger row (schema §14.4), without its `_id`. */
const transactionSchema = z.object({
  id: z.string(),
  kind: z.string(),
  amountMinor: z.number(),
  currency: z.string(),
  status: z.string(),
  createdAt: z.iso.datetime().nullable(),
});

/** One recent audit row of the workspace's own namespace (§9.2). */
const auditEntrySchema = z.object({
  action: z.string(),
  at: z.iso.datetime().nullable(),
});

/** The single-tenant envelope. */
const tenantDetailSchema = z.object({
  tenant: tenantRowSchema,
  subscription: z.object({ status: z.string(), activePlanKey: z.string() }).nullable(),
  grants: z.array(grantSchema),
  transactions: z.array(transactionSchema),
  audit: z.array(auditEntrySchema),
});

/** The PATCH body. `reason` stays optional so §9.1's gate answers `reason_required`. */
const patchTenantBodySchema = z.object({
  status: z.enum(TENANT_STATUSES).optional(),
  name: z.string().trim().min(1).optional(),
  billingContactUserId: z
    .string()
    .regex(/^[0-9a-f]{24}$/i)
    .nullable()
    .optional(),
  reason: z.string().optional(),
});

/** The PATCH answer. */
const patchTenantResponseSchema = z.object({ tenant: tenantRowSchema });

/** Read a stored value as an ISO string, or `null`. */
function iso(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === "string" ? value : null;
}

export const GET = defineRoute({
  route: "/api/v1/admin/tenants/:tenantId",
  response: tenantDetailSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const tenantId = pathObjectId(ctx.request);
    const tenantIdHex = tenantId.toHexString();
    const repo = platformRepo(db);

    const tenant = (await repo
      .collection(COLLECTIONS.tenants)
      .findOne({ _id: tenantId })) as Record<string, unknown> | null;
    if (tenant === null) {
      throw appError("not_found");
    }

    const [subscription, grants, transactions, audit] = await Promise.all([
      subscriptionOf(db, tenantIdHex),
      repo
        .collection(COLLECTIONS.entitlementGrants)
        .find({ tenantId: tenantIdHex })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
      repo
        .collection(COLLECTIONS.billingTransactions)
        .find({ tenantId: tenantIdHex })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
      repo
        .collection(COLLECTIONS.auditLogs)
        .find({ "target.kind": "tenant", "target.id": tenantIdHex, action: /^admin\.tenant\./ })
        .sort({ at: -1 })
        .limit(20)
        .toArray(),
    ]);

    return {
      body: {
        tenant: projectTenantRow(tenant, subscription),
        subscription,
        grants: (grants as readonly Record<string, unknown>[]).map((grant) => ({
          id: String(grant._id),
          entitlementKey: typeof grant.entitlementKey === "string" ? grant.entitlementKey : "",
          delta: typeof grant.delta === "number" ? grant.delta : 0,
          overrideLimit: typeof grant.overrideLimit === "number" ? grant.overrideLimit : null,
          validFrom: iso(grant.validFrom),
          validUntil: iso(grant.validUntil),
          source:
            typeof grant.source === "object" && grant.source !== null
              ? (grant.source as Record<string, unknown>)
              : {},
        })),
        transactions: (transactions as readonly Record<string, unknown>[]).map((row) => ({
          id: String(row._id),
          kind: typeof row.kind === "string" ? row.kind : "",
          amountMinor: typeof row.amountMinor === "number" ? row.amountMinor : 0,
          currency: typeof row.currency === "string" ? row.currency : "",
          status: typeof row.status === "string" ? row.status : "",
          createdAt: iso(row.createdAt),
        })),
        audit: (audit as readonly Record<string, unknown>[]).map((row) => ({
          action: typeof row.action === "string" ? row.action : "",
          at: iso(row.at),
        })),
      },
    };
  },
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/tenants/:tenantId",
  section: "§9.2",
  action: "admin.tenant.updated",
  reason: "required",
  body: patchTenantBodySchema,
  response: patchTenantResponseSchema,
  mutate: async ({ session, body, request }) => {
    const db = getDb();
    const tenantId = pathObjectId(request);
    const tenantIdHex = tenantId.toHexString();
    const repo = platformRepo(db);

    const tenant = (await repo
      .collection(COLLECTIONS.tenants)
      .findOne({ _id: tenantId }, { session })) as Record<string, unknown> | null;
    if (tenant === null) {
      throw appError("not_found");
    }

    const current = isTenantStatus(tenant.status) ? tenant.status : "active";
    if (body.status !== undefined) {
      assertTenantStatusTransition(current, body.status);
    }

    const set: Document = { updatedAt: systemClock.now() };
    if (body.status !== undefined) {
      set.status = body.status;
    }
    if (body.name !== undefined) {
      set.name = body.name;
    }
    if (body.billingContactUserId !== undefined) {
      set.billingContactUserId =
        body.billingContactUserId === null ? null : new ObjectId(body.billingContactUserId);
    }

    await repo
      .collection(COLLECTIONS.tenants)
      .updateOne({ _id: tenantId }, { $set: set }, { session });

    const subscription = await subscriptionOf(db, tenantIdHex);
    const statusChanged = body.status !== undefined && body.status !== current;

    return {
      body: { tenant: projectTenantRow({ ...tenant, ...set }, subscription) },
      action: statusChanged ? "admin.tenant.status_changed" : "admin.tenant.updated",
      target: { kind: "tenant", id: tenantIdHex },
      before: { status: current, name: tenant.name },
      after: { status: set.status ?? current, name: set.name ?? tenant.name },
    };
  },
});
