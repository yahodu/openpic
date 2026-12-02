import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DELETE as deletePushToken } from "@/app/api/v1/me/push-tokens/[tokenId]/route";
import {
  GET as listPushTokens,
  POST as registerPushToken,
} from "@/app/api/v1/me/push-tokens/route";
import { POST as probeWhatsAppCapability } from "@/app/api/v1/me/whatsapp-capability:probe/route";
import { COLLECTIONS } from "@/server/db/collections";
import { ensureIndexes } from "@/server/db/indexes";
import {
  createLogger,
  getLogger,
  memoryTransport,
  setLogger,
  type MemoryTransport,
} from "@/server/logging";
import type { ChannelGroup, NotificationType } from "@/server/notifications/notification-types";
import { SEED_NOTIFICATION_TYPES } from "@/server/notifications/notification-types.values";
import { invalidateNotificationTypeCache } from "@/server/notifications/notification-type-cache";
import {
  resolveChannel,
  type ChannelDecision,
  type ResolvePreferences,
} from "@/server/notifications/resolve-channel";
import { seedNotificationTypes } from "@/server/notifications/seed-notification-types";
import { memoryWhatsAppProbe } from "@/server/notifications/whatsapp-capability-probe";

import { body } from "../helpers/auth-requests";
import {
  APP_ORIGIN,
  makeIdentity,
  startTestApp,
  type SignedInUser,
  type TestApp,
} from "../helpers/authed-app";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";

