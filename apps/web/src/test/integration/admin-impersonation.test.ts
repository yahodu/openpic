import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as billingCheckout } from "@/app/api/v1/tenants/[tenantId]/billing/checkout/route";
import { GET as readMe } from "@/app/api/v1/me/route";
import { COLLECTIONS } from "@/server/db/collections";

import { APP_ORIGIN, makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I5 — audited, time-boxed impersonation that cannot touch money (OP-143 §5,
 * contract §0.3 + §9.1).
 *
 * §9.1 names three duties for impersonation: it is **audited**, **time-boxed
 * (≤ 30 min)**, and **forbidden for billing mutations**. Better Auth's admin
 * plugin already mints the impersonation session (`POST
 * /api/auth/admin/impersonate-user`, `session.impersonatedBy`), so the duties are
 * about what the app does around it:
 *
 *   - the start writes an `auditLogs` row naming the acting admin and the
 *     impersonated account, because a support session that leaves no trace is
 *     indistinguishable from a breach;
 *   - the minted session expires within 30 minutes (the plugin's own default is
 *     60), so a forgotten tab cannot act as the user for an hour;
 *   - the session can still **read** — support must be able to look — but every
 *     billing **mutation** is `403 forbidden`, which is asserted against a
 *     control: the same owner's own session reaches the route and is refused for
 *     its body, not for its credential.
 */

/** A `201`/`4xx` body, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string };
}

/** What the impersonation response needs from these cases. */
interface ImpersonationBody {
  readonly session?: { readonly expiresAt?: string; readonly impersonatedBy?: string };
  readonly user?: { readonly id?: string };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-impersonation" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
  await app.db.collection(COLLECTIONS.tenantMembers).deleteMany({});
});

