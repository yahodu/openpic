import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { processLogCapture } from "@/server/logging";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I2 + I3 — the `defineAdminMutation` wrapper: the reason gate, the audit row
 * and the transaction that binds them (OP-143 §3, contract §9.1).
 *
 * Every destructive or financially material admin mutation owes three things at
 * once, and §9.1 makes them a property of the **route shape** rather than of the
 * handler it happens to call: a `reason` of 1–500 characters (`422
 * reason_required` without one), an `auditLogs` row carrying actor/action/target
 * plus the redacted `before`/`after` snapshots, and both writes inside the
 * mutation's own transaction so a later failure leaves neither.
 *
 * These cases therefore compose a **sample** admin mutation from the wrapper
 * rather than calling an invented production route: the wrapper is the seam
 * every admin route will use, so its behaviour is pinned once here. The sample
 * writes a `notifications` row (a stand-in for "the mutation") through the
 * transaction session the wrapper hands it, which is what lets the rollback arms
 * assert that a failed audit write or a throwing handler leaves no row.
 *
 * The `admin.denied` warn line and the `admin.mutation` info line are pinned
 * here too: they are the operator's tail (§9.1's logging requirements), and a
 * denial that is silent is exactly the case an incident responder needs.
 */

/** The audit action the sample mutation declares. */
const SAMPLE_ACTION = "admin.sample.changed";

/** The `notifications` `typeKey` the sample mutation writes as its effect. */
const SAMPLE_EFFECT_KEY = "admin.sample.changed";

/** The sample mutation's wire body. */
const sampleBodySchema = z.object({
  reason: z.string().optional(),
  targetUserId: z.string(),
  status: z.string(),
});

/** The sample mutation's response body. */
const sampleResponseSchema = z.object({ targetUserId: z.string(), status: z.string() });

/** What the sample mutation's declaration looks like. */
interface SampleDeclarationOptions {
  /** Whether §9.1's `reason` is mandatory for this mutation. */
  readonly reason: "required" | "optional";
  /** The effect to run inside the wrapper's transaction, after the "write". */
  readonly afterWrite?: () => void;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-wrapper" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.notifications).deleteMany({ typeKey: SAMPLE_EFFECT_KEY });
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
  processLogCapture.clear();
});

/**
 * Compose the sample admin mutation from the wrapper.
 *
 * The declaration is the contract other admin routes will follow: a route
 * template, the contract section it implements, an audit action, a `reason`
 * disposition, the target the audit row names, and a `mutate` that receives the
 * transaction session.
 */
function sampleMutation(options: SampleDeclarationOptions) {
  return defineAdminMutation({
    route: "/api/v1/admin/sample/:targetUserId",
    section: "§9.2",
    action: SAMPLE_ACTION,
    reason: options.reason,
    body: sampleBodySchema,
    response: sampleResponseSchema,
    target: ({ body }) => ({ kind: "user", id: body.targetUserId }),
    mutate: async ({ session, body, reason }) => {
      await app.db.collection(COLLECTIONS.notifications).insertOne(
        {
          userId: body.targetUserId,
          typeKey: SAMPLE_EFFECT_KEY,
          status: body.status,
          ...(reason === null ? {} : { reason }),
        },
        { session }
      );

      options.afterWrite?.();

      return {
        body: { targetUserId: body.targetUserId, status: body.status },
        before: { status: "active", sessionToken: "sess_5e4d3c2b" },
        after: { status: body.status, sessionToken: "sess_9f8e7d6c" },
      };
    },
  });
}

/** A request to the sample mutation. */
function sampleRequest(
  admin: AdminCaller | undefined,
  targetUserId: string,
  extra: { readonly reason?: string; readonly status?: string; readonly key?: string } = {}
): Request {
  return adminRequest(`/api/v1/admin/sample/${targetUserId}`, {
    method: "POST",
    ...(admin === undefined ? {} : { cookie: admin.cookie }),
    body: {
      targetUserId,
      status: extra.status ?? "suspended",
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    },
    idempotencyKey: extra.key ?? randomUUID(),
  });
}

/** Every sample effect row. */
async function effectRows(): Promise<Record<string, unknown>[]> {
  return app.db
    .collection(COLLECTIONS.notifications)
    .find({ typeKey: SAMPLE_EFFECT_KEY })
    .toArray();
}

/** Every audit row. */
async function auditRows(): Promise<Record<string, unknown>[]> {
  return app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
}

/** The log entries with the given `event` name. */
function logEntries(event: string): { readonly level: unknown }[] {
  return processLogCapture.entries.filter((entry) => entry.event === event);
}

