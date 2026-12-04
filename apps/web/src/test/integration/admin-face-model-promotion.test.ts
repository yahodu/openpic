import { createHmac } from "node:crypto";

import { ObjectId, type Document } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as promoteFaceModel } from "@/app/api/v1/admin/face-models/[modelKey]/promote/route";
import { POST as heartbeat } from "@/app/api/v1/internal/worker/heartbeat/route";
import { getConfig } from "@/server/config/env";
import { COLLECTIONS } from "@/server/db/collections";
import {
  invalidatePlatformSettings,
  seedPlatformSettings,
} from "@/server/settings/platform-settings";

import { APP_ORIGIN, makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import {
  ACTIVE_SPACE_KEY,
  SHADOW_MODEL_KEY,
  SHADOW_SPACE_KEY,
  makeFaceModel,
  makeShadowFaceModel,
  type FaceModelRow,
} from "../factories/face-model";

/**
 * I1 — the guarded model promotion (OP-148 §4, contract §9.6 / §10.3.2;
 * schema §17.2; ADR-0829 §3, ADR-1015).
 *
 * §9.6 says a promotion *"flips `platformSettings.face.activeSpaceKey`. **This
 * single field is the entire production switch for a model swap.** Requires that
 * the new space's backfill coverage be ≥99.9 % → `409 backfill_incomplete` with
 * `details.coveragePercent` otherwise."* Two behaviours follow, and this spec
 * pins both ends:
 *
 *   - **refused at 99.8 %** — `409` carries the measured `coveragePercent` and the
 *     `required` threshold, and **nothing moves**: the switch keeps its old value
 *     and no audit row is written (a refused privileged mutation that still
 *     writes is the failure §9.1's wrapper exists to prevent);
 *   - **admitted at 99.95 %** — the switch moves, and the **worker learns it on
 *     its next heartbeat**: §10.3.2 makes the heartbeat response the worker's
 *     configuration channel, so a promotion that does not reach it would swap
 *     the dashboard and leave the fleet embedding into the old space.
 *
 * Coverage is the registry's own definition: `imageFaces` documents whose
 * `spaceKeys` contains the new space, over the collection total.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/face-models/[modelKey]/promote/route` exports `POST`
 * (admin mutation, `reason` required) taking
 * `{ confirmSpaceKey, reason }` where `confirmSpaceKey` must equal the target
 * model row's `spaceKey`:
 *
 *   - mismatch → `422 validation_failed`, nothing written;
 *   - coverage `< 99.9` → `409 backfill_incomplete` with
 *     `details: { coveragePercent, required: 99.9 }`;
 *   - otherwise `200`, `platformSettings.face.activeSpaceKey` becomes the new
 *     space, one `audit_logs` row records the promotion, and the next
 *     `POST /api/v1/internal/worker/heartbeat` answers the new `activeSpaceKey`.
 *
 * The `200` body's own shape is not pinned: the contract makes the *settings
 * flip* and the *heartbeat answer* the observable outcome.
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly coveragePercent?: number;
      readonly required?: number;
      readonly requiredRole?: string;
    };
  };
}

/** The heartbeat's five-key configuration channel (§10.3.2). */
interface HeartbeatBody {
  readonly acknowledged: boolean;
  readonly activeSpaceKey: string;
  readonly leaseMinutes: number;
  readonly maxAttempts: number;
  readonly pauseRequested: boolean;
}

let app: TestApp;
let admin: AdminCaller;
let client: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op148-promote" });
  admin = await signInPlatformAdmin(app, "op148-promote-admin");
  const signedIn = await app.signIn(makeIdentity("op148-promote-client"));
  client = { cookie: signedIn.cookie, userId: signedIn.userId, identity: signedIn.identity };
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  for (const name of [
    "faceModels",
    "imageFaces",
    COLLECTIONS.auditLogs,
    COLLECTIONS.workerHeartbeats,
  ]) {
    await app.db.collection(name).deleteMany({});
  }
  await app.db
    .collection<{ readonly _id: string }>("platformSettings")
    .deleteMany({ _id: "singleton" });
  invalidatePlatformSettings();

  await seedPlatformSettings({ db: app.db });
  invalidatePlatformSettings();
  await app.db
    .collection<FaceModelRow & Document>("faceModels")
    .insertMany([makeFaceModel(), makeShadowFaceModel()]);
});

/**
 * Seed `total` `imageFaces` rows, `covered` of them embedded in the candidate
 * space (§17.3's `spaceKeys` — the field the backfill query reads).
 *
 * @param covered - How many rows carry the candidate space.
 * @param total - How many rows exist at all.
 */