/** POST to the Better Auth surface, as the browser client would. */
async function authPost(path: string, body: unknown, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (cookie !== undefined) {
    headers.cookie = cookie;
  }
  return app.auth.handler(
    new Request(new URL(path, APP_ORIGIN), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
  );
}

/**
 * The `Cookie:` header the browser would keep after a response: the **last**
 * value set for each cookie name (Better Auth deletes and re-sets the session
 * cookie when it switches identity).
 */
function cookieHeaderOf(response: Response): string {
  const latest = new Map<string, string>();
  for (const setCookie of response.headers.getSetCookie()) {
    const pair = setCookie.split(";")[0] ?? "";
    const name = pair.split("=")[0] ?? "";
    if (name !== "") {
      latest.set(name, pair);
    }
  }
  return [...latest.values()].join("; ");
}

/** Give the admin the Better Auth plugin role the impersonation route checks. */
async function grantPluginAdminRole(userId: ObjectId): Promise<void> {
  await app.db.collection("user").updateOne({ _id: userId }, { $set: { role: "admin" } });
}

/** Seed an active workspace membership, so the tenant and owner gates pass. */
async function seedOwnedWorkspace(userId: ObjectId): Promise<ObjectId> {
  const tenantId = new ObjectId();
  await app.db.collection(COLLECTIONS.tenantMembers).insertOne({
    tenantId,
    userId,
    role: "owner",
    status: "active",
    createdAt: new Date(),
  });
  return tenantId;
}

/** The `auditLogs` rows the run wrote. */
async function auditRows(): Promise<Record<string, unknown>[]> {
  return app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
}

/** Start an impersonation session as the given admin and return its cookie. */
async function impersonate(adminCookie: string, targetUserId: ObjectId): Promise<Response> {
  return authPost(
    "/api/auth/admin/impersonate-user",
    { userId: targetUserId.toHexString() },
    adminCookie
  );
}

describe("I5: audited, time-boxed impersonation (§9.1)", () => {
  it("I5: audits the impersonation start against the acting admin", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i5-audit-admin");
    await grantPluginAdminRole(admin.userId);
    const target = await app.signIn(makeIdentity("op143-i5-audit-target"));

    const response = await impersonate(admin.cookie, target.userId);
    const payload = (await response.json()) as ImpersonationBody;
    expect(response.status).toBe(200);

    // No `expectContractResponse` here: this is Better Auth's own surface
    // (`/api/auth/**`), not a `/api/v1` route, so the §0.12 header set the app
    // pipeline sends is not this handler's to add (ADR-1005 §D1 keeps the auth
    // surface the library's). The audit row below is what §9.1 owes.
    expect(payload.user?.id).toBe(target.userId.toHexString());

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const row = rows[0] as {
      actor?: { kind?: string; id?: string };
      action?: string;
      target?: { kind?: string; id?: string };
      at?: Date;
    };
    expect(row.action).toBe("admin.impersonation.started");
    expect(row.actor).toMatchObject({ kind: "admin", id: admin.userId.toHexString() });
    expect(row.target).toEqual({ kind: "user", id: target.userId.toHexString() });
    expect(row.at).toBeInstanceOf(Date);
  });

  it("I5: time-boxes the impersonation session to at most 30 minutes", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i5-box-admin");
    await grantPluginAdminRole(admin.userId);
    const target = await app.signIn(makeIdentity("op143-i5-box-target"));

    const response = await impersonate(admin.cookie, target.userId);
    expect(response.status).toBe(200);

    const session = await app.db.collection("session").findOne({
      userId: target.userId,
      impersonatedBy: { $exists: true },
    });
    expect(session).not.toBeNull();

    const createdAt = session?.createdAt instanceof Date ? session.createdAt.getTime() : Number.NaN;
    const expiresAt = session?.expiresAt instanceof Date ? session.expiresAt.getTime() : Number.NaN;
    expect(expiresAt - createdAt).toBeGreaterThan(0);
    expect(expiresAt - createdAt).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  it("I5: an impersonated session cannot mutate billing", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i5-billing-admin");
    await grantPluginAdminRole(admin.userId);
    const target = await app.signIn(makeIdentity("op143-i5-billing-target"));
    const tenantId = await seedOwnedWorkspace(target.userId);

    const impersonated = await impersonate(admin.cookie, target.userId);
    expect(impersonated.status).toBe(200);
    const impersonatedCookie = cookieHeaderOf(impersonated);

    const response = await billingCheckout(
      adminRequest(`/api/v1/tenants/${tenantId.toHexString()}/billing/checkout`, {
        method: "POST",
        cookie: impersonatedCookie,
        body: {},
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(403);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("forbidden");
  });

  it("I5: the same owner's own session reaches the billing route, so the 403 is the impersonation block", async () => {
    const target = await app.signIn(makeIdentity("op143-i5-control-target"));
    const tenantId = await seedOwnedWorkspace(target.userId);

    // An empty body is `422 validation_failed` — the point is that it is not a
    // `403`: the tenant and owner gates pass for this credential.
    const response = await billingCheckout(
      adminRequest(`/api/v1/tenants/${tenantId.toHexString()}/billing/checkout`, {
        method: "POST",
        cookie: target.cookie,
        body: {},
        idempotencyKey: true,
      })
    );

    expect(response.status).toBe(422);
  });

  it("I5: an impersonated session can still read", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i5-read-admin");
    await grantPluginAdminRole(admin.userId);
    const target = await app.signIn(makeIdentity("op143-i5-read-target"));

    const impersonated = await impersonate(admin.cookie, target.userId);
    const impersonatedCookie = cookieHeaderOf(impersonated);

    const response = await readMe(
      adminRequest("/api/v1/me", { method: "GET", cookie: impersonatedCookie })
    );

    expect(response.status).toBe(200);
  });
  it("I5: a client cannot impersonate anyone", async () => {
    const client = await app.signIn(makeIdentity("op143-i5-client"));
    const target = await app.signIn(makeIdentity("op143-i5-client-target"));

    const response = await impersonate(client.cookie, target.userId);

    expect(response.status).toBe(403);
    const sessions = app.db.collection("session").find({
      userId: target.userId,
      impersonatedBy: { $exists: true },
    });
    expect(await sessions.toArray()).toEqual([]);
  });
});
