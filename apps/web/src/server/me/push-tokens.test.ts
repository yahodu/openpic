import { describe, expect, it } from "vitest";

import { hashPushToken, upsertPushToken, type PushTokenRecord } from "./push-tokens";

/**
 * Unit / contract — the shared push-token reducer (OP-141 U1, schema §13.2
 * `contactCapabilities.pushTokens`, contract §1.2 `POST /me/push-tokens`).
 *
 * The registration is an **array on the caller's `userProfiles` document**, so
 * "register this device" is a read-modify-write of that array. Two phones
 * registering at the same moment, a client retrying a flaky request, and the
 * same device signing in again all land in the same reducer, and the property
 * that must hold is **one row per `deviceId`** — never two rows for one phone,
 * never a row that lost the other phone's registration.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * module  apps/web/src/server/me/push-tokens.ts
 *
 * type PushPlatform = "android" | "ios";
 * interface PushTokenRecord {
 *   readonly tokenHash: string;      // sha256-class hex digest, never the token
 *   readonly platform: PushPlatform;
 *   readonly deviceId: string;
 *   readonly lastSeenAt: Date;
 * }
 *
 * upsertPushToken(
 *   existing: readonly PushTokenRecord[],
 *   incoming: PushTokenRecord
 * ): PushTokenRecord[]
 *
 * hashPushToken(token: string): string
 * ```
 *
 * - The reducer is **pure**: the array it is handed is not mutated, so a caller
 *   that fails after the call has written nothing.
 * - A registration whose `deviceId` already exists **replaces that element in
 *   place** — the position of the other devices is preserved, because the feed
 *   order is what a client renders and a re-registering phone must not jump to
 *   the end.
 * - A registration for a new `deviceId` is **appended**.
 * - Replaying the identical registration leaves exactly one row (idempotent).
 * - `hashPushToken` is the one place a raw FCM/APNs token becomes the stored
 *   `tokenHash`: a stable 64-character lowercase hex digest that is not the
 *   token (schema §13.2/§27 "hashed at rest"). The digest algorithm is the
 *   repo's `sha256` convention (`@/server/runtime/crypto` `sha256Hex`); this
 *   spec pins the *shape and determinism*, not the byte-for-byte digest, so an
 *   HMAC-with-secret variant would also pass.
 */

/** One stored registration, with a device id that makes the element findable. */
function makeRecord(overrides: Partial<PushTokenRecord> = {}): PushTokenRecord {
  return {
    tokenHash: "0".repeat(63) + "1",
    platform: "android",
    deviceId: "device-a",
    lastSeenAt: new Date("2026-02-01T09:00:00.000Z"),
    ...overrides,
  };
}

describe("upsertPushToken — one row per device (U1)", () => {
  it("adds the first registration to an empty list", () => {
    const incoming = makeRecord();

    expect(upsertPushToken([], incoming)).toEqual([incoming]);
  });

  it("replaces the registration of an existing device in place", () => {
    const first = makeRecord({ deviceId: "device-a" });
    const second = makeRecord({ deviceId: "device-b", tokenHash: "0".repeat(63) + "2" });
    const refreshed = makeRecord({
      deviceId: "device-a",
      tokenHash: "0".repeat(63) + "9",
      lastSeenAt: new Date("2026-02-02T09:00:00.000Z"),
    });

    const next = upsertPushToken([first, second], refreshed);

    expect(next).toHaveLength(2);
    expect(next[0]).toEqual(refreshed);
    expect(next[1]).toEqual(second);
  });

  it("keeps the position of the untouched devices around a replaced middle one", () => {
    const first = makeRecord({ deviceId: "device-a", tokenHash: "0".repeat(63) + "1" });
    const middle = makeRecord({ deviceId: "device-b", tokenHash: "0".repeat(63) + "2" });
    const last = makeRecord({ deviceId: "device-c", tokenHash: "0".repeat(63) + "3" });
    const refreshed = makeRecord({ deviceId: "device-b", tokenHash: "0".repeat(63) + "4" });

    const next = upsertPushToken([first, middle, last], refreshed);

    expect(next.map((record) => record.deviceId)).toEqual(["device-a", "device-b", "device-c"]);
    expect(next[1]).toEqual(refreshed);
  });

  it("appends a new device after the existing registrations", () => {
    const first = makeRecord({ deviceId: "device-a" });
    const second = makeRecord({ deviceId: "device-b", tokenHash: "0".repeat(63) + "2" });

    const next = upsertPushToken([first], second);

    expect(next.map((record) => record.deviceId)).toEqual(["device-a", "device-b"]);
  });

  it("leaves exactly one row when the same registration is replayed", () => {
    const incoming = makeRecord();

    const once = upsertPushToken([], incoming);
    const twice = upsertPushToken(once, incoming);

    expect(twice).toHaveLength(1);
    expect(twice).toEqual([incoming]);
  });

  it("does not mutate the list it was given", () => {
    const existing = Object.freeze([makeRecord({ deviceId: "device-a" })]);
    const incoming = makeRecord({ deviceId: "device-b", tokenHash: "0".repeat(63) + "2" });

    upsertPushToken(existing, incoming);

    expect(existing).toHaveLength(1);
    expect(existing[0]?.deviceId).toBe("device-a");
  });
});

describe("hashPushToken — the stored form of a device token (U1)", () => {
  it("derives a 64-character lowercase hex digest", () => {
    expect(hashPushToken("fcm-token-abc123")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for the same token and different for a different token", () => {
    expect(hashPushToken("fcm-token-abc123")).toBe(hashPushToken("fcm-token-abc123"));
    expect(hashPushToken("fcm-token-abc123")).not.toBe(hashPushToken("fcm-token-abc124"));
  });

  it("never returns the raw token", () => {
    const token = "fcm-token-abc123";

    const digest = hashPushToken(token);

    expect(digest).not.toBe(token);
    expect(digest).not.toContain(token);
  });
});
