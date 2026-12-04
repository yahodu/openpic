import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET as getAdminPlans } from "@/app/api/v1/admin/plans/route";
import { GET as getPublicPlans } from "@/app/api/v1/plans/route";
import { COLLECTIONS } from "@/server/db/collections";
import type { Plan } from "@/server/plans/plans";
import { seedPlans } from "@/server/plans/seed-plans";

import { makePlan, makePrice } from "../factories/plan";
import { APP_ORIGIN, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";

/**
 * Integration / contract — `GET /api/v1/admin/plans` (OP-145 F1, contract §9.3 +
 * §0.15, schema §14.1; ADR-1009 decision, ADR-1013 this pin).
 *
 * The vendor reference on a plan price is the one field the never-return table
 * makes an exception for: `prices[].externalRefs` is served by the **admin**
 * plan list and by no other endpoint, narrowed to the stored schema §14.1 shape
 * `{provider, env, kind, id}`. The public §3.1 catalogue keeps serving none.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/plans/route` exports `GET`, declared on `defineRoute` with
 * `route: "/api/v1/admin/plans"` and the `admin` auth label (§9.1 — no tenant
 * scoping), answering `{ data: Plan[] }` of **full** plan documents:
 *
 *   - each price keeps its lifecycle fields and its `externalRefs`, and every
 *     served ref carries **exactly** `provider`, `env`, `kind`, `id` — the four
 *     keys of `externalRefSchema` (`@/server/plans/plans`), nothing else;
 *   - the database's `_id` and the banned `externalRefs[].meta` are absent at
 *     every depth of the response (§0.15, ADR-1009 rule 2/3);
 *   - `?includeInactive=true` adds the retired (`active: false`) tiers, and the
 *     default list leaves them out.
 *
 * Only the wire shape is pinned: no internal projection module is named, so the
 * implementation is free to place the mapping anywhere.
 *
 * ## Assumptions recorded in ADR-1013
 *
 * - The envelope is `{ data }`, the list convention every catalogue route in
 *   this repo already uses (§3.1 `/plans`, §9.2 `/admin/users`).
 * - `includeInactive` is a real filter on this route: without it a retired tier
 *   is hidden, with it a retired tier is served. §9.3 writes the path as
 *   `GET /admin/plans?includeInactive=true` with "active **and** retired",
 *   which is only meaningful if the default is narrower.
 * - `entitlements` are served verbatim (no `display`): the admin surface reads
 *   the stored policy, and the `display` string is the public page's rendering
 *   concern. Deliberately **not** pinned here — out of this card's wall.
 */

/** The vendor ref this suite seeds and expects back, verbatim. */
const SEEDED_REF = {
  provider: "cashfree",
  env: "production",
  kind: "plan",
  id: "STARTER_MONTHLY_V1",
} as const;

/** The exact key set a served ref may carry (schema §14.1, sorted for comparison). */
const REF_KEYS = ["env", "id", "kind", "provider"];

/** The served list envelope, as these cases read it. */
interface ServedBody {
  readonly data: ReadonlyArray<{
    readonly key: string;
    readonly active: boolean;
    readonly prices: ReadonlyArray<{
      readonly priceKey: string;
      readonly externalRefs?: ReadonlyArray<Record<string, unknown>>;
    }>;
  }>;
}

let app: TestApp;
let admin: AdminCaller;

/** An active, self-serve tier whose only price carries one vendor ref. */
function pricedStarter(): Plan {
  return makePlan({
    key: "starter",
    name: "Starter",
    tierRank: 1,
    active: true,
    prices: [makePrice({ priceKey: "starter-monthly-inr", externalRefs: [{ ...SEEDED_REF }] })],
  });
}

/** A retired tier kept for grandfathered subscriptions (schema §14.1: never deleted). */
function retiredLegacy(): Plan {
  return makePlan({
    key: "legacy",
    name: "Legacy",
    description: "Retired tier kept for grandfathered subscriptions.",
    tierRank: 4,
    active: false,
    selfServe: false,
    prices: [],
  });
}

/**
 * Every path in `value` whose key is banned, so a leak names itself.
 *
 * @param value - The parsed response body.
 * @param path - The path of `value`, for the failure message.
 * @returns One entry per offending key, e.g. `$.data[0].prices[0].externalRefs[0].meta`.
 */
function bannedKeyPaths(value: unknown, path = "$"): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      found.push(...bannedKeyPaths(item, `${path}[${String(index)}]`));
    });
    return found;
  }
  if (typeof value !== "object" || value === null) {
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (key === "_id" || key === "meta") {
      found.push(childPath);
    }
    found.push(...bannedKeyPaths(child, childPath));
  }
  return found;
}

