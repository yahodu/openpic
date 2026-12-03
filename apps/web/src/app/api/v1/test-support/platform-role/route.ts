import { ObjectId } from "mongodb";
import { z } from "zod";

import { getAppEnv, isTestSurfaceEnabled } from "@/server/config/env";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";

/**
 * Test-only platform-role grant (OP-143 §D8, ADR-1006 §D8).
 *
 * Nothing in production may hand out the platform role — §9.2's invitation flow
 * is the only path, and it needs an admin to start — so the e2e suite cannot
 * bootstrap its first admin without this seam. It answers `404` outside the
 * `test`/`e2e` environments, exactly as the OTP read-back and log-dump routes do.
 */

/** Node runtime so the route shares the server process's database client. */
export const runtime = "nodejs";

const grantBodySchema = z.object({
  userId: z.string(),
  platformRole: z.enum(["admin", "client"]),
});

const grantResponseSchema = z.object({ userId: z.string(), platformRole: z.string() });

export const POST = defineRoute({
  route: "/api/v1/test-support/platform-role",
  body: grantBodySchema,
  response: grantResponseSchema,
  handler: async (ctx) => {
    if (!isTestSurfaceEnabled(getAppEnv())) {
      throw appError("not_found");
    }

    await getDb()
      .collection("userProfiles")
      .updateOne(
        { userId: new ObjectId(ctx.body.userId) },
        { $set: { platformRole: ctx.body.platformRole } }
      );

    return { body: { userId: ctx.body.userId, platformRole: ctx.body.platformRole } };
  },
});
