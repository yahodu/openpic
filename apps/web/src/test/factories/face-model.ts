import { ObjectId } from "mongodb";

/**
 * `faceModels` fixtures (OP-148, schema §17.2; CONVENTIONS §3's `buildX`
 * convention).
 *
 * The registry is policy-as-data: a row's `spaceKey`, `vectorPath`,
 * `vectorIndexName`, `dimensions` and `similarity` are the *index-defining*
 * fields — they change only when a new Atlas vector index is built — while
 * `thresholds` and `status` are the operator-editable ones. Every case that
 * writes through the admin API starts from this factory so the two groups stay
 * visibly apart.
 *
 * The stored `_id` is an `ObjectId`; the admin routes address a row by its
 * `modelKey`, never by `_id` (§9.6 writes the path as `/{modelKey}`).
 */

/** The active recognition model the defaults describe (`platformSettings` §20.4). */
export const ACTIVE_MODEL_KEY = "insightface-antelopev2-2026-03";

/** The active embedding space (`platformSettings.face.activeSpaceKey`). */
export const ACTIVE_SPACE_KEY = "arcface_r100_512";

/** A candidate recognition model a swap would promote. */
export const SHADOW_MODEL_KEY = "insightface-antelopev3-2026-06";

/** The candidate model's own embedding space. */
export const SHADOW_SPACE_KEY = "arcface_r100_512_v2";

/** A `faceModels` document as the registry stores it (§17.2). */
export interface FaceModelRow {
  readonly _id: ObjectId;
  readonly modelKey: string;
  readonly role: "detection" | "landmark2d" | "landmark3d" | "attribute" | "recognition";
  readonly spaceKey: string;
  readonly vectorPath: string;
  readonly dimensions: number;
  readonly similarity: "dotProduct" | "cosine" | "euclidean";
  readonly vectorIndexName: string;
  readonly source: { readonly repo: string; readonly revision: string };
  readonly thresholds: {
    readonly match: number;
    readonly strongMatch: number;
    readonly reviewFloor: number;
  };
  readonly status: "active" | "shadow" | "retired";
  readonly activatedAt: Date | null;
  readonly retiredAt: Date | null;
}

/**
 * Build one registry row.
 *
 * The defaults describe the **active** model; the candidate-model constants
 * above make an override read as a whole row (`{modelKey: SHADOW_MODEL_KEY,
 * spaceKey: SHADOW_SPACE_KEY, status: "shadow"}`).
 *
 * @param overrides - Fields to replace on the default row.
 * @returns The row.
 */
export function makeFaceModel(overrides: Partial<FaceModelRow> = {}): FaceModelRow {
  return {
    _id: new ObjectId(),
    modelKey: ACTIVE_MODEL_KEY,
    role: "recognition",
    spaceKey: ACTIVE_SPACE_KEY,
    vectorPath: `vectors.${ACTIVE_SPACE_KEY}`,
    dimensions: 512,
    similarity: "dotProduct",
    vectorIndexName: `imageFaces_vec_${ACTIVE_SPACE_KEY}`,
    source: { repo: "hf://openpic/antelopev2", revision: "a91f2c" },
    thresholds: { match: 0.38, strongMatch: 0.55, reviewFloor: 0.3 },
    status: "active",
    activatedAt: new Date("2026-03-01T00:00:00.000Z"),
    retiredAt: null,
    ...overrides,
  };
}

/**
 * Build the candidate (shadow) recognition model a promotion targets.
 *
 * @param overrides - Fields to replace on the candidate row.
 * @returns The row, in `status: "shadow"`.
 */
export function makeShadowFaceModel(overrides: Partial<FaceModelRow> = {}): FaceModelRow {
  return makeFaceModel({
    modelKey: SHADOW_MODEL_KEY,
    spaceKey: SHADOW_SPACE_KEY,
    vectorPath: `vectors.${SHADOW_SPACE_KEY}`,
    vectorIndexName: `imageFaces_vec_${SHADOW_SPACE_KEY}`,
    source: { repo: "hf://openpic/antelopev3", revision: "b42d1e" },
    thresholds: { match: 0.4, strongMatch: 0.58, reviewFloor: 0.31 },
    status: "shadow",
    activatedAt: null,
    ...overrides,
  });
}
