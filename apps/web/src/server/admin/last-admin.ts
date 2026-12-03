import type { Db } from "mongodb";
import { ObjectId } from "mongodb";

import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * The last-active-admin guard (OP-143, contract §9.1, ADR-1006 §D5).
 *
 * Demoting or banning the only remaining admin locks every `/api/v1/admin/**`
 * route — including the invitation route that is the only way to appoint a
 * replacement — so the transition is refused before it is written. "Remaining"
 * means **active**: a suspended profile and a banned account cannot act, so
 * neither counts as the survivor of a demotion.
 */

/** The Better Auth-owned user collection (schema §13.1). */
const USER_COLLECTION = "user";

/** The profile collection carrying `platformRole` and `status` (schema §13.2). */
const USER_PROFILES_COLLECTION = "userProfiles";

/** A pending demotion or ban of one account. */
export interface LastAdminTransition {
  /** The account the transition would change. */
  readonly targetUserId: ObjectId;
  /** Which transition is pending. */
  readonly change: "demote" | "ban";
}

/** The profile fields the count reads. */
interface AdminProfile {
  readonly userId?: unknown;
}

/**
 * Refuse a transition that would leave the platform with no active admin.
 *
 * @param db - The database handle.
 * @param transition - The target account and the pending transition.
 * @returns Nothing; the transition may proceed.
 * @throws {AppError} `last_admin` (`409`) when no other active admin remains.
 */
export async function assertLastAdminTransition(
  db: Db,
  transition: LastAdminTransition
): Promise<void> {
  const target = (await platformRepo(db)
    .collection(USER_PROFILES_COLLECTION)
    .findOne({ userId: transition.targetUserId })) as { readonly platformRole?: unknown } | null;
  if (target?.platformRole !== "admin") {
    return;
  }

  const others = (await platformRepo(db)
    .collection(USER_PROFILES_COLLECTION)
    .find({
      platformRole: "admin",
      status: "active",
      userId: { $ne: transition.targetUserId },
    })
    .toArray()) as readonly AdminProfile[];

  const userIds = others
    .map((profile) => profile.userId)
    .filter((userId): userId is ObjectId => userId instanceof ObjectId);
  if (userIds.length === 0) {
    throw appError("last_admin");
  }

  const active = await platformRepo(db)
    .collection(USER_COLLECTION)
    .countDocuments({ _id: { $in: userIds }, banned: { $ne: true } });
  if (active === 0) {
    throw appError("last_admin");
  }
}

/** The tail of the roster-transition queue; each transition waits for it. */
let rosterQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialise a roster transition (guard read + write) with every other one.
 *
 * MongoDB's snapshot isolation cannot make the guard-then-write pair serial: two
 * transactions may each read "2 active admins" and each write a different
 * profile, committing both and leaving zero (write skew, ADR-1007 §D9). The
 * active-admin roster is a handful of documents and transitions are rare, so one
 * process-wide queue is the smallest correct fix — the second transition reads
 * the first one's commit.
 *
 * @param transition - The guard and write, run while no other transition runs.
 * @returns Whatever `transition` resolved to.
 */
export function withAdminRosterLock<T>(transition: () => Promise<T>): Promise<T> {
  const run = rosterQueue.then(transition, transition);
  rosterQueue = run.catch(() => undefined);
  return run;
}