/**
 * Integration / contract — the WhatsApp capability probe and the push-token
 * endpoints (OP-141 I1–I3, contract §1.1 `POST /api/v1/me/whatsapp-capability:probe`,
 * contract §1.2 `GET|POST|DELETE /api/v1/me/push-tokens`, schema §13.2
 * `userProfiles.contactCapabilities`, notification design §1.1 "`mobile` group").
 *
 * The user story: *as a user, I want my WhatsApp reachability detected and my
 * mobile device registered for push so that phase 2 and phase 3 channels work
 * without schema or routing changes.* That "without schema or routing changes"
 * is the whole point of the two surfaces, and each of the three integration
 * stories below measures one half of it:
 *
 * - **I1 — the flip is one write, and the resolver already reads it.** The
 *   probe writes exactly `contactCapabilities.whatsappCapable` +
 *   `whatsappCheckedAt` on the caller's `userProfiles` row. Nothing else moves:
 *   no `notificationPreferences` row, no `notificationTypes` row, no other
 *   profile field. The next `resolveChannel` run — the pure function OP-93
 *   landed — then routes a `mobile`-group type to `whatsapp` for that caller,
 *   while the mobile OTP type stays pinned to `sms` (contract §1.1, the OTP-send
 *   row: `auth.otp.mobile.requested` is pinned to the `sms` channel, never the
 *   `mobile` group, so WhatsApp must never carry an auth secret; notification
 *   design §4.1). Because the resolver is handed the **stored** capability,
 *   this file also proves the round trip: the probe's write, read back from
 *   Mongo, is what changes the decision.
 * - **I2 — a push token is a credential, so only its digest is stored.** The
 *   body's `token` reaches the server exactly once; the persisted document
 *   carries `tokenHash` and the response carries `id`, never the token. One row
 *   per `deviceId` (the card's upsert), `DELETE /{tokenId}` → `204`, and the
 *   token never reaches a log line.
 * - **I3 — both surfaces are phased stubs behind a flag.** With the flag off the
 *   route answers `404 not_found`, for every method and even for a caller who is
 *   otherwise allowed: a stub whose provider does not exist yet must be
 *   indistinguishable from a route that was never deployed, and it must write
 *   nothing on the way out.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * apps/web/src/app/api/v1/me/whatsapp-capability:probe/route.ts
 *   POST /api/v1/me/whatsapp-capability:probe   (auth `user:complete`,
 *                                                rate `write.normal`,
 *                                                flag FEATURE_WHATSAPP)
 * apps/web/src/app/api/v1/me/push-tokens/route.ts
 *   GET|POST /api/v1/me/push-tokens              (auth `user`, flag FEATURE_PUSH)
 * apps/web/src/app/api/v1/me/push-tokens/[tokenId]/route.ts
 *   DELETE /api/v1/me/push-tokens/{tokenId}      (auth `user`, flag FEATURE_PUSH)
 * ```
 *
 * - `@/server/config/feature-flags` `featureEnabled("whatsapp" | "push")` is
 *   the gate; it reads `FEATURE_WHATSAPP` / `FEATURE_PUSH` from `process.env`
 *   **per request** (see `feature-flags.test.ts`), so flipping the variable in
 *   this file flips the route.
 * - `@/server/notifications/whatsapp-capability-probe` owns the
 *   `WhatsAppCapabilityProbe` port, the memory implementation and the
 *   in-process control surface this file drives (`memoryWhatsAppProbe`). The
 *   memory answer is keyed by the caller's `user.phoneNumber` **string, as
 *   stored** (E.164, unchanged), and an unregistered number answers `false` —
 *   a stub must not claim reachability for a number nobody registered. The
 *   real Meta/Novu-backed adapter replaces the memory implementation behind the
 *   same port in a later phase.
 * - The probe answers `200 { whatsappCapable, checkedAt }` — exactly those two
 *   keys, `checkedAt` an ISO-8601 UTC instant that equals the stored
 *   `contactCapabilities.whatsappCheckedAt`.
 * - Push registrations are stored on the same profile row under
 *   `contactCapabilities.pushTokens` (schema §13.2:
 *   `[{ tokenHash, platform, deviceId, lastSeenAt }]`, hashed at rest), reduced
 *   by `@/server/me/push-tokens` `upsertPushToken`.
 * - `GET` answers a **bare JSON array** of `{ id, platform, deviceId,
 *   lastSeenAt }`; `POST` answers `200` with one such element; `DELETE`
 *   answers `204` with no body.
 *
 * ## Assumptions (ADR-1004 §Decision)
 *
 * - **A-1 — `POST` answers `200`, not `201`.** The registration is an upsert
 *   keyed by `deviceId`, so the second call for the same device would have no
 *   new resource to point at; one status keeps the client's retry idempotent.
 * - **A-2 — `id` is an opaque, stable handle, not the token.** This file never
 *   assumes *what* the handle is derived from: it asserts only that it is a
 *   non-empty string, differs between two devices, survives a re-read, works
 *   for `DELETE`, and never equals or contains the raw token. A digest-derived
 *   id and a `deviceId`-derived id both satisfy the contract.
 * - **A-3 — a probe failure is `502 bad_gateway`.** Contract Appendix A has no
 *   row for "the reachability provider is down", and a stub that answered `200`
 *   with a guess would write a capability nobody measured. Nothing is written on
 *   that path, so a retry is safe.
 * - **A-4 — an incomplete account is refused before the probe runs.** The route
 *   is `user:complete` (contract §1.1), so `accountCompletedAt == null` is
 *   `403 account_incomplete` from the shared guard, and the profile keeps
 *   `whatsappCapable: null`.
 * - **A-5 — out of scope here.** Body-shape rejections beyond the three the
 *   contract names (`token`, `platform`, `deviceId`), a per-user registration
 *   cap, re-probe staleness (`whatsappCheckedAt` ageing), and the real
 *   Meta/Novu adapter are not pinned by this card: the contract fixes no
 *   behaviour for them, and this lane ships stubs.
 */

/** The probe route's path (contract §1.1). */
const PROBE_PATH = "/api/v1/me/whatsapp-capability:probe";
/** The push-token collection path (contract §1.2). */
const PUSH_TOKENS_PATH = "/api/v1/me/push-tokens";

/** A `mobile`-group type that is **not** the OTP: a capable caller must move to WhatsApp. */
const MOBILE_TYPE_KEY = "auth.2fa.enabled";
/** The mobile OTP type, pinned to `sms` in the seed (notification §4.1). */
const OTP_TYPE_KEY = "auth.otp.mobile.requested";

/** An ISO-8601 UTC instant with milliseconds, the shape every response field uses. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A 64-character lowercase hex digest (the repo's `tokenHash` shape, schema §27). */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A monotonic serial, so every case's token is distinct without a literal. */
let pushTokenSeq = 0;

/**
 * A unique, obviously fake push token for one case.
 *
 * Built from a label and a serial rather than written as a literal: a
 * credential-shaped string sitting beside a `token` key is exactly what the
 * repository's `secret-scan` (gitleaks `generic-api-key`) reds, and a fixture
 * that must be allowlisted to land is a fixture nobody can copy.
 *
 * @param label - A short, case-local name, so a failing registration is traceable.
 * @returns The token the case posts.
 */
