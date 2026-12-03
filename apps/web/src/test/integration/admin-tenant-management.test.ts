import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as listTenants } from "@/app/api/v1/admin/tenants/route";
import {
  GET as getTenant,
  PATCH as adminPatchTenant,
} from "@/app/api/v1/admin/tenants/[tenantId]/route";
import { PATCH as ownerPatchTenant } from "@/app/api/v1/tenants/[tenantId]/route";
import { COLLECTIONS } from "@/server/db/collections";

import { APP_ORIGIN, makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I1 + the tenant-management surface (OP-144 §1–§3, contract §9.2, ADR-1007 §D3/§D4).
 *
 * §9.2 makes tenant suspension an **abuse control** that is deliberately kept
 * apart from billing: `tenants.status` and `subscriptions.status` are two
 * different controls, and conflating them is how a non-paying customer gets
 * treated as an abuser. So the card's I1 is pinned as one causal chain:
 *
 *   an admin PATCH with a reason writes `tenants.status: "suspended"`, leaves
 *   every `subscriptions` field untouched, writes exactly one
 *   `admin.tenant.status_changed` audit row — and the tenant's own next write
 *   is then refused `423 tenant_suspended` by the shipped tenancy route, with
 *   nothing persisted.
 *
 * The rest of the surface the GREEN card names is pinned around it: the
 * cross-tenant list (counters, `activePlanKey`, `subscriptionStatus`, the
 * escaped `q`, `status`/`planKey` filters and the cursor), the single-tenant
 * detail (subscription, grants, recent transactions, recent audit rows) and the
 * status-transition validator reached through the route (`closed` is terminal).
 *
 * Route modules the tests import (all under `apps/web/src/app/api/v1/admin/`):
 * `tenants/route.ts` (`GET`), `tenants/[tenantId]/route.ts` (`GET`, `PATCH`).
 * Programmatic ids are read off `ctx.request.url`, as every dynamic handler here
 * is invoked directly.
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly requiredRole?: string; readonly setupUrl?: string };
  };
}

/** One tenant row, as the list projects it. */
interface TenantRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly activePlanKey: string | null;
  readonly subscriptionStatus: string | null;
  readonly counters: Record<string, number>;
}

/** The list envelope. */
interface TenantListBody {
  readonly data: TenantRow[];
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}

