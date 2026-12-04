import type { Document } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as listFaceModels } from "@/app/api/v1/admin/face-models/route";
import { PATCH as patchFaceModel } from "@/app/api/v1/admin/face-models/[modelKey]/route";
import { COLLECTIONS } from "@/server/db/collections";
import {
  invalidatePlatformSettings,
  seedPlatformSettings,
} from "@/server/settings/platform-settings";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import {
  ACTIVE_MODEL_KEY,
  ACTIVE_SPACE_KEY,
  SHADOW_MODEL_KEY,
  SHADOW_SPACE_KEY,
  makeFaceModel,
  makeShadowFaceModel,
  type FaceModelRow,
} from "../factories/face-model";

/**
 * I4 — the face-model registry, and why a threshold is not an index (OP-148 §3,
 * contract §9.6, schema §17.2; ADR-1015).
 *
 * §9.6 gives the registry three verbs — `GET /admin/face-models`,
 * `POST /admin/face-models` and `PATCH /admin/face-models/{modelKey}` with
 * `status ∈ active | shadow | retired` and `thresholds` — and one sentence that
 * carries the whole design decision: **"Changing a threshold must never require
 * an index rebuild — thresholds are applied in the aggregation pipeline, not
 * baked into the index."** A `PATCH` that touched `spaceKey`, `vectorPath`,
 * `vectorIndexName`, `dimensions` or `similarity` would force Mongo to rebuild
 * the Atlas vector index (the index's fields are fixed at creation, §17.2),
 * which is exactly the downtime a swap must avoid.
 *
 * So this spec pins the threshold write as a **registry-local** one: the
 * editable fields move, the index-defining fields and the whole
 * `platformSettings` singleton stay byte-identical.
 *
 * ## Contract expected of the implementation
 *
 *   - `@/app/api/v1/admin/face-models/route` exports `GET` (admin label,
 *     read-only) answering `200 { "data": FaceModel[] }` — the list convention
 *     every admin catalogue route uses;
 *   - `@/app/api/v1/admin/face-models/[modelKey]/route` exports `PATCH` (admin
 *     mutation, `reason` required) addressing the row by its `modelKey` segment
 *     and answering `200` with the updated row;
 *   - the patch body is `{ thresholds?: { match, strongMatch, reviewFloor },
 *     status?, reason }`; an unknown field value is `422 validation_failed` and
 *     an unusable `reason` is `422 reason_required`;
 *   - nothing else moves: not the `spaceKey`, not the vector index fields, not
 *     `platformSettings`.
 *
 * ## Assumptions recorded in ADR-1015
 *
 * The patch sends the **complete** `thresholds` object, so the case is silent on
 * whether a partial object merges or replaces — that choice is the GREEN's.
 * `PATCH` does not use `If-Match` here: §9.6 does not require it for the
 * registry (unlike the versioned notification catalogue, §9.4).
 */

/** The failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

/** The registry envelope. */
interface RegistryBody {
  readonly data: readonly FaceModelRow[];
}

/** One model row, as a `PATCH` answer reads it. */
interface ModelBody {
  readonly modelKey: string;
  readonly thresholds: {
    readonly match: number;
    readonly strongMatch: number;
    readonly reviewFloor: number;
  };
}

