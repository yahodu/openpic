import { randomUUID } from "node:crypto";

import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as createAdminInvitation } from "@/app/api/v1/admin/invitations/route";
import { POST as acceptInvitation } from "@/app/api/v1/me/invitations/[invitationId]/accept/route";
import { COLLECTIONS } from "@/server/db/collections";

import { startTestApp, makeIdentity, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I4 — platform-admin invitations: create, audit, accept, and the 2FA gate that
 * survives acceptance (OP-143, contract §9.1 + §9.2 + §2.3, schema §13.6).
 *
 * §9.2's `POST /admin/invitations` is the **only** way to gain the platform role.
 * It reuses the unified invitation machinery with `kind: "platform_admin"` and
 * **no tenant** (schema §13.6: "`tenantId`: null for `platform_admin`"), so the
 * durable fact — hashed one-time token, expiry, terminal acceptance — is the same
 * one the co-organizer flow already proves; what this spec adds is the platform
 * half:
 *
 *   - the row is tenantless and the `201` carries no token-shaped key;
 *   - exactly one `auditLogs` row records the privileged act, with
 *     `actor.kind: "admin"` (§20.2's audit union) and **no** contact or secret;
 *   - acceptance flips `userProfiles.platformRole` to `"admin"` — and the new
 *     admin is still refused every admin route with `403 admin_2fa_required`
 *     until 2FA is enrolled, because role and second factor are separate facts
 *     (§0.3).
 *
 * The idempotency arms are here because §0.9 lists this route as one of the
 * twelve that **REQUIRE** an `Idempotency-Key`: an absent key is
 * `400 idempotency_key_required`, and a replay returns the first answer instead
 * of minting a second invitation.
 */

/** The created invitation, as these cases read it. */
interface InvitationResponse {
  readonly id?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly expiresAt?: string;
}

/** One `auditLogs` row, as these cases read it. */
interface AuditRow {
  readonly actor?: { readonly kind?: string; readonly id?: string };
  readonly action?: string;
  readonly target?: { readonly kind?: string; readonly id?: string };
  readonly tenantId?: unknown;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reason?: unknown;
  readonly at?: Date;
  readonly expireAt?: Date;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-invitations" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.invitations).deleteMany({});
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
});

/** A fresh client account: the invitee's credential, id and contacts. */
async function aClientAccount(
  prefix: string
): Promise<{ cookie: string; userId: ObjectId; email: string }> {
  const client = await app.signIn(makeIdentity(prefix));
  return { cookie: client.cookie, userId: client.userId, email: client.identity.email };
}

/** Create a platform-admin invitation for an existing account. */
function createInvitationRequest(
  admin: AdminCaller,
  inviteeUserId: ObjectId,
  idempotencyKey?: string | true
): Request {
  return adminRequest("/api/v1/admin/invitations", {
    method: "POST",
    cookie: admin.cookie,
    body: {
      kind: "platform_admin",
      invitee: { kind: "user", userId: inviteeUserId.toHexString() },
    },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  });
}

/** The stored invitation row behind a `201`. */
async function storedInvitation(id: string): Promise<Record<string, unknown> | null> {
  return app.db.collection(COLLECTIONS.invitations).findOne({ _id: new ObjectId(id) });
}

/** Every `auditLogs` row the run wrote. */
async function auditRows(): Promise<AuditRow[]> {
  return (await app.db
    .collection(COLLECTIONS.auditLogs)
    .find({})
    .toArray()) as unknown as AuditRow[];
}

/** Accept an invitation from the invitee's own account. */
function acceptRequest(cookie: string, invitationId: string): Request {
  return adminRequest(`/api/v1/me/invitations/${invitationId}/accept`, {
    method: "POST",
    cookie,
  });
}

/** The caller's stored platform role. */
async function platformRoleOf(userId: ObjectId): Promise<unknown> {
  const profile = await app.db.collection("userProfiles").findOne({ userId });
  return profile?.platformRole;
}

describe("I4: platform-admin invitations (§9.1, §9.2, §2.3)", () => {
  it("I4: creates a tenantless pending invitation and never returns a token", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-create-admin");
    const invitee = await aClientAccount("op143-i4-create-invitee");
    const before = Date.now();

    const response = await createAdminInvitation(
      createInvitationRequest(admin, invitee.userId, true)
    );
    const payload = (await response.json()) as InvitationResponse;
    expect(response.status).toBe(201);

    expectContractResponse(response, payload);
    expect(payload.kind).toBe("platform_admin");
    expect(payload.status).toBe("pending");
    expect(payload.id).toMatch(/^[0-9a-f]{24}$/);
    expect(Object.keys(payload)).not.toContain("token");
    expect(Object.keys(payload)).not.toContain("tokenHash");

    const id = payload.id ?? "";
    const stored = await storedInvitation(id);
    expect(stored).not.toBeNull();
    expect(stored?.kind).toBe("platform_admin");
    expect(stored?.status).toBe("pending");
    // schema §13.6: a platform-admin invitation carries no tenant and no event.
    expect(stored?.tenantId ?? null).toBeNull();
    expect(stored?.eventId ?? null).toBeNull();
    expect(stored?.invitee).toEqual({ kind: "user", userId: invitee.userId.toHexString() });
    expect(String(stored?.invitedByUserId)).toBe(admin.userId.toHexString());
    expect(stored?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored?.tokenHash).not.toBe(id);

    const expiresAt = new Date(String(stored?.expiresAt)).getTime();
    expect(expiresAt).toBeGreaterThan(before);
    expect(expiresAt).toBeLessThan(before + 60 * 86_400_000);
  });

  it("I4: writes one audit row for the invitation with an admin actor and no secret", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-audit-admin");
    const invitee = await aClientAccount("op143-i4-audit-invitee");

    const response = await createAdminInvitation(
      createInvitationRequest(admin, invitee.userId, true)
    );
    const payload = (await response.json()) as InvitationResponse;
    expect(response.status).toBe(201);
    expect(payload.id).toBeTruthy();

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.action).toBe("admin.invitation.sent");
    expect(row?.actor?.kind).toBe("admin");
    expect(row?.actor?.id).toBe(admin.userId.toHexString());
    // §0.15: the actor is fingerprinted, never stored as a raw address.
    expect(JSON.stringify(row)).not.toContain(admin.identity.email);
    expect(JSON.stringify(row)).not.toContain(admin.identity.ip);
    // §20.2's target names the durable fact the mutation created: the
    // invitation, whose id exists whether or not the invitee has an account.
    expect(row?.target).toEqual({ kind: "invitation", id: payload.id });
    expect(row?.tenantId ?? null).toBeNull();
    expect(row?.before).toEqual(expect.any(Object));
    expect(row?.after).toEqual(expect.any(Object));

    // The row is stamped and TTL'd from one instant (schema §20.2, 400 days).
    const at = row?.at instanceof Date ? row.at.getTime() : Number.NaN;
    const expireAt = row?.expireAt instanceof Date ? row.expireAt.getTime() : Number.NaN;
    expect(expireAt - at).toBe(400 * 86_400_000);

    // The written snapshot carries no token hash and no contact: the audit row
    // is readable without becoming a contact list (§0.15).
    expect(JSON.stringify(row)).not.toContain("tokenHash");
    expect(JSON.stringify(row)).not.toContain(invitee.email);
  });

  it("I4: accepting the invitation grants the platform role", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-accept-admin");
    const invitee = await aClientAccount("op143-i4-accept-invitee");

    const created = await createAdminInvitation(
      createInvitationRequest(admin, invitee.userId, true)
    );
    const payload = (await created.json()) as InvitationResponse;
    expect(created.status).toBe(201);
    expect(await platformRoleOf(invitee.userId)).toBe("client");

    const accepted = await acceptInvitation(acceptRequest(invitee.cookie, payload.id ?? ""));
    const decision = (await accepted.json()) as { status?: string; alreadyResolved?: boolean };
    expect(accepted.status).toBe(200);

    expectContractResponse(accepted, decision);
    expect(decision.status).toBe("accepted");
    expect(decision.alreadyResolved).toBe(false);
    expect(await platformRoleOf(invitee.userId)).toBe("admin");
    expect((await storedInvitation(payload.id ?? ""))?.status).toBe("accepted");
  });

  it("I4: a second accept is idempotent and grants nothing further", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-replay-admin");
    const invitee = await aClientAccount("op143-i4-replay-invitee");

    const created = await createAdminInvitation(
      createInvitationRequest(admin, invitee.userId, true)
    );
    const payload = (await created.json()) as InvitationResponse;
    const accepted = await acceptInvitation(acceptRequest(invitee.cookie, payload.id ?? ""));
    expect(accepted.status).toBe(200);

    const replay = await acceptInvitation(acceptRequest(invitee.cookie, payload.id ?? ""));
    const decision = (await replay.json()) as { status?: string; alreadyResolved?: boolean };

    expect(replay.status).toBe(200);
    expect(decision.status).toBe("accepted");
    expect(decision.alreadyResolved).toBe(true);
    expect(await platformRoleOf(invitee.userId)).toBe("admin");
  });

  it("I4: the accepted admin is still refused an admin route until 2FA is enabled", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-2fa-admin");
    const invitee = await aClientAccount("op143-i4-2fa-invitee");

    const created = await createAdminInvitation(
      createInvitationRequest(admin, invitee.userId, true)
    );
    const payload = (await created.json()) as InvitationResponse;
    const accepted = await acceptInvitation(acceptRequest(invitee.cookie, payload.id ?? ""));
    expect(accepted.status).toBe(200);

    // The role is granted; the second factor is not. §0.3 joins them.
    const refused = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: invitee.cookie,
        body: {
          kind: "platform_admin",
          invitee: { kind: "user", userId: admin.userId.toHexString() },
        },
        idempotencyKey: true,
      })
    );
    const refusal = (await refused.json()) as { error: { code: string } };
    expect(refused.status).toBe(403);

    expectContractResponse(refused, refusal);
    expect(refusal.error.code).toBe("admin_2fa_required");
  });

  it("I4: refuses a create without an Idempotency-Key and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-nokey-admin");
    const invitee = await aClientAccount("op143-i4-nokey-invitee");

    const response = await createAdminInvitation(createInvitationRequest(admin, invitee.userId));
    const payload = (await response.json()) as { error: { code: string } };
    expect(response.status).toBe(400);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("idempotency_key_required");
    expect(await app.db.collection(COLLECTIONS.invitations).countDocuments({})).toBe(0);
  });

  it("I4: replays a create with the same Idempotency-Key instead of minting a second invitation", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i4-idem-admin");
    const invitee = await aClientAccount("op143-i4-idem-invitee");
    const key = randomUUID();

    const first = await createAdminInvitation(createInvitationRequest(admin, invitee.userId, key));
    const firstBody = (await first.json()) as InvitationResponse;
    expect(first.status).toBe(201);

    const replay = await createAdminInvitation(createInvitationRequest(admin, invitee.userId, key));
    const replayBody = (await replay.json()) as InvitationResponse;

    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(replayBody.id).toBe(firstBody.id);
    expect(await app.db.collection(COLLECTIONS.invitations).countDocuments({})).toBe(1);
  });
});
