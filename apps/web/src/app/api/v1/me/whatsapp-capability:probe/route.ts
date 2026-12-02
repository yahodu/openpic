import { ObjectId } from "mongodb";
import { z } from "zod";

import { getAuth } from "@/server/auth";
import { requireAuth } from "@/server/auth/guards";
import { getRateLimitConfig } from "@/server/config/env";
import { featureEnabled } from "@/server/config/feature-flags";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute, type RouteStage } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { getWhatsAppCapabilityProbe } from "@/server/notifications/whatsapp-capability-probe";
import { createRateLimiter, rateLimitStage } from "@/server/rate-limit";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/me/whatsapp-capability:probe` — measure the caller's WhatsApp
 * reachability and store it (contract §1.1, phase 2; ADR-1004 D2–D4, D7).
 *
 * Guarded with the `user:complete` label and rate class `write.normal`, behind
 * `FEATURE_WHATSAPP`. The probe writes **exactly** the two
 * `contactCapabilities` fields — no preference row, no type row, no other
 * profile field — and the reported `checkedAt` is the instant it stored.
 * A provider failure is `502 bad_gateway` and writes nothing, so a retry is
 * safe.
 */

/** The Better Auth-owned user collection (schema §13.1); the phone lives there. */
const BETTER_AUTH_USER = "user";

/** The `200` body: the two documented keys and nothing else (§1.1). */
const probeResponseSchema = z.object({
  whatsappCapable: z.boolean(),
  checkedAt: z.iso.datetime(),
});

/** The gate runs before auth (ADR-1004 D7): a gated stub must not answer 401/403. */
const gatedAuth: RouteStage = (ctx, request) => {
  if (!featureEnabled("whatsapp")) {
    throw appError("not_found");
  }
  return requireAuth("user:complete", { auth: getAuth(), database: getDb() })(ctx, request);
};

export const POST = defineRoute({
  route: "/api/v1/me/whatsapp-capability:probe",
  response: probeResponseSchema,
  auth: gatedAuth,
  rateLimitIdentity: rateLimitStage({
    classKey: "write.normal",
    limiter: createRateLimiter(),
    salt: getRateLimitConfig().salt,
  }),
  handler: async (ctx) => {
    const principal = ctx.principal;
    if (principal === undefined) {
      throw appError("authentication_required");
    }

    const db = getDb();
    const userId = new ObjectId(principal);
    const account = (await platformRepo(db)
      .collection(BETTER_AUTH_USER)
      .findOne({ _id: userId })) as { readonly phoneNumber?: unknown } | null;
    const phoneNumber = typeof account?.phoneNumber === "string" ? account.phoneNumber : "";

    let capable: boolean;
    try {
      ({ capable } = await getWhatsAppCapabilityProbe().probe(phoneNumber));
    } catch {
      // Nothing is written on this path, so the caller may retry (D3).
      throw appError("bad_gateway");
    }

    const checkedAt = systemClock.now();
    await platformRepo(db)
      .collection(COLLECTIONS.userProfiles)
      .updateOne(
        { userId },
        {
          $set: {
            "contactCapabilities.whatsappCapable": capable,
            "contactCapabilities.whatsappCheckedAt": checkedAt,
          },
        }
      );

    return { body: { whatsappCapable: capable, checkedAt: checkedAt.toISOString() } };
  },
});