function pushId(label: string): string {
  pushTokenSeq += 1;
  return `op141-${label}-${String(pushTokenSeq).padStart(4, "0")}`;
}

/** The resolver's baseline preference document (§19.3): every scope empty. */
const DEFAULT_PREFS: ResolvePreferences = {
  global: {},
  byType: {},
  byEvent: {},
  quietHours: { enabled: false, start: "22:00", end: "07:00", timeZone: "Asia/Kolkata" },
  locale: "en-IN",
};

/** The `userProfiles` fields this file reads (schema §13.2). */
interface StoredProfile {
  readonly userId?: ObjectId;
  readonly displayName?: string;
  readonly platformRole?: string;
  readonly primaryTenantId?: ObjectId | null;
  readonly accountCompletedAt?: Date | null;
  readonly contactCapabilities?: {
    readonly whatsappCapable?: boolean | null;
    readonly whatsappCheckedAt?: Date | null;
    readonly pushTokens?: readonly StoredPushRegistration[];
  };
}

/** One stored push registration (§13.2 `contactCapabilities.pushTokens[]`). */
interface StoredPushRegistration {
  readonly tokenHash?: string;
  readonly platform?: string;
  readonly deviceId?: string;
  readonly lastSeenAt?: Date;
}

/** A signed-in caller with a completed account and a verified phone. */
interface Caller {
  readonly user: SignedInUser;
  readonly phone: string;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op141-channels" });
  await ensureIndexes(app.db);
  // The routing catalogue is production seed data: the resolver cases below run
  // against the same rows a deployed fan-out reads.
  await seedNotificationTypes({ db: app.db });
  invalidateNotificationTypeCache();
}, MONGO_READY_HOOK_TIMEOUT_MS);

afterAll(async () => {
  memoryWhatsAppProbe.reset();
  delete process.env.FEATURE_WHATSAPP;
  delete process.env.FEATURE_PUSH;
  await app.cleanup();
});

beforeEach(() => {
  // Each case states both sides of its flag: nothing leaks in from a sibling.
  delete process.env.FEATURE_WHATSAPP;
  delete process.env.FEATURE_PUSH;
  memoryWhatsAppProbe.reset();
});

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** The typed `userProfiles` handle (schema §13.2). */
function userProfiles() {
  return app.db.collection<StoredProfile>(COLLECTIONS.userProfiles);
}

/**
 * Sign a caller in, verify a unique phone and stamp a completed account.
 *
 * `user:complete` needs `userProfiles.accountCompletedAt` (the hook sets it only
 * when both contacts are verified, so a completed account always has a verified
 * phone), and the probe reads `user.phoneNumber`.
 *
 * @param prefix - A suite-local prefix so a captured identity is traceable.
 * @returns The signed-in caller and the verified E.164 phone it holds.
 */
async function signInComplete(prefix: string): Promise<Caller> {
  const identity = makeIdentity(prefix);
  const user = await app.signIn(identity);
  await app.db
    .collection("user")
    .updateOne(
      { _id: user.userId },
      { $set: { phoneNumber: identity.phone, phoneNumberVerified: true } }
    );
  await userProfiles().updateOne(
    { userId: user.userId },
    {
      $set: {
        displayName: `Caller ${prefix}`,
        accountCompletedAt: new Date("2026-02-01T00:00:00.000Z"),
      },
    }
  );
  return { user, phone: identity.phone };
}

/** The caller's profile row, failing loudly when the hook created none. */
async function requireProfile(userId: ObjectId): Promise<StoredProfile> {
  const profile = await userProfiles().findOne({ userId });
  if (profile === null) {
    throw new Error(`expected a userProfiles row for ${userId.toHexString()}, got none`);
  }
  return profile;
}

/** The stored capability triple the resolver consumes (schema §13.2). */
function capabilityOf(profile: StoredProfile): {
  readonly whatsappCapable: boolean | null;
  readonly whatsappCheckedAt: Date | null;
} {
  return {
    whatsappCapable: profile.contactCapabilities?.whatsappCapable ?? null,
    whatsappCheckedAt: profile.contactCapabilities?.whatsappCheckedAt ?? null,
  };
}