let app: TestApp;
let admin: AdminCaller;
let client: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op148-registry" });
  admin = await signInPlatformAdmin(app, "op148-registry-admin");
  const signedIn = await app.signIn(makeIdentity("op148-registry-client"));
  client = { cookie: signedIn.cookie, userId: signedIn.userId, identity: signedIn.identity };
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  for (const name of ["faceModels", "imageFaces", COLLECTIONS.auditLogs]) {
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

/** One stored registry row. */
async function storedModel(modelKey: string): Promise<FaceModelRow> {
  const row = await app.db.collection<FaceModelRow & Document>("faceModels").findOne({ modelKey });
  if (row === null) {
    throw new Error(`the registry has no ${modelKey} row`);
  }
  return row;
}

/** The stored `platformSettings` singleton, serialised for an exact comparison. */
async function settingsSnapshot(): Promise<string> {
  const document = await app.db
    .collection<{ readonly _id: string }>("platformSettings")
    .findOne({ _id: "singleton" });
  return JSON.stringify(document);
}

/** A `PATCH /api/v1/admin/face-models/{modelKey}` request. */
function modelPatch(
  modelKey: string,
  body: unknown,
  cookie: string | null = admin.cookie
): Request {
  return adminRequest(`/api/v1/admin/face-models/${modelKey}`, {
    method: "PATCH",
    ...(cookie === null ? {} : { cookie }),
    body,
  });
}

/** A `GET /api/v1/admin/face-models` request. */
function listRequest(cookie: string | null = admin.cookie): Request {
  return adminRequest("/api/v1/admin/face-models", {
    method: "GET",
    ...(cookie === null ? {} : { cookie }),
  });
}

describe("I4: the face-model registry (§9.6, schema §17.2)", () => {
  it("I4: a threshold patch moves the thresholds and nothing that defines an index", async () => {
    const before = await storedModel(SHADOW_MODEL_KEY);
    const settingsBefore = await settingsSnapshot();

    const response = await patchFaceModel(
      modelPatch(SHADOW_MODEL_KEY, {
        thresholds: { match: 0.42, strongMatch: 0.6, reviewFloor: 0.32 },
        reason: "tighten the candidate's match cut-off after the shadow evaluation",
      })
    );
    const body = (await response.json()) as ModelBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.modelKey).toBe(SHADOW_MODEL_KEY);
    expect(body.thresholds).toEqual({ match: 0.42, strongMatch: 0.6, reviewFloor: 0.32 });

    const after = await storedModel(SHADOW_MODEL_KEY);
    expect(after._id).toEqual(before._id);
    expect(after.thresholds).toEqual({ match: 0.42, strongMatch: 0.6, reviewFloor: 0.32 });
    expect({
      modelKey: after.modelKey,
      role: after.role,
      spaceKey: after.spaceKey,
      vectorPath: after.vectorPath,
      vectorIndexName: after.vectorIndexName,
      dimensions: after.dimensions,
      similarity: after.similarity,
      status: after.status,
    }).toEqual({
      modelKey: before.modelKey,
      role: before.role,
      spaceKey: before.spaceKey,
      vectorPath: before.vectorPath,
      vectorIndexName: before.vectorIndexName,
      dimensions: before.dimensions,
      similarity: before.similarity,
      status: before.status,
    });
    expect(after.spaceKey).toBe(SHADOW_SPACE_KEY);

    expect(await settingsSnapshot()).toBe(settingsBefore);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });

  it("I4: refuses a threshold patch with no reason and writes nothing", async () => {
    const response = await patchFaceModel(
      modelPatch(SHADOW_MODEL_KEY, {
        thresholds: { match: 0.9, strongMatch: 0.9, reviewFloor: 0.9 },
      })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("reason_required");
    expect((await storedModel(SHADOW_MODEL_KEY)).thresholds.match).toBe(0.4);
    expect(await app.db.collection("audit_logs").countDocuments({})).toBe(0);
  });

  it("I4: refuses a status outside active, shadow and retired", async () => {
    const response = await patchFaceModel(
      modelPatch(SHADOW_MODEL_KEY, { status: "promoted", reason: "typo" })
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect((await storedModel(SHADOW_MODEL_KEY)).status).toBe("shadow");
  });

  it("I4: lists every registered model with its space and thresholds", async () => {
    const response = await listFaceModels(listRequest());
    const body = (await response.json()) as RegistryBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data.map((model) => model.modelKey).sort()).toEqual(
      [ACTIVE_MODEL_KEY, SHADOW_MODEL_KEY].sort()
    );

    const candidate = body.data.find((model) => model.modelKey === SHADOW_MODEL_KEY);
    expect(candidate).toMatchObject({
      modelKey: SHADOW_MODEL_KEY,
      spaceKey: SHADOW_SPACE_KEY,
      vectorIndexName: `imageFaces_vec_${SHADOW_SPACE_KEY}`,
      status: "shadow",
      thresholds: { match: 0.4, strongMatch: 0.58, reviewFloor: 0.31 },
    });
    expect(body.data.find((model) => model.modelKey === ACTIVE_MODEL_KEY)).toMatchObject({
      spaceKey: ACTIVE_SPACE_KEY,
      status: "active",
    });
  });

  it("I4: refuses an unauthenticated caller on the registry read", async () => {
    const response = await listFaceModels(listRequest(null));
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("authentication_required");
  });

  it("I4: refuses a signed-in client on the registry read", async () => {
    const response = await listFaceModels(listRequest(client.cookie));
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details?.requiredRole).toBe("admin");
  });

  it("I4: refuses an unauthenticated caller on the threshold patch", async () => {
    const response = await patchFaceModel(
      modelPatch(
        SHADOW_MODEL_KEY,
        { thresholds: { match: 0.5, strongMatch: 0.6, reviewFloor: 0.4 }, reason: "x" },
        null
      )
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expect(body.error.code).toBe("authentication_required");
    expect((await storedModel(SHADOW_MODEL_KEY)).thresholds.match).toBe(0.4);
  });

  it("I4: refuses a signed-in client on the threshold patch", async () => {
    const response = await patchFaceModel(
      modelPatch(
        SHADOW_MODEL_KEY,
        { thresholds: { match: 0.5, strongMatch: 0.6, reviewFloor: 0.4 }, reason: "x" },
        client.cookie
      )
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("forbidden");
    expect((await storedModel(SHADOW_MODEL_KEY)).thresholds.match).toBe(0.4);
  });
});