async function seedFaces(covered: number, total: number): Promise<void> {
  const eventId = new ObjectId();
  const tenantId = new ObjectId().toHexString();
  const rows = Array.from({ length: total }, (_unused, index) => ({
    _id: new ObjectId(),
    tenantId,
    eventId,
    imageId: new ObjectId(),
    faceIndex: 0,
    spaceKeys: index < covered ? [ACTIVE_SPACE_KEY, SHADOW_SPACE_KEY] : [ACTIVE_SPACE_KEY],
  }));
  await app.db.collection("imageFaces").insertMany(rows);
}

/** The active space the settings singleton currently names. */
async function activeSpaceKey(): Promise<string> {
  const document = await app.db
    .collection<{ readonly _id: string } & { face?: { readonly activeSpaceKey?: string } }>(
      "platformSettings"
    )
    .findOne({ _id: "singleton" });
  return document?.face?.activeSpaceKey ?? "";
}

/** A `POST /api/v1/admin/face-models/{modelKey}/promote` request. */
function promoteRequest(
  body: unknown,
  options: { readonly modelKey?: string; readonly cookie?: string | null } = {}
): Request {
  const cookie = options.cookie === undefined ? admin.cookie : options.cookie;
  return adminRequest(`/api/v1/admin/face-models/${options.modelKey ?? SHADOW_MODEL_KEY}/promote`, {
    method: "POST",
    ...(cookie === null ? {} : { cookie }),
    body,
    idempotencyKey: true,
  });
}

/**
 * The worker's heartbeat, signed exactly as §0.3 requires (§10.3.2's endpoint).
 *
 * @returns The request the Python worker would send.
 */
function heartbeatRequest(): Request {
  const secret = getConfig().internal.apiSecret;
  const raw = JSON.stringify({
    workerId: "op148-promote-worker",
    version: "1.4.2",
    modelKeys: { recognition: SHADOW_MODEL_KEY },
  });
  const signature = `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
  return new Request(new URL("/api/v1/internal/worker/heartbeat", APP_ORIGIN), {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      "x-signature": signature,
      "x-timestamp": String(Math.floor(Date.now() / 1000)),
    },
    body: raw,
  });
}

describe("I1: promoting a face model is guarded by backfill coverage (§9.6)", () => {
  it("I1: refuses a promotion at 99.8% coverage with the measured percentage", async () => {
    await seedFaces(499, 500);

    const response = await promoteFaceModel(
      promoteRequest({
        confirmSpaceKey: SHADOW_SPACE_KEY,
        reason: "candidate evaluated on the labelled set",
      })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(409);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("backfill_incomplete");
    expect(body.error.details).toEqual({ coveragePercent: 99.8, required: 99.9 });

    expect(await activeSpaceKey()).toBe(ACTIVE_SPACE_KEY);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I1: promotes at 99.95% and the next heartbeat answers the new space", async () => {
    await seedFaces(1_999, 2_000);

    const response = await promoteFaceModel(
      promoteRequest({
        confirmSpaceKey: SHADOW_SPACE_KEY,
        reason: "shadow evaluation cleared the candidate",
      })
    );
    const body = (await response.json()) as unknown;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(await activeSpaceKey()).toBe(SHADOW_SPACE_KEY);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);

    const beat = await heartbeat(heartbeatRequest());
    const channel = (await beat.json()) as HeartbeatBody;

    expect(beat.status).toBe(200);
    expectContractResponse(beat, channel);
    expect(channel).toMatchObject({
      acknowledged: true,
      activeSpaceKey: SHADOW_SPACE_KEY,
    });
  });

  it("I1: refuses a confirmSpaceKey that does not name the model's own space", async () => {
    await seedFaces(1_999, 2_000);

    const response = await promoteFaceModel(
      promoteRequest({ confirmSpaceKey: "arcface_r100_512_v9", reason: "wrong confirmation" })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(await activeSpaceKey()).toBe(ACTIVE_SPACE_KEY);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I1: refuses an unauthenticated caller with 401 authentication_required", async () => {
    const response = await promoteFaceModel(
      promoteRequest({ confirmSpaceKey: SHADOW_SPACE_KEY, reason: "anonymous" }, { cookie: null })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("authentication_required");
    expect(await activeSpaceKey()).toBe(ACTIVE_SPACE_KEY);
  });

  it("I1: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const response = await promoteFaceModel(
      promoteRequest(
        { confirmSpaceKey: SHADOW_SPACE_KEY, reason: "not an admin" },
        { cookie: client.cookie }
      )
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details?.requiredRole).toBe("admin");
    expect(await activeSpaceKey()).toBe(ACTIVE_SPACE_KEY);
  });
});
