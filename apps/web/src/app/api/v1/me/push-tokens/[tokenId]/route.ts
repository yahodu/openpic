import { ObjectId } from "mongodb";
import { z } from "zod";

import { getAuth } from "@/server/auth";
import { requireAuth } from "@/server/auth/guards";
import { getRateLimitConfig } from "@/server/config/env";
import { featureEnabled } from "@/server/config/feature-flags";
import { getDb } from "@/server/db/mongo";
import { defineRoute, type RouteStage } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { createRateLimiter, rateLimitStage } from "@/server/rate-limit";

import { loadPushTokens, savePushTokens } from "../_lib/push-tokens";

/**
 * `DELETE /api/v1/me/push-tokens/{tokenId}` — forget one registered device
 * (contract §1.2, phase 3; ADR-1004 D6, D7).
 *
 * Guarded with the `user` label and rate class `write.normal`, behind
 * `FEATURE_PUSH`. The id is the registration's device-derived handle; an
 * unknown or **foreign** id is `404 not_found` (never `403`, so the surface is
 * not an existence oracle), and a successful delete answers `204` with no body.
 */

/** The `204` body placeholder: the pipeline serves no body for this status. */
const noContentSchema = z.null();

/** The gate runs before auth (ADR-1004 D7): a gated stub must not answer 401/403. */
const gatedAuth: RouteStage = (ctx, request) => {
  if (!featureEnabled("push")) {
    throw appError("not_found");
  }
  return requireAuth("user", { auth: getAuth(), database: getDb() })(ctx, request);
};

/**
 * The `{tokenId}` path segment.
 *
 * `defineRoute` hands the handler only the request, so the dynamic segment is
 * read off the URL (the same way `me/notifications/{id}` does). A missing or
 * undecodable segment is `null`, which the handler maps onto `404`.
 *
 * @param request - The inbound request.
 * @returns The decoded segment, or `null`.
 */
function tokenIdFromRequest(request: Request): string | null {
  const raw = new URL(request.url).pathname
    .split("/")
    .filter((segment) => segment !== "")
    .at(-1);
  if (raw === undefined) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw);
    return decoded === "" ? null : decoded;
  } catch {
    return null;
  }
}

export const DELETE = defineRoute({
  route: "/api/v1/me/push-tokens/:tokenId",
  response: noContentSchema,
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

    const tokenId = tokenIdFromRequest(ctx.request);
    if (tokenId === null) {
      throw appError("not_found", { details: { resource: "push-token" } });
    }

    const userId = new ObjectId(principal);
    const existing = await loadPushTokens(userId);
    const remaining = existing.filter((record) => record.deviceId !== tokenId);
    if (remaining.length === existing.length) {
      throw appError("not_found", { details: { resource: "push-token" } });
    }

    await savePushTokens(userId, remaining);
    return { status: 204, body: null };
  },
});