/** The caller's stored registrations (an absent array is an empty one). */
function registrationsOf(profile: StoredProfile): readonly StoredPushRegistration[] {
  return profile.contactCapabilities?.pushTokens ?? [];
}

/** One seeded `notificationTypes` row, by key (§19.1). */
function seededType(typeKey: string): NotificationType {
  const row = SEED_NOTIFICATION_TYPES.find((candidate) => candidate.typeKey === typeKey);
  if (row === undefined) {
    throw new Error(`expected the seed catalogue to declare ${typeKey}`);
  }
  return row;
}

/** A type's `mobile` group, failing loudly when the type declares none. */
function mobileGroup(typeRow: NotificationType): ChannelGroup {
  const group = typeRow.channelGroups.find((candidate) => candidate.group === "mobile");
  if (group === undefined) {
    throw new Error(`expected ${typeRow.typeKey} to declare a mobile group`);
  }
  return group;
}

/**
 * Run the real resolver for one type's `mobile` group.
 *
 * This is "the next resolver run": `resolveChannel` is pure (OP-93), so the
 * only inputs that matter are the stored capability, the caller's verified
 * contacts and the seeded catalogue row.
 *
 * @param caller - The signed-in caller whose contacts are verified.
 * @param typeKey - The seeded type to route.
 * @param capability - The stored `contactCapabilities` the probe wrote.
 * @returns The resolver's decision for the `mobile` group.
 */
function resolveMobile(
  caller: Caller,
  typeKey: string,
  capability: { readonly whatsappCapable: boolean | null; readonly whatsappCheckedAt: Date | null }
): ChannelDecision {
  const typeRow = seededType(typeKey);
  return resolveChannel({
    typeRow,
    group: mobileGroup(typeRow),
    prefs: DEFAULT_PREFS,
    profile: { userId: caller.user.userId.toHexString(), contactCapabilities: capability },
    contacts: {
      email: caller.user.identity.email,
      emailVerified: true,
      phoneNumber: caller.phone,
      phoneNumberVerified: true,
    },
    suppressions: [],
    now: new Date("2026-02-03T09:00:00.000Z"),
  });
}

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

/** A `POST /me/whatsapp-capability:probe` request (`cookie` may be absent). */
function probeRequest(cookie: string | null): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie !== null) headers.cookie = cookie;
  return new Request(new URL(PROBE_PATH, APP_ORIGIN), { method: "POST", headers, body: "{}" });
}

/** A `GET /me/push-tokens` request (`cookie` may be absent). */
function listRequest(cookie: string | null): Request {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  return new Request(new URL(PUSH_TOKENS_PATH, APP_ORIGIN), { method: "GET", headers });
}

