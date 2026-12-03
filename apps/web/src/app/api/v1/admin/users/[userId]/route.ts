import type { ClientSession, Document, ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage, defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { assertLastAdminTransition } from "@/server/admin/last-admin";
import { pathObjectId } from "@/server/admin/path-param";
import {
  adminUserRowSchema,
  projectUserRow,
  type StoredProfile,
  type StoredUser,
} from "@/server/admin/user-dto";
import { adminAuditActor, writeAuditLog } from "@/server/audit/audit-log";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { withTransaction } from "@/server/db/transaction";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET`/`PATCH /api/v1/admin/users/{userId}` — one account, for support
 * (OP-144 §4 + §7 + §8, contract §9.1 + §9.2 + §0.15, ADR-1007 §D6/§D8).
 *
 * The detail is a **privileged read**: it returns the stored contact unmasked
 * (support necessity) and writes one `user.contact.viewed` audit row per view
 * that carries no contact at all — an audit trail that copied the disclosure
 * would be a second contact list. It carries the profile, the workspaces, the
 * events, the data-subject requests and the recent dispatches, and never a face
 * vector, push-token hash or session token (§0.15).
 *
 * The PATCH edits `displayName`, `status` and `platformRole`, gated by §9.1's
 * `reason` and audited. An admin may not change their **own** role (`422`), and
 * a demotion that would remove the last active admin is `409 last_admin`; the
 * guard and the write are serialised (§D9).
 */

/** The Better Auth `user` collection (schema §13.1). */
const USER_COLLECTION = "user";

/** One workspace the account belongs to. */
const membershipSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
});

/** One event the account organizes. */
const eventSchema = z.object({ id: z.string(), name: z.string() });

/** One data-subject request the account opened. */
const dataRequestSchema = z.object({ id: z.string(), requestType: z.string() });

/** One recent dispatch the account received. */
const dispatchSchema = z.object({ id: z.string(), typeKey: z.string() });

/** The single-account envelope. */
const userDetailSchema = z.object({
  user: adminUserRowSchema,
  tenants: z.array(membershipSchema),
  events: z.array(eventSchema),
  dataRequests: z.array(dataRequestSchema),
  dispatches: z.array(dispatchSchema),
});

/** The PATCH body. `reason` stays optional so §9.1's gate answers `reason_required`. */
const patchUserBodySchema = z.object({
  displayName: z.string().trim().min(1).optional(),
  status: z.enum(["active", "suspended", "deletion_pending", "deleted"]).optional(),
  platformRole: z.enum(["client", "admin"]).optional(),
  reason: z.string().optional(),
});

/** The PATCH answer. */
const patchUserResponseSchema = z.object({ user: adminUserRowSchema });

/** The stored `userProfiles` document, as the PATCH writes it (schema §13.2). */
type ProfileDocument = StoredProfile & { readonly displayName?: unknown };

/**
 * Load one account and its profile.
 *
 * @param userId - The account id.
 * @param session - The transaction to read inside, when the caller has one.
 * @returns The account and its profile, or `null` when no account carries the id.
 */
async function loadAccount(
  userId: ObjectId,
  session?: ClientSession
): Promise<{ user: StoredUser; profile: StoredProfile | null } | null> {
  const repo = platformRepo(getDb());
  const options = session === undefined ? {} : { session };
  const user = (await repo
    .collection(USER_COLLECTION)
    .findOne({ _id: userId }, options)) as StoredUser | null;
  if (user === null) {
    return null;
  }
  const profile = (await repo
    .collection(COLLECTIONS.userProfiles)
    .findOne({ userId }, options)) as ProfileDocument | null;
  return { user, profile };
}

export const GET = defineRoute({
  route: "/api/v1/admin/users/:userId",
  response: userDetailSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const userId = pathObjectId(ctx.request);
    const repo = platformRepo(db);

    const account = await loadAccount(userId);
    if (account === null) {
      throw appError("not_found");
    }

    const [memberships, organizers, dataRequests, dispatches] = await Promise.all([
      repo.collection(COLLECTIONS.tenantMembers).find({ userId }).toArray(),
      repo.collection(COLLECTIONS.eventOrganizers).find({ userId }).toArray(),
      repo.collection(COLLECTIONS.dataSubjectRequests).find({ "subject.userId": userId }).toArray(),
      repo.collection(COLLECTIONS.dispatches).find({ userId }).toArray(),
    ]);

    const tenantIds = (memberships as readonly Record<string, unknown>[]).flatMap((row) =>
      row.tenantId === undefined || row.tenantId === null ? [] : [row.tenantId]
    );
    const eventIds = (organizers as readonly Record<string, unknown>[]).flatMap((row) =>
      row.eventId === undefined || row.eventId === null ? [] : [row.eventId]
    );
    const [tenants, events] = await Promise.all([
      tenantIds.length === 0
        ? []
        : repo
            .collection(COLLECTIONS.tenants)
            .find({ _id: { $in: tenantIds } })
            .toArray(),
      eventIds.length === 0
        ? []
        : repo
            .collection(COLLECTIONS.events)
            .find({ _id: { $in: eventIds } })
            .toArray(),
    ]);
    const tenantById = new Map(
      (tenants as readonly Record<string, unknown>[]).map((row) => [String(row._id), row])
    );
    const eventById = new Map(
      (events as readonly Record<string, unknown>[]).map((row) => [String(row._id), row])
    );

    // §9.2: the unmasked contact disclosure is itself audited, once per view,
    // and the row names the disclosure without carrying the contact.
    await withTransaction(async (session) => {
      await writeAuditLog(session, {
        actor: adminAuditActor(ctx.request.headers, ctx.principal ?? ""),
        action: "user.contact.viewed",
        target: { kind: "user", id: userId.toHexString() },
        before: {},
        after: {},
      });
    });

    return {
      body: {
        user: projectUserRow(account.user, account.profile, false),
        tenants: (memberships as readonly Record<string, unknown>[]).map((row) => {
          const tenant = tenantById.get(String(row.tenantId));
          return {
            id: String(row.tenantId),
            name: typeof tenant?.name === "string" ? tenant.name : "",
            role: typeof row.role === "string" ? row.role : "",
          };
        }),
        events: (organizers as readonly Record<string, unknown>[]).map((row) => {
          const event = eventById.get(String(row.eventId));
          return {
            id: String(row.eventId),
            name: typeof event?.name === "string" ? event.name : "",
          };
        }),
        dataRequests: (dataRequests as readonly Record<string, unknown>[]).map((row) => ({
          id: String(row._id),
          requestType: typeof row.requestType === "string" ? row.requestType : "",
        })),
        dispatches: (dispatches as readonly Record<string, unknown>[]).map((row) => ({
          id: String(row._id),
          typeKey: typeof row.typeKey === "string" ? row.typeKey : "",
        })),
      },
    };
  },
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/users/:userId",
  section: "§9.2",
  action: "admin.user.updated",
  reason: "required",
  body: patchUserBodySchema,
  response: patchUserResponseSchema,
  serialise: true,
  mutate: async ({ session, body, actor, request }) => {
    const userId = pathObjectId(request);
    const account = await loadAccount(userId, session);
    if (account === null) {
      throw appError("not_found");
    }
    const currentRole =
      typeof account.profile?.platformRole === "string" ? account.profile.platformRole : "client";
    const currentStatus =
      typeof account.profile?.status === "string" ? account.profile.status : "active";

    if (body.platformRole !== undefined) {
      // §D8: a self role change cannot be honoured, so it is a validation refusal
      // before the last-admin guard.
      if (userId.toHexString() === actor) {
        throw appError("validation_failed", {
          details: {
            fields: [
              {
                path: "platformRole",
                code: "self_change",
                message: "An admin cannot change their own platform role.",
              },
            ],
          },
        });
      }
      if (body.platformRole !== "admin" && currentRole === "admin") {
        await assertLastAdminTransition(getDb(), { targetUserId: userId, change: "demote" });
      }
    }

    const set: Document = { updatedAt: systemClock.now() };
    if (body.displayName !== undefined) {
      set.displayName = body.displayName;
    }
    if (body.status !== undefined) {
      set.status = body.status;
    }
    if (body.platformRole !== undefined) {
      set.platformRole = body.platformRole;
    }

    await platformRepo(getDb())
      .collection(COLLECTIONS.userProfiles)
      .updateOne({ userId }, { $set: set }, { session });

    return {
      body: {
        user: projectUserRow(account.user, { ...(account.profile ?? {}), ...set }, false),
      },
      action: body.platformRole === undefined ? "admin.user.updated" : "admin.user.role_changed",
      target: { kind: "user", id: userId.toHexString() },
      before: { platformRole: currentRole, status: currentStatus },
      after: {
        platformRole: set.platformRole ?? currentRole,
        status: set.status ?? currentStatus,
      },
    };
  },
});
