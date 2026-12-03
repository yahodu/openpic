import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as createGrant } from "@/app/api/v1/admin/tenants/[tenantId]/entitlement-grants/route";
import { DELETE as revokeGrant } from "@/app/api/v1/admin/tenants/[tenantId]/entitlement-grants/[grantId]/route";
import { GET as getEntitlements } from "@/app/api/v1/tenants/[tenantId]/entitlements/route";
import { COLLECTIONS } from "@/server/db/collections";
import type { Entitlement } from "@/server/plans/plans";

import {
  APP_ORIGIN,
  makeIdentity,
  startTestApp,
  type SignedInUser,
  type TestApp,
} from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I4 — a manual entitlement grant is an additive row that the tenant's own
 * entitlements view sees, and revoking it is a window, never a delete
 * (OP-145 §7, contract §9.3 + §3.5, schema §14.2; ADR-1008 §D5).
 *
 * The operator's story is *a customer needs more than their plan this weekend,
 * and after that they are back on the plan*. Two shipped modules already own the
 * halves: OP-103's `effectiveLimit` (`overrideLimit ?? plan.limit + Σ active
 * grants.delta`) and OP-104's advisory view. This card owes only the **admin
 * write surface** — and the one property §14.2 states outright: grants are
 * "additive rows, **never mutations of the plan**, so a refunded top-up is a
 * negative delta and the audit trail stays intact".
 *
 * So the case is pinned end to end through the shipped read: an admin `POST`
 * writes a row, the owner's `GET /tenants/{t}/entitlements` serves the raised
 * `effectiveLimit` **and** the grant that raised it, and the plan document is
 * untouched. The revoke half is `DELETE`, which must set `validUntil = now`
 * (the row survives) so the same read drops back to the plan's own limit.
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/tenants/[tenantId]/entitlement-grants/route` exports
 *   `POST` through `defineAdminMutation` (§9.1: `admin` label, `reason`,
 *   `auditLogs` row naming the tenant). Body `{ entitlementKey, delta,
 *   overrideLimit?, validFrom, validUntil?, source: { kind: "manual" | "promo",
 *   note }, reason }`; `201` with the created grant
 *   (`{ id, entitlementKey, delta, overrideLimit, validFrom, validUntil, source }`).
 * - `@/api/v1/admin/tenants/[tenantId]/entitlement-grants/[grantId]/route`
 *   exports `DELETE`, answering `200` with `{ id, validUntil }`; the stored row
 *   keeps its `_id` and gains `validUntil = now`. An unknown grant id is `404
 *   not_found`.
 * - The stored row is **tenant-scoped** (schema §14.2/§10.2): its `tenantId` is
 *   the **hex string** the tenant repositories stamp, not the `ObjectId` the
 *   `tenants` document keeps. Seeding or writing the wrong shape makes the
 *   tenant's own read see nothing.
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string };
}

/** One created grant, as the admin route answers it. */
interface GrantBody {
  readonly id: string;
  readonly entitlementKey: string;
  readonly delta: number;
  readonly overrideLimit: number | null;
  readonly validFrom: string;
  readonly validUntil: string | null;
  readonly source: { readonly kind: string; readonly note: string | null };
}

/** One row of the tenant's own §3.5 entitlements view. */
interface EntitlementRow {
  readonly key: string;
  readonly limit: number | null;
  readonly effectiveLimit: number | null;
  readonly grants?: ReadonlyArray<{
    readonly delta: number;
    readonly source: string;
    readonly validUntil: string | null;
  }>;
}

/** The §3.5 body. */
interface EntitlementsBody {
  readonly activePlanKey: string;
  readonly entitlements: EntitlementRow[];
}

/** The moment a seeded grant starts being active. */
const GRANT_STARTS_AT = new Date("2026-01-01T00:00:00.000Z");

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op145-grants" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.plans,
      COLLECTIONS.tenants,
      COLLECTIONS.tenantMembers,
      COLLECTIONS.subscriptions,
      COLLECTIONS.entitlementGrants,
      COLLECTIONS.usageCounters,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** One stored entitlement spec (schema §14.1). */
