import { Collection, ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as listAdminTenants } from "@/app/api/v1/admin/tenants/route";
import {
  GET as getAdminTenant,
  PATCH as patchAdminTenant,
} from "@/app/api/v1/admin/tenants/[tenantId]/route";
import { GET as listAdminUsers } from "@/app/api/v1/admin/users/route";
import {
  GET as getAdminUser,
  PATCH as patchAdminUser,
} from "@/app/api/v1/admin/users/[userId]/route";
import { POST as banAdminUser } from "@/app/api/v1/admin/users/[userId]/ban/route";
import { POST as unbanAdminUser } from "@/app/api/v1/admin/users/[userId]/unban/route";
import { GET as readMe } from "@/app/api/v1/me/route";
import { COLLECTIONS } from "@/server/db/collections";

import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I5, I6, I7 and I8 — who may stop being an admin, and what that costs
 * (OP-144 §8, contract §9.1, ADR-1007 §D8).
 *
 * Three rules meet on `PATCH /admin/users/{userId}` and
 * `POST /admin/users/{userId}/ban`:
 *
 *   - **I6** an admin may not change their **own** platform role (`422`), so a
 *     mis-click cannot quietly drop the account that is reading the screen;
 *   - **I5** the platform may never lose its last active admin: banning the only
 *     one (which is necessarily oneself) is `409 last_admin`. This is the same
 *     guard OP-143 shipped as `assertLastAdminTransition`;
 *   - **I7** a demotion takes effect on the **next** request: the demoted
 *     account keeps a valid session but is `403 forbidden` on every admin route.
 *
 * **I8 is the arm OP-143 could not reach**: the guard is a read followed by a
 * write, so two concurrent demotions of the two remaining admins can both read
 * "2 active" and both commit, leaving **zero** admins. MongoDB's snapshot
 * isolation does not prevent that write skew — a transaction that re-reads
 * after its own write still sees the other transaction's uncommitted profile as
 * an admin. The fix therefore has to serialise the count-check with the write
 * (a process-wide mutex around guard + write, or a compare-and-set on one
 * shared document), and this case fails until it does.
 *
 * The `it.each` at the bottom is the namespaced half of §9.1: **every** admin
 * route this card adds is `admin`-labelled, so an anonymous caller is `401`
 * before it can read or write anything.
 *
 * Route modules the tests import (under `apps/web/src/app/api/v1/admin/`):
 * `tenants/route.ts`, `tenants/[tenantId]/route.ts`, `users/route.ts`,
 * `users/[userId]/route.ts`, `users/[userId]/ban/route.ts` and
 * `users/[userId]/unban/route.ts`.
 */

/** Integration bootstrap and cold-start headroom (the harness pays the replica-set cost once). */
vi.setConfig({ testTimeout: 30_000 });

/** §3.9/§9.1's budget for a serialised admin pair under the concurrency arm. */
const ADMIN_PAIR_BUDGET_MS = 60_000;

/** How long the count barrier waits for the second request before letting the first go. */
const BARRIER_WAIT_MS = 2_000;

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly requiredRole?: string };
  };
}

/** One admin caller and the id of the account the case targets. */
interface AdminPair {
  readonly actor: AdminCaller;
  readonly target: AdminCaller;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op144-guards" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  // A clean roster: every case starts from "everyone is an ordinary client",
  // so the active-admin count is only what the case itself creates.
  await app.db
    .collection(COLLECTIONS.userProfiles)
    .updateMany({}, { $set: { platformRole: "client", status: "active" } });
  await app.db
    .collection("user")
    .updateMany({}, { $set: { banned: false, banReason: null, banExpires: null } });
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
});

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** The audit rows the run wrote. */
async function auditRows(): Promise<Record<string, unknown>[]> {
  return app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
}

/** The stored platform role of an account. */
async function platformRoleOf(userId: ObjectId): Promise<unknown> {
  const profile = await app.db.collection(COLLECTIONS.userProfiles).findOne({ userId });
  return profile?.platformRole;
}

/** The number of accounts that can still act as an admin. */
async function activeAdminCount(): Promise<number> {
  return app.db
    .collection(COLLECTIONS.userProfiles)
    .countDocuments({ platformRole: "admin", status: "active" });
}

/** Two signed-in platform admins. */
async function twoAdmins(prefix: string): Promise<AdminPair> {
  const actor = await signInPlatformAdmin(app, `${prefix}-actor`);
  const target = await signInPlatformAdmin(app, `${prefix}-target`);
  return { actor, target };
}

