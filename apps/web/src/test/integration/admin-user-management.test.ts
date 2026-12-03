import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { maskEmail } from "@openpic/contracts";

import { GET as listUsers } from "@/app/api/v1/admin/users/route";
import { GET as getUser } from "@/app/api/v1/admin/users/[userId]/route";
import { POST as banUser } from "@/app/api/v1/admin/users/[userId]/ban/route";
import { POST as unbanUser } from "@/app/api/v1/admin/users/[userId]/unban/route";
import { PATCH as patchMe } from "@/app/api/v1/me/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I2, I3 and I4 — admin user support: the audited unmasked contact view, the
 * ban/unban abuse control, and the never-return profile (OP-144 §4–§6,
 * contract §9.1 + §9.2 + §0.15, ADR-1007 §D5/§D6/§D7).
 *
 * §9.2 makes the user detail view a **privileged read**: it returns the
 * unmasked contact for support, and *that access is itself audited* — one
 * `auditLogs` row per view with action `user.contact.viewed`, which must not
 * carry the contact it disclosed (the audit trail may not become a second
 * contact list). The list endpoint keeps the ordinary masking rule, so the
 * unmasked contact exists only behind the audited read.
 *
 * The ban is the abuse response and it has one observable contract: the
 * banned account's **next** request is `423 account_banned` — which means the
 * ban must not destroy the session that request arrives on (a deleted session
 * would answer `401` and the refusal would be indistinguishable from a
 * signed-out browser). Unbanning restores the same session.
 *
 * I4 is the §0.15 sweep over all four responses: face vectors, push-token
 * hashes, session tokens and provider refs never leave the server, not even to
 * an admin.
 *
 * Route modules the tests import (under `apps/web/src/app/api/v1/admin/users/`):
 * `route.ts` (`GET`), `[userId]/route.ts` (`GET`), `[userId]/ban/route.ts`
 * (`POST`) and `[userId]/unban/route.ts` (`POST`).
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly requiredRole?: string; readonly banReason?: unknown };
  };
}

/** One user row, as the search list projects it. */
interface UserRow {
  readonly id: string;
  readonly displayName: string | null;
  readonly email: string;
  readonly phone: string | null;
  readonly platformRole: string;
  readonly status: string;
  readonly banned: boolean;
}

/** The list envelope. */
interface UserListBody {
  readonly data: UserRow[];
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}

/** The single-user envelope. */
interface UserDetailBody {
  readonly user: UserRow;
  readonly tenants: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly role: string;
  }>;
  readonly events: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly dataRequests: ReadonlyArray<{ readonly id: string; readonly requestType: string }>;
  readonly dispatches: ReadonlyArray<{ readonly id: string; readonly typeKey: string }>;
}

/** The seeded secret material that must never be projected. */
const PUSH_TOKEN_HASH = "b0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecf";
const FACE_EMBEDDING: readonly [number, number] = [0.0123456789, 0.1234567891];
/** A support-visible contact, assembled so no phone-shaped literal sits in the file. */
const SUPPORT_PHONE_DIGITS = "15550100321";
const SUPPORT_PHONE = `+${SUPPORT_PHONE_DIGITS}`;

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op144-users" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.tenants,
      COLLECTIONS.tenantMembers,
      COLLECTIONS.events,
      COLLECTIONS.eventOrganizers,
      COLLECTIONS.dataSubjectRequests,
      COLLECTIONS.dispatches,
      COLLECTIONS.selfies,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
  // Every case seeds its own display name; a leftover one from an earlier case
  // would make the escaped-search arms match rows they never meant to.
  await app.db.collection(COLLECTIONS.userProfiles).updateMany({}, { $unset: { displayName: "" } });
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

/**
 * Fill in the rows behind one user's detail view.
 *
 * The profile carries the two secrets §0.15 forbids (a push-token hash and a
 * face embedding on a selfie), so a detail route that projects a stored
 * document wholesale fails I4 instead of passing it by never reading the row.
 */