function entitlement(overrides: Partial<Entitlement> = {}): Entitlement {
  return {
    limit: 3,
    resetPeriod: "monthly",
    scope: "tenant",
    enforcement: "hard",
    ...overrides,
  };
}

/** Seed the `free` plan every workspace resolves without a paid subscription. */
async function seedFreePlan(): Promise<void> {
  await app.db.collection(COLLECTIONS.plans).insertOne({
    key: "free",
    name: "Free",
    description: "",
    marketingFeatures: [],
    tierRank: 0,
    selfServe: true,
    salesAssisted: false,
    active: true,
    version: 1,
    prices: [],
    entitlements: {
      "events.active": entitlement(),
      "storage.bytes": entitlement({ limit: 1073741824, resetPeriod: "lifetime" }),
    },
  });
}

/** Seed a workspace owned by `owner` with a live `free` subscription. */
async function seedWorkspace(owner: SignedInUser): Promise<ObjectId> {
  const tenantId = new ObjectId();
  await app.db.collection(COLLECTIONS.tenants).insertOne({
    _id: tenantId,
    slug: `op145-grants-${tenantId.toHexString()}`,
    name: "OP145 Grants Studio",
    ownerUserId: owner.userId,
    billingContactUserId: owner.userId,
    status: "active",
    counters: {
      eventCount: 0,
      activeEventCount: 0,
      imageCount: 0,
      storageBytes: 0,
      attendeeCount: 0,
    },
    settings: {
      defaultTimeZone: "Asia/Kolkata",
      brandLogoAssetId: null,
      defaultWatermarkAssetId: null,
    },
    dataRegion: "in",
    createdAt: GRANT_STARTS_AT,
    updatedAt: GRANT_STARTS_AT,
    schemaVersion: 1,
  });
  await app.db.collection(COLLECTIONS.tenantMembers).insertOne({
    tenantId,
    userId: owner.userId,
    role: "owner",
    status: "active",
    joinedAt: GRANT_STARTS_AT,
  });
  await app.db
    .collection(COLLECTIONS.userProfiles)
    .updateOne({ userId: owner.userId }, { $set: { primaryTenantId: tenantId } });
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({
    tenantId: tenantId.toHexString(),
    subscribedPlanKey: "free",
    subscribedPlanVersion: 1,
    activePlanKey: "free",
    status: "active",
    priceKey: "free-monthly-inr",
    billingCycle: "monthly",
    paymentMethodKind: "invoice",
    mandateStatus: null,
    currency: "INR",
    currentPeriodStart: GRANT_STARTS_AT,
    currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
    nextChargeAt: null,
    gracePeriodEndsAt: null,
    pendingDueMinor: 0,
    scheduledChange: null,
    previousSubscriptionId: null,
    statusHistory: [],
    externalRefs: [],
    createdAt: GRANT_STARTS_AT,
    updatedAt: GRANT_STARTS_AT,
  });
  return tenantId;
}

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** The `/events.active` row of a tenant's own entitlements view. */
async function servedActiveEvents(
  cookie: string,
  tenantId: string
): Promise<EntitlementRow | undefined> {
  const response = await getEntitlements(
    new Request(new URL(`/api/v1/tenants/${tenantId}/entitlements`, APP_ORIGIN), {
      method: "GET",
      headers: { cookie },
    })
  );
  expect(response.status).toBe(200);
  const payload = (await response.json()) as EntitlementsBody;
  return payload.entitlements.find((row) => row.key === "events.active");
}

/** A `POST /admin/tenants/{t}/entitlement-grants` request. */
function grantRequest(admin: AdminCaller | null, tenantId: string, body: unknown): Request {
  return adminRequest(`/api/v1/admin/tenants/${tenantId}/entitlement-grants`, {
    method: "POST",
    ...(admin === null ? {} : { cookie: admin.cookie }),
    body,
  });
}

