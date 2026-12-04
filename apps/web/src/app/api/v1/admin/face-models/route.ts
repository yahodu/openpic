import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import {
  FACE_MODELS_COLLECTION,
  faceModelRowSchema,
  faceModelWireRow,
  type StoredFaceModel,
} from "@/server/admin/face-models";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/face-models` — the model registry read (OP-148 §3, contract
 * §9.6, schema §17.2).
 *
 * Every registered model with the space it embeds into, the index it needs and
 * the thresholds in force, so an operator can see what a promotion would swap.
 * A read: no `reason`, no audit row — but still the `admin` label (§9.1).
 */

/** The list envelope every admin catalogue route uses. */
const registryResponseSchema = z.object({ data: z.array(faceModelRowSchema) });

export const GET = defineRoute({
  route: "/api/v1/admin/face-models",
  response: registryResponseSchema,
  auth: adminAuthStage(),
  handler: async () => {
    const rows = (await platformRepo(getDb())
      .collection(FACE_MODELS_COLLECTION)
      .find({})
      .sort({ modelKey: 1 })
      .toArray()) as unknown as readonly StoredFaceModel[];

    return { body: { data: rows.map(faceModelWireRow) } };
  },
});
