import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PATCH as patchPlanRoute } from "@/app/api/v1/admin/plans/[planKey]/route";
import { memoryMessageTransport } from "@/server/adapters/memory-message-transport";
import { COLLECTIONS } from "@/server/db/collections";
import { ensureIndexes } from "@/server/db/indexes";
import { runNotificationFanOut } from "@/server/notifications/fan-out";
import { invalidateNotificationTypeCache } from "@/server/notifications/notification-type-cache";
import {
  seedNotificationTemplates,
  seedNotificationTypes,
} from "@/server/notifications/seed-notification-types";
import type { Entitlement } from "@/server/plans/plans";
import { mongoRecipientRepository } from "@/server/repos/notification-recipients";

import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";

/**
 * I5 — `admin.plan.modified` reaches the **other** admins and never the admin
 * who made the change (OP-145 §3, contract §9.1 + §9.3, notification design
 * §4.10; ADR-1008 §D7).
 *
 * §9.1 makes this a transparency rule, not a courtesy: "`admin.plan.modified`
 * notifies **other** admins — pricing changes must never be invisible", and
 * §4.10 repeats "To **other** admins". The point is a second pair of eyes on a
 * change that moves money for live customers, so two properties matter and both
 * are negative-prone:
 *
 *   - a non-acting admin **does** hear about it (a route that emits nothing
 *     passes any "the actor was excluded" assertion);
 *   - the acting admin **does not** (a route that notifies every admin passes
 *     any "someone heard about it" assertion).
 *
 * Pinning both in one case is what makes the pair non-vacuous, and a third case
 * (the actor is the only admin) pins the empty-recipient shape.
 *
 * ## What the assertion is allowed to assume
 *
 * Only the observable: after the PATCH, the in-app feed (`notifications`, schema
 * §19.4) carries one `admin.plan.modified` row per **other** admin and none for
 * the actor. The delivery mechanism is deliberately not pinned — the mutation
 * may write the feed rows directly or emit a domain event that the shipped
 * fan-out drains (`runNotificationFanOut`, which the case runs with the real
 * catalogue and recipient port). The drain is therefore unconditional: it is a
 * no-op for the direct-write shape and carries the event for the outbox shape.
 *
 * Note for the implementation: the catalogue derives an `in_app` template for
 * every enabled routing group, so `admin.plan.modified` already has one. What
 * the shipped fan-out cannot do today is carry a **platform-scope** event: its
 * context and feed row are typed on a non-null `tenantId` (and
 * `DomainEventInput.tenantId` is `min(1)`), so an outbox delivery either files
 * the row under a sentinel tenant or the mutation writes the feed rows itself.
 * Either way the row must carry a non-empty `title`, which the positive case
 * asserts.
 */

/** The auth collections the per-case admin roster depends on. */
const AUTH_COLLECTIONS = ["user", "userProfiles", "session", "account"] as const;

/** One stored in-app feed row, as these cases read it. */
interface StoredNotification {
  readonly userId?: unknown;
  readonly typeKey?: unknown;
  readonly title?: unknown;
  readonly [key: string]: unknown;
}

/** The plan key the notification cases change. */
const PLAN_KEY = "starter";