/** The single-tenant envelope. */
interface TenantDetailBody {
  readonly tenant: TenantRow;
  readonly subscription: { readonly status: string; readonly activePlanKey: string } | null;
  readonly grants: readonly Record<string, unknown>[];
  readonly transactions: readonly Record<string, unknown>[];
  readonly audit: ReadonlyArray<{ readonly action: string; readonly at?: string }>;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op144-tenants" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.tenants,
      COLLECTIONS.tenantMembers,
      COLLECTIONS.subscriptions,
      COLLECTIONS.entitlementGrants,
      COLLECTIONS.billingTransactions,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** Seed one workspace (schema §13.3). */
async function seedTenant(seed: {
  readonly name: string;
  readonly slug: string;
  readonly status?: "active" | "suspended" | "closed";
  readonly ownerUserId?: ObjectId;
}): Promise<ObjectId> {
  const _id = new ObjectId();
  await app.db.collection(COLLECTIONS.tenants).insertOne({
    _id,
    slug: seed.slug,
    name: seed.name,
    ownerUserId: seed.ownerUserId ?? new ObjectId(),
    billingContactUserId: null,
    status: seed.status ?? "active",
    counters: {
      eventCount: 3,
      activeEventCount: 2,
      imageCount: 120,
      storageBytes: 4096,
      attendeeCount: 40,
    },
    settings: {
      defaultTimeZone: "Asia/Kolkata",
      brandLogoAssetId: null,
      defaultWatermarkAssetId: null,
    },
    dataRegion: "in",
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
    schemaVersion: 1,
  });
  return _id;
}

/** Seed an active workspace membership, so the tenant stage admits the caller. */
async function seedMembership(
  tenantId: ObjectId,
  userId: ObjectId,
  role: "owner" | "admin" | "member"
): Promise<void> {
  await app.db.collection(COLLECTIONS.tenantMembers).insertOne({
    tenantId,
    userId,
    role,
    status: "active",
    joinedAt: new Date("2026-10-01T00:00:00.000Z"),
  });
}

/**
 * Seed one subscription (schema §14.4).
 *
 * `subscriptions.tenantId` is the **hex string** every tenant-scoped row
 * carries, not the ObjectId the `tenants` document keeps — seeding the wrong
 * shape makes the route read nothing and the case fail for the wrong reason.
 */
async function seedSubscription(
  tenantId: ObjectId,
  options: { readonly status: string; readonly planKey: string }
): Promise<void> {
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({
    tenantId: tenantId.toHexString(),
    subscribedPlanKey: options.planKey,
    subscribedPlanVersion: 1,
    activePlanKey: options.planKey,
    status: options.status,
    priceKey: `${options.planKey}-monthly-inr`,
    billingCycle: "monthly",
    paymentMethodKind: "mandate_upi",
    mandateStatus: "active",
    currentPeriodStart: new Date("2026-10-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2026-11-01T00:00:00.000Z"),
    nextChargeAt: new Date("2026-11-01T00:00:00.000Z"),
    gracePeriodEndsAt: null,
    pendingDueMinor: 0,
    currency: "INR",
    dunning: { attemptCount: 0, lastAttemptAt: null, remindersSent: [], nextReminderAt: null },
    cancelAt: null,
    cancelledAt: null,
    cancelReason: null,
    scheduledChange: null,
    previousSubscriptionId: null,
    statusHistory: [],
    externalRefs: [
      { provider: "cashfree", env: "sandbox", kind: "subscription", id: "cf_sub_op144" },
    ],
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  });
}

/** Seed one manual entitlement grant (schema §14.2). */
async function seedGrant(tenantId: ObjectId): Promise<void> {
  await app.db.collection(COLLECTIONS.entitlementGrants).insertOne({
    tenantId: tenantId.toHexString(),
    entitlementKey: "events.active",
    delta: 5,
    overrideLimit: null,
    validFrom: new Date("2026-10-01T00:00:00.000Z"),
    validUntil: null,
    source: { kind: "manual", note: "support top-up for a launch weekend" },
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
  });
}

/** Seed one settled charge (schema §14.4). */
async function seedTransaction(tenantId: ObjectId): Promise<void> {
  await app.db.collection(COLLECTIONS.billingTransactions).insertOne({
    tenantId: tenantId.toHexString(),
    kind: "charge",
    amountMinor: 49900,
    currency: "INR",
    status: "succeeded",
    providerRef: null,
    createdAt: new Date("2026-10-02T00:00:00.000Z"),
  });
}

/** The rows an admin action must not have written. */
async function auditRows(): Promise<Record<string, unknown>[]> {
  return app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
}

/** A `GET /api/v1/admin/tenants` request. */
function listRequest(init: { readonly cookie?: string; readonly query?: string }): Request {
  const query = init.query === undefined ? "" : `?${init.query}`;
  return adminRequest(`/api/v1/admin/tenants${query}`, {
    method: "GET",
    ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
  });
}

/** A `GET /api/v1/admin/tenants/{id}` request. */
function detailRequest(admin: AdminCaller, tenantId: ObjectId): Request {
  return adminRequest(`/api/v1/admin/tenants/${tenantId.toHexString()}`, {
    method: "GET",
    cookie: admin.cookie,
  });
}

/** A `PATCH /api/v1/admin/tenants/{id}` request. */
function adminTenantPatch(admin: AdminCaller, tenantId: string, body: unknown): Request {
  return adminRequest(`/api/v1/admin/tenants/${tenantId}`, {
    method: "PATCH",
    cookie: admin.cookie,
    body,
  });
}

/** The owner's own `PATCH /api/v1/tenants/{id}` request (the shipped write path). */
function ownerWrite(cookie: string, tenantId: ObjectId, body: unknown): Request {
  return new Request(new URL(`/api/v1/tenants/${tenantId.toHexString()}`, APP_ORIGIN), {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("the admin label on the tenant surface (§9.1)", () => {
  it("I1: refuses an unauthenticated list request with 401 authentication_required", async () => {
    const response = await listTenants(listRequest({}));
    expect(response.status).toBe(401);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I1: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op144-tenant-client"));

    const response = await listTenants(listRequest({ cookie: client.cookie }));
    expect(response.status).toBe(403);

    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });

  it("I1: refuses an admin whose account never enrolled a second factor with 403 admin_2fa_required", async () => {
    const admin = await signInPlatformAdmin(app, "op144-tenant-no-2fa", { twoFactor: false });

    const response = await listTenants(listRequest({ cookie: admin.cookie }));
    expect(response.status).toBe(403);

    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("admin_2fa_required");
    expect(typeof error.details?.setupUrl).toBe("string");
  });
});

describe("I1: the cross-tenant list (§9.2)", () => {
  it("I1: returns every workspace with its counters, active plan and subscription status", async () => {
    const admin = await signInPlatformAdmin(app, "op144-list-admin");
    const subscribed = await seedTenant({ name: "Acme Studios", slug: "acme-studios" });
    await seedSubscription(subscribed, { status: "active", planKey: "starter" });
    const unsubscribed = await seedTenant({ name: "Studio Nine", slug: "studio-nine" });

    const response = await listTenants(listRequest({ cookie: admin.cookie }));
    const payload = (await response.json()) as TenantListBody;
    expect(response.status).toBe(200);

    expectContractResponse(response, payload);
    expect(payload.data.map((row) => row.id).sort()).toEqual(
      [subscribed.toHexString(), unsubscribed.toHexString()].sort()
    );
    expect(payload.page).toMatchObject({ hasMore: false, nextCursor: null });

    const acme = payload.data.find((row) => row.id === subscribed.toHexString());
    expect(acme).toMatchObject({
      slug: "acme-studios",
      name: "Acme Studios",
      status: "active",
      activePlanKey: "starter",
      subscriptionStatus: "active",
    });
    expect(acme?.counters).toMatchObject({ eventCount: 3, activeEventCount: 2, attendeeCount: 40 });

    // A workspace with no subscription is legal (schema §13.2: null is normal),
    // and the row must say so rather than borrow a plan from anywhere.
    const bare = payload.data.find((row) => row.id === unsubscribed.toHexString());
    expect(bare).toMatchObject({ activePlanKey: null, subscriptionStatus: null });
  });

  it("I1: filters by tenant status", async () => {
    const admin = await signInPlatformAdmin(app, "op144-filter-status");
    const active = await seedTenant({ name: "Live Studio", slug: "live-studio" });
    const suspended = await seedTenant({
      name: "Blocked Studio",
      slug: "blocked-studio",
      status: "suspended",
    });

    const response = await listTenants(
      listRequest({ cookie: admin.cookie, query: "status=suspended" })
    );
    const payload = (await response.json()) as TenantListBody;
    expect(response.status).toBe(200);
    expectContractResponse(response, payload);
    expect(payload.data.map((row) => row.id)).toEqual([suspended.toHexString()]);
    expect(payload.data.map((row) => row.id)).not.toContain(active.toHexString());
  });

  it("I1: filters by the active plan key", async () => {
    const admin = await signInPlatformAdmin(app, "op144-filter-plan");
    const starter = await seedTenant({ name: "Starter Studio", slug: "starter-studio" });
    await seedSubscription(starter, { status: "active", planKey: "starter" });
    const pro = await seedTenant({ name: "Pro Studio", slug: "pro-studio" });
    await seedSubscription(pro, { status: "active", planKey: "pro" });

    const response = await listTenants(listRequest({ cookie: admin.cookie, query: "planKey=pro" }));
    const payload = (await response.json()) as TenantListBody;
    expect(response.status).toBe(200);
    expect(payload.data.map((row) => row.id)).toEqual([pro.toHexString()]);
  });

  it("I1: searches the tenant name case-insensitively anywhere in the text", async () => {
    const admin = await signInPlatformAdmin(app, "op144-search-name");
    // The slug deliberately does **not** contain the term, so a slug-only
    // search fails this arm; `q` must read `name` (§D3).
    const match = await seedTenant({ name: "The Star Photography", slug: "studio-of-record" });
    await seedTenant({ name: "Globex Events", slug: "globex-events" });

    const response = await listTenants(listRequest({ cookie: admin.cookie, query: "q=sTaR" }));
    const payload = (await response.json()) as TenantListBody;
    expect(response.status).toBe(200);
    expectContractResponse(response, payload);
    expect(payload.data.map((row) => row.id)).toEqual([match.toHexString()]);
  });

  it("I1: treats a regex metacharacter in the query as literal text", async () => {
    // The escape is what stops `q=.*` from being a wildcard over every workspace
    // (and `q=(a+)+$` from being a rejection-service surface). A literal dot is
    // still a dot: `q=.s` must find the row whose name carries ".S".
    const admin = await signInPlatformAdmin(app, "op144-search-escape");
    await seedTenant({ name: "Acme Studios", slug: "acme-studios" });
    const dotStar = await seedTenant({ name: "Dot.Star Studio", slug: "dot-star-studio" });

    const wildcard = await listTenants(listRequest({ cookie: admin.cookie, query: "q=.*" }));
    const wildcardPayload = (await wildcard.json()) as TenantListBody;
    expect(wildcard.status).toBe(200);
    expect(wildcardPayload.data).toEqual([]);

    const literal = await listTenants(listRequest({ cookie: admin.cookie, query: "q=.s" }));
    const literalPayload = (await literal.json()) as TenantListBody;
    expect(literal.status).toBe(200);
    expect(literalPayload.data.map((row) => row.id)).toEqual([dotStar.toHexString()]);

    const bracket = await listTenants(listRequest({ cookie: admin.cookie, query: "q=%5B" }));
    expect(bracket.status).toBe(200);
    expect(((await bracket.json()) as TenantListBody).data).toEqual([]);
  });

  it("I1: adds no filter for a blank query", async () => {
    const admin = await signInPlatformAdmin(app, "op144-search-blank");
    await seedTenant({ name: "Acme Studios", slug: "acme-studios" });
    await seedTenant({ name: "Globex Events", slug: "globex-events" });

    const response = await listTenants(listRequest({ cookie: admin.cookie, query: "q=%20%20" }));
    const payload = (await response.json()) as TenantListBody;
    expect(response.status).toBe(200);
    expect(payload.data).toHaveLength(2);
  });

  it("I1: pages with the shared cursor codec", async () => {
    const admin = await signInPlatformAdmin(app, "op144-cursor");
    const first = await seedTenant({ name: "Alpha Studio", slug: "alpha-studio" });
    const second = await seedTenant({ name: "Beta Studio", slug: "beta-studio" });

    const page = await listTenants(listRequest({ cookie: admin.cookie, query: "limit=1" }));
    const pagePayload = (await page.json()) as TenantListBody;
    expect(page.status).toBe(200);
    expect(pagePayload.data).toHaveLength(1);
    expect(pagePayload.page.hasMore).toBe(true);
    const cursor = pagePayload.page.nextCursor;
    if (cursor === null) {
      throw new Error("expected a next cursor on a page with more rows");
    }

    const next = await listTenants(
      listRequest({ cookie: admin.cookie, query: `limit=1&cursor=${encodeURIComponent(cursor)}` })
    );
    const nextPayload = (await next.json()) as TenantListBody;
    expect(next.status).toBe(200);
    expect(nextPayload.page.hasMore).toBe(false);

    const seen = [...pagePayload.data, ...nextPayload.data].map((row) => row.id);
    expect(seen.sort()).toEqual([first.toHexString(), second.toHexString()].sort());
  });

  it("I1: refuses a malformed cursor with 400 invalid_cursor", async () => {
    const admin = await signInPlatformAdmin(app, "op144-cursor-bad");

    const response = await listTenants(
      listRequest({ cookie: admin.cookie, query: "cursor=not-a-cursor" })
    );
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("invalid_cursor");
  });
});

describe("I1: suspending a tenant blocks it without touching billing (§9.2)", () => {
  it("I1: suspends with a reason, leaves the subscription untouched, audits it and blocks the tenant's next write", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i1-admin");
    const owner = await app.signIn(makeIdentity("op144-i1-owner"));
    const tenantId = await seedTenant({
      name: "Acme Studios",
      slug: "acme-studios",
      ownerUserId: owner.userId,
    });
    await seedMembership(tenantId, owner.userId, "owner");
    await seedSubscription(tenantId, { status: "active", planKey: "starter" });
    const reason = "Reported phishing campaign; abuse review #4412";

    // ── Act: the admin suspends the workspace ──
    const response = await adminPatchTenant(
      adminTenantPatch(admin, tenantId.toHexString(), { status: "suspended", reason })
    );
    const payload = (await response.json()) as { tenant: TenantRow };
    expect(response.status).toBe(200);

    expectContractResponse(response, payload);
    expect(payload.tenant).toMatchObject({ id: tenantId.toHexString(), status: "suspended" });

    // ── Assert: the abuse control is stored, the billing control is not ──
    const stored = await app.db.collection(COLLECTIONS.tenants).findOne({ _id: tenantId });
    expect(stored?.status).toBe("suspended");

    const subscription = await app.db
      .collection(COLLECTIONS.subscriptions)
      .findOne({ tenantId: tenantId.toHexString() });
    expect(subscription).toMatchObject({ status: "active", activePlanKey: "starter" });
    expect(subscription?.cancelledAt).toBeNull();
    expect(subscription?.scheduledChange).toBeNull();

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      action: "admin.tenant.status_changed",
      actor: { kind: "admin", id: admin.userId.toHexString() },
      target: { kind: "tenant", id: tenantId.toHexString() },
      reason,
    });
    expect(row?.before).toMatchObject({ status: "active" });
    expect(row?.after).toMatchObject({ status: "suspended" });

    // ── Assert: the shipped tenancy write path now refuses the owner ──
    const write = await ownerPatchTenant(
      ownerWrite(owner.cookie, tenantId, { name: "Acme Reborn" })
    );
    expect(write.status).toBe(423);
    expect((await errorOf(write)).code).toBe("tenant_suspended");

    const afterWrite = await app.db.collection(COLLECTIONS.tenants).findOne({ _id: tenantId });
    expect(afterWrite?.name).toBe("Acme Studios");
  });

  it("I1: refuses a status change with no reason and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i1-no-reason");
    const tenantId = await seedTenant({ name: "Acme Studios", slug: "acme-studios" });

    const response = await adminPatchTenant(
      adminTenantPatch(admin, tenantId.toHexString(), { status: "suspended" })
    );
    expect(response.status).toBe(422);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("reason_required");

    const stored = await app.db.collection(COLLECTIONS.tenants).findOne({ _id: tenantId });
    expect(stored?.status).toBe("active");
    expect(await auditRows()).toEqual([]);
  });

