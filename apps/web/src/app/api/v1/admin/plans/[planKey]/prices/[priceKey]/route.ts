import type { Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathSegment } from "@/server/admin/path-param";
import { pricePatchUpdate } from "@/server/admin/price-patch";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { planSchema, priceSchema, type PlanPrice } from "@/server/plans/plans";

/**
 * `PATCH /api/v1/admin/plans/{key}/prices/{priceKey}` — retire a price, never
 * re-price it (OP-145 §4, contract §9.3, schema §14.1; ADR-1008 §D2/§D4).
 *
 * `active` and `validUntil` are the only writable fields; an in-place
 * `amountMinor` edit is `422 price_amount_immutable`, because live subscriptions
 * and historical invoices point at the `priceKey` they were sold under. The
 * whitelist decision itself belongs to `pricePatchUpdate`, so the route only
 * transports it: `validation_failed` and `price_amount_immutable` both write
 * nothing. A price edit never touches `plans.version` — a price is not policy —
 * and an unknown plan or `priceKey` is `404 not_found`.
 */

/**
 * The PATCH body, left open so the whitelist sees every field the caller sent.
 *
 * `validUntil` arrives as an ISO string; it is coerced here, because a string
 * persisted in place of a `Date` would never compare against `now` in
 * `isGrantActive`. A malformed instant is forwarded unchanged so the whitelist
 * refuses it by name.
 */
const patchPriceBodySchema = z
  .record(z.string(), z.unknown())
  .transform((body): Record<string, unknown> => {
    const validUntil = body.validUntil;
    if (typeof validUntil !== "string") {
      return body;
    }
    return z.iso.datetime().safeParse(validUntil).success
      ? { ...body, validUntil: new Date(validUntil) }
      : body;
  });

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/plans/:planKey/prices/:priceKey",
  section: "§9.3",
  action: "admin.plan.price_updated",
  reason: "required",
  body: patchPriceBodySchema,
  response: priceSchema,
  mutate: async ({ session, body, request }) => {
    const db = getDb();
    const key = pathSegment(request, 2);
    const priceKey = pathSegment(request);

    const patch = pricePatchUpdate(body);
    if (!patch.ok) {
      throw appError(patch.code, { details: { fields: patch.fields } });
    }

    const plans = platformRepo(db).collection(COLLECTIONS.plans);
    const row = await plans.findOne({ key }, { session });
    if (row === null) {
      throw appError("not_found");
    }
    const plan = planSchema.parse(row);
    const stored = plan.prices.find((price) => price.priceKey === priceKey);
    if (stored === undefined) {
      throw appError("not_found");
    }

    const set: Document = {};
    if (patch.update.active !== undefined) set["prices.$.active"] = patch.update.active;
    if (patch.update.validUntil !== undefined) set["prices.$.validUntil"] = patch.update.validUntil;

    await plans.updateOne({ key, "prices.priceKey": priceKey }, { $set: set }, { session });

    const updated: PlanPrice = {
      ...stored,
      ...(patch.update.active === undefined ? {} : { active: patch.update.active }),
      ...(patch.update.validUntil === undefined ? {} : { validUntil: patch.update.validUntil }),
    };

    return {
      body: updated,
      target: { kind: "plan", id: key },
      before: { priceKey, active: stored.active, validUntil: stored.validUntil },
      after: { priceKey, active: updated.active, validUntil: updated.validUntil },
    };
  },
});