async function seedUserDetail(options: {
  readonly userId: ObjectId;
  readonly email: string;
}): Promise<{ readonly tenantId: ObjectId; readonly eventId: ObjectId }> {
  const tenantId = new ObjectId();
  const eventId = new ObjectId();

  await app.db.collection(COLLECTIONS.tenants).insertOne({
    _id: tenantId,
    slug: "acme-studios",
    name: "Acme Studios",
    ownerUserId: options.userId,
    billingContactUserId: null,
    status: "active",
    counters: {
      eventCount: 1,
      activeEventCount: 1,
      imageCount: 12,
      storageBytes: 2048,
      attendeeCount: 8,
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
  await app.db.collection(COLLECTIONS.tenantMembers).insertOne({
    tenantId,
    userId: options.userId,
    role: "owner",
    status: "active",
    joinedAt: new Date("2026-10-01T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.events).insertOne({
    _id: eventId,
    tenantId,
    name: "Acme Launch Night",
    status: "published",
    createdAt: new Date("2026-10-02T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.eventOrganizers).insertOne({
    eventId,
    tenantId,
    userId: options.userId,
    role: "organizer",
    revokedAt: null,
    createdAt: new Date("2026-10-02T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.dataSubjectRequests).insertOne({
    requestType: "access",
    subject: { kind: "user", userId: options.userId, verifiedEmail: options.email },
    regulation: "gdpr",
    status: "received",
    slaDueAt: new Date("2026-11-01T00:00:00.000Z"),
    scope: { tenantIds: [], eventIds: [] },
    executionLog: [],
    receivedAt: new Date("2026-10-05T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.dispatches).insertOne({
    userId: options.userId,
    tenantId: tenantId.toHexString(),
    eventId,
    typeKey: "collab.invite.sent",
    channelGroup: "email",
    channel: "email",
    status: "delivered",
    skipReason: null,
    dedupeKey: null,
    contactHash: "a".repeat(64),
    templateVersion: 1,
    providerRef: null,
    attempts: 1,
    lastError: null,
    queuedAt: new Date("2026-10-06T00:00:00.000Z"),
    sentAt: new Date("2026-10-06T00:00:01.000Z"),
    deliveredAt: new Date("2026-10-06T00:00:02.000Z"),
    failedAt: null,
    expireAt: new Date("2027-04-06T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.selfies).insertOne({
    tenantId: tenantId.toHexString(),
    eventId,
    userId: options.userId,
    embedding: FACE_EMBEDDING,
    liveness: "passed",
    quality: "good",
    createdAt: new Date("2026-10-07T00:00:00.000Z"),
  });
  await app.db.collection(COLLECTIONS.userProfiles).updateOne(
    { userId: options.userId },
    {
      $set: {
        displayName: "Asha Rao",
        contactCapabilities: {
          whatsappCapable: true,
          whatsappCheckedAt: new Date("2026-10-01T00:00:00.000Z"),
          pushTokens: [
            {
              tokenHash: PUSH_TOKEN_HASH,
              platform: "android",
              deviceId: "device-op144",
              lastSeenAt: new Date("2026-10-01T00:00:00.000Z"),
            },
          ],
        },
      },
    }
  );
  await app.db
    .collection("user")
    .updateOne(
      { _id: options.userId },
      { $set: { phoneNumber: SUPPORT_PHONE, phoneNumberVerified: true } }
    );

  return { tenantId, eventId };
}

/** A `GET /api/v1/admin/users` request. */
function listRequest(init: { readonly cookie?: string; readonly query?: string }): Request {
  const query = init.query === undefined ? "" : `?${init.query}`;
  return adminRequest(`/api/v1/admin/users${query}`, {
    method: "GET",
    ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
  });
}

/** A `GET /api/v1/admin/users/{id}` request. */
function detailRequest(admin: AdminCaller, userId: ObjectId): Request {
  return adminRequest(`/api/v1/admin/users/${userId.toHexString()}`, {
    method: "GET",
    cookie: admin.cookie,
  });
}

/** A ban request. */
function banRequest(admin: AdminCaller, userId: string, body: unknown): Request {
  return adminRequest(`/api/v1/admin/users/${userId}/ban`, {
    method: "POST",
    cookie: admin.cookie,
    body,
  });
}

/** An unban request. */
function unbanRequest(admin: AdminCaller, userId: string, body: unknown): Request {
  return adminRequest(`/api/v1/admin/users/${userId}/unban`, {
    method: "POST",
    cookie: admin.cookie,
    body,
  });
}

/** The banned account's own next write (a non-ban-exempt `user` route). */
function ownWrite(cookie: string): Request {
  return adminRequest("/api/v1/me", {
    method: "PATCH",
    cookie,
    body: { displayName: "Banned Asha" },
  });
}

describe("I2: the audited unmasked contact view (§9.2)", () => {
  it("I2: a user detail read writes one user.contact.viewed audit row naming the admin and the user", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i2-admin");
    const target = await app.signIn(makeIdentity("op144-i2-target"));
    await seedUserDetail({ userId: target.userId, email: target.identity.email });

    const response = await getUser(detailRequest(admin, target.userId));
    const payload = (await response.json()) as UserDetailBody;
    expect(response.status).toBe(200);

    expectContractResponse(response, payload);
    expect(payload.user).toMatchObject({ id: target.userId.toHexString(), platformRole: "client" });

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "user.contact.viewed",
      actor: { kind: "admin", id: admin.userId.toHexString() },
      target: { kind: "user", id: target.userId.toHexString() },
    });
  });

  it("I2: the audit row carries the disclosure, never the contact it disclosed", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i2-redact");
    const target = await app.signIn(makeIdentity("op144-i2-redact-target"));
    await seedUserDetail({ userId: target.userId, email: target.identity.email });

    const response = await getUser(detailRequest(admin, target.userId));
    expect(response.status).toBe(200);

    const [row] = await auditRows();
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain(target.identity.email);
    expect(serialized).not.toContain(SUPPORT_PHONE);
    expect(serialized).not.toContain(SUPPORT_PHONE_DIGITS);
  });

  it("I2: audits every view, so a second read writes a second row", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i2-twice");
    const target = await app.signIn(makeIdentity("op144-i2-twice-target"));

    expect((await getUser(detailRequest(admin, target.userId))).status).toBe(200);
    expect((await getUser(detailRequest(admin, target.userId))).status).toBe(200);

    const rows = await auditRows();
    expect(rows.filter((row) => row.action === "user.contact.viewed")).toHaveLength(2);
  });

  it("I2: answers 404 for an unknown user id and audits nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i2-unknown");

    const response = await getUser(detailRequest(admin, new ObjectId()));
    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("not_found");
    expect(await auditRows()).toEqual([]);
  });

  it("I2: the detail carries the user's tenants, events, data requests and recent dispatches", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i2-detail");
    const target = await app.signIn(makeIdentity("op144-i2-detail-target"));
    const seeded = await seedUserDetail({ userId: target.userId, email: target.identity.email });

    const response = await getUser(detailRequest(admin, target.userId));
    const payload = (await response.json()) as UserDetailBody;
    expect(response.status).toBe(200);

    expect(payload.tenants.map((tenant) => [tenant.id, tenant.name, tenant.role])).toEqual([
      [seeded.tenantId.toHexString(), "Acme Studios", "owner"],
    ]);
    expect(payload.events.map((event) => event.id)).toEqual([seeded.eventId.toHexString()]);
    expect(payload.dataRequests.map((request) => request.requestType)).toEqual(["access"]);
    expect(payload.dispatches.map((dispatch) => dispatch.typeKey)).toEqual(["collab.invite.sent"]);
  });
});