  it("I1: closes an active workspace", async () => {
    const admin = await signInPlatformAdmin(app, "op144-close-admin");
    const tenantId = await seedTenant({ name: "Acme Studios", slug: "acme-studios" });

    const response = await adminPatchTenant(
      adminTenantPatch(admin, tenantId.toHexString(), {
        status: "closed",
        reason: "Owner requested deletion of the workspace",
      })
    );
    expect(response.status).toBe(200);

    const stored = await app.db.collection(COLLECTIONS.tenants).findOne({ _id: tenantId });
    expect(stored?.status).toBe("closed");
  });

  it("I1: refuses to reopen a closed workspace with 422", async () => {
    const admin = await signInPlatformAdmin(app, "op144-reopen-admin");
    const tenantId = await seedTenant({
      name: "Closed Studio",
      slug: "closed-studio",
      status: "closed",
    });

    const response = await adminPatchTenant(
      adminTenantPatch(admin, tenantId.toHexString(), {
        status: "active",
        reason: "Customer asked to come back",
      })
    );
    expect(response.status).toBe(422);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("validation_failed");

    const stored = await app.db.collection(COLLECTIONS.tenants).findOne({ _id: tenantId });
    expect(stored?.status).toBe("closed");
  });

  it("I1: answers 404 for an unknown workspace on both the read and the write", async () => {
    const admin = await signInPlatformAdmin(app, "op144-unknown");
    const unknown = new ObjectId();

    const read = await getTenant(detailRequest(admin, unknown));
    expect(read.status).toBe(404);

    const write = await adminPatchTenant(
      adminTenantPatch(admin, unknown.toHexString(), {
        status: "suspended",
        reason: "no such tenant",
      })
    );
    expect(write.status).toBe(404);
    expect((await errorOf(write)).code).toBe("not_found");
  });
});