/** A `POST /me/push-tokens` request carrying `payload` verbatim. */
function registerRequest(cookie: string | null, payload: Record<string, unknown>): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie !== null) headers.cookie = cookie;
  return new Request(new URL(PUSH_TOKENS_PATH, APP_ORIGIN), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

/** A `DELETE /me/push-tokens/{tokenId}` request. */
function deleteRequest(cookie: string | null, tokenId: string): Request {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  return new Request(new URL(`${PUSH_TOKENS_PATH}/${encodeURIComponent(tokenId)}`, APP_ORIGIN), {
    method: "DELETE",
    headers,
  });
}

/* -------------------------------------------------------------------------- */
/* Readers                                                                    */
/* -------------------------------------------------------------------------- */

/** True for a plain, non-array object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The error envelope of a failed response. */
async function errorOf(response: Response): Promise<{
  readonly code: string;
  readonly details: Record<string, unknown>;
}> {
  const parsed = await body(response);
  const error = parsed.error as { code?: string; details?: Record<string, unknown> } | undefined;
  return { code: error?.code ?? "", details: error?.details ?? {} };
}

/** The `details.fields[].path` values of a `422 validation_failed` envelope. */
function fieldPaths(details: Record<string, unknown>): string[] {
  const fields = Array.isArray(details.fields) ? details.fields : [];
  return fields.map((field) =>
    isRecord(field) && typeof field.path === "string" ? field.path : ""
  );
}

/** A bare-array JSON body, with every element narrowed to a record. */
async function jsonArray(response: Response): Promise<Record<string, unknown>[]> {
  const parsed: unknown = await response.json();
  if (!Array.isArray(parsed)) {
    throw new Error(`expected a JSON array body, received ${JSON.stringify(parsed)}`);
  }
  return parsed.filter(isRecord);
}

/** Register one device for `caller` and return the response body. */
async function registerDevice(
  caller: Caller,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await registerPushToken(registerRequest(caller.user.cookie, payload));
  expect(response.status).toBe(200);
  return body(response);
}

/* -------------------------------------------------------------------------- */
/* I3 — the phase flags gate both surfaces                                    */
/* -------------------------------------------------------------------------- */

describe("I3: the phase flags gate both surfaces", () => {
  it("answers 404 for the probe while FEATURE_WHATSAPP is off", async () => {
    const caller = await signInComplete("gate-probe");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);

    const response = await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("not_found");
  });

  it("writes no capability when the probe route is gated off", async () => {
    const caller = await signInComplete("gate-probe-write");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);

    await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    expect(capabilityOf(await requireProfile(caller.user.userId))).toEqual({
      whatsappCapable: null,
      whatsappCheckedAt: null,
    });
  });

  it("answers 404 for GET, POST and DELETE of push tokens while FEATURE_PUSH is off", async () => {
    const caller = await signInComplete("gate-push");

    const list = await listPushTokens(listRequest(caller.user.cookie));
    const register = await registerPushToken(
      registerRequest(caller.user.cookie, {
        token: "fcm-gated",
        platform: "android",
        deviceId: "d-1",
      })
    );
    const remove = await deletePushToken(deleteRequest(caller.user.cookie, "never-issued"));

    expect(list.status).toBe(404);
    expect(register.status).toBe(404);
    expect(remove.status).toBe(404);
  });

  it("writes no registration when the push routes are gated off", async () => {
    const caller = await signInComplete("gate-push-write");

    await registerPushToken(
      registerRequest(caller.user.cookie, {
        token: "fcm-gated-write",
        platform: "android",
        deviceId: "d-gated",
      })
    );

    expect(registrationsOf(await requireProfile(caller.user.userId))).toEqual([]);
  });

  it("keeps the push routes gated when only the WhatsApp flag is on", async () => {
    const caller = await signInComplete("gate-independence");
    process.env.FEATURE_WHATSAPP = "true";

    const response = await listPushTokens(listRequest(caller.user.cookie));

    expect(response.status).toBe(404);
  });
});

/* -------------------------------------------------------------------------- */
/* I1 — the probe writes the capability and the next resolver run follows     */
/* -------------------------------------------------------------------------- */

