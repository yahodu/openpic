import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import {
  FACE_MODEL_STATUSES,
  FACE_MODELS_COLLECTION,
  faceModelRowSchema,
  faceModelThresholdsSchema,
  faceModelWireRow,
  type StoredFaceModel,
} from "@/server/admin/face-models";
import { pathSegment } from "@/server/admin/path-param";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `PATCH /api/v1/admin/face-models/{modelKey}` — tune a registered model
 * (OP-148 §3, contract §9.6, schema §17.2; ADR-1015).
 *
 * Only the two operator-owned groups move: `status` (`active` | `shadow` |
 * `retired`) and `thresholds`. **A threshold change must never require an index
 * rebuild** — thresholds are applied in the aggregation pipeline, not baked into
 * the index — so `spaceKey`, `vectorPath`, `vectorIndexName`, `dimensions` and
 * `similarity` are not even admitted by the body schema (a strict object: any
 * other key is `422 validation_failed`), and `platformSettings` is never touched.
 */

/** The patch body: the two editable groups and §9.1's reason. */
const patchBodySchema = z.strictObject({
  thresholds: faceModelThresholdsSchema.optional(),
  status: z.enum(FACE_MODEL_STATUSES).optional(),
  reason: z.string().optional(),
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/face-models/:modelKey",
  section: "§9.6",
  action: "admin.face_model.updated",
  reason: "required",
  body: patchBodySchema,
  response: faceModelRowSchema,
  mutate: async ({ session, body, actor, request }) => {
    const modelKey = pathSegment(request);
    const collection = platformRepo(getDb()).collection(FACE_MODELS_COLLECTION);

    const existing = (await collection.findOne(
      { modelKey },
      { session }
    )) as StoredFaceModel | null;
    if (existing === null) {
      throw appError("not_found");
    }

    const updated = (await collection.findOneAndUpdate(
      { modelKey },
      {
        $set: {
          ...(body.thresholds === undefined ? {} : { thresholds: body.thresholds }),
          ...(body.status === undefined ? {} : { status: body.status }),
          updatedAt: systemClock.now(),
          updatedByUserId: actor,
        },
      },
      { returnDocument: "after", session }
    )) as unknown as StoredFaceModel | null;
    if (updated === null) {
      throw appError("not_found");
    }

    return {
      body: faceModelWireRow(updated),
      target: { kind: "face_model", id: modelKey },
      before: { status: existing.status, thresholds: { ...existing.thresholds } },
      after: { status: updated.status, thresholds: { ...updated.thresholds } },
    };
  },
});
