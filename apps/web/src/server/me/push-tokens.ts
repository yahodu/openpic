import { sha256Hex } from "@/server/runtime/crypto";

/**
 * The push-token reducer (OP-141, schema §13.2 `contactCapabilities.pushTokens`,
 * contract §1.2 `POST /me/push-tokens`; ADR-1004 D5).
 *
 * Registrations are an array on the caller's `userProfiles` row, so "register
 * this device" is a read-modify-write of that array. The invariant is **one row
 * per `deviceId`**: a retry, a second sign-in on the same phone, and two phones
 * registering at once all land in this reducer.
 */

/** The mobile platforms a registration may name (contract §1.2). */
export type PushPlatform = "android" | "ios";

/** One stored registration: the digest of the token, never the token (§13.2). */
export interface PushTokenRecord {
  readonly tokenHash: string;
  readonly platform: PushPlatform;
  readonly deviceId: string;
  readonly lastSeenAt: Date;
}

/**
 * Fold one registration into the stored list.
 *
 * Pure: the input array is never mutated, so a caller that fails after this
 * call has written nothing. A registration whose `deviceId` already exists
 * replaces that element **in place** (a re-registering phone keeps its
 * position); a new `deviceId` is appended. Replaying the same registration is
 * idempotent.
 *
 * @param existing - The caller's stored registrations, in feed order.
 * @param incoming - The registration to store.
 * @returns The next array (a new one in every case).
 */
export function upsertPushToken(
  existing: readonly PushTokenRecord[],
  incoming: PushTokenRecord
): PushTokenRecord[] {
  const index = existing.findIndex((record) => record.deviceId === incoming.deviceId);
  if (index === -1) {
    return [...existing, incoming];
  }
  return existing.map((record, position) => (position === index ? incoming : record));
}

/**
 * The stored form of a raw FCM/APNs token: a deterministic SHA-256 hex digest.
 *
 * @param token - The raw token the device presented.
 * @returns 64 lowercase hex characters that never equal or contain the token.
 */
export function hashPushToken(token: string): string {
  return sha256Hex(token);
}
