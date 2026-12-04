import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DELETE as deleteSuppression } from "@/app/api/v1/admin/notification-suppressions/[id]/route";
import { GET as listSuppressions } from "@/app/api/v1/admin/notification-suppressions/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I6 — suppressions: the read and the audited delete (OP-147 §3/§4, contract
 * §9.5, schema §19.6).
 *
 * §9.5: *"Deleting requires `reason` and is audited. Deleting a `hard_bounce`
 * suppression is permitted but flagged in the response as `{ "warning":
 * "Re-sending to a hard-bounced address damages sender reputation." }`."* The
 * list is the other half of the user story: a support operator has to find the
 * row before removing it, and §9.6 keys every suppression on
 * `{channel, contactHash}` — a digest of the address, never the address — so the
 * read publishes six characters of it, exactly like the dispatch list.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/notification-suppressions/route` exports `GET` for
 * `?channel=&reason=&cursor=` (plus the shared `?limit=`, §0.8), answering
 *
 * ```json
 * { "data": [ { "id", "channel", "reason", "scope", "contactHashPrefix",
 *               "createdAt", "expiresAt" } ],
 *   "page": { "nextCursor": null, "hasMore": false, "limit": 40 } }
 * ```
 *
 * newest-first on `createdAt`. `contactHashPrefix` is the first six characters
 * of the digest **after** the stored `sha256:` scheme — the scheme identifies
 * the algorithm, not the row.
 *
 * `…/[id]/route` exports `DELETE`, declared through `defineAdminMutation`
 * (§9.1: `admin` label, reason required, one audit row inside the mutation's
 * transaction), answering `{ "id": "<24-hex>", "deleted": true }` — plus
 * `warning` with the exact sentence above when the removed row's reason was
 * `hard_bounce`. The row is removed (a suppression that is merely flagged would
 * not stop the next send).
 *
 * That audit row (ADR-1011 §D8) carries action
 * `admin.notification_suppression.deleted`, target `{ kind:
 * "notification_suppression", id }`, the operator's `reason`, the removed row's
 * facts in `before` — with the digest redacted (§0.15) — and an empty `after`,
 * because a removal leaves nothing behind.
 *
 * ## Assumption recorded in ADR-1011
 *
 * "Deleting" is a real removal, not `expiresAt = now`: the resolver already
 * ignores an expired row (`fan-out.loadSuppressions`), so both would stop a send
 * — but the contract's own `warning` tells the operator that future mail to that
 * address is now permitted, which is only true of a row that is gone.
 */

/** The suppression list envelope, as these cases read it. */
interface SuppressionListBody {
  readonly data: ReadonlyArray<{
    readonly id: string;
    readonly channel: string;
    readonly reason: string;
    readonly scope: string;
    readonly contactHashPrefix: string | null;
    readonly createdAt: string;
    readonly expiresAt: string | null;
  }>;
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}

/** The delete answer, as these cases read it. */
interface SuppressionDeleteBody {
  readonly id: string;
  readonly deleted: boolean;
  readonly warning?: string;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

/** The sentence §9.5 requires on a removed `hard_bounce` row. */
const HARD_BOUNCE_WARNING = "Re-sending to a hard-bounced address damages sender reputation.";

/** A 64-hex digest whose first six characters are `a3f9e1`. */
const DIGEST = `a3f9e1${"0123456789abcdef".repeat(3)}0123456789`;

let app: TestApp;
let admin: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op147-suppressions" });
  admin = await signInPlatformAdmin(app, "op147-suppressions-admin");
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [COLLECTIONS.notificationSuppressions, COLLECTIONS.auditLogs].map((name) =>
      app.db.collection(name).deleteMany({})
    )
  );
});

/**
 * Insert one suppression row and answer its id.
 *
 * @param overrides - The fields the case is about.
 * @returns The inserted row's `_id`.
 */
async function seedSuppression(
  overrides: {
    readonly channel?: string;
    readonly contactHash?: string;
    readonly reason?: string;
    readonly scope?: string;
    readonly createdAt?: Date;
    readonly expiresAt?: Date | null;
  } = {}
): Promise<ObjectId> {
  const result = await app.db.collection(COLLECTIONS.notificationSuppressions).insertOne({
    channel: overrides.channel ?? "email",
    contactHash: overrides.contactHash ?? `sha256:${DIGEST}`,
    reason: overrides.reason ?? "hard_bounce",
    scope: overrides.scope ?? "all",
    source: { provider: "memory", providerEventId: "evt-1" },
    createdAt: overrides.createdAt ?? new Date("2026-11-20T10:00:00.000Z"),
    expiresAt: overrides.expiresAt ?? null,
  });
  return result.insertedId;
}

/**
 * Call the suppression list as the suite's admin.
 *
 * @param query - The raw query string, without the leading `?`.
 * @returns The response.
 */
function list(query = ""): Promise<Response> {
  return listSuppressions(
    adminRequest(`/api/v1/admin/notification-suppressions${query === "" ? "" : `?${query}`}`, {
      method: "GET",
      cookie: admin.cookie,
    })
  );
}

/**
 * Delete one suppression as the suite's admin.
 *
 * @param id - The row's id.
 * @param body - The JSON body to send.
 * @param cookie - The caller's session cookie.
 * @returns The response.
 */
function remove(id: string, body: unknown, cookie: string = admin.cookie): Promise<Response> {
  return deleteSuppression(
    adminRequest(`/api/v1/admin/notification-suppressions/${id}`, {
      method: "DELETE",
      cookie,
      body,
    })
  );
}

describe("GET /admin/notification-suppressions — the do-not-send list (§9.5)", () => {
  it("lists the rows newest-first and projects six characters of the digest, never the digest", async () => {
    const newer = await seedSuppression({
      reason: "complaint",
      createdAt: new Date("2026-11-25T10:00:00.000Z"),
    });
    const older = await seedSuppression({
      contactHash: `sha256:b4c0d2${"fedcba9876543210".repeat(3)}fedcba9876`,
      createdAt: new Date("2026-11-21T10:00:00.000Z"),
    });

    const response = await list();
    const body = (await response.json()) as SuppressionListBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data.map((row) => row.id)).toEqual([newer.toHexString(), older.toHexString()]);
    expect(body.data.map((row) => row.contactHashPrefix)).toEqual(["a3f9e1", "b4c0d2"]);
    expect(body.page).toEqual({ nextCursor: null, hasMore: false, limit: 40 });
    expect(JSON.stringify(body)).not.toContain(DIGEST);
    expect(/\b[0-9a-f]{64}\b/.test(JSON.stringify(body))).toBe(false);
    expect(body.data[0]).not.toHaveProperty("contactHash");
    expect(body.data[0]).not.toHaveProperty("source");
  });

  it("filters by channel and reason together", async () => {
    const wanted = await seedSuppression({ channel: "sms", reason: "dnd_registry" });
    await seedSuppression({ channel: "email", reason: "dnd_registry" });
    await seedSuppression({ channel: "sms", reason: "unsubscribe" });

    const response = await list("channel=sms&reason=dnd_registry");
    const body = (await response.json()) as SuppressionListBody;

    expect(response.status).toBe(200);
    expect(body.data.map((row) => row.id)).toEqual([wanted.toHexString()]);
  });

  it("pages with the shared limit and cursor", async () => {
    const newest = await seedSuppression({ createdAt: new Date("2026-11-25T10:00:00.000Z") });
    const oldest = await seedSuppression({ createdAt: new Date("2026-11-20T10:00:00.000Z") });

    const first = await list("limit=1");
    const firstBody = (await first.json()) as SuppressionListBody;
    expect(first.status).toBe(200);
    expect(firstBody.data.map((row) => row.id)).toEqual([newest.toHexString()]);
    expect(firstBody.page).toEqual({ nextCursor: expect.any(String), hasMore: true, limit: 1 });

    const second = await list(`limit=1&cursor=${firstBody.page.nextCursor ?? ""}`);
    const secondBody = (await second.json()) as SuppressionListBody;
    expect(second.status).toBe(200);
    expect(secondBody.data.map((row) => row.id)).toEqual([oldest.toHexString()]);
    expect(secondBody.page).toEqual({ nextCursor: null, hasMore: false, limit: 1 });
  });
});

describe("DELETE /admin/notification-suppressions/{id} (§9.5)", () => {
  it("I6: removes a hard_bounce suppression with the §9.5 warning and one audit row", async () => {
    const suppression = await seedSuppression({ reason: "hard_bounce" });
    const reason = "customer confirmed the address is valid again";

    const response = await remove(suppression.toHexString(), { reason });
    const body = (await response.json()) as SuppressionDeleteBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({
      id: suppression.toHexString(),
      deleted: true,
      warning: HARD_BOUNCE_WARNING,
    });
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).toBeNull();

    const audits = await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
    expect(audits).toHaveLength(1);
    const audit = audits[0];
    // The row names the privileged act, the durable fact it removed, and the
    // operator who did it (§20.2, §9.1). The target kind is part of the closed
    // `AdminMutationTarget` union — `notification_suppression` (ADR-1011 §D8).
    expect(audit).toMatchObject({
      action: "admin.notification_suppression.deleted",
      target: { kind: "notification_suppression", id: suppression.toHexString() },
      actor: {
        kind: "admin",
        id: admin.userId.toHexString(),
      },
      reason,
    });
    // `before` is the removed row's own facts; `after` is empty because a
    // removal leaves nothing behind. The digest never reaches the row: the
    // redactor replaces a `contactHash` value (§0.15, ADR-1006 §D2).
    expect(audit?.before).toMatchObject({
      channel: "email",
      reason: "hard_bounce",
      scope: "all",
    });
    expect(audit?.after).toEqual({});
    expect(JSON.stringify(audit)).not.toContain(DIGEST);
    // The 64-hex scan covers the two snapshots, not the whole row: every admin
    // row carries `actor.ipHash` / `actor.uaHash`, the two salted request
    // fingerprints §9.1 requires (ADR-1006 §D3, written by `adminAuditActor`),
    // so a whole-row scan would forbid what the contract mandates. A digest
    // reaching `before` or `after` is the leak this arm forbids.
    expect(JSON.stringify({ before: audit?.before, after: audit?.after })).not.toMatch(
      /[0-9a-f]{64}/
    );
    expect(audit?.actor).not.toHaveProperty("ip");
  });

  it("I6: removes an unsubscribe suppression without a warning", async () => {
    const suppression = await seedSuppression({ reason: "unsubscribe", scope: "marketing" });

    const response = await remove(suppression.toHexString(), {
      reason: "customer opted back in",
    });
    const body = (await response.json()) as SuppressionDeleteBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({ id: suppression.toHexString(), deleted: true });
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).toBeNull();
  });

  it("I6: requires a reason and refuses before removing anything", async () => {
    const suppression = await seedSuppression({ reason: "hard_bounce" });

    const response = await remove(suppression.toHexString(), {});
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("reason_required");
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).not.toBeNull();
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I6: answers 404 for an id that names no suppression", async () => {
    const response = await remove(new ObjectId().toHexString(), { reason: "checked the list" });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("not_found");
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});

describe("the admin label on the suppressions surface (§9.1)", () => {
  it("refuses an unauthenticated list with 401", async () => {
    const response = await listSuppressions(
      adminRequest("/api/v1/admin/notification-suppressions", { method: "GET", cookie: undefined })
    );

    expect(response.status).toBe(401);
  });

  it("refuses a signed-in non-admin's list with 403", async () => {
    const member = await app.signIn(makeIdentity("op147-suppressions-member"));

    const response = await listSuppressions(
      adminRequest("/api/v1/admin/notification-suppressions", {
        method: "GET",
        cookie: member.cookie,
      })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("forbidden");
  });

  it("refuses an unauthenticated delete with 401 and keeps the row", async () => {
    const suppression = await seedSuppression({ reason: "hard_bounce" });

    const response = await remove(suppression.toHexString(), { reason: "checked" }, "");

    expect(response.status).toBe(401);
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).not.toBeNull();
  });

  it("refuses a signed-in non-admin's delete with 403 and keeps the row", async () => {
    const member = await app.signIn(makeIdentity("op147-suppressions-member"));
    const suppression = await seedSuppression({ reason: "hard_bounce" });

    const response = await remove(suppression.toHexString(), { reason: "checked" }, member.cookie);

    expect(response.status).toBe(403);
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).not.toBeNull();
  });

  it("refuses a platform admin without a second factor's list with 403 admin_2fa_required", async () => {
    const noSecondFactor = await signInPlatformAdmin(app, "op147-suppressions-no-2fa", {
      twoFactor: false,
    });

    const response = await listSuppressions(
      adminRequest("/api/v1/admin/notification-suppressions", {
        method: "GET",
        cookie: noSecondFactor.cookie,
      })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("admin_2fa_required");
  });

  it("refuses a platform admin without a second factor's delete with 403 admin_2fa_required and keeps the row", async () => {
    const noSecondFactor = await signInPlatformAdmin(app, "op147-suppressions-no-2fa", {
      twoFactor: false,
    });
    const suppression = await seedSuppression({ reason: "hard_bounce" });

    const response = await remove(
      suppression.toHexString(),
      { reason: "checked" },
      noSecondFactor.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("admin_2fa_required");
    expect(
      await app.db.collection(COLLECTIONS.notificationSuppressions).findOne({ _id: suppression })
    ).not.toBeNull();
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});