describe("I1: the probe writes the capability", () => {
  it("answers 200 with exactly whatsappCapable and checkedAt for a reachable number", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-ok");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);

    const response = await probeWhatsAppCapability(probeRequest(caller.user.cookie));
    const payload = await body(response);

    expect(response.status).toBe(200);
    expect(Object.keys(payload).sort()).toEqual(["checkedAt", "whatsappCapable"]);
    expect(payload.whatsappCapable).toBe(true);
    expect(payload.checkedAt).toMatch(ISO_UTC);
  });

  it("stores whatsappCapable and the same checkedAt instant on the caller's profile", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-store");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);

    const payload = await body(await probeWhatsAppCapability(probeRequest(caller.user.cookie)));
    const capability = capabilityOf(await requireProfile(caller.user.userId));

    expect(capability.whatsappCapable).toBe(true);
    expect(capability.whatsappCheckedAt?.toISOString()).toBe(payload.checkedAt);
  });

  it("records an unreachable number as whatsappCapable false with a fresh checkedAt", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-unreachable");
    memoryWhatsAppProbe.setCapableFor(caller.phone, false);

    const response = await probeWhatsAppCapability(probeRequest(caller.user.cookie));
    const payload = await body(response);

    expect(response.status).toBe(200);
    expect(payload.whatsappCapable).toBe(false);
    expect(capabilityOf(await requireProfile(caller.user.userId))).toEqual({
      whatsappCapable: false,
      whatsappCheckedAt: new Date(String(payload.checkedAt)),
    });
  });

  it("answers the same 200 on a re-probe and refreshes checkedAt", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-repeat");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);

    const first = await body(await probeWhatsAppCapability(probeRequest(caller.user.cookie)));
    const second = await body(await probeWhatsAppCapability(probeRequest(caller.user.cookie)));

    expect(second.whatsappCapable).toBe(true);
    expect(Date.parse(String(second.checkedAt))).toBeGreaterThanOrEqual(
      Date.parse(String(first.checkedAt))
    );
  });

  it("answers 502 bad_gateway and writes nothing when the probe provider fails", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-provider-down");
    memoryWhatsAppProbe.failNext(new Error("whatsapp provider timeout"));

    const response = await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    expect(response.status).toBe(502);
    expect((await errorOf(response)).code).toBe("bad_gateway");
    expect(capabilityOf(await requireProfile(caller.user.userId))).toEqual({
      whatsappCapable: null,
      whatsappCheckedAt: null,
    });
  });

  it("answers 403 account_incomplete and writes nothing for an incomplete account", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-incomplete");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);
    await userProfiles().updateOne(
      { userId: caller.user.userId },
      { $set: { accountCompletedAt: null } }
    );

    const response = await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("account_incomplete");
    expect(capabilityOf(await requireProfile(caller.user.userId))).toEqual({
      whatsappCapable: null,
      whatsappCheckedAt: null,
    });
  });

  it("answers 401 without a session cookie", async () => {
    process.env.FEATURE_WHATSAPP = "true";

    const response = await probeWhatsAppCapability(probeRequest(null));

    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("leaves every other profile field and the preference and type rows unchanged", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("probe-scope");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);
    const before = await requireProfile(caller.user.userId);
    const preferencesBefore = await app.db
      .collection(COLLECTIONS.notificationPreferences)
      .countDocuments({ userId: caller.user.userId });
    const typesBefore = await app.db.collection(COLLECTIONS.notificationTypes).countDocuments({});

    expect((await probeWhatsAppCapability(probeRequest(caller.user.cookie))).status).toBe(200);

    const after = await requireProfile(caller.user.userId);
    // The provisioning hook seeds the capability object with `pushTokens: []`
    // as well as the two probe fields, so the exact key set is measurable: any
    // other key the probe wrote, or any key it dropped, shows up here.
    expect(Object.keys(after.contactCapabilities ?? {}).sort()).toEqual([
      "pushTokens",
      "whatsappCapable",
      "whatsappCheckedAt",
    ]);
    expect(after.displayName).toBe(before.displayName);
    expect(after.platformRole).toBe(before.platformRole);
    expect(after.accountCompletedAt?.toISOString()).toBe(before.accountCompletedAt?.toISOString());
    expect(after.primaryTenantId).toEqual(before.primaryTenantId);
    expect(registrationsOf(after)).toEqual(registrationsOf(before));
    expect(
      await app.db.collection(COLLECTIONS.notificationPreferences).countDocuments({
        userId: caller.user.userId,
      })
    ).toBe(preferencesBefore);
    expect(await app.db.collection(COLLECTIONS.notificationTypes).countDocuments({})).toBe(
      typesBefore
    );
  });
});

describe("I1: the next resolver run follows the stored capability", () => {
  it("resolves the mobile group to sms for a caller who was never probed", async () => {
    const caller = await signInComplete("resolve-null");

    const decision = resolveMobile(
      caller,
      MOBILE_TYPE_KEY,
      capabilityOf(await requireProfile(caller.user.userId))
    );

    expect(decision).toEqual({ kind: "send", channel: "sms" });
  });

  it("resolves the mobile group to whatsapp after a capable probe", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("resolve-whatsapp");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);
    await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    const decision = resolveMobile(
      caller,
      MOBILE_TYPE_KEY,
      capabilityOf(await requireProfile(caller.user.userId))
    );

    expect(decision).toEqual({ kind: "send", channel: "whatsapp" });
  });

  it("keeps the mobile group on sms after a probe of an unreachable number", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("resolve-sms");
    memoryWhatsAppProbe.setCapableFor(caller.phone, false);
    await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    const capability = capabilityOf(await requireProfile(caller.user.userId));
    const decision = resolveMobile(caller, MOBILE_TYPE_KEY, capability);

    expect(capability.whatsappCapable).toBe(false);
    expect(decision).toEqual({ kind: "send", channel: "sms" });
  });

  it("keeps the mobile OTP type on sms after a capable probe", async () => {
    process.env.FEATURE_WHATSAPP = "true";
    const caller = await signInComplete("resolve-otp");
    memoryWhatsAppProbe.setCapableFor(caller.phone, true);
    await probeWhatsAppCapability(probeRequest(caller.user.cookie));

    const capability = capabilityOf(await requireProfile(caller.user.userId));
    const decision = resolveMobile(caller, OTP_TYPE_KEY, capability);

    expect(capability.whatsappCapable).toBe(true);
    expect(decision).toEqual({ kind: "send", channel: "sms" });
  });
});

