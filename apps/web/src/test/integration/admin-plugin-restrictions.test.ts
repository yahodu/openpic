import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as createAdminInvitation } from "@/app/api/v1/admin/invitations/route";
import { POST as acceptInvitation } from "@/app/api/v1/me/invitations/[invitationId]/accept/route";
import { PATCH as patchMe } from "@/app/api/v1/me/route";
import { COLLECTIONS } from "@/server/db/collections";

import { APP_ORIGIN, makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I6 + I7 — the platform role is reachable **only** through the invitation flow
 * (OP-143 §6, contract §9.1 + §9.2).
 *
 * Better Auth's admin plugin ships `/api/auth/admin/set-role` and
 * `/api/auth/admin/create-user`. Left as they are, `set-role` lets a plugin admin
 * hand the role to any account in one request — the exact bypass §9.2's
 * invitation flow (audited, idempotent, notifying) exists to prevent — and
 * `create-user` mints accounts outside the identity hooks that write
 * `userProfiles`.
 *
 * I6 pins the closure at the surface a caller would try: **both** endpoints
 * answer `403` to a client *and* to a fully privileged admin, and no account or
 * role changes. The admin arm is the load-bearing one — a client is already
 * refused by the plugin's own permission check — and it is asserted against a
 * live control: the very same admin can still impersonate, so the plugin is
 * mounted and the admin's plugin role is effective; only these two verbs are
 * refused.
 *
 * I7 then walks every remaining self-promotion route a client has and asserts
 * the same end state: the profile role is still `client` and an admin route still
 * answers `403 forbidden`.
 */

/** The `403`/`422` bodies these cases read. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-plugin" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.invitations).deleteMany({});
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
});

/** POST to the Better Auth surface, as a browser client would. */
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

/** Sign in a fresh identity and make it a 2FA-verified platform admin. */
async function aPlatformAdmin(prefix: string): Promise<{ cookie: string; userId: ObjectId }> {
  const admin = await signInPlatformAdmin(app, prefix);
  return { cookie: admin.cookie, userId: admin.userId };
}

/** The caller's stored platform role. */
async function platformRoleOf(userId: ObjectId): Promise<unknown> {
  const profile = await app.db.collection("userProfiles").findOne({ userId });
  return profile?.platformRole;
}

/** Whether an admin route still refuses the caller. */
async function adminRouteRefusal(cookie: string, invitee: ObjectId): Promise<number> {
  const response = await createAdminInvitation(
    adminRequest("/api/v1/admin/invitations", {
      method: "POST",
      cookie,
      body: { kind: "platform_admin", invitee: { kind: "user", userId: invitee.toHexString() } },
      idempotencyKey: true,
    })
  );
  return response.status;
}

describe("I6: the Better Auth admin plugin cannot grant the platform role (§9.2)", () => {
  it("I6: a client calling /api/auth/admin/set-role is refused and nothing changes", async () => {
    const client = await app.signIn(makeIdentity("op143-i6-client"));

    const response = await authPost(
      "/api/auth/admin/set-role",
      { userId: client.userId.toHexString(), role: "admin" },
      client.cookie
    );

    expect(response.status).toBe(403);
    expect(await platformRoleOf(client.userId)).toBe("client");
    expect(await app.db.collection("user").findOne({ _id: client.userId })).not.toMatchObject({
      role: "admin",
    });
  });

  it("I6: even a 2FA platform admin calling /api/auth/admin/set-role is refused", async () => {
    const admin = await aPlatformAdmin("op143-i6-admin-setrole");
    // The plugin's own gate reads `user.role`; give the admin that role so the
    // refusal below cannot be the plugin's generic permission check.
    await app.db.collection("user").updateOne({ _id: admin.userId }, { $set: { role: "admin" } });
    const target = await app.signIn(makeIdentity("op143-i6-admin-setrole-target"));

    const response = await authPost(
      "/api/auth/admin/set-role",
      { userId: target.userId.toHexString(), role: "admin" },
      admin.cookie
    );

    expect(response.status).toBe(403);
    expect(await platformRoleOf(target.userId)).toBe("client");
    const targetUser = await app.db.collection("user").findOne({ _id: target.userId });
    expect(targetUser?.role ?? null).not.toBe("admin");
  });

  it("I6: even a 2FA platform admin calling /api/auth/admin/create-user is refused", async () => {
    const admin = await aPlatformAdmin("op143-i6-admin-createuser");
    await app.db.collection("user").updateOne({ _id: admin.userId }, { $set: { role: "admin" } });
    const email = "op143-i6-created@example.com";

    const response = await authPost(
      "/api/auth/admin/create-user",
      { email, password: "not-a-real-password-1", name: "Created By Admin", role: "admin" },
      admin.cookie
    );

    expect(response.status).toBe(403);
    expect(await app.db.collection("user").countDocuments({ email })).toBe(0);
  });

  it("I6: the same admin's plugin privilege still works elsewhere, so the refusals are the two verbs", async () => {
    const admin = await aPlatformAdmin("op143-i6-admin-control");
    await app.db.collection("user").updateOne({ _id: admin.userId }, { $set: { role: "admin" } });
    const target = await app.signIn(makeIdentity("op143-i6-admin-control-target"));

    const impersonation = await authPost(
      "/api/auth/admin/impersonate-user",
      { userId: target.userId.toHexString() },
      admin.cookie
    );

    expect(impersonation.status).toBe(200);
  });
});

describe("I7: a client cannot self-promote by any route (§9.1, §9.2)", () => {
  it("I7: every self-promotion attempt leaves the caller a client and refused by admin routes", async () => {
    const client = await app.signIn(makeIdentity("op143-i7-client"));
    const other = await app.signIn(makeIdentity("op143-i7-other"));

    // 1. The plugin verb that would hand out the role.
    const setRole = await authPost(
      "/api/auth/admin/set-role",
      { userId: client.userId.toHexString(), role: "admin" },
      client.cookie
    );
    expect(setRole.status).toBe(403);

    // 2. The plugin verb that would mint an account with the role.
    const createUser = await authPost(
      "/api/auth/admin/create-user",
      {
        email: "op143-i7-self@example.com",
        password: "not-a-real-password-2",
        name: "Self Promoted",
        role: "admin",
      },
      client.cookie
    );
    expect(createUser.status).toBe(403);

    // 3. The profile route: the role is a camera field, refused as forbidden_field.
    const patch = await patchMe(
      adminRequest("/api/v1/me", {
        method: "PATCH",
        cookie: client.cookie,
        body: { platformRole: "admin" },
      })
    );
    const patchBody = (await patch.json()) as ErrorBody;
    expectContractResponse(patch, patchBody);
    expect(patch.status).toBe(422);
    expect(patchBody.error.code).toBe("forbidden_field");

    // 4. And the end state, which is what a client actually branches on.
    expect(await platformRoleOf(client.userId)).toBe("client");
    expect(await adminRouteRefusal(client.cookie, other.userId)).toBe(403);
  });

  it("I7: accepting someone else's platform-admin invitation does not promote the caller", async () => {
    const admin = await aPlatformAdmin("op143-i7-invite-admin");
    const invitee = await app.signIn(makeIdentity("op143-i7-invitee"));
    const attacker = await app.signIn(makeIdentity("op143-i7-attacker"));

    const created = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: admin.cookie,
        body: {
          kind: "platform_admin",
          invitee: { kind: "user", userId: invitee.userId.toHexString() },
        },
        idempotencyKey: true,
      })
    );
    const invitation = (await created.json()) as { id?: string };
    expect(created.status).toBe(201);

    const response = await acceptInvitation(
      adminRequest(`/api/v1/me/invitations/${invitation.id ?? ""}/accept`, {
        method: "POST",
        cookie: attacker.cookie,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(403);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("invitation_not_for_you");
    expect(await platformRoleOf(attacker.userId)).toBe("client");
  });
});
