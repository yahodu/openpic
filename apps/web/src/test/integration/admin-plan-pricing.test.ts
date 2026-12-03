import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DELETE as deletePlan, PATCH as patchPlan } from "@/app/api/v1/admin/plans/[planKey]/route";
import { PATCH as patchPrice } from "@/app/api/v1/admin/plans/[planKey]/prices/[priceKey]/route";
import { COLLECTIONS } from "@/server/db/collections";
import type { Entitlement, Plan, PlanPrice } from "@/server/plans/plans";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I1/I2/I3 + the no-deletion rule — the admin plan and price writes (OP-145
 * §3–§5, contract §9.3, schema §14.1/§14.3; ADR-1008 §D3/§D4/§D6).
 *
 * The user story is *pricing changes need no deploy while existing customers are
 * protected*, and two contract sentences carry all of that protection:
 *
 *   - **`If-Match` on the plan's `version`** (§9.3). A plan is read-modify-write
 *     policy that live subscriptions point at, so two admins editing the same
 *     plan must not silently overwrite each other: a missing header is `428
 *     precondition_required`, a stale one is `412 etag_mismatch` carrying
 *     `details.currentETag`, and neither writes anything.
 *   - **`version` bumps only when entitlements change** (§9.3 + schema §14.3).
 *     `subscribedPlanVersion` is the snapshot a customer bought, so the bump is
 *     what a copy edit must *not* cause and what a limit change must.
 *
 * The price half is immutability: a sold `priceKey` is referenced by live
 * subscriptions and historical invoices, so a "price change" is a new price and
 * an in-place `amountMinor` edit is `422 price_amount_immutable`. `active` and
 * `validUntil` remain writable, because that is how a price is retired.
 *
 * And §9.3's closing rule: **plans are never deleted** — a `DELETE` on the plan
 * resource answers `422 plan_deletion_forbidden` with `details.activeSubscriptionCount`,
 * and retirement is `active: false`.
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/plans/[planKey]/route` exports `PATCH` and `DELETE`,
 *   declared through `defineAdminMutation` (§9.1: `admin` label, `reason`,
 *   one `auditLogs` row). The `If-Match` value is the plan's **`version` as a
 *   strong ETag** (`"2"` for version 2) — §9.3's "If-Match on version" — so the
 *   stale arm presents the previous version's tag.
 * - The PATCH body is `{ reason, name?, description?, marketingFeatures?,
 *   active?, entitlements? }`. `entitlements`, when present, **replaces** the
 *   map; an absent field is left untouched (a copy edit must not drop policy).
 *   The response body carries the stored plan, whose `version` is the new one.
 * - `@/app/api/v1/admin/plans/[planKey]/prices/[priceKey]/route` exports
 *   `PATCH` for `{ reason, active?, validUntil? }`; an unlisted field is refused
 *   (`422 price_amount_immutable` for `amountMinor`, `422 validation_failed`
 *   otherwise, per U2) and nothing is written.
 * - `details.activeSubscriptionCount` counts the subscriptions still pointing at
 *   the plan — `cancelled` rows are history, not holders.
 *
 * ## Assumption recorded in the ADR
 *
 * Contract §9.3 says the **admin** plan list carries `prices[].externalRefs`,
 * while §0.15's never-return list forbids `externalRefs` for every profile. That
 * contradiction is deliberately **not** pinned here: these cases assert the
 * stored document and the response's identity fields, never the presence or
 * absence of vendor refs, and they seed prices without that key so the shared
 * `expectContractResponse` scan is not the thing under test.
 */

/** The stored plan row shape these cases seed and read back. */
interface StoredPlan {
  readonly key: string;
  readonly name: string;
  readonly version: number;
  readonly active: boolean;
  readonly entitlements: Record<string, Entitlement>;
  readonly prices: ReadonlyArray<Record<string, unknown>>;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly header?: string;
      readonly currentETag?: string;
      readonly activeSubscriptionCount?: number;
      readonly requiredRole?: string;
    };
  };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op145-plans" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [COLLECTIONS.plans, COLLECTIONS.subscriptions, COLLECTIONS.auditLogs].map((name) =>
      app.db.collection(name).deleteMany({})
    )
  );
});

/** One stored entitlement spec (schema §14.1), with the common fields filled. */
function entitlement(overrides: Partial<Entitlement> = {}): Entitlement {
  return {
    limit: 10,
    resetPeriod: "monthly",
    scope: "tenant",
    enforcement: "hard",
    ...overrides,
  };
}

/**
 * One stored price (schema §14.1).
 *
 * No `externalRefs` key: §9.3 and §0.15 disagree about whether an admin may see
 * vendor refs, so these fixtures leave the question out of scope (see the
 * docblock).
 */
function price(overrides: Partial<PlanPrice> = {}): Record<string, unknown> {
  return {
    priceKey: "starter-monthly-inr",
    billingCycle: "monthly",
    amountMinor: 49900,
    currency: "INR",
    taxBehavior: "inclusive",
    trialDays: 0,
    active: true,
    validFrom: new Date("2026-01-01T00:00:00.000Z"),
    validUntil: null,
    ...overrides,
  };
}

/** Seed one stored plan document (schema §14.1). */
async function seedPlan(options: {
  readonly key?: string;
  readonly name?: string;
  readonly version?: number;
  readonly active?: boolean;
  readonly entitlements?: Plan["entitlements"];
  readonly prices?: ReadonlyArray<Record<string, unknown>>;
}): Promise<void> {
  await app.db.collection(COLLECTIONS.plans).insertOne({
    key: options.key ?? "starter",
    name: options.name ?? "Starter",
    description: "For small studios",
    marketingFeatures: ["10 events"],
    tierRank: 1,
    selfServe: true,
    salesAssisted: false,
    active: options.active ?? true,
    version: options.version ?? 2,
    prices: options.prices ?? [price()],
    entitlements: options.entitlements ?? { "events.active": entitlement() },
  });
}

/** Read the stored plan back. */
async function storedPlan(key = "starter"): Promise<StoredPlan | null> {
  return app.db.collection<StoredPlan>(COLLECTIONS.plans).findOne({ key });
}

/** Seed one subscription row pointing at a plan (schema §14.4, string tenantId). */
async function seedSubscription(status: "active" | "past_due" | "cancelled"): Promise<void> {
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({
    tenantId: randomUUID().replaceAll("-", "").slice(0, 24),
    subscribedPlanKey: "starter",
    subscribedPlanVersion: 2,
    activePlanKey: "starter",
    status,
    priceKey: "starter-monthly-inr",
    billingCycle: "monthly",
    paymentMethodKind: "mandate_upi",
    mandateStatus: "active",
    currency: "INR",
    currentPeriodStart: new Date("2026-10-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2026-11-01T00:00:00.000Z"),
    nextChargeAt: new Date("2026-11-01T00:00:00.000Z"),
    gracePeriodEndsAt: null,
    pendingDueMinor: 0,
    scheduledChange: null,
    previousSubscriptionId: null,
    statusHistory: [],
    externalRefs: [],
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  });
}

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** A `PATCH /api/v1/admin/plans/{key}` request, `If-Match` optional. */
function planPatch(
  admin: AdminCaller,
  body: unknown,
  options: { readonly key?: string; readonly ifMatch?: string } = {}
): Request {
  return adminRequest(`/api/v1/admin/plans/${options.key ?? "starter"}`, {
    method: "PATCH",
    cookie: admin.cookie,
    body,
    ...(options.ifMatch === undefined ? {} : { headers: { "if-match": options.ifMatch } }),
  });
}

/** A `DELETE /api/v1/admin/plans/{key}` request. */
function planDelete(admin: AdminCaller, key = "starter"): Request {
  return adminRequest(`/api/v1/admin/plans/${key}`, {
    method: "DELETE",
    cookie: admin.cookie,
    body: { reason: "retire the plan" },
  });
}

/** A `PATCH /api/v1/admin/plans/{key}/prices/{priceKey}` request. */
function pricePatch(admin: AdminCaller, body: unknown): Request {
  return adminRequest("/api/v1/admin/plans/starter/prices/starter-monthly-inr", {
    method: "PATCH",
    cookie: admin.cookie,
    body,
  });
}

describe("the admin label on the plan surface (§9.1)", () => {
  it("I1: refuses an unauthenticated plan PATCH with 401 authentication_required", async () => {
    await seedPlan({});

    const response = await patchPlan(
      adminRequest("/api/v1/admin/plans/starter", {
        method: "PATCH",
        body: {
          reason: "raise the limit",
          entitlements: { "events.active": entitlement({ limit: 25 }) },
        },
        headers: { "if-match": '"2"' },
      })
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I1: refuses a signed-in non-admin with 403 forbidden naming the required role", async () => {
    await seedPlan({});
    const client = await app.signIn(makeIdentity("op145-plans-client"));

    const response = await patchPlan(
      adminRequest("/api/v1/admin/plans/starter", {
        method: "PATCH",
        cookie: client.cookie,
        body: { reason: "raise the limit" },
        headers: { "if-match": '"2"' },
      })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });

  it("I1: refuses a platform admin whose account never enrolled a second factor with 403 admin_2fa_required", async () => {
    await seedPlan({});
    const admin = await signInPlatformAdmin(app, "op145-plans-no-2fa", { twoFactor: false });

    const response = await patchPlan(
      planPatch(admin, { reason: "raise the limit" }, { ifMatch: '"2"' })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("admin_2fa_required");
  });
});

describe("I1: the plan PATCH is guarded by If-Match on the plan's version (§9.3)", () => {
  it("I1: rejects a PATCH without If-Match with 428 precondition_required and writes nothing", async () => {
    await seedPlan({ version: 2 });
    const admin = await signInPlatformAdmin(app, "op145-plans-no-ifmatch");

    const response = await patchPlan(
      planPatch(admin, {
        reason: "raise the active-event limit",
        entitlements: { "events.active": entitlement({ limit: 25 }) },
      })
    );

    expect(response.status).toBe(428);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("precondition_required");
    expect(error.details).toMatchObject({ header: "If-Match" });

    // Nothing was written: the version and the limit are the seeded ones.
    const plan = await storedPlan();
    expect(plan?.version).toBe(2);
    expect(plan?.entitlements["events.active"]?.limit).toBe(10);
  });

  it("I1: rejects a stale If-Match with 412 etag_mismatch carrying the current ETag and writes nothing", async () => {
    await seedPlan({ version: 2 });
    const admin = await signInPlatformAdmin(app, "op145-plans-stale");

    const response = await patchPlan(
      planPatch(
        admin,
        {
          reason: "raise the active-event limit",
          entitlements: { "events.active": entitlement({ limit: 25 }) },
        },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(412);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("etag_mismatch");
    expect(error.details?.currentETag).toBe('"2"');

    const plan = await storedPlan();
    expect(plan?.version).toBe(2);
    expect(plan?.entitlements["events.active"]?.limit).toBe(10);
  });
});

describe("I2: an entitlement change bumps the version and existing subscriptions keep theirs (§9.3)", () => {
  it("I2: bumps the plan version and leaves every subscription's subscribedPlanVersion untouched", async () => {
    await seedPlan({ version: 2, entitlements: { "events.active": entitlement({ limit: 10 }) } });
    await seedSubscription("active");
    await seedSubscription("past_due");
    const admin = await signInPlatformAdmin(app, "op145-plans-bump");

    const response = await patchPlan(
      planPatch(
        admin,
        {
          reason: "raise the active-event limit for all new sales",
          entitlements: { "events.active": entitlement({ limit: 25 }) },
        },
        { ifMatch: '"2"' }
      )
    );
    const payload = (await response.json()) as { readonly key: string; readonly version: number };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ key: "starter", version: 3 });

    const plan = await storedPlan();
    expect(plan?.version).toBe(3);
    expect(plan?.entitlements["events.active"]?.limit).toBe(25);

    // Grandfathering: the customer's bought snapshot is what protects them, so
    // the plan edit must not follow them forward.
    const subscriptions = await app.db.collection(COLLECTIONS.subscriptions).find({}).toArray();
    expect(subscriptions).toHaveLength(2);
    expect(subscriptions.map((row) => row.subscribedPlanVersion)).toEqual([2, 2]);
    expect(subscriptions.map((row) => row.activePlanKey)).toEqual(["starter", "starter"]);

    // §9.1: the same mutation writes exactly one audit row, in its own
    // transaction. The action name belongs to the route, not to this pin.
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });

  it("I2: keeps the version when only the copy changes", async () => {
    await seedPlan({ version: 2 });
    const admin = await signInPlatformAdmin(app, "op145-plans-copy");

    const response = await patchPlan(
      planPatch(
        admin,
        { reason: "fix the marketing copy", name: "Starter Studio" },
        { ifMatch: '"2"' }
      )
    );
    const payload = (await response.json()) as { readonly name: string; readonly version: number };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ name: "Starter Studio", version: 2 });

    const plan = await storedPlan();
    expect(plan?.name).toBe("Starter Studio");
    expect(plan?.version).toBe(2);
    // An absent field is untouched: a copy edit must not drop policy.
    expect(plan?.entitlements["events.active"]?.limit).toBe(10);
  });

  it("I2: answers 404 not_found for a plan key that does not exist instead of creating one", async () => {
    const admin = await signInPlatformAdmin(app, "op145-plans-missing");

    const response = await patchPlan(
      planPatch(admin, { reason: "raise the limit" }, { key: "enterprise", ifMatch: '"1"' })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
    expect(await storedPlan("enterprise")).toBeNull();
  });
});

describe("I3: a price amount is immutable; active and validUntil are not (§9.3)", () => {
  it("I3: refuses an amount change with 422 price_amount_immutable and leaves the price and version untouched", async () => {
    await seedPlan({ version: 2, prices: [price({ amountMinor: 49900 })] });
    const admin = await signInPlatformAdmin(app, "op145-price-amount");

    const response = await patchPrice(
      pricePatch(admin, { reason: "raise the price", amountMinor: 59900 })
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("price_amount_immutable");

    const plan = await storedPlan();
    expect(plan?.version).toBe(2);
    expect(plan?.prices[0]?.amountMinor).toBe(49900);
  });

  it("I3: retires a price with `active: false` and does not bump the plan version", async () => {
    await seedPlan({ version: 2, prices: [price({ active: true })] });
    const admin = await signInPlatformAdmin(app, "op145-price-retire");

    const response = await patchPrice(
      pricePatch(admin, { reason: "stop selling monthly", active: false })
    );

    expect(response.status).toBe(200);
    const plan = await storedPlan();
    expect(plan?.prices[0]?.active).toBe(false);
    expect(plan?.version).toBe(2);
  });

  it("I3: sets a price's `validUntil`", async () => {
    await seedPlan({ version: 2, prices: [price({ validUntil: null })] });
    const admin = await signInPlatformAdmin(app, "op145-price-window");

    const response = await patchPrice(
      pricePatch(admin, { reason: "end the launch window", validUntil: "2026-12-31T23:59:59.000Z" })
    );

    expect(response.status).toBe(200);
    const plan = await storedPlan();
    expect(plan?.prices[0]?.validUntil).toEqual(new Date("2026-12-31T23:59:59.000Z"));
  });

  it("I3: answers 404 not_found for a price key the plan does not carry", async () => {
    await seedPlan({ version: 2, prices: [price()] });
    const admin = await signInPlatformAdmin(app, "op145-price-missing");

    const response = await patchPrice(
      adminRequest("/api/v1/admin/plans/starter/prices/starter-yearly-inr", {
        method: "PATCH",
        cookie: admin.cookie,
        body: { reason: "retire it", active: false },
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
    expect((await storedPlan())?.prices[0]?.active).toBe(true);
  });
});

describe("plans are never deleted (§9.3)", () => {
  it("I3: refuses a DELETE with 422 plan_deletion_forbidden carrying the live subscription count", async () => {
    await seedPlan({ version: 2 });
    await seedSubscription("active");
    await seedSubscription("past_due");
    // A cancelled row is history, not a holder: it must not inflate the count.
    await seedSubscription("cancelled");
    const admin = await signInPlatformAdmin(app, "op145-plan-delete");

    const response = await deletePlan(planDelete(admin));

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("plan_deletion_forbidden");
    expect(error.details?.activeSubscriptionCount).toBe(2);

    // Retirement is `active: false`; the document survives an attempted delete.
    const plan = await storedPlan();
    expect(plan).not.toBeNull();
    expect(plan?.active).toBe(true);
  });
});