/** A `PATCH /api/v1/admin/users/{id}` request. */
function patchUser(admin: AdminCaller, userId: ObjectId | string, body: unknown): Request {
  const id = typeof userId === "string" ? userId : userId.toHexString();
  return adminRequest(`/api/v1/admin/users/${id}`, {
    method: "PATCH",
    cookie: admin.cookie,
    body,
  });
}

/** A `POST /api/v1/admin/users/{id}/ban` request. */
function banUser(admin: AdminCaller, userId: ObjectId, body: unknown): Request {
  return adminRequest(`/api/v1/admin/users/${userId.toHexString()}/ban`, {
    method: "POST",
    cookie: admin.cookie,
    body,
  });
}

/** A `GET /api/v1/admin/tenants` request for one caller. */
function adminListRequest(cookie: string): Request {
  return adminRequest("/api/v1/admin/tenants", { method: "GET", cookie });
}

/** What one concurrent transition answered. */
interface TransitionOutcome {
  readonly status: number;
  readonly code: string | null;
}

/** Run one demotion and keep the status plus the refusal code, if any. */
async function demote(admin: AdminCaller, target: AdminCaller): Promise<TransitionOutcome> {
  const response = await patchAdminUser(
    patchUser(admin, target.userId, {
      platformRole: "client",
      reason: "Support reduced the role after an internal review",
    })
  );
  if (response.status < 400) {
    return { status: response.status, code: null };
  }
  return { status: response.status, code: (await errorOf(response)).code };
}

/**
 * Hold the last admin-count read of every in-flight admin transition until two
 * requests have reached it (or {@link BARRIER_WAIT_MS} elapses).
 *
 * The hold is what makes I8 deterministic instead of "usually overlapping": the
 * shipped guard reads the active-admin set, then counts the surviving `user`
 * rows, then writes; two requests that both pass the barrier have both read a
 * two-admin world before either write commits, which is exactly the state a
 * second server process creates in production. A serialised implementation
 * never lets the second request reach the read, so the barrier times out and
 * the pair still answers `[200, 409]`.
 *
 * @returns The restore handle for the patched driver method.
 */
function holdTheAdminCount(): { restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(Collection.prototype, "countDocuments");
  if (descriptor === undefined || typeof descriptor.value !== "function") {
    throw new Error("Collection.prototype.countDocuments is missing");
  }
  const real = descriptor.value as (this: unknown, ...args: unknown[]) => Promise<number>;

  const state = { arrivals: 0, release: (): void => undefined };
  const bothArrived = new Promise<void>((resolve) => {
    state.release = () => {
      resolve();
    };
  });

  const held = function (this: unknown, ...args: unknown[]): Promise<number> {
    const inFlight = real.apply(this, args);
    const collectionName = (this as { readonly collectionName?: unknown }).collectionName;
    if (collectionName !== "user") {
      return inFlight;
    }
    state.arrivals += 1;
    if (state.arrivals >= 2) {
      state.release();
    }
    return Promise.race([
      bothArrived,
      new Promise<void>((resolve) => {
        setTimeout(resolve, BARRIER_WAIT_MS);
      }),
    ]).then(() => inFlight);
  };

  Object.defineProperty(Collection.prototype, "countDocuments", {
    value: held,
    writable: true,
    configurable: true,
  });

  return {
    restore: () => {
      Object.defineProperty(Collection.prototype, "countDocuments", descriptor);
    },
  };
}

describe("I6: an admin cannot change their own role (§9.2)", () => {
  it("I6: refuses a self role change with 422 and leaves the role and the audit log alone", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i6-self");

    const response = await patchAdminUser(
      patchUser(admin, admin.userId, {
        platformRole: "client",
        reason: "Accidental self demotion in the support console",
      })
    );
    expect(response.status).toBe(422);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("validation_failed");

    expect(await platformRoleOf(admin.userId)).toBe("admin");
    expect(await auditRows()).toEqual([]);
  });

  it("I6: still allows the same admin to change another admin's role", async () => {
    const { actor, target } = await twoAdmins("op144-i6-control");

    const response = await patchAdminUser(
      patchUser(actor, target.userId, {
        platformRole: "client",
        reason: "Support reduced the role after an internal review",
      })
    );
    expect(response.status).toBe(200);

    expectContractResponse(response, await response.clone().json());
    expect(await platformRoleOf(target.userId)).toBe("client");
    expect(await platformRoleOf(actor.userId)).toBe("admin");

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "admin.user.role_changed",
      actor: { kind: "admin", id: actor.userId.toHexString() },
      target: { kind: "user", id: target.userId.toHexString() },
    });
    expect(rows[0]?.before).toMatchObject({ platformRole: "admin" });
    expect(rows[0]?.after).toMatchObject({ platformRole: "client" });
  });
});