/** A request to the admin plan list; `caller` undefined sends no session cookie. */
function adminListRequest(caller: AdminCaller | undefined, query = ""): Request {
  return adminRequest(`/api/v1/admin/plans${query}`, {
    method: "GET",
    cookie: caller?.cookie,
  });
}

/** A request to the public §3.1 catalogue, anonymous. */
function publicListRequest(): Request {
  return new Request(new URL("/api/v1/plans", APP_ORIGIN), { method: "GET" });
}

beforeAll(async () => {
  app = await startTestApp({ prefix: "op145-admin-plan-list" });
  // Both tiers are really in the database, so every "served" / "hidden"
  // assertion below is about a stored document, not about an empty seed.
  await seedPlans({ db: app.db, plans: [pricedStarter(), retiredLegacy()] });
  admin = await signInPlatformAdmin(app, "op145-admin-plan-list-admin");
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

describe("GET /api/v1/admin/plans (§9.3) — I1: a price carries exactly the schema §14.1 ref", () => {
  it("serves the seeded plan with externalRefs on its price, keyed {provider, env, kind, id}", async () => {
    const response = await getAdminPlans(adminListRequest(admin));

    expect(response.status).toBe(200);
    const body = (await response.json()) as ServedBody;

    const starter = body.data.find((plan) => plan.key === "starter");
    expect(starter, "the admin list must serve the seeded `starter` plan").toBeDefined();
    const price = starter?.prices.find((entry) => entry.priceKey === "starter-monthly-inr");
    expect(price, "the served plan must carry its `starter-monthly-inr` price").toBeDefined();

    const refs = price?.externalRefs;
    expect(Array.isArray(refs), "the admin list must serve prices[].externalRefs").toBe(true);
    expect(refs).toHaveLength(1);

    const ref = refs?.[0] ?? {};
    expect(
      Object.keys(ref).sort(),
      "a served externalRef must carry exactly the schema §14.1 keys"
    ).toEqual(REF_KEYS);
    expect(ref).toEqual(SEEDED_REF);
  });
});

describe("GET /api/v1/admin/plans (§9.3) — I2: no meta and no _id at any depth", () => {
  it("serves no banned key anywhere in the admin plan list", async () => {
    const response = await getAdminPlans(adminListRequest(admin));
    const text = await response.text();

    expect(response.status).toBe(200);
    const body = JSON.parse(text) as ServedBody;
    // A non-empty catalogue that really does carry a vendor ref, so the sweep
    // below is not vacuously green for a response that dropped the field.
    expect(body.data.length).toBeGreaterThan(0);
    expect(text, "the sweep must cover a served externalRefs entry").toContain("externalRefs");

    expect(
      bannedKeyPaths(body),
      "the admin plan list must never return a banned key; the offending paths are listed above"
    ).toEqual([]);
    // The recursive sweep names the path; these two keep the check honest for a
    // key the sweep cannot see (a stringified blob inside a value).
    expect(text).not.toContain('"_id"');
    expect(text).not.toContain('"meta"');
  });
});

describe("GET /api/v1/admin/plans (§9.3) — I3: the public catalogue is the unchanged control", () => {
  it("serves the same seed on GET /api/v1/plans with no externalRefs", async () => {
    const response = await getPublicPlans(publicListRequest());

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text, "the public §3.1 catalogue must not serve externalRefs").not.toContain(
      "externalRefs"
    );
    expect(text).not.toContain("cashfree");

    const body = JSON.parse(text) as { data: ReadonlyArray<{ key: string }> };
    expect(body.data.map((plan) => plan.key)).toContain("starter");
  });
});

describe("GET /api/v1/admin/plans (§9.3) — I4: the admin label guards the list", () => {
  it("answers 401 authentication_required when no session cookie is presented", async () => {
    const response = await getAdminPlans(adminListRequest(undefined));

    expect(response.status).toBe(401);
    // Appendix A.1's missing-credential code for the admin label; `unauthenticated`
    // belongs to the base table and is not what `adminAuthStage()` emits.
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("authentication_required");
  });
});

describe("GET /api/v1/admin/plans (§9.3) — I5: includeInactive widens to retired tiers", () => {
  it("hides the retired tier by default and serves it with includeInactive=true", async () => {
    const defaultResponse = await getAdminPlans(adminListRequest(admin));
    expect(defaultResponse.status).toBe(200);
    const defaultBody = (await defaultResponse.json()) as ServedBody;
    expect(defaultBody.data.map((plan) => plan.key)).not.toContain("legacy");

    const widenedResponse = await getAdminPlans(adminListRequest(admin, "?includeInactive=true"));
    expect(widenedResponse.status).toBe(200);
    const widenedBody = (await widenedResponse.json()) as ServedBody;
    expect(widenedBody.data.map((plan) => plan.key)).toContain("legacy");
  });
});

/**
 * A third active tier whose price ref carries a **stored** `meta` — a key
 * `externalRefSchema` (`@/server/plans/plans`) does not declare.
 *
 * The seed path (`seedPlans`) parses the catalogue, so an extra key cannot
 * arrive through it; this document is inserted into the collection as the
 * stored state that a widened schema, a migration or a hand fix leaves behind.
 * The cast is the fixture's whole point: the factory is a plain-object builder,
 * so nothing rejects the extra key on the way to the collection.
 *
 * @returns A valid plan document carrying one ref with an undeclared `meta`.
 */
function storedMetaTier(): Plan {
  return makePlan({
    key: "probe-meta",
    name: "Probe meta",
    tierRank: 2,
    active: true,
    prices: [
      makePrice({
        priceKey: "probe-meta-inr",
        externalRefs: [
          { ...SEEDED_REF, meta: { linkedAt: "stored" } },
        ] as unknown as Plan["prices"][number]["externalRefs"],
      }),
    ],
  });
}

/** The stored plan document as the anti-vacuity guard reads it back. */
interface StoredProbeTier {
  readonly prices: ReadonlyArray<{
    readonly externalRefs: ReadonlyArray<{ readonly meta?: unknown }>;
  }>;
}

describe("GET /api/v1/admin/plans (§9.3) — I6: a STORED externalRefs.meta is stripped", () => {
  afterAll(async () => {
    await app.db.collection(COLLECTIONS.plans).deleteOne({ key: "probe-meta" });
  });

  it("serves the stored ref with exactly the schema §14.1 keys and no banned key anywhere", async () => {
    await app.db.collection(COLLECTIONS.plans).insertOne({ ...storedMetaTier() });

    // The fixture really reaches the collection with the extra key: a strip
    // that happened on the way *in* would make every assertion below vacuous.
    const stored = await app.db
      .collection(COLLECTIONS.plans)
      .findOne<StoredProbeTier>({ key: "probe-meta" });
    expect(stored, "the stored `probe-meta` tier must be readable").not.toBeNull();
    expect(
      stored?.prices[0]?.externalRefs[0]?.meta,
      "this case proves nothing unless the stored ref carries the extra `meta`"
    ).toEqual({ linkedAt: "stored" });

    const response = await getAdminPlans(adminListRequest(admin));
    expect(response.status).toBe(200);
    const body = (await response.json()) as ServedBody;

    const probe = body.data.find((plan) => plan.key === "probe-meta");
    expect(probe, "the admin list must serve the stored `probe-meta` tier").toBeDefined();
    const price = probe?.prices.find((entry) => entry.priceKey === "probe-meta-inr");
    expect(price, "the served plan must carry its `probe-meta-inr` price").toBeDefined();

    const refs = price?.externalRefs;
    expect(Array.isArray(refs), "the admin list must serve prices[].externalRefs").toBe(true);
    expect(refs).toHaveLength(1);

    const ref = refs?.[0] ?? {};
    expect(
      Object.keys(ref).sort(),
      "a served externalRef must carry exactly the schema §14.1 keys, even when the stored ref carries a `meta`"
    ).toEqual(REF_KEYS);
    expect(ref, "the stored `meta` must be stripped from the served ref").toEqual(SEEDED_REF);
    expect(
      bannedKeyPaths(body),
      "the admin plan list must never return a banned key; a stored `meta` must be stripped before the wire"
    ).toEqual([]);
  });
});