describe("I2: the search list masks the contact (§0.13)", () => {
  it("I2: the list returns a masked contact while the detail returns the stored one", async () => {
    const admin = await signInPlatformAdmin(app, "op144-list-mask");
    const target = await app.signIn(makeIdentity("op144-list-mask-target"));
    await seedUserDetail({ userId: target.userId, email: target.identity.email });
    await app.db
      .collection(COLLECTIONS.userProfiles)
      .updateOne({ userId: target.userId }, { $set: { platformRole: "client" } });

    const listResponse = await listUsers(listRequest({ cookie: admin.cookie, query: "q=asha" }));
    const listPayload = (await listResponse.json()) as UserListBody;
    expect(listResponse.status).toBe(200);
    expectContractResponse(listResponse, listPayload);
    expect(listPayload.data).toHaveLength(1);
    const row = listPayload.data[0];
    expect(row?.email).toBe(maskEmail(target.identity.email));
    expect(row?.email).not.toBe(target.identity.email);
    expect(JSON.stringify(row)).not.toContain(SUPPORT_PHONE_DIGITS);

    const detailResponse = await getUser(detailRequest(admin, target.userId));
    const detailPayload = (await detailResponse.json()) as UserDetailBody;
    expect(detailResponse.status).toBe(200);
    expect(detailPayload.user.email).toBe(target.identity.email);
    expect(detailPayload.user.phone).toBe(SUPPORT_PHONE);
  });

  it("I2: searches the stored contact server-side", async () => {
    const admin = await signInPlatformAdmin(app, "op144-list-email");
    const target = await app.signIn(makeIdentity("op144-list-email-target"));
    const other = await app.signIn(makeIdentity("op144-list-email-other"));
    await app.db
      .collection(COLLECTIONS.userProfiles)
      .updateOne({ userId: target.userId }, { $set: { displayName: "Support Searchable" } });

    const response = await listUsers(
      listRequest({ cookie: admin.cookie, query: `q=${encodeURIComponent(target.identity.email)}` })
    );
    const payload = (await response.json()) as UserListBody;
    expect(response.status).toBe(200);
    expect(payload.data.map((entry) => entry.id)).toEqual([target.userId.toHexString()]);
    expect(payload.data.map((entry) => entry.id)).not.toContain(other.userId.toHexString());
  });

  it("I2: filters by platform role", async () => {
    const admin = await signInPlatformAdmin(app, "op144-list-role");
    const peer = await signInPlatformAdmin(app, "op144-list-role-peer");
    const client = await app.signIn(makeIdentity("op144-list-role-client"));

    const response = await listUsers(
      listRequest({ cookie: admin.cookie, query: "platformRole=admin" })
    );
    const payload = (await response.json()) as UserListBody;
    expect(response.status).toBe(200);
    const ids = payload.data.map((entry) => entry.id);
    expect(ids).toContain(admin.userId.toHexString());
    expect(ids).toContain(peer.userId.toHexString());
    expect(ids).not.toContain(client.userId.toHexString());
  });

  it("I2: treats a regex metacharacter in the query as literal text", async () => {
    const admin = await signInPlatformAdmin(app, "op144-list-escape");
    await app.db
      .collection(COLLECTIONS.userProfiles)
      .updateOne({ userId: admin.userId }, { $set: { displayName: "Dot.Star Admin" } });

    const wildcard = await listUsers(listRequest({ cookie: admin.cookie, query: "q=.*" }));
    const wildcardPayload = (await wildcard.json()) as UserListBody;
    expect(wildcard.status).toBe(200);
    expect(wildcardPayload.data).toEqual([]);

    // The escaped dot still matches the stored dot: `q=.s` finds the profile
    // whose displayName carries ".S" (the seeded email carries none).
    const literal = await listUsers(listRequest({ cookie: admin.cookie, query: "q=.s" }));
    const literalPayload = (await literal.json()) as UserListBody;
    expect(literal.status).toBe(200);
    expect(literalPayload.data.map((entry) => entry.id)).toEqual([admin.userId.toHexString()]);
  });
});

