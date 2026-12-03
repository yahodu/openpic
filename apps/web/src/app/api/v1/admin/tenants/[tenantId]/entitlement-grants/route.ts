import { ObjectId } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/admin/tenants/{tenantId}/entitlement-grants` — a manual top-up
 * as an additive row (OP-145 §7, contract §9.3, schema §14.2; ADR-1008 §D5).
 *
 * Schema §14.2: "grants are additive rows, never mutations of the plan, so a
 * refunded top-up is a negative delta and the audit trail stays intact". The
 * route inserts one `entitlementGrants` row and leaves the plan untouched; the
 * shipped OP-104 read (`GET /tenants/{t}/entitlements`) then serves the raised
 * `effectiveLimit` and the grant that raised it.
 *
 * The row is tenant-scoped by the **hex string** the tenant repositories stamp
 * (schema §10.2), not by the `ObjectId` the `tenants` document keeps — writing
 * the wrong shape makes the tenant's own read see nothing. The write and its
 * `admin.tenant.*` audit row share one transaction (§9.1).
 */

/** An ISO-8601 instant, stored as a `Date`. */
const isoTimestamp = z.iso.datetime().transform((value) => new Date(value));

/** The create body; `reason` stays optional so §9.1's gate answers `reason_required`. */
const createGrantBodySchema = z.object({
  entitlementKey: z.string().trim().min(1),
  delta: z.number().int(),
  overrideLimit: z.number().int().min(0).optional(),
  validFrom: isoTimestamp,
  validUntil: isoTimestamp.nullable().optional(),
  source: z.object({
    kind: z.enum(["manual", "promo"]),
    note: z.string().nullable().optional(),
  }),
  reason: z.string().optional(),
});

/** The created grant, as the wire carries it. */
const createdGrantSchema = z.object({
  id: z.string(),
  entitlementKey: z.string(),
  delta: z.number().int(),
  overrideLimit: z.number().int().nullable(),
  validFrom: z.iso.datetime(),
  validUntil: z.iso.datetime().nullable(),
  source: z.object({ kind: z.string(), note: z.string().nullable() }),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/tenants/:tenantId/entitlement-grants",
  section: "§9.3",
  action: "admin.entitlement_grant.created",
  reason: "required",
  body: createGrantBodySchema,
  response: createdGrantSchema,
  mutate: async ({ session, body, actor, request }) => {
    const db = getDb();
    const tenantId = pathObjectId(request, 1);
    const tenantHex = tenantId.toHexString();

    const tenant = await platformRepo(db)
      .collection(COLLECTIONS.tenants)
      .findOne({ _id: tenantId }, { session });
    if (tenant === null) {
      throw appError("not_found");
    }

    const now = systemClock.now();
    const grantId = new ObjectId();
    const overrideLimit = body.overrideLimit ?? null;
    const validUntil = body.validUntil ?? null;
    const source = { kind: body.source.kind, note: body.source.note ?? null };

    await platformRepo(db)
      .collection(COLLECTIONS.entitlementGrants)
      .insertOne(
        {
          _id: grantId,
          tenantId: tenantHex,
          entitlementKey: body.entitlementKey,
          delta: body.delta,
          overrideLimit,
          validFrom: body.validFrom,
          validUntil,
          source,
          createdByUserId: new ObjectId(actor),
          createdAt: now,
        },
        { session }
      );

    return {
      body: {
        id: grantId.toHexString(),
        entitlementKey: body.entitlementKey,
        delta: body.delta,
        overrideLimit,
        validFrom: body.validFrom.toISOString(),
        validUntil: validUntil === null ? null : validUntil.toISOString(),
        source,
      },
      status: 201,
      target: { kind: "tenant", id: tenantHex },
      before: {},
      after: {
        entitlementKey: body.entitlementKey,
        delta: body.delta,
        overrideLimit,
        validUntil: validUntil === null ? null : validUntil.toISOString(),
      },
    };
  },
});