describe("I2: the reason gate on a destructive admin mutation (§9.1)", () => {
  it("I2: refuses a mutation with no reason with 422 reason_required and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i2-missing");
    const target = await app.signIn(makeIdentity("op143-i2-missing-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString())
    );
    const payload = (await response.json()) as { error: { code: string } };
    expect(response.status).toBe(422);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("reason_required");
    expect(await effectRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it.each([
    ["a blank reason", "   "],
    ["an empty reason", ""],
  ])("I2: refuses %s with 422 reason_required", async (_label, reason) => {
    const admin = await signInPlatformAdmin(app, `op143-i2-blank-${String(reason.length)}`);
    const target = await app.signIn(makeIdentity("op143-i2-blank-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString(), { reason })
    );
    const payload = (await response.json()) as { error: { code: string } };
    expect(response.status).toBe(422);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("reason_required");
    expect(await effectRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it("I2: refuses an over-long reason with 422 reason_required", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i2-long");
    const target = await app.signIn(makeIdentity("op143-i2-long-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString(), { reason: "x".repeat(501) })
    );

    expect(response.status).toBe(422);
    expect(await effectRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it("I2: writes the mutation and a redacted audit row when the reason is usable", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i2-ok");
    const target = await app.signIn(makeIdentity("op143-i2-ok-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString(), { reason: "  chargeback abuse  " })
    );
    const payload = (await response.json()) as { targetUserId: string; status: string };
    expect(response.status).toBe(200);

    expectContractResponse(response, payload);
    expect(payload).toEqual({ targetUserId: target.userId.toHexString(), status: "suspended" });
    expect(await effectRows()).toHaveLength(1);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const row = rows[0] as {
      actor?: { kind?: string; id?: string; ipHash?: string; uaHash?: string };
      action?: string;
      target?: { kind?: string; id?: string };
      before?: Record<string, unknown>;
      after?: Record<string, unknown>;
      reason?: unknown;
    };
    expect(row.action).toBe(SAMPLE_ACTION);
    expect(row.actor).toMatchObject({ kind: "admin", id: admin.userId.toHexString() });
    expect(row.actor?.ipHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.actor?.uaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.target).toEqual({ kind: "user", id: target.userId.toHexString() });
    // The reason is stored trimmed, so the row and the audit trail agree.
    expect(row.reason).toBe("chargeback abuse");
    // ...and the snapshots went through the redactor: no credential survives.
    expect(row.before).toEqual({ status: "active", sessionToken: "[redacted]" });
    expect(row.after).toEqual({ status: "suspended", sessionToken: "[redacted]" });
    expect(JSON.stringify(row)).not.toContain("sess_");
  });

  it("I2: stores no reason key at all when an optional reason is not supplied", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i2-optional");
    const target = await app.signIn(makeIdentity("op143-i2-optional-target"));

    const response = await sampleMutation({ reason: "optional" })(
      sampleRequest(admin, target.userId.toHexString())
    );
    expect(response.status).toBe(200);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {})).not.toContain("reason");
  });
});

describe("I3: the mutation and its audit row are one transaction (§9.1)", () => {
  it("I3: a mutation that throws after its write leaves neither the effect nor the audit row", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i3-throw");
    const target = await app.signIn(makeIdentity("op143-i3-throw-target"));

    const response = await sampleMutation({
      reason: "required",
      afterWrite: () => {
        throw new Error("the mutation failed after the audit row was written");
      },
    })(sampleRequest(admin, target.userId.toHexString(), { reason: "suspicious activity" }));

    expect(response.status).toBe(500);
    expect(await effectRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it("I3: an audit write that fails rolls the mutation back", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i3-audit-fail");
    const target = await app.signIn(makeIdentity("op143-i3-audit-fail-target"));

    // Poison the audit sink so every insert fails; the mutation's own write must
    // not survive it.
    await app.db.command({
      collMod: COLLECTIONS.auditLogs,
      validator: { $expr: false },
      validationLevel: "strict",
    });

    try {
      const response = await sampleMutation({ reason: "required" })(
        sampleRequest(admin, target.userId.toHexString(), { reason: "suspicious activity" })
      );

      expect(response.status).toBe(500);
      expect(await effectRows()).toEqual([]);
      expect(await auditRows()).toEqual([]);
    } finally {
      await app.db.command({
        collMod: COLLECTIONS.auditLogs,
        validator: {},
        validationLevel: "strict",
      });
    }
  });

  it("I3: commits the effect and the audit row together on success", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i3-commit");
    const target = await app.signIn(makeIdentity("op143-i3-commit-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString(), { reason: "suspicious activity" })
    );

    expect(response.status).toBe(200);
    expect(await effectRows()).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
  });
});

describe("I2/I3: the wrapper's auth label and operator log lines (§9.1)", () => {
  it("I2: refuses a client with 403 and warns admin.denied", async () => {
    const client = await app.signIn(makeIdentity("op143-wrapper-client"));
    const target = await app.signIn(makeIdentity("op143-wrapper-client-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(client, target.userId.toHexString(), { reason: "suspicious activity" })
    );

    expect(response.status).toBe(403);
    expect(await effectRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    expect(logEntries("admin.denied")).not.toHaveLength(0);
    expect(logEntries("admin.denied")[0]?.level).toBe("warn");
  });

  it("I3: logs admin.mutation with the action and target on success", async () => {
    const admin = await signInPlatformAdmin(app, "op143-wrapper-log");
    const target = await app.signIn(makeIdentity("op143-wrapper-log-target"));

    const response = await sampleMutation({ reason: "required" })(
      sampleRequest(admin, target.userId.toHexString(), { reason: "suspicious activity" })
    );
    expect(response.status).toBe(200);

    const entries = processLogCapture.entries.filter((entry) => entry.event === "admin.mutation");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("info");
    expect(entries[0]?.action).toBe(SAMPLE_ACTION);
    expect(entries[0]?.targetKind).toBe("user");
    expect(entries[0]?.targetId).toBe(target.userId.toHexString());
  });
});
