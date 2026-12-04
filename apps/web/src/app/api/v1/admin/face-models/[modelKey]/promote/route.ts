import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import {
  PROMOTION_COVERAGE_THRESHOLD_PERCENT,
  backfillCoveragePercent,
  meetsPromotionCoverage,
} from "@/server/admin/face-model-coverage";
import {
  FACE_MODELS_COLLECTION,
  IMAGE_FACES_COLLECTION,
  type StoredFaceModel,
} from "@/server/admin/face-models";
import { pathSegment } from "@/server/admin/path-param";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import {
  PLATFORM_SETTINGS_COLLECTION,
  PLATFORM_SETTINGS_SINGLETON_ID,
  getPlatformSettings,
  invalidatePlatformSettings,
} from "@/server/settings/platform-settings";

/**
 * `POST /api/v1/admin/face-models/{modelKey}/promote` — the guarded model swap
 * (OP-148 §4, contract §9.6 / §10.3.2; schema §17.2; ADR-1015).
 *
 * `platformSettings.face.activeSpaceKey` **is** the production switch for a
 * model swap, so the one write in this route is that field — no downtime, no
 * deploy. Two things guard it:
 *
 *   - `confirmSpaceKey` must name the model row's own `spaceKey`, so a
 *     mis-addressed call cannot swap in a space nobody evaluated;
 *   - the new space's **backfill coverage** must be ≥ 99.9 %: an image not yet
 *     embedded into that space would become unsearchable the moment the switch
 *     moves, so below the threshold the call answers `409 backfill_incomplete`
 *     with `{ coveragePercent, required }` and writes nothing.
 *
 * The worker learns the switch on its next heartbeat (§10.3.2), so the
 * `platformSettings` read cache is invalidated before the answer returns.
 */

/** The promote body: the space the operator names, and §9.1's reason. */
const promoteBodySchema = z.strictObject({
  confirmSpaceKey: z.string().min(1),
  reason: z.string().optional(),
});

/** The promote answer: which model, which space it now runs in, and its coverage. */
const promoteResponseSchema = z.object({
  modelKey: z.string(),
  activeSpaceKey: z.string(),
  coveragePercent: z.number(),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/face-models/:modelKey/promote",
  section: "§9.6",
  action: "admin.face_model.promoted",
  reason: "required",
  body: promoteBodySchema,
  response: promoteResponseSchema,
  mutate: async ({ session, body, actor, request }) => {
    const db = getDb();
    const now = systemClock.now();
    const modelKey = pathSegment(request, 1);

    const model = (await platformRepo(db)
      .collection(FACE_MODELS_COLLECTION)
      .findOne({ modelKey }, { session })) as StoredFaceModel | null;
    if (model === null) {
      throw appError("not_found");
    }
    if (body.confirmSpaceKey !== model.spaceKey) {
      throw appError("validation_failed", { details: { field: "confirmSpaceKey" } });
    }

    const faces = platformRepo(db).collection(IMAGE_FACES_COLLECTION);
    const coveragePercent = backfillCoveragePercent(
      await faces.countDocuments({ spaceKeys: model.spaceKey }),
      await faces.countDocuments({})
    );
    if (!meetsPromotionCoverage(coveragePercent)) {
      throw appError("backfill_incomplete", {
        details: { coveragePercent, required: PROMOTION_COVERAGE_THRESHOLD_PERCENT },
      });
    }

    const settings = await getPlatformSettings({ db });
    const collection = platformRepo(db).collection(PLATFORM_SETTINGS_COLLECTION);
    const flipped = await collection.updateOne(
      { _id: PLATFORM_SETTINGS_SINGLETON_ID },
      {
        $set: {
          "face.activeSpaceKey": model.spaceKey,
          updatedAt: now.toISOString(),
          updatedByUserId: actor,
        },
      },
      { session }
    );
    if (flipped.matchedCount === 0) {
      // No singleton yet: persist the documented defaults with the switch
      // applied, so the flip survives the next settings read.
      const { _id: _singleton, ...defaults } = settings;
      await collection.insertOne(
        {
          ...defaults,
          _id: PLATFORM_SETTINGS_SINGLETON_ID,
          face: { ...defaults.face, activeSpaceKey: model.spaceKey },
          updatedAt: now.toISOString(),
          updatedByUserId: actor,
        },
        { session }
      );
    }
    // The next heartbeat must answer the new space, not a cached read (§10.3.2).
    invalidatePlatformSettings();

    return {
      body: { modelKey, activeSpaceKey: model.spaceKey, coveragePercent },
      target: { kind: "face_model", id: modelKey },
      before: { activeSpaceKey: settings.face.activeSpaceKey },
      after: { activeSpaceKey: model.spaceKey, coveragePercent },
    };
  },
});
