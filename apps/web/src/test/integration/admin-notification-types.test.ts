import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as listTypes } from "@/app/api/v1/admin/notification-types/route";
import { PATCH as patchType } from "@/app/api/v1/admin/notification-types/[typeKey]/route";
import { GET as typeImpact } from "@/app/api/v1/admin/notification-types/[typeKey]/impact/route";
import { COLLECTIONS } from "@/server/db/collections";
import type { ChannelGroup } from "@/server/notifications/notification-types";
import { SEED_NOTIFICATION_TYPES } from "@/server/notifications/notification-types.values";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I1/I2/I3 — the admin routing catalogue (OP-146 §1–§3, contract §9.4, schema
 * §19.1; ADR-1010 §D1/§D2/§D4).
 *
 * The user story is *tune notification routing safely so that changes are
 * reviewed, versioned and never break sends*, and §9.4 turns that into four
 * properties this spec pins against the real handlers:
 *
 *   - **Identity is not editable.** `typeKey`, `category` and `audiences` are
 *     refused with `422 forbidden_field` naming the fields, because "audience is
 *     a validation guard — changing it would let an attendee-only type route to
 *     a platform admin". Audiences are never silently dropped: a refused PATCH
 *     writes nothing at all.
 *   - **The invariants hold after the merge.** A PATCH that makes `in_app`
 *     opt-outable, or a transactional type's group opt-outable, is
 *     `422 validation_failed` naming the offending `channelGroups[<i>].<field>`
 *     path, and the stored document — version included — is untouched.
 *   - **A routing edit is versioned.** `If-Match` on the type's `version` is
 *     required (`428 precondition_required` on a missing header, `412
 *     etag_mismatch` with `details.currentETag` on a stale one), a successful
 *     PATCH bumps `version`, sets `updatedByUserId`, and writes exactly one
 *     `audit_logs` row (§9.1).
 *   - **The impact read is measured, not invented.** §9.4: *"Before-and-after:
 *     estimated recipients per channel per day, and how many users have an
 *     explicit override. Mandatory read before a routing change."*
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/notification-types/route` exports `GET`: the **admin**
 *   catalogue, `{ data: [...] }` with every stored row — **including disabled
 *   ones**, which the public `/api/v1/notification-types` deliberately hides —
 *   projected without `_id` (§0.12/§0.15; the shared
 *   `expectContractResponse` scan reads the body).
 * - `@/app/api/v1/admin/notification-types/[typeKey]/route` exports `PATCH`,
 *   declared through `defineAdminMutation` (§9.1: `admin` label, `reason`
 *   required, one audit row in the mutation's transaction). The `If-Match`
 *   value is the type's `version` as a strong ETag (`"1"` for version 1). The
 *   body is `{ reason, channelGroups?, severity?, respectQuietHours?, throttle?,
 *   dedupe?, enabled? }`; `channelGroups`, when present, **replaces** the array
 *   and must be the complete set. `422 forbidden_field` carries
 *   `details.fields` (rect `{ fields: [...] }`, Appendix A.2); `422
 *   validation_failed` carries `details.fields` naming the field paths. The
 *   response is the stored type, so its `version` is the new one.
 * - `@/app/api/v1/admin/notification-types/[typeKey]/impact/route` exports
 *   `GET` answering `200` with
 *   `{ typeKey, windowDays: 30, channels: [{ channel, dispatchCount, perDay }],
 *   overrideUserCount }`. `dispatchCount` counts the type's
 *   `notificationDispatches` rows whose `queuedAt` is inside the last 30 days;
 *   `perDay` is `dispatchCount / 30` rounded half-up to two decimals; `channels`
 *   is ordered by `channel` ascending and carries only channels with at least
 *   one dispatch; `overrideUserCount` counts `notificationPreferences` rows
 *   carrying a `byType.<typeKey>` entry. An unknown `typeKey` is `404
 *   not_found`.
 *
 * ## Assumptions recorded in ADR-1010
 *
 * "Estimated recipients" is estimated from the **dispatch ledger**: one row per
 * recipient per channel, which is exactly what the fan-out writes. Skip rows
 * are counted with the rest — the routing editor asks how much traffic a type
 * carries, and a skip is still a decision the type made — and the round-1
 * follow-up pins that with one `skipped` row inside the window plus one older
 * than it. The window is `${now - 30d, now}`.
 */

/** A stored routing document as these cases write and read it. */
interface StoredType {
  readonly typeKey: string;
  readonly category: string;
  readonly audiences: readonly string[];
  readonly channelGroups: readonly ChannelGroup[];
  readonly transactional: boolean;
  readonly severity: string;
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedByUserId?: string;
}

/** The catalogue envelope. */
interface CatalogueBody {
  readonly data: ReadonlyArray<{
    readonly typeKey: string;
    readonly version: number;
    readonly enabled: boolean;
  }>;
}

/** The impact envelope. */
interface ImpactBody {
  readonly typeKey: string;
  readonly windowDays: number;
  readonly channels: ReadonlyArray<{
    readonly channel: string;
    readonly dispatchCount: number;
    readonly perDay: number;
  }>;
  readonly overrideUserCount: number;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly header?: string;
      readonly currentETag?: string;
      readonly requiredRole?: string;
      readonly fields?: string[];
    };
  };
}

/** The non-transactional type used by the `in_app` invariant arm. */
const MATCHES = "attendee.matches.new";

/** The transactional type used by the opt-out invariant arm. */
const NEW_DEVICE = "auth.signin.new_device";

/** The one type whose `mobile` group is pinned to `sms` (design §4.1). */
const OTP_MOBILE = "auth.otp.mobile.requested";

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op146-types" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.notificationTypes,
      COLLECTIONS.dispatches,
      COLLECTIONS.notificationPreferences,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );

  await app.db
    .collection(COLLECTIONS.notificationTypes)
    .insertMany(SEED_NOTIFICATION_TYPES.map((type) => ({ ...type })));
});

/** The seeded type's groups, with one group's fields replaced. */
function groupsWith(
  typeKey: string,
  group: ChannelGroup["group"],
  patch: Partial<ChannelGroup>
): ChannelGroup[] {
  const type = SEED_NOTIFICATION_TYPES.find((candidate) => candidate.typeKey === typeKey);
  if (type === undefined) {
    throw new Error(`the seeded catalogue has no "${typeKey}" type`);
  }
  return type.channelGroups.map((candidate) =>
    candidate.group === group ? { ...candidate, ...patch } : { ...candidate }
  );
}

/** Read a routing document back. */
async function storedType(typeKey: string): Promise<StoredType | null> {
  return app.db.collection<StoredType>(COLLECTIONS.notificationTypes).findOne({ typeKey });
}

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** A `PATCH /api/v1/admin/notification-types/{typeKey}` request. */
function typePatch(
  admin: AdminCaller,
  body: unknown,
  options: { readonly typeKey?: string; readonly ifMatch?: string } = {}
): Request {
  return adminRequest(`/api/v1/admin/notification-types/${options.typeKey ?? MATCHES}`, {
    method: "PATCH",
    cookie: admin.cookie,
    body,
    ...(options.ifMatch === undefined ? {} : { headers: { "if-match": options.ifMatch } }),
  });
}

/** An `impact` row this suite seeds into the dispatch ledger. */
interface DispatchSeed {
  readonly typeKey: string;
  readonly channel: string;
  readonly channelGroup: string;
  readonly daysAgo: number;
  readonly status?: "sent" | "delivered" | "failed" | "queued";
}

/**
 * Seed dispatch-ledger rows relative to now.
 *
 * @param seeds - One row per dispatch.
 */
async function seedDispatches(seeds: readonly DispatchSeed[]): Promise<void> {
  const now = Date.now();
  await app.db.collection(COLLECTIONS.dispatches).insertMany(
    seeds.map((seed) => ({
      userId: new ObjectId(),
      tenantId: null,
      eventId: null,
      typeKey: seed.typeKey,
      channelGroup: seed.channelGroup,
      channel: seed.channel,
      status: seed.status ?? "sent",
      skipReason: null,
      until: null,
      subject: null,
      body: null,
      contactHash: null,
      templateVersion: 1,
      dedupeKey: null,
      providerRef: { provider: "transport", env: "test", messageId: "memory-1" },
      attempts: 1,
      lastError: null,
      queuedAt: new Date(now - seed.daysAgo * 24 * 60 * 60 * 1000),
      sentAt: new Date(now - seed.daysAgo * 24 * 60 * 60 * 1000),
      deliveredAt: null,
      failedAt: null,
      notificationId: null,
      expireAt: new Date(now + 30 * 24 * 60 * 60 * 1000),
    }))
  );
}

/** A stored preference document with an optional per-type override. */
function preferenceRow(typeKey: string | null): Record<string, unknown> {
  return {
    userId: new ObjectId(),
    global: {},
    byType: typeKey === null ? {} : { [typeKey]: { email: "off" } },
    byEvent: {},
    quietHours: { enabled: false, start: "22:00", end: "07:00", timeZone: "UTC" },
    digest: {},
    locale: "en-IN",
  };
}

describe("the admin label on the routing surface (§9.1)", () => {
  it("I1: refuses an unauthenticated PATCH with 401 authentication_required", async () => {
    const response = await patchType(
      adminRequest(`/api/v1/admin/notification-types/${MATCHES}`, {
        method: "PATCH",
        body: { reason: "raise the limit", enabled: false },
        headers: { "if-match": '"1"' },
      })
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I1: refuses a signed-in non-admin with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-types-client"));

    const response = await patchType(
      adminRequest(`/api/v1/admin/notification-types/${MATCHES}`, {
        method: "PATCH",
        cookie: client.cookie,
        body: { reason: "pause the type", enabled: false },
        headers: { "if-match": '"1"' },
      })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });

  it("I1: refuses a platform admin whose account never enrolled a second factor with 403 admin_2fa_required", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-no-2fa", { twoFactor: false });

    const response = await patchType(
      typePatch(admin, { reason: "pause the type", enabled: false }, { ifMatch: '"1"' })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("admin_2fa_required");
  });
});

describe("the routing PATCH is guarded by If-Match on the type's version (§9.4)", () => {
  it("I1: rejects a PATCH without If-Match with 428 precondition_required and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-no-ifmatch");

    const response = await patchType(
      typePatch(admin, { reason: "pause the type", enabled: false })
    );

    expect(response.status).toBe(428);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("precondition_required");
    expect(error.details).toMatchObject({ header: "If-Match" });

    const type = await storedType(MATCHES);
    expect(type?.enabled).toBe(true);
    expect(type?.version).toBe(1);
  });

  it("I1: rejects a stale If-Match with 412 etag_mismatch carrying the current ETag", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-stale");

    const response = await patchType(
      typePatch(admin, { reason: "pause the type", enabled: false }, { ifMatch: '"9"' })
    );

    expect(response.status).toBe(412);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("etag_mismatch");
    expect(error.details?.currentETag).toBe('"1"');
    expect((await storedType(MATCHES))?.enabled).toBe(true);
  });
});

describe("I1: identity fields are not editable through the admin API (§9.4)", () => {
  it("I1: refuses an `audiences` edit with 422 forbidden_field naming the field", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-audiences");

    const response = await patchType(
      typePatch(
        admin,
        { reason: "let organizers see matcher alerts", audiences: ["organizer"] },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden_field");
    expect(error.details?.fields).toEqual(["audiences"]);

    // Refused, not silently dropped: the stored audience set is the seeded one.
    expect((await storedType(MATCHES))?.audiences).toEqual(
      SEED_NOTIFICATION_TYPES.find((candidate) => candidate.typeKey === MATCHES)?.audiences
    );
    expect((await storedType(MATCHES))?.version).toBe(1);
  });

  it("I1: names every refused identity field, sorted, when several arrive together", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-identity");

    const response = await patchType(
      typePatch(
        admin,
        {
          reason: "rewrite the type",
          category: "platform_ops",
          audiences: ["platform_admin"],
        },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden_field");
    expect(error.details?.fields).toEqual(["audiences", "category"]);
  });
});

describe("I2: the routing invariants are enforced after the merge (§9.4)", () => {
  it("I2: refuses making the `in_app` group opt-outable with 422 and leaves the type untouched", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-inapp");

    const response = await patchType(
      typePatch(
        admin,
        {
          reason: "let users mute the in-app badge",
          channelGroups: groupsWith(MATCHES, "in_app", { optOutAllowed: true }),
        },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("validation_failed");
    expect(error.details?.fields).toEqual(["channelGroups[0].optOutAllowed"]);

    // Nothing written: the badge stays on and the version is unchanged.
    const type = await storedType(MATCHES);
    expect(type?.channelGroups[0]?.optOutAllowed).toBe(false);
    expect(type?.version).toBe(1);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I2: refuses making a transactional type's group opt-outable with 422", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-transactional");

    const response = await patchType(
      typePatch(
        admin,
        {
          reason: "let users mute new-device alerts",
          channelGroups: groupsWith(NEW_DEVICE, "email", { optOutAllowed: true }),
        },
        { typeKey: NEW_DEVICE, ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    const error = await errorOf(response);
    expect(error.code).toBe("validation_failed");
    expect(error.details?.fields).toEqual(["channelGroups[1].optOutAllowed"]);
    expect((await storedType(NEW_DEVICE))?.version).toBe(1);
  });

  it("I2: refuses repointing the OTP mobile type off `sms` with 422", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-otp");

    const response = await patchType(
      typePatch(
        admin,
        {
          reason: "route OTPs over WhatsApp",
          channelGroups: groupsWith(OTP_MOBILE, "mobile", { candidates: ["whatsapp", "sms"] }),
        },
        { typeKey: OTP_MOBILE, ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    const error = await errorOf(response);
    expect(error.code).toBe("validation_failed");
    expect(error.details?.fields).toEqual(["channelGroups[2].candidates"]);
  });

  it("I2: accepts a lawful opt-out change on a non-transactional type, bumping the version", async () => {
    // The control for the two refusals above: `attendee.matches.new` may be
    // opted out of by email, so this PATCH must succeed and be versioned.
    const admin = await signInPlatformAdmin(app, "op146-types-lawful");

    const response = await patchType(
      typePatch(
        admin,
        {
          reason: "let attendees mute match emails",
          channelGroups: groupsWith(MATCHES, "email", { optOutAllowed: true }),
        },
        { ifMatch: '"1"' }
      )
    );
    const body = (await response.clone().json()) as StoredType;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({ typeKey: MATCHES, version: 2 });

    const type = await storedType(MATCHES);
    expect(type?.version).toBe(2);
    expect(type?.channelGroups[1]?.optOutAllowed).toBe(true);
    // §9.1: one audit row, written inside the mutation's transaction.
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });
});

describe("a routing edit is versioned and attributed (§9.4)", () => {
  it("I1: bumps the version, records `updatedByUserId` and leaves identity fields alone", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-version");
    const before = await storedType(MATCHES);

    const response = await patchType(
      typePatch(admin, { reason: "pause matcher alerts", enabled: false }, { ifMatch: '"1"' })
    );
    const body = (await response.clone().json()) as StoredType;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({ typeKey: MATCHES, version: 2, enabled: false });

    const after = await storedType(MATCHES);
    expect(after?.version).toBe(2);
    expect(after?.enabled).toBe(false);
    expect(String(after?.updatedByUserId)).toBe(admin.userId.toHexString());
    expect(after?.audiences).toEqual(before?.audiences);
    expect(after?.category).toBe(before?.category);
    expect(after?.channelGroups).toEqual(before?.channelGroups);
  });
});

describe("the admin catalogue is unfiltered (§9.4)", () => {
  it("I1: serves every stored row, including a disabled one, without `_id`", async () => {
    await app.db
      .collection(COLLECTIONS.notificationTypes)
      .updateOne({ typeKey: "account.welcome" }, { $set: { enabled: false } });
    const admin = await signInPlatformAdmin(app, "op146-types-catalogue");

    const response = await listTypes(
      adminRequest("/api/v1/admin/notification-types", { method: "GET", cookie: admin.cookie })
    );
    const body = (await response.clone().json()) as CatalogueBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data).toHaveLength(SEED_NOTIFICATION_TYPES.length);
    expect(body.data.map((item) => item.typeKey)).toContain("account.welcome");
    expect(body.data.find((item) => item.typeKey === "account.welcome")?.enabled).toBe(false);
  });
});

describe("I3: the impact read is measured from the dispatch ledger (§9.4)", () => {
  it("I3: counts this type's dispatches per channel over 30 days and the override holders", async () => {
    // 60 email, 30 in_app and 5 sms rows inside the window; 10 email rows older
    // than it and 20 rows for another type, both excluded.
    await seedDispatches([
      ...Array.from({ length: 60 }, () => ({
        typeKey: MATCHES,
        channel: "email",
        channelGroup: "email",
        daysAgo: 2,
      })),
      ...Array.from({ length: 30 }, () => ({
        typeKey: MATCHES,
        channel: "in_app",
        channelGroup: "in_app",
        daysAgo: 1,
      })),
      ...Array.from({ length: 5 }, () => ({
        typeKey: MATCHES,
        channel: "sms",
        channelGroup: "mobile",
        daysAgo: 3,
      })),
      ...Array.from({ length: 10 }, () => ({
        typeKey: MATCHES,
        channel: "email",
        channelGroup: "email",
        daysAgo: 40,
      })),
      ...Array.from({ length: 20 }, () => ({
        typeKey: "account.welcome",
        channel: "email",
        channelGroup: "email",
        daysAgo: 2,
      })),
    ]);
    await app.db
      .collection(COLLECTIONS.notificationPreferences)
      .insertMany([
        preferenceRow(MATCHES),
        preferenceRow(MATCHES),
        preferenceRow("account.welcome"),
        preferenceRow(null),
      ]);
    const admin = await signInPlatformAdmin(app, "op146-types-impact");

    const response = await typeImpact(
      adminRequest(`/api/v1/admin/notification-types/${MATCHES}/impact`, {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const body = (await response.clone().json()) as ImpactBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({ typeKey: MATCHES, windowDays: 30, overrideUserCount: 2 });
    expect(body.channels).toEqual([
      { channel: "email", dispatchCount: 60, perDay: 2 },
      { channel: "in_app", dispatchCount: 30, perDay: 1 },
      { channel: "sms", dispatchCount: 5, perDay: 0.17 },
    ]);
  });

  it("I3: answers zero counts for a type the ledger has never carried", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-impact-empty");

    const response = await typeImpact(
      adminRequest(`/api/v1/admin/notification-types/${NEW_DEVICE}/impact`, {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const body = (await response.clone().json()) as ImpactBody;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ typeKey: NEW_DEVICE, channels: [], overrideUserCount: 0 });
  });

  it("I3: answers 404 not_found for a typeKey the catalogue does not hold", async () => {
    const admin = await signInPlatformAdmin(app, "op146-types-impact-missing");

    const response = await typeImpact(
      adminRequest("/api/v1/admin/notification-types/attendee.nope/impact", {
        method: "GET",
        cookie: admin.cookie,
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });
});

/**
 * Round-1 review follow-up (OP-146, `t_7de50688` items A and C).
 *
 * §9.1 is explicit: "Auth `admin` (platform role **and** 2FA) on every route, no
 * exceptions." The PATCH arms above cover one of the three routing handlers;
 * the two reads the console opens with were unpinned, so an unguarded catalogue
 * or impact read would ship green. `GET /admin/transport/health` is the same
 * class of leak one spec over — it names the configured adapter and the drift
 * problems — so its arms live beside the route they guard
 * (`admin-transport-health.test.ts`).
 *
 * The impact read's `skipped` arm closes the one rule ADR-1010 §"Assumptions"
 * recorded but left unseeded: a skip is still a routing decision, so it counts
 * in `dispatchCount` (and therefore in `perDay`) exactly like a send, while a
 * row outside the window does not.
 */

/** One `skipped` dispatch-ledger row this follow-up seeds. */
interface SkippedDispatchSeed {
  readonly typeKey: string;
  readonly channel: string;
  readonly daysAgo: number;
}

/**
 * Seed `skipped` dispatch-ledger rows relative to now.
 *
 * The row shape is the one the fan-out writes when a preference or a quiet
 * hour suppresses a send; only `status`/`skipReason` differ from
 * {@link seedDispatches}.
 *
 * @param seeds - One row per skipped dispatch.
 */
async function seedSkippedDispatches(seeds: readonly SkippedDispatchSeed[]): Promise<void> {
  const now = Date.now();
  await app.db.collection(COLLECTIONS.dispatches).insertMany(
    seeds.map((seed) => ({
      userId: new ObjectId(),
      tenantId: null,
      eventId: null,
      typeKey: seed.typeKey,
      channelGroup: seed.channel === "email" ? "email" : "in_app",
      channel: seed.channel,
      status: "skipped",
      skipReason: "quiet_hours",
      until: null,
      subject: null,
      body: null,
      contactHash: null,
      templateVersion: 1,
      dedupeKey: null,
      providerRef: null,
      attempts: 0,
      lastError: null,
      queuedAt: new Date(now - seed.daysAgo * 24 * 60 * 60 * 1000),
      sentAt: null,
      deliveredAt: null,
      failedAt: null,
      notificationId: null,
      expireAt: new Date(now + 30 * 24 * 60 * 60 * 1000),
    }))
  );
}

describe("the admin label on the routing reads (§9.1)", () => {
  it("I1: refuses an unauthenticated catalogue GET with 401 authentication_required", async () => {
    const response = await listTypes(
      adminRequest("/api/v1/admin/notification-types", { method: "GET" })
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I1: refuses a signed-in non-admin's catalogue GET with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-types-catalogue-client"));

    const response = await listTypes(
      adminRequest("/api/v1/admin/notification-types", { method: "GET", cookie: client.cookie })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });

  it("I1: refuses an unauthenticated impact GET with 401 authentication_required", async () => {
    const response = await typeImpact(
      adminRequest(`/api/v1/admin/notification-types/${MATCHES}/impact`, { method: "GET" })
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I1: refuses a signed-in non-admin's impact GET with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-types-impact-client"));

    const response = await typeImpact(
      adminRequest(`/api/v1/admin/notification-types/${MATCHES}/impact`, {
        method: "GET",
        cookie: client.cookie,
      })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });
});

describe("the impact read counts a skipped dispatch (§9.4)", () => {
  it("I3: counts a `skipped` row inside the window and drops one older than it", async () => {
    // One skip inside the 30-day window and one 40 days old; the type carries
    // no send, so the only number the read can answer is the skip itself.
    await seedSkippedDispatches([
      { typeKey: NEW_DEVICE, channel: "email", daysAgo: 1 },
      { typeKey: NEW_DEVICE, channel: "email", daysAgo: 40 },
    ]);
    const admin = await signInPlatformAdmin(app, "op146-types-impact-skipped");

    const response = await typeImpact(
      adminRequest(`/api/v1/admin/notification-types/${NEW_DEVICE}/impact`, {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const body = (await response.clone().json()) as ImpactBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.channels).toEqual([{ channel: "email", dispatchCount: 1, perDay: 0.03 }]);
    expect(body.overrideUserCount).toBe(0);
  });
});