describe("I5: the platform keeps one active admin (§9.1)", () => {
  it("I5: refuses to ban the only active admin with 409 last_admin", async () => {
    const only = await signInPlatformAdmin(app, "op144-i5-only");

    const response = await banAdminUser(
      banUser(only, only.userId, { reason: "Self ban requested during a support session" })
    );
    expect(response.status).toBe(409);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("last_admin");

    const stored = await app.db.collection("user").findOne({ _id: only.userId });
    expect(stored?.banned ?? false).toBe(false);
    expect(await activeAdminCount()).toBe(1);
    expect(await auditRows()).toEqual([]);
  });

  it("I5: allows banning one admin while another active admin remains", async () => {
    const { actor, target } = await twoAdmins("op144-i5-two");

    const response = await banAdminUser(
      banUser(actor, target.userId, { reason: "Abuse report on a fellow administrator" })
    );
    expect(response.status).toBe(200);

    const stored = await app.db.collection("user").findOne({ _id: target.userId });
    expect(stored?.banned).toBe(true);

    // The surviving admin still reaches the admin surface, so the refusal in
    // the case above is the last-admin rule and not a general ban block.
    const next = await listAdminTenants(adminListRequest(actor.cookie));
    expect(next.status).toBe(200);
  });
});

describe("I7: a demoted admin loses the admin surface on the next call (§9.1)", () => {
  it("I7: answers 403 forbidden on the next admin request while the session still works elsewhere", async () => {
    const { actor, target } = await twoAdmins("op144-i7");

    expect(
      (
        await patchAdminUser(
          patchUser(actor, target.userId, {
            platformRole: "client",
            reason: "Support reduced the role after an internal review",
          })
        )
      ).status
    ).toBe(200);

    const next = await listAdminTenants(adminListRequest(target.cookie));
    expect(next.status).toBe(403);

    expectContractResponse(next, await next.clone().json());
    const error = await errorOf(next);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");

    // The refusal is the role, not a dead credential: the same cookie still
    // reads its own account.
    const me = await readMe(adminRequest("/api/v1/me", { method: "GET", cookie: target.cookie }));
    expect(me.status).toBe(200);
  });
});

describe("I8: two concurrent demotions cannot empty the admin roster (§9.1)", () => {
  it(
    "I8: two concurrent demotions of the last two admins leave exactly one of them an admin",
    async () => {
      const { actor, target } = await twoAdmins("op144-i8");
      const hold = holdTheAdminCount();

      let outcomes: readonly TransitionOutcome[];
      try {
        outcomes = await Promise.all([demote(actor, target), demote(target, actor)]);
      } finally {
        hold.restore();
      }

      const statuses = outcomes.map((outcome) => outcome.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      expect(outcomes.filter((outcome) => outcome.code === "last_admin")).toHaveLength(1);
      expect(await activeAdminCount()).toBe(1);
    },
    ADMIN_PAIR_BUDGET_MS
  );
});

describe("the admin namespace is auth-labelled on every route this card adds (§9.1)", () => {
  /** Every route module this card ships, with one request shape per method. */
  const ADMIN_ROUTES: ReadonlyArray<
    readonly ["GET" | "POST" | "PATCH", string, (request: Request) => Promise<Response>]
  > = [
    ["GET", "/api/v1/admin/tenants", listAdminTenants],
    ["GET", "/api/v1/admin/tenants/:tenantId", getAdminTenant],
    ["PATCH", "/api/v1/admin/tenants/:tenantId", patchAdminTenant],
    ["GET", "/api/v1/admin/users", listAdminUsers],
    ["GET", "/api/v1/admin/users/:userId", getAdminUser],
    ["PATCH", "/api/v1/admin/users/:userId", patchAdminUser],
    ["POST", "/api/v1/admin/users/:userId/ban", banAdminUser],
    ["POST", "/api/v1/admin/users/:userId/unban", unbanAdminUser],
  ];

  it.each(ADMIN_ROUTES)(
    "admin-label: %s %s refuses an anonymous caller with 401 authentication_required",
    async (method, template, handler) => {
      const path = template.replace(/:(?:tenantId|userId)/, new ObjectId().toHexString());
      const request = adminRequest(path, {
        method,
        ...(method === "GET" ? {} : { body: { reason: "Anonymous probe" } }),
      });

      const response = await handler(request);
      expect(response.status).toBe(401);

      expectContractResponse(response, await response.clone().json());
      expect((await errorOf(response)).code).toBe("authentication_required");
    }
  );
});