describe("I1: the single-tenant detail (§9.2)", () => {
  it("I1: returns the tenant, its subscription, grants, recent charges and recent audit rows", async () => {
    const admin = await signInPlatformAdmin(app, "op144-detail-admin");
    const tenantId = await seedTenant({ name: "Acme Studios", slug: "acme-studios" });
    await seedSubscription(tenantId, { status: "active", planKey: "pro" });
    await seedGrant(tenantId);
    await seedTransaction(tenantId);
    await adminPatchTenant(
      adminTenantPatch(admin, tenantId.toHexString(), {
        name: "Acme Studios Ltd",
        reason: "Support corrected the workspace name",
      })
    );

    const response = await getTenant(detailRequest(admin, tenantId));
    const payload = (await response.json()) as TenantDetailBody;
    expect(response.status).toBe(200);

    expectContractResponse(response, payload);
    expect(payload.tenant).toMatchObject({ id: tenantId.toHexString(), name: "Acme Studios Ltd" });
    expect(payload.subscription).toMatchObject({ status: "active", activePlanKey: "pro" });
    expect(payload.grants).toHaveLength(1);
    expect(payload.transactions).toHaveLength(1);
    // §9.2's "recent audit rows": the name correction the admin just made is in
    // the tenant's own audit trail, in the `admin.tenant.*` namespace.
    expect(payload.audit.length).toBeGreaterThan(0);
    expect(payload.audit.map((entry) => entry.action.startsWith("admin.tenant."))).toEqual(
      payload.audit.map(() => true)
    );

    // §0.15: the vendor's subscription reference (and every other
    // never-return field) must not leave the server, not even to an admin.
    expect(JSON.stringify(payload)).not.toContain("cf_sub_op144");
    expect(JSON.stringify(payload)).not.toContain("externalRefs");
  });
});