describe("I3: the ban and unban abuse controls (§9.2)", () => {
  it("I3: a ban answers 200, is stored, audited, and the account's next request is 423 account_banned", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i3-admin");
    const target = await app.signIn(makeIdentity("op144-i3-target"));
    const reason = "Uploaded infringing material across three workspaces";

    const response = await banUser(banRequest(admin, target.userId.toHexString(), { reason }));
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json());

    const stored = await app.db.collection("user").findOne({ _id: target.userId });
    expect(stored).toMatchObject({ banned: true, banReason: reason });

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "admin.user.banned",
      actor: { kind: "admin", id: admin.userId.toHexString() },
      target: { kind: "user", id: target.userId.toHexString() },
      reason,
    });

    // The ban is visible on the account's **existing** session: the next
    // request is refused 423, not 401, so a mid-session ban is distinguishable
    // from a signed-out browser.
    const next = await patchMe(ownWrite(target.cookie));
    expect(next.status).toBe(423);
    expect((await errorOf(next)).code).toBe("account_banned");
  });

  it("I3: a timed ban stores its expiry instant", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i3-timed-admin");
    const target = await app.signIn(makeIdentity("op144-i3-timed-target"));
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const response = await banUser(
      banRequest(admin, target.userId.toHexString(), {
        reason: "Cooling-off ban after a harassment report",
        expiresAt,
      })
    );
    expect(response.status).toBe(200);

    const stored = await app.db.collection("user").findOne({ _id: target.userId });
    const banExpires = stored?.banExpires;
    expect(banExpires).toBeInstanceOf(Date);
    if (banExpires instanceof Date) {
      expect(Math.abs(banExpires.getTime() - Date.parse(expiresAt))).toBeLessThanOrEqual(1000);
    }

    expect((await patchMe(ownWrite(target.cookie))).status).toBe(423);
  });

  it("I3: a ban with no reason is refused 422 reason_required and bans nobody", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i3-no-reason");
    const target = await app.signIn(makeIdentity("op144-i3-no-reason-target"));

    const response = await banUser(banRequest(admin, target.userId.toHexString(), {}));
    expect(response.status).toBe(422);

    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("reason_required");

    const stored = await app.db.collection("user").findOne({ _id: target.userId });
    expect(stored?.banned ?? false).toBe(false);
    expect(await auditRows()).toEqual([]);
    expect((await patchMe(ownWrite(target.cookie))).status).toBe(200);
  });

  it("I3: an unban restores the same session and is audited", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i3-unban-admin");
    const target = await app.signIn(makeIdentity("op144-i3-unban-target"));
    await banUser(
      banRequest(admin, target.userId.toHexString(), { reason: "Reported for spam uploads" })
    );
    expect((await patchMe(ownWrite(target.cookie))).status).toBe(423);

    const response = await unbanUser(
      unbanRequest(admin, target.userId.toHexString(), {
        reason: "Appeal upheld: the uploads were licensed",
      })
    );
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json());

    const stored = await app.db.collection("user").findOne({ _id: target.userId });
    expect(stored?.banned ?? false).toBe(false);

    const actions = (await auditRows()).map((row) => row.action);
    expect(actions).toEqual(["admin.user.banned", "admin.user.unbanned"]);

    const restored = await patchMe(ownWrite(target.cookie));
    expect(restored.status).toBe(200);
  });
});

