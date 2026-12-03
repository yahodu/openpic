import { ObjectId, type ClientSession, type Db, type Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathSegment } from "@/server/admin/path-param";
import { entitlementsChanged } from "@/server/admin/plan-version";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { ifMatchSatisfied, strongETag } from "@/server/http/etag";
import { appError } from "@/server/http/errors";
import { listEnabledNotificationTypes } from "@/server/notifications/notification-types-read";
import { mongoRecipientRepository } from "@/server/repos/notification-recipients";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { entitlementSchema, planSchema, type Plan } from "@/server/plans/plans";

/**
 * `PATCH`/`DELETE /api/v1/admin/plans/{key}` — the plan policy write and the
 * deletion refusal (OP-145 §3/§5, contract §9.3, schema §14.1/§14.3;
 * ADR-1008 §D3/§D6).
 *
 * A plan is read-modify-write policy that live subscriptions point at, so the
 * PATCH is guarded on the plan's `version` as a strong ETag (§9.3's `If-Match`):
 * a missing header is `428 precondition_required`, a stale one is `412
 * etag_mismatch` carrying `details.currentETag`, and neither writes anything.
 * The version bumps **only** when the entitlements change (`entitlementsChanged`)
 * — `subscribedPlanVersion` is the snapshot a customer bought, so a copy edit
 * must not re-version the catalogue. An absent body field is left untouched,
 * and `entitlements` replaces the map when present.
 *
 * The `DELETE` is deliberate: plans are never deleted (live subscriptions and
 * historical invoices point at them), so an attempt answers `422
 * plan_deletion_forbidden` with `details.activeSubscriptionCount`, and
 * retirement is `PATCH { active: false }`.
 *
 * §9.1's transparency rule runs on the successful PATCH: one `admin.plan.modified`
 * in-app row per **other** active admin, never the actor. The row is written in
 * the mutation's own transaction, so a plan change and its notice cannot
 * diverge.
 */

/** The PATCH body; `reason` stays optional so §9.1's gate answers `reason_required`. */
const patchPlanBodySchema = z.object({
  reason: z.string().optional(),
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  marketingFeatures: z.array(z.string()).optional(),
  active: z.boolean().optional(),
  entitlements: z.record(z.string(), entitlementSchema).optional(),
});

/** The DELETE body: §9.1 still asks the operator for a reason. */
const deletePlanBodySchema = z.object({ reason: z.string().optional() });

/** The catalogue key the transparency rule emits (notification design §4.10). */
const PLAN_MODIFIED_TYPE_KEY = "admin.plan.modified";

/**
 * Write one `admin.plan.modified` feed row per active platform admin who is not
 * the actor (§9.1: "notifies **other** admins — pricing changes must never be
 * invisible").
 *
 * @param input - The transaction, the actor and the plan facts to announce.
 */
async function notifyOtherAdmins(input: {
  readonly db: Db;
  readonly session: ClientSession;
  readonly actor: string;
  readonly planKey: string;
  readonly planName: string;
  readonly version: number;
  readonly reason: string | null;
}): Promise<void> {
  const recipients = await mongoRecipientRepository(input.db).listPlatformAdminUserIds();
  const others = recipients.filter((userId) => userId !== input.actor);
  if (others.length === 0) {
    return;
  }

  // A disabled routing row is a live routing fact: no type, no notice.
  const typeRow = (await listEnabledNotificationTypes({ db: input.db })).find(
    (type) => type.typeKey === PLAN_MODIFIED_TYPE_KEY
  );
  if (typeRow === undefined) {
    return;
  }

  const now = systemClock.now();
  const title = `${input.planName} plan updated`;
  const body =
    `Version ${String(input.version)} of the ${input.planName} plan was changed by another administrator` +
    (input.reason === null ? "." : `: ${input.reason}`);

  await platformRepo(input.db)
    .collection(COLLECTIONS.notifications)
    .insertMany(
      others.map((userId) => ({
        userId: new ObjectId(userId),
        tenantId: null,
        eventId: null,
        typeKey: PLAN_MODIFIED_TYPE_KEY,
        severity: typeRow.severity,
        titleKey: PLAN_MODIFIED_TYPE_KEY,
        title,
        body,
        data: { planKey: input.planKey, version: input.version },
        actionTarget: null,
        actions: [],
        groupKey: null,
        groupCount: 1,
        readAt: null,
        expireAt: null,
        createdAt: now,
        updatedAt: now,
      })),
      { session: input.session }
    );
}

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/plans/:planKey",
  section: "§9.3",
  action: "admin.plan.modified",
  reason: "required",
  body: patchPlanBodySchema,
  response: planSchema,
  mutate: async ({ session, body, reason, actor, request }) => {
    const db = getDb();
    const key = pathSegment(request);
    const plans = platformRepo(db).collection(COLLECTIONS.plans);

    const row = await plans.findOne({ key }, { session });
    if (row === null) {
      throw appError("not_found");
    }
    const plan = planSchema.parse(row);

    const currentETag = strongETag(plan.version);
    if (request.headers.get("if-match") === null) {
      throw appError("precondition_required", { details: { header: "If-Match" } });
    }
    if (!ifMatchSatisfied(request, currentETag)) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    const entitlementsMove =
      body.entitlements !== undefined && entitlementsChanged(plan.entitlements, body.entitlements);
    const version = entitlementsMove ? plan.version + 1 : plan.version;
    const entitlements = body.entitlements ?? plan.entitlements;

    const set: Document = { version };
    if (body.name !== undefined) set.name = body.name;
    if (body.description !== undefined) set.description = body.description;
    if (body.marketingFeatures !== undefined) set.marketingFeatures = body.marketingFeatures;
    if (body.active !== undefined) set.active = body.active;
    if (body.entitlements !== undefined) set.entitlements = body.entitlements;

    await plans.updateOne({ key }, { $set: set }, { session });

    await notifyOtherAdmins({
      db,
      session,
      actor,
      planKey: key,
      planName: body.name ?? plan.name,
      version,
      reason,
    });

    const updated: Plan = {
      ...plan,
      version,
      entitlements,
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.marketingFeatures === undefined
        ? {}
        : { marketingFeatures: body.marketingFeatures }),
      ...(body.active === undefined ? {} : { active: body.active }),
    };

    return {
      body: updated,
      target: { kind: "plan", id: key },
      before: { version: plan.version, entitlements: plan.entitlements },
      after: { version, entitlements },
    };
  },
});

export const DELETE = defineAdminMutation({
  route: "/api/v1/admin/plans/:planKey",
  section: "§9.3",
  action: "admin.plan.deletion_refused",
  reason: "required",
  body: deletePlanBodySchema,
  response: z.object({}),
  mutate: async ({ session, request }) => {
    const db = getDb();
    const key = pathSegment(request);
    const plans = platformRepo(db).collection(COLLECTIONS.plans);

    const plan = await plans.findOne({ key }, { session });
    if (plan === null) {
      throw appError("not_found");
    }

    // `cancelled` rows are history, not holders of the plan.
    const activeSubscriptionCount = await platformRepo(db)
      .collection(COLLECTIONS.subscriptions)
      .countDocuments({ activePlanKey: key, status: { $ne: "cancelled" } }, { session });

    throw appError("plan_deletion_forbidden", { details: { activeSubscriptionCount } });
  },
});