/** The catalogue key under test. */
const EVENT_KEY = "admin.plan.modified";

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op145-plan-notify" });
  await ensureIndexes(app.db);
  // The real routing catalogue and the real copy: a delivery case must not pass
  // over a missing type row or a missing template.
  await seedNotificationTypes({ db: app.db });
  await seedNotificationTemplates({ db: app.db });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  invalidateNotificationTypeCache();
  await Promise.all(
    [
      COLLECTIONS.plans,
      COLLECTIONS.notifications,
      COLLECTIONS.dispatches,
      COLLECTIONS.domainEvents,
      COLLECTIONS.auditLogs,
      ...AUTH_COLLECTIONS,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** One stored entitlement spec (schema §14.1). */
function entitlement(overrides: Partial<Entitlement> = {}): Entitlement {
  return {
    limit: 10,
    resetPeriod: "monthly",
    scope: "tenant",
    enforcement: "hard",
    ...overrides,
  };
}

/** Seed the plan both notification cases edit. */
async function seedPlan(): Promise<void> {
  await app.db.collection(COLLECTIONS.plans).insertOne({
    key: PLAN_KEY,
    name: "Starter",
    description: "For small studios",
    marketingFeatures: [],
    tierRank: 1,
    selfServe: true,
    salesAssisted: false,
    active: true,
    version: 2,
    prices: [],
    entitlements: { "events.active": entitlement() },
  });
}

/** A `PATCH /api/v1/admin/plans/{key}` request that changes the plan's policy. */
function planPatch(admin: AdminCaller): Request {
  return adminRequest(`/api/v1/admin/plans/${PLAN_KEY}`, {
    method: "PATCH",
    cookie: admin.cookie,
    body: {
      reason: "raise the active-event limit for all new sales",
      entitlements: { "events.active": entitlement({ limit: 25 }) },
    },
    headers: { "if-match": '"2"' },
  });
}

/**
 * Run the shipped notification consumer over the outbox once.
 *
 * The catalogue, the templates and the recipient port are the production ones;
 * only the outbound transport is in memory. A direct-write implementation emits
 * no event, so this claim finds nothing and changes nothing.
 */
async function drainOutbox(): Promise<void> {
  await runNotificationFanOut({
    db: app.db,
    transport: memoryMessageTransport(),
    recipients: mongoRecipientRepository(app.db),
    claimerId: "spec.op145-plan-modified",
  });
}

/** The stored `admin.plan.modified` feed rows. */
async function planModifiedRows(): Promise<StoredNotification[]> {
  return app.db
    .collection<StoredNotification>(COLLECTIONS.notifications)
    .find({ typeKey: EVENT_KEY })
    .toArray();
}

/** A stored field as text, or `""` when it is not a string. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

describe("I5: admin.plan.modified reaches the other admins only (§9.1/§9.3)", () => {
  it("I5: notifies the non-acting admin and leaves the acting admin unbadged", async () => {
    await seedPlan();
    const actor = await signInPlatformAdmin(app, "op145-notify-actor");
    const other = await signInPlatformAdmin(app, "op145-notify-other");

    const response = await patchPlanRoute(planPatch(actor));
    expect(response.status).toBe(200);

    await drainOutbox();

    const rows = await planModifiedRows();
    // One row, for the other admin — the two halves in one assertion, so neither
    // "emits nothing" nor "notifies everyone" can pass.
    expect(rows.map((row) => String(row.userId))).toEqual([other.userId.toHexString()]);
    expect(textOf(rows[0]?.title).length).toBeGreaterThan(0);
  });

  it("I5: notifies nobody when the acting admin is the only admin", async () => {
    await seedPlan();
    const actor = await signInPlatformAdmin(app, "op145-notify-alone");

    const response = await patchPlanRoute(planPatch(actor));
    expect(response.status).toBe(200);

    await drainOutbox();

    expect(await planModifiedRows()).toEqual([]);
  });

  it("I5: does not notify an admin who is not active", async () => {
    await seedPlan();
    const actor = await signInPlatformAdmin(app, "op145-notify-actor-2");
    const suspended = await signInPlatformAdmin(app, "op145-notify-suspended");
    // A suspended account keeps its stored platform role, but is not a live
    // recipient: the audience is "active platform admins" (design §2).
    await app.db
      .collection(COLLECTIONS.userProfiles)
      .updateOne({ userId: suspended.userId }, { $set: { status: "suspended" } });

    const response = await patchPlanRoute(planPatch(actor));
    expect(response.status).toBe(200);

    await drainOutbox();

    expect(await planModifiedRows()).toEqual([]);
  });
});