/* -------------------------------------------------------------------------- */
/* I2 — push registrations store a digest only                                */
/* -------------------------------------------------------------------------- */

describe("I2: a registration stores a hash and never the token", () => {
  it("answers 200 with the registration projection on a first registration", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-first");

    const registration = await registerDevice(caller, {
      token: pushId("first"),
      platform: "android",
      deviceId: "pixel-9",
    });

    expect(Object.keys(registration).sort()).toEqual(["deviceId", "id", "lastSeenAt", "platform"]);
    expect(registration.deviceId).toBe("pixel-9");
    expect(registration.platform).toBe("android");
    expect(registration.lastSeenAt).toMatch(ISO_UTC);
    expect(typeof registration.id).toBe("string");
    expect(String(registration.id).length).toBeGreaterThan(0);
  });

  it("stores a 64-hex digest of the token and never the token itself", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-hash");
    const token = pushId("stored-value");

    await registerDevice(caller, { token, platform: "ios", deviceId: "iphone-15" });

    const stored = registrationsOf(await requireProfile(caller.user.userId));
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tokenHash).toMatch(SHA256_HEX);
    expect(stored[0]?.tokenHash).not.toBe(token);
    expect(stored[0]?.deviceId).toBe("iphone-15");
    expect(stored[0]?.platform).toBe("ios");
  });

  it("leaves the raw token nowhere on any userProfiles document", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-doc-scan");
    const token = pushId("document-scan");

    await registerDevice(caller, { token, platform: "android", deviceId: "scan-device" });

    const documents = await userProfiles().find({}).toArray();
    expect(JSON.stringify(documents)).not.toContain(token);
  });

  it("never echoes the token in the registration response", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-echo");
    const token = pushId("response-echo");

    const registration = await registerDevice(caller, {
      token,
      platform: "android",
      deviceId: "echo-device",
    });

    expect(JSON.stringify(registration)).not.toContain(token);
  });

  it("lists the caller's devices as a bare array of { id, platform, deviceId, lastSeenAt }", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-list");
    await registerDevice(caller, {
      token: pushId("list-a"),
      platform: "android",
      deviceId: "list-a",
    });

    const response = await listPushTokens(listRequest(caller.user.cookie));
    const rows = await jsonArray(response);

    expect(response.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["deviceId", "id", "lastSeenAt", "platform"]);
    expect(rows[0]?.deviceId).toBe("list-a");
  });

  it("upserts per device so a second registration of one phone keeps a single row", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-upsert");
    await registerDevice(caller, {
      token: pushId("upsert-old"),
      platform: "android",
      deviceId: "upsert-device",
    });
    const hashAfterFirst = registrationsOf(await requireProfile(caller.user.userId))[0]?.tokenHash;

    await registerDevice(caller, {
      token: pushId("upsert-new"),
      platform: "android",
      deviceId: "upsert-device",
    });

    const rows = await jsonArray(await listPushTokens(listRequest(caller.user.cookie)));
    const stored = registrationsOf(await requireProfile(caller.user.userId));

    expect(rows).toHaveLength(1);
    expect(stored).toHaveLength(1);
    // The row now carries the digest of the token presented last, not the first.
    expect(stored[0]?.tokenHash).not.toBe(hashAfterFirst);
    expect(stored[0]?.tokenHash).toMatch(SHA256_HEX);
  });

  it("keeps a registration's id stable across two reads", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-stable-id");
    await registerDevice(caller, {
      token: pushId("stable-id"),
      platform: "ios",
      deviceId: "stable-device",
    });

    const first = await jsonArray(await listPushTokens(listRequest(caller.user.cookie)));
    const second = await jsonArray(await listPushTokens(listRequest(caller.user.cookie)));

    expect(first[0]?.id).toBe(second[0]?.id);
  });

  it("keeps a second device alongside the first", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-two-devices");
    await registerDevice(caller, {
      token: pushId("two-a"),
      platform: "android",
      deviceId: "two-a",
    });
    await registerDevice(caller, { token: pushId("two-b"), platform: "ios", deviceId: "two-b" });

    const rows = await jsonArray(await listPushTokens(listRequest(caller.user.cookie)));

    expect(rows.map((row) => row.deviceId).sort()).toEqual(["two-a", "two-b"]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });

  it("answers 204 and removes the registration on DELETE by id", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-delete");
    const registration = await registerDevice(caller, {
      token: pushId("delete"),
      platform: "android",
      deviceId: "delete-device",
    });

    const response = await deletePushToken(
      deleteRequest(caller.user.cookie, String(registration.id))
    );

    expect(response.status).toBe(204);
    expect(await jsonArray(await listPushTokens(listRequest(caller.user.cookie)))).toEqual([]);
    expect(registrationsOf(await requireProfile(caller.user.userId))).toEqual([]);
  });

  it("answers 404 not_found for an id that was never issued", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-delete-unknown");

    const response = await deletePushToken(deleteRequest(caller.user.cookie, "never-issued-id"));

    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("not_found");
  });

  it("answers 404 for another caller's registration and leaves it in place", async () => {
    process.env.FEATURE_PUSH = "true";
    const owner = await signInComplete("push-foreign-owner");
    const stranger = await signInComplete("push-foreign-stranger");
    const registration = await registerDevice(owner, {
      token: pushId("foreign"),
      platform: "ios",
      deviceId: "foreign-device",
    });

    const response = await deletePushToken(
      deleteRequest(stranger.user.cookie, String(registration.id))
    );

    expect(response.status).toBe(404);
    expect(registrationsOf(await requireProfile(owner.user.userId))).toHaveLength(1);
  });

  it("rejects a blank token with 422 validation_failed naming the token field", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-invalid-token");

    const response = await registerPushToken(
      registerRequest(caller.user.cookie, { token: "", platform: "android", deviceId: "d-1" })
    );
    const error = await errorOf(response);

    expect(response.status).toBe(422);
    expect(error.code).toBe("validation_failed");
    expect(fieldPaths(error.details)).toEqual(["token"]);
  });

  it("rejects an unknown platform with 422 validation_failed naming the platform field", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-invalid-platform");

    const response = await registerPushToken(
      registerRequest(caller.user.cookie, {
        token: pushId("bad-platform"),
        platform: "web",
        deviceId: "d-1",
      })
    );
    const error = await errorOf(response);

    expect(response.status).toBe(422);
    expect(error.code).toBe("validation_failed");
    expect(fieldPaths(error.details)).toEqual(["platform"]);
  });

  it("rejects a missing deviceId with 422 validation_failed naming the deviceId field", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-invalid-device");

    const response = await registerPushToken(
      registerRequest(caller.user.cookie, { token: pushId("no-device"), platform: "android" })
    );
    const error = await errorOf(response);

    expect(response.status).toBe(422);
    expect(error.code).toBe("validation_failed");
    expect(fieldPaths(error.details)).toEqual(["deviceId"]);
  });

  it("writes no registration when the body is rejected", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-invalid-write");

    await registerPushToken(
      registerRequest(caller.user.cookie, { token: "", platform: "android", deviceId: "d-1" })
    );

    expect(registrationsOf(await requireProfile(caller.user.userId))).toEqual([]);
  });

  it("answers 401 without a session cookie", async () => {
    process.env.FEATURE_PUSH = "true";

    const response = await listPushTokens(listRequest(null));

    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("never writes the raw token to the logs", async () => {
    process.env.FEATURE_PUSH = "true";
    const caller = await signInComplete("push-log-redaction");
    const token = pushId("log-redaction");
    const previousLogger = getLogger();
    const sink: MemoryTransport = memoryTransport();
    setLogger(
      createLogger({
        level: "trace",
        transports: [sink],
        service: "openpic-web",
        env: "test",
        version: "test-sha",
      })
    );

    try {
      const response = await registerPushToken(
        registerRequest(caller.user.cookie, {
          token,
          platform: "android",
          deviceId: "log-device",
        })
      );

      expect(response.status).toBe(200);
      expect(JSON.stringify(sink.entries)).not.toContain(token);
    } finally {
      setLogger(previousLogger);
    }
  });
});