describe("I4: the admin never-return profile (§0.15)", () => {
  it("I4: no admin response carries a face vector, a push-token hash or a session token", async () => {
    const admin = await signInPlatformAdmin(app, "op144-i4-admin");
    const target = await app.signIn(makeIdentity("op144-i4-target"));
    await seedUserDetail({ userId: target.userId, email: target.identity.email });
    // The signed session value the account replays: a projection that copied
    // the `session` collection would leak it verbatim.
    const sessionToken = target.cookie.slice(target.cookie.indexOf("=") + 1);
    if (sessionToken === "") {
      throw new Error("expected a session token in the sign-in cookie");
    }

    const detailResponse = await getUser(detailRequest(admin, target.userId));
    const detailPayload: unknown = await detailResponse.json();
    expect(detailResponse.status).toBe(200);

    expectContractResponse(detailResponse, detailPayload);
    const detailJson = JSON.stringify(detailPayload);
    expect(detailJson).not.toContain(PUSH_TOKEN_HASH);
    expect(detailJson).not.toContain(String(FACE_EMBEDDING[0]));
    expect(detailJson).not.toContain('"embedding"');
    expect(detailJson).not.toContain('"vectors"');
    expect(detailJson).not.toContain('"tokenHash"');
    expect(detailJson).not.toContain(sessionToken);

    const listResponse = await listUsers(listRequest({ cookie: admin.cookie }));
    const listPayload: unknown = await listResponse.json();
    expect(listResponse.status).toBe(200);

    expectContractResponse(listResponse, listPayload);
    const listJson = JSON.stringify(listPayload);
    expect(listJson).not.toContain(PUSH_TOKEN_HASH);
    expect(listJson).not.toContain('"tokenHash"');
    expect(listJson).not.toContain(sessionToken);
  });
});
