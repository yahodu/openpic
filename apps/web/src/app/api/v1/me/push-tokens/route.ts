import { ObjectId } from "mongodb";
import { z } from "zod";

import { getAuth } from "@/server/auth";
import { requireAuth } from "@/server/auth/guards";
import { getRateLimitConfig } from "@/server/config/env";
import { featureEnabled } from "@/server/config/feature-flags";
import { getDb } from "@/server/db/mongo";
import { defineRoute, type RouteStage } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { hashPushToken, upsertPushToken, type PushTokenRecord } from "@/server/me/push-tokens";
import { createRateLimiter, rateLimitStage } from "@/server/rate-limit";
import { systemClock } from "@/server/runtime/clock";

import {
  loadPushTokens,
  projectRegistration,
  pushRegistrationSchema,
  savePushTokens,
} from "./_lib/push-tokens";

/**
 * `GET|POST /api/v1/me/push-tokens` — list the caller's registered devices and
 * register one (contract §1.2, phase 3; ADR-1004 D5–D7).
 *
 * Guarded with the `user` label, behind `FEATURE_PUSH`. `GET` answers a bare
 * array of `{ id, platform, deviceId, lastSeenAt }`; `POST` upserts **per
 * `deviceId`** and answers `200` with one such element. Only the token's digest
 * is stored: the raw token reaches the server once and appears in no document,
 * no response and no log line.
 */

/** The registration body (contract §1.2). Validation runs before any write. */
const registerBodySchema = z.object({
  token: z.string().min(1),
  platform: z.enum(["android", "ios"]),
  deviceId: z.string().min(1),
});

/** The gate runs before auth (ADR-1004 D7): a gated stub must not answer 401/403. */
const gatedAuth: RouteStage = (ctx, request) => {
  if (!featureEnabled("push")) {
    throw appError("not_found");
  }
  return requireAuth("user", { auth: getAuth(), database: getDb() })(ctx, request);
};

export const GET = defineRoute({
  route: "/api/v1/me/push-tokens",
  response: z.array(pushRegistrationSchema),
  auth: gatedAuth,
  rateLimitIdentity: rateLimitStage({
    classKey: "read.normal",
    limiter: createRateLimiter(),
    salt: getRateLimitConfig().salt,
  }),
  handler: async (ctx) => {
    const principal = ctx.principal;
    if (principal === undefined) {
      throw appError("authentication_required");
    }

    const tokens = await loadPushTokens(new ObjectId(principal));
    return { body: tokens.map(projectRegistration) };
  },
});

export const POST = defineRoute({
  route: "/api/v1/me/push-tokens",
  body: registerBodySchema,
  response: pushRegistrationSchema,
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

    const userId = new ObjectId(principal);
    const incoming: PushTokenRecord = {
      tokenHash: hashPushToken(ctx.body.token),
      platform: ctx.body.platform,
      deviceId: ctx.body.deviceId,
      lastSeenAt: systemClock.now(),
    };

    const existing = await loadPushTokens(userId);
    await savePushTokens(userId, upsertPushToken(existing, incoming));

    return { body: projectRegistration(incoming) };
  },
});
