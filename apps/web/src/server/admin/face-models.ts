import { z } from "zod";

/**
 * The face-model registry's stored shape and its wire projection (OP-148 §3,
 * contract §9.6, schema §17.2).
 *
 * The registry is policy-as-data: `spaceKey`, `vectorPath`, `vectorIndexName`,
 * `dimensions` and `similarity` define an Atlas vector index and change only
 * when a new one is built, while `thresholds` and `status` are the operator's.
 * Both the admin read and the admin write project through
 * {@link faceModelWireRow}, so the wire never serves a stored extra (the
 * driver's `_id`, a stray annotation) and both routes publish one shape.
 */

/** The registry collection (§17.2). */
export const FACE_MODELS_COLLECTION = "faceModels";

/** The face rows the promotion gate counts coverage over (§17.3). */
export const IMAGE_FACES_COLLECTION = "imageFaces";

/** §9.6's three lifecycle states. */
export const FACE_MODEL_STATUSES = ["active", "shadow", "retired"] as const;

/** A member of {@link FACE_MODEL_STATUSES}. */
export type FaceModelStatus = (typeof FACE_MODEL_STATUSES)[number];

/** The operator-editable similarity thresholds (§17.2). */
export const faceModelThresholdsSchema = z.object({
  match: z.number(),
  strongMatch: z.number(),
  reviewFloor: z.number(),
});

/** One registry row as the admin API serves it. */
export const faceModelRowSchema = z.object({
  modelKey: z.string(),
  role: z.string(),
  spaceKey: z.string(),
  vectorPath: z.string(),
  dimensions: z.number().int(),
  similarity: z.string(),
  vectorIndexName: z.string(),
  source: z.object({ repo: z.string(), revision: z.string() }),
  thresholds: faceModelThresholdsSchema,
  status: z.enum(FACE_MODEL_STATUSES),
  activatedAt: z.string().nullable(),
  retiredAt: z.string().nullable(),
});

/** A registry row on the wire. */
export type FaceModelRow = z.infer<typeof faceModelRowSchema>;

/** A registry row as it is stored. */
export interface StoredFaceModel {
  readonly _id: unknown;
  readonly modelKey: string;
  readonly role: string;
  readonly spaceKey: string;
  readonly vectorPath: string;
  readonly dimensions: number;
  readonly similarity: string;
  readonly vectorIndexName: string;
  readonly source: { readonly repo: string; readonly revision: string };
  readonly thresholds: z.infer<typeof faceModelThresholdsSchema>;
  readonly status: FaceModelStatus;
  readonly activatedAt?: Date | null;
  readonly retiredAt?: Date | null;
}

/** Render a stored instant as ISO-8601, or `null`. */
function isoOrNull(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/**
 * Project a stored row onto the §9.6 wire shape.
 *
 * @param row - The stored registry document.
 * @returns The row as the admin API serves it.
 */
export function faceModelWireRow(row: StoredFaceModel): FaceModelRow {
  return {
    modelKey: row.modelKey,
    role: row.role,
    spaceKey: row.spaceKey,
    vectorPath: row.vectorPath,
    dimensions: row.dimensions,
    similarity: row.similarity,
    vectorIndexName: row.vectorIndexName,
    source: { repo: row.source.repo, revision: row.source.revision },
    thresholds: { ...row.thresholds },
    status: row.status,
    activatedAt: isoOrNull(row.activatedAt),
    retiredAt: isoOrNull(row.retiredAt),
  };
}