/** A `DELETE /admin/tenants/{t}/entitlement-grants/{id}` request. */
function revokeRequest(admin: AdminCaller, tenantId: string, grantId: string): Request {
  return adminRequest(`/api/v1/admin/tenants/${tenantId}/entitlement-grants/${grantId}`, {
    method: "DELETE",
    cookie: admin.cookie,
    body: { reason: "the launch weekend is over" },
  });
}

/** The grant body one of the cases posts. */
function manualGrant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entitlementKey: "events.active",
    delta: 5,
    validFrom: GRANT_STARTS_AT.toISOString(),
    source: { kind: "manual", note: "launch weekend top-up" },
    reason: "support top-up for a launch weekend",
    ...overrides,
  };
}

describe("the admin label on the grant surface (§9.1)", () => {
  it("I4: refuses an unauthenticated grant with 401 authentication_required", async () => {
    const owner = await app.signIn(makeIdentity("op145-grants-guest-owner"));
    const tenantId = await seedWorkspace(owner);

    const response = await createGrant(grantRequest(null, tenantId.toHexString(), manualGrant()));

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
    expect(await app.db.collection(COLLECTIONS.entitlementGrants).countDocuments({})).toBe(0);
  });

  it("I4: refuses a signed-in non-admin with 403 forbidden", async () => {
    const owner = await app.signIn(makeIdentity("op145-grants-owner-only"));
    const tenantId = await seedWorkspace(owner);

    const response = await createGrant(
      adminRequest(`/api/v1/admin/tenants/${tenantId.toHexString()}/entitlement-grants`, {
        method: "POST",
        cookie: owner.cookie,
        body: manualGrant(),
      })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("forbidden");
  });
});

describe("I4: a manual grant is an additive row the tenant's own view reflects (§9.3/§3.5)", () => {
  it("I4: raises the served effective limit without mutating the plan", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-topup"));
    const tenantId = await seedWorkspace(owner);
    const tenantHex = tenantId.toHexString();
    const admin = await signInPlatformAdmin(app, "op145-grants-admin");

    const response = await createGrant(grantRequest(admin, tenantHex, manualGrant()));
    const payload = (await response.json()) as GrantBody;

    expect(response.status).toBe(201);
    expectContractResponse(response, payload);
    expect(payload.id).toMatch(/^[0-9a-f]{24}$/);
    expect(payload).toMatchObject({
      entitlementKey: "events.active",
      delta: 5,
      overrideLimit: null,
      validUntil: null,
      source: { kind: "manual", note: "launch weekend top-up" },
    });

    // An additive row, never a plan mutation (§14.2): the plan keeps its limit,
    // and the row is tenant-scoped by the hex string the repositories stamp.
    const plan = await app.db.collection(COLLECTIONS.plans).findOne({ key: "free" });
    expect(plan?.entitlements["events.active"]?.limit).toBe(3);

    const stored = await app.db.collection(COLLECTIONS.entitlementGrants).findOne({});
    expect(stored?.tenantId).toBe(tenantHex);
    expect(stored?.entitlementKey).toBe("events.active");
    expect(stored?.delta).toBe(5);
    expect(stored?.overrideLimit).toBeNull();
    expect(stored?.validUntil).toBeNull();
    expect(stored?.validFrom).toEqual(GRANT_STARTS_AT);
    expect(String(stored?.createdByUserId)).toBe(admin.userId.toHexString());

    // The owner's own advisory read — the shipped OP-104 view — serves the
    // raised limit and the grant that raised it.
    const row = await servedActiveEvents(owner.cookie, tenantHex);
    expect(row?.limit).toBe(3);
    expect(row?.effectiveLimit).toBe(8);
    expect(row?.grants).toEqual([{ delta: 5, source: "manual", validUntil: null }]);
  });

  it("I4: an `overrideLimit` grant replaces the plan limit instead of adding to it", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-override"));
    const tenantId = await seedWorkspace(owner);
    const tenantHex = tenantId.toHexString();
    const admin = await signInPlatformAdmin(app, "op145-grants-override-admin");

    const response = await createGrant(
      grantRequest(admin, tenantHex, manualGrant({ delta: 5, overrideLimit: 40 }))
    );
    expect(response.status).toBe(201);

    const row = await servedActiveEvents(owner.cookie, tenantHex);
    expect(row?.limit).toBe(3);
    expect(row?.effectiveLimit).toBe(40);
  });

  it("I4: a grant whose window starts later is stored but not yet counted", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-future"));
    const tenantId = await seedWorkspace(owner);
    const tenantHex = tenantId.toHexString();
    const admin = await signInPlatformAdmin(app, "op145-grants-future-admin");

    const response = await createGrant(
      grantRequest(admin, tenantHex, manualGrant({ validFrom: "2099-01-01T00:00:00.000Z" }))
    );
    expect(response.status).toBe(201);

    expect(await app.db.collection(COLLECTIONS.entitlementGrants).countDocuments({})).toBe(1);
    const row = await servedActiveEvents(owner.cookie, tenantHex);
    expect(row?.effectiveLimit).toBe(3);
    expect(row?.grants).toBeUndefined();
  });

  it("I4: revoking sets `validUntil` instead of deleting the row, and the effective limit drops", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-revoke"));
    const tenantId = await seedWorkspace(owner);
    const tenantHex = tenantId.toHexString();
    const admin = await signInPlatformAdmin(app, "op145-grants-revoke-admin");

    const created = await createGrant(grantRequest(admin, tenantHex, manualGrant()));
    const grant = (await created.json()) as GrantBody;
    expect(created.status).toBe(201);

    const revokeStartedAt = new Date();
    const response = await revokeGrant(revokeRequest(admin, tenantHex, grant.id));
    const revokeFinishedAt = new Date();
    const payload = (await response.json()) as { readonly id: string; readonly validUntil: string };

    expect(response.status).toBe(200);
    expectContractResponse(response, payload);
    expect(payload).toMatchObject({ id: grant.id });

    // `validUntil = now`, the revoke instant — not the grant's own window start
    // and not a fabricated far-future value.
    const revokedAt = new Date(payload.validUntil);
    expect(revokedAt.getTime()).toBeGreaterThanOrEqual(revokeStartedAt.getTime());
    expect(revokedAt.getTime()).toBeLessThanOrEqual(revokeFinishedAt.getTime());

    // Never a hard delete: the audit trail keeps the row, and its window is
    // closed at the revoke instant so the shared `isGrantActive` rule drops it.
    const stored = await app.db.collection(COLLECTIONS.entitlementGrants).findOne({});
    expect(stored).not.toBeNull();
    expect(stored?._id.toHexString()).toBe(grant.id);
    expect(stored?.validUntil).toEqual(new Date(payload.validUntil));

    const row = await servedActiveEvents(owner.cookie, tenantHex);
    expect(row?.limit).toBe(3);
    expect(row?.effectiveLimit).toBe(3);
    expect(row?.grants).toBeUndefined();
  });
});

describe("I4: the grant write refuses what it cannot record", () => {
  it("I4: refuses a grant without a reason with 422 reason_required and writes nothing", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-no-reason"));
    const tenantId = await seedWorkspace(owner);
    const admin = await signInPlatformAdmin(app, "op145-grants-no-reason-admin");

    const response = await createGrant(
      grantRequest(admin, tenantId.toHexString(), manualGrant({ reason: undefined }))
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("reason_required");
    expect(await app.db.collection(COLLECTIONS.entitlementGrants).countDocuments({})).toBe(0);
  });

  it("I4: answers 404 not_found when revoking a grant id the tenant does not carry", async () => {
    await seedFreePlan();
    const owner = await app.signIn(makeIdentity("op145-grants-unknown-id"));
    const tenantId = await seedWorkspace(owner);
    const admin = await signInPlatformAdmin(app, "op145-grants-unknown-admin");

    const response = await revokeGrant(
      revokeRequest(admin, tenantId.toHexString(), new ObjectId().toHexString())
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });
});
