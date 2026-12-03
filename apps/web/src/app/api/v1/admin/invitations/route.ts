import { ObjectId } from "mongodb";
import { z } from "zod";

import { idSchema, isoDateTimeSchema } from "@openpic/contracts";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { inviteeEmail } from "@/server/collaboration/invitation-access";
import { invitationStatusSchema, PLATFORM_ADMIN_KIND } from "@/server/collaboration/invitation-dto";
import {
  deliveryFor,
  generateInvitationToken,
  hashInvitationToken,
  normalizeInvitee,
} from "@/server/collaboration/invitations";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { idempotencyStage, mongoIdempotencyStore } from "@/server/idempotency";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { addDays } from "@/server/runtime/time";

/**
 * `POST /api/v1/admin/invitations` — invite a platform administrator (OP-143 §4,
 * contract §9.1 + §9.2, schema §13.6; ADR-1006 §D6/§D7).
 *
 * This is the **only** way to gain the platform role: the Better Auth admin
 * plugin's role-granting verbs are refused (OP-143 §6), so an invitation is the
 * single audited, idempotent path to `userProfiles.platformRole: "admin"`.
 *
 * The route reuses the unified invitation machinery — the same canonical invitee,
 * hashed one-time token, expiry and terminal acceptance the co-organizer flow
 * proves — with `kind: "platform_admin"` and **no tenant** (schema §13.6:
 * `tenantId: null`). The `201` carries no token-shaped key; the raw token exists
 * only inside the rendered invitation link.
 *
 * §9.1 also makes this an audited admin mutation: the wrapper writes one
 * `auditLogs` row inside the invitation's own transaction, naming the
 * **invitation** as the target (an invite may precede the account, so the
 * invitation id is the only target that always exists).
 */

/** The invitation schema version stamped on every row (schema §13.6). */
const INVITATION_SCHEMA_VERSION = 1;

/** The invitation lifetime (schema §13.6 "Default 14 days"). */
const INVITATION_TTL_DAYS = 14;

/** The invitee as the client sends it — the normalizer names its own refusals. */
const inviteeBodySchema = z.object({
  kind: z.string(),
  userId: z.string().optional(),
  email: z.string().optional(),
  phoneE164: z.string().optional(),
});

/** The create body: one platform-admin invitation. */
const createAdminInvitationBodySchema = z.object({
  kind: z.literal(PLATFORM_ADMIN_KIND),
  invitee: inviteeBodySchema,
});

/** The created invitation, as the wire carries it (no token, no contact). */
const adminInvitationResponseSchema = z.object({
  id: idSchema,
  kind: z.literal(PLATFORM_ADMIN_KIND),
  status: invitationStatusSchema,
  expiresAt: isoDateTimeSchema,
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/invitations",
  section: "§9.2",
  action: "admin.invitation.sent",
  reason: "optional",
  body: createAdminInvitationBodySchema,
  response: adminInvitationResponseSchema,
  // §0.9 lists this route among the twelve that REQUIRE an `Idempotency-Key`.
  idempotency: idempotencyStage({ store: mongoIdempotencyStore(), required: true }),
  mutate: async ({ session, body, actor }) => {
    const db = getDb();
    const normalized = normalizeInvitee(body.invitee);
    if (!normalized.ok) {
      throw appError("validation_failed", {
        details: {
          fields: [
            {
              path: normalized.field,
              code: normalized.code,
              message: `The invitee is not usable as supplied (${normalized.code}).`,
            },
          ],
        },
      });
    }

    const invitee = normalized.invitee;
    const now = systemClock.now();
    const expiresAt = addDays(now, INVITATION_TTL_DAYS);
    const invitationId = new ObjectId();
    const channels = deliveryFor(invitee, await inviteeEmail(db, invitee)).channels;

    await platformRepo(db)
      .collection(COLLECTIONS.invitations)
      .insertOne(
        {
          _id: invitationId,
          kind: PLATFORM_ADMIN_KIND,
          // Schema §13.6: a platform-admin invitation carries no tenant and no event.
          tenantId: null,
          eventId: null,
          invitedByUserId: new ObjectId(actor),
          invitee,
          status: "pending",
          role: "admin",
          tokenHash: hashInvitationToken(generateInvitationToken()),
          channelsNotified: [...channels],
          expiresAt,
          expireAt: expiresAt,
          resolvedAt: null,
          resolvedVia: null,
          resolvedByUserId: null,
          revokedAt: null,
          revokedByUserId: null,
          revokeReason: null,
          createdAt: now,
          updatedAt: now,
          schemaVersion: INVITATION_SCHEMA_VERSION,
        },
        { session }
      );

    const responseBody: z.infer<typeof adminInvitationResponseSchema> = {
      id: invitationId.toHexString(),
      kind: PLATFORM_ADMIN_KIND,
      status: "pending",
      expiresAt: expiresAt.toISOString(),
    };

    return {
      body: responseBody,
      status: 201,
      target: { kind: "invitation", id: invitationId.toHexString() },
      before: {},
      after: { kind: PLATFORM_ADMIN_KIND, status: "pending", role: "admin" },
    };
  },
});
