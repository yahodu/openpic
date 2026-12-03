import type { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assertLastAdminTransition } from "@/server/admin/last-admin";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { promoteToPlatformAdmin } from "../helpers/admin-session";

/**
 * I8 — the platform can never lose its last admin (OP-143, contract §9.1).
 *
 * Demoting or banning the only remaining admin locks every `/api/v1/admin/**`
 * route — including the invitation route that is the only way to appoint a
 * replacement — so the transition is refused with `409` and the account is left
 * as it was. The rule is one guard that the admin user/role routes call *before*
 * their write, so it is pinned as a service: given the database and a pending
 * transition, it either resolves or refuses.
 *
 * "Remaining" means **active**: a suspended profile and a banned account are not
 * an admin who can act, so neither one may be counted as the survivor of a
 * demotion. That is the arm most likely to be implemented wrongly (counting
 * `platformRole` rows alone), so it is pinned explicitly.
 */

/** The `AppError` facts a caller branches on. */
interface ErrorFacts {
  readonly code: string;
  readonly status: number;
}

/** A seeded account: its id and its session cookie. */
interface SeededAdmin {
  readonly userId: ObjectId;
  readonly cookie: string;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-last-admin" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection("userProfiles").updateMany({}, { $set: { platformRole: "client" } });
  await app.db.collection("user").updateMany({}, { $set: { banned: false } });
});

/** A fresh account, promoted to platform admin. */
async function anAdmin(prefix: string): Promise<SeededAdmin> {
  const signedIn = await app.signIn(makeIdentity(prefix));
  await promoteToPlatformAdmin(app, signedIn.userId, { twoFactor: false });
  return { userId: signedIn.userId, cookie: signedIn.cookie };
}

/** Mark an account banned, the way the ban route leaves it. */
async function ban(userId: ObjectId): Promise<void> {
  await app.db.collection("user").updateOne({ _id: userId }, { $set: { banned: true } });
}

/** Mark a profile suspended, the way a tenancy/admin action leaves it. */
async function suspend(userId: ObjectId): Promise<void> {
  await app.db.collection("userProfiles").updateOne({ userId }, { $set: { status: "suspended" } });
}

/** Run the guard and return the facts of the refusal it produced, if any. */
async function transition(
  targetUserId: ObjectId,
  change: "demote" | "ban"
): Promise<ErrorFacts | null> {
  try {
    await assertLastAdminTransition(app.db, { targetUserId, change });
    return null;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && "status" in error) {
      const { code, status } = error as { readonly code: unknown; readonly status: unknown };
      return { code: String(code), status: Number(status) };
    }
    throw error;
  }
}

/** The stored platform role of an account. */
async function platformRoleOf(userId: ObjectId): Promise<unknown> {
  const profile = await app.db.collection("userProfiles").findOne({ userId });
  return profile?.platformRole;
}

/** The two ways an admin stops being able to act, and how each is stored. */
const NOT_ACTIVE_TRANSITIONS: ReadonlyArray<
  readonly [string, (userId: ObjectId) => Promise<void>]
> = [
  ["a banned account", ban],
  ["a suspended profile", suspend],
];

describe("I8: the last remaining admin cannot be demoted or banned (§9.1)", () => {
  it("I8: refuses to demote the only active admin with 409 last_admin", async () => {
    const only = await anAdmin("op143-i8-demote");

    expect(await transition(only.userId, "demote")).toEqual({ code: "last_admin", status: 409 });
    expect(await platformRoleOf(only.userId)).toBe("admin");
  });

  it("I8: refuses to ban the only active admin with 409 last_admin", async () => {
    const only = await anAdmin("op143-i8-ban");

    expect(await transition(only.userId, "ban")).toEqual({ code: "last_admin", status: 409 });
    expect(await platformRoleOf(only.userId)).toBe("admin");
  });

  it("I8: allows demoting one of two active admins", async () => {
    const first = await anAdmin("op143-i8-two-first");
    const second = await anAdmin("op143-i8-two-second");

    expect(await transition(first.userId, "demote")).toBeNull();
    expect(await platformRoleOf(first.userId)).toBe("admin");
    expect(await platformRoleOf(second.userId)).toBe("admin");
  });

  it("I8: allows demoting an account that is not an admin at all", async () => {
    await anAdmin("op143-i8-survivor");
    const client = await app.signIn(makeIdentity("op143-i8-client"));

    expect(await transition(client.userId, "demote")).toBeNull();
  });

  it.each(NOT_ACTIVE_TRANSITIONS)(
    "I8: does not count %s as a remaining admin",
    async (_label, disable) => {
      const acting = await anAdmin("op143-i8-disabled");
      const disabled = await anAdmin("op143-i8-disabled-survivor");
      await disable(disabled.userId);

      expect(await transition(acting.userId, "demote")).toEqual({
        code: "last_admin",
        status: 409,
      });
    }
  );
});
