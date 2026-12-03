import type { Db, ObjectId } from "mongodb";
import { z } from "zod";

import { maskEmail, maskPhone } from "@openpic/contracts";

import { COLLECTIONS } from "@/server/db/collections";
import { platformRepo } from "@/server/repos";

/**
 * The admin user projection (OP-144 §4–§7, contract §9.1 + §9.2 + §0.13,
 * ADR-1007 §D5/§D6).
 *
 * The **list** returns the masked contact (§0.13) because a search result is not
 * a support decision; the **detail** returns the stored contact and writes a
 * `user.contact.viewed` audit row, so the unmasked value exists only behind an
 * audited read. Both project the same seven keys, so one schema serves both.
 */

/** The Better Auth `user` collection (schema §13.1). */
const USER_COLLECTION = "user";

/** One account, as the admin list and the detail view project it. */
export const adminUserRowSchema = z.object({
  id: z.string(),
  displayName: z.string().nullable(),
  email: z.string(),
  phone: z.string().nullable(),
  platformRole: z.string(),
  status: z.string(),
  banned: z.boolean(),
});

/** A projected user row. */
export type AdminUserRow = z.infer<typeof adminUserRowSchema>;

/** A stored Better Auth user document, reduced to the fields an admin reads. */
export interface StoredUser {
  readonly _id?: unknown;
  readonly email?: unknown;
  readonly phoneNumber?: unknown;
  readonly banned?: unknown;
}

/** A stored `userProfiles` document, reduced to the fields an admin reads. */
export interface StoredProfile {
  readonly userId?: unknown;
  readonly displayName?: unknown;
  readonly platformRole?: unknown;
  readonly status?: unknown;
}

/** Read a value as a string, or `null`. */
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Read a value as a string, defaulting to `fallback`. */
function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Project one account and its profile to the admin row.
 *
 * @param user - The Better Auth user document.
 * @param profile - The account's `userProfiles` document, or `null`.
 * @param masked - Whether to mask the contact (§0.13) — the list does, the
 *   audited detail read does not.
 * @returns The wire row.
 */
export function projectUserRow(
  user: StoredUser,
  profile: StoredProfile | null,
  masked: boolean
): AdminUserRow {
  const email = textOr(user.email, "");
  const phone = text(user.phoneNumber);
  return {
    id: String(user._id),
    displayName: text(profile?.displayName),
    email: masked ? maskEmail(email) : email,
    phone: phone === null ? null : masked ? maskPhone(phone) : phone,
    platformRole: textOr(profile?.platformRole, "client"),
    status: textOr(profile?.status, "active"),
    banned: user.banned === true,
  };
}

/**
 * Load several accounts by id.
 *
 * @param db - The database handle.
 * @param ids - The account ids.
 * @returns One entry per stored account, keyed by id (hex).
 */
export async function usersByIds(
  db: Db,
  ids: readonly ObjectId[]
): Promise<Map<string, StoredUser>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = (await platformRepo(db)
    .collection(USER_COLLECTION)
    .find({ _id: { $in: [...ids] } })
    .toArray()) as readonly StoredUser[];
  return new Map(rows.map((row) => [String(row._id), row]));
}

/**
 * Load the profiles of several accounts.
 *
 * @param db - The database handle.
 * @param ids - The account ids.
 * @returns One entry per stored profile, keyed by the account id (hex).
 */
export async function profilesByUserId(
  db: Db,
  ids: readonly ObjectId[]
): Promise<Map<string, StoredProfile>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = (await platformRepo(db)
    .collection(COLLECTIONS.userProfiles)
    .find({ userId: { $in: [...ids] } })
    .toArray()) as readonly StoredProfile[];
  return new Map(rows.map((row) => [String(row.userId), row]));
}
