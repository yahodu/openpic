import { ObjectId } from "mongodb";
import { z } from "zod";

import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import type { PushTokenRecord } from "@/server/me/push-tokens";
import { platformRepo } from "@/server/repos";

/**
 * The storage half of the push-token surface (OP-141, schema §13.2
 * `contactCapabilities.pushTokens`; ADR-1004 D5, D6).
 *
 * `GET|POST /me/push-tokens` and `DELETE /me/push-tokens/{tokenId}` all read and
 * write the same array on the caller's `userProfiles` row, so the stored shape,
 * the wire projection and the storage access live here rather than in each
 * route. The pure reducer stays in `@/server/me/push-tokens`.
 */

/** One stored registration, as this surface reads it (§13.2). */
const storedRegistrationSchema = z.object({
  tokenHash: z.string(),
  platform: z.enum(["android", "ios"]),
  deviceId: z.string(),
  lastSeenAt: z.date(),
});

/** The stored profile slice that carries the registrations. */
const storedProfileSchema = z.object({
  contactCapabilities: z.object({ pushTokens: z.array(z.unknown()).optional() }).optional(),
});

/** One registration as the wire carries it (contract §1.2). */
export const pushRegistrationSchema = z.object({
  id: z.string(),
  platform: z.enum(["android", "ios"]),
  deviceId: z.string(),
  lastSeenAt: z.iso.datetime(),
});

/** The wire projection of one registration. */
export type PushRegistration = z.infer<typeof pushRegistrationSchema>;

/**
 * Project a stored registration onto the §1.2 wire shape.
 *
 * `id` is derived from the `deviceId`: stable across reads, distinct per
 * device, works for `DELETE`, and is neither the token nor derived from it
 * (ADR-1004 D6).
 *
 * @param record - The stored registration.
 * @returns The projected registration.
 */
export function projectRegistration(record: PushTokenRecord): PushRegistration {
  return {
    id: record.deviceId,
    platform: record.platform,
    deviceId: record.deviceId,
    lastSeenAt: record.lastSeenAt.toISOString(),
  };
}

/**
 * The caller's stored registrations, in feed order.
 *
 * The driver's `findOne` is untyped, so the row is parsed rather than cast: a
 * row that does not match §13.2 is dropped instead of breaking the list or
 * being copied into the next write.
 *
 * @param userId - The caller's Better Auth user id.
 * @returns The registrations this surface can project.
 */
export async function loadPushTokens(userId: ObjectId): Promise<PushTokenRecord[]> {
  const profile = await platformRepo(getDb())
    .collection(COLLECTIONS.userProfiles)
    .findOne({ userId });
  const parsed = storedProfileSchema.safeParse(profile);
  const rows = parsed.success ? (parsed.data.contactCapabilities?.pushTokens ?? []) : [];

  return rows.flatMap((row) => {
    const record = storedRegistrationSchema.safeParse(row);
    return record.success ? [record.data] : [];
  });
}

/**
 * Write the caller's registrations back onto the same profile row.
 *
 * shortcut: read-modify-write of the whole array (ADR-1004 D5 gives the reducer no
 * atomic form), so two registrations racing in this window keep the later array and
 * lose the other device; upgrade to an array-filter `$set` when concurrent
 * registration matters.
 *
 * @param userId - The caller's Better Auth user id.
 * @param tokens - The complete next array.
 */
export async function savePushTokens(
  userId: ObjectId,
  tokens: readonly PushTokenRecord[]
): Promise<void> {
  await platformRepo(getDb())
    .collection(COLLECTIONS.userProfiles)
    .updateOne({ userId }, { $set: { "contactCapabilities.pushTokens": tokens } });
}
