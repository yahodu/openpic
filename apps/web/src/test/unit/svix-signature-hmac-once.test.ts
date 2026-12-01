import { beforeEach, describe, expect, it, vi } from "vitest";

/** How many HMACs the wrapped `node:crypto.createHmac` has computed. */
const hmacCalls = vi.hoisted(() => ({ count: 0 }));

/**
 * Wrap `createHmac` so the suite can count them, delegating every call to the
 * real implementation — the verification must still happen, only the number of
 * HMACs is observed.
 */
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHmac: (algorithm: string, key: string | Buffer) => {
      hmacCalls.count += 1;
      return actual.createHmac(algorithm, key);
    },
  };
});

import { verifySvixDelivery } from "@/server/adapters/svix-signature";
import {
  signNovuWebhook,
  TEST_NOVU_WEBHOOK_SECRET,
  TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
} from "@/test/factories/novu-webhook";

/**
 * Unit — the Svix delivery verifier computes **one** HMAC per delivery.
 *
 * The user story: *as the platform I want a delivery with many rotated `v1,`
 * entries to cost one HMAC, so that an attacker cannot turn a 256-entry
 * `webhook-signature` header into 256 keyed hashes per request.*
 *
 * The HMAC never depends on the entry — only on the secret, the id, the
 * timestamp and the raw body — so it is computed once, after the replay-window
 * check, and each entry is compared against that same `Buffer`. The existing
 * behaviour pins prove the scheme accepts and refuses correctly; they cannot
 * tell a one-HMAC verifier from a per-entry one, because both return the same
 * booleans. This suite observes the **call count**, which is the only
 * observable that distinguishes them:
 *
 * 1. a 256-entry header whose matching entry is **last** (so `.some()` cannot
 *    short-circuit) costs exactly one HMAC;
 * 2. a two-entry header costs exactly one;
 * 3. the same 256-entry delivery is accepted, proving the count is not the
 *    artefact of a refusal that never reached the hashing step;
 * 4. a delivery refused by the replay window costs **zero** — the HMAC is
 *    computed only once the window check has passed, as shipped.
 *
 * Re-inlining `expectedSignature(...)` into the per-entry comparison leaves
 * every boolean unchanged and reddens only these counts (arm 1 at 256, arm 2
 * at 2), which is exactly the regression this file exists to catch.
 *
 * The fixtures come from the shipped `@/test/factories/novu-webhook` factory,
 * so the spec never re-implements the scheme it is pinning, and every decoy
 * entry is a real `v1,<base64>` signed under a different key — same length as
 * the expected HMAC, so it can only be rejected by the comparison itself.
 *
 * This file deliberately cites no ADR number: `adr-consumers.test.ts` requires
 * every citing file to be named in that record's `Consumers` row, and this
 * lane's card forbids `docs/adr/**` edits. The seam is identified by its module
 * (`apps/web/src/server/adapters/svix-signature.ts`) and by its behaviour pin
 * (`apps/web/src/test/unit/message-transport-webhook-verification.test.ts`).
 */

/** The `webhook-id` every fixture signs; Svix puts the provider's id here. */
const WEBHOOK_ID = "msg_op142_hmac_once_0001";

/** The raw body every fixture signs — signing covers these exact bytes. */
const RAW_BODY = JSON.stringify({
  eventId: "evt_op142_hmac_once_0001",
  transactionId: WEBHOOK_ID,
  status: "delivered",
});

/** The replay window the verifier enforces: ±300 s, as the adapter applies it. */
const REPLAY_WINDOW_MS = 300_000;

/** The instant the delivery claims, in whole seconds, offset from now. */
function timestampSecondsAgo(offsetSeconds: number): string {
  return String(Math.floor(Date.now() / 1000) - offsetSeconds);
}

/**
 * Build `count` entries that cannot verify: valid `v1,<base64>` shapes signed
 * under the previous key, so `.some()` must compare every one of them.
 *
 * @param count - How many decoy entries to produce.
 * @param timestamp - The `webhook-timestamp` the entries are signed over.
 * @returns The decoy entry strings, in header order.
 */
function decoyEntries(count: number, timestamp: string): string[] {
  return Array.from({ length: count }, (_unused, index) =>
    signNovuWebhook({
      secret: TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
      id: `${WEBHOOK_ID}-decoy-${String(index)}`,
      timestamp,
      rawBody: RAW_BODY,
    })
  );
}

/**
 * Build a delivery whose `webhook-signature` header carries `entryCount`
 * space-separated entries with the matching `v1,` entry **last**.
 *
 * @param entryCount - The total number of entries in the header (at least 1).
 * @param timestampSecondsAgoValue - The delivery's age, in seconds.
 * @returns The headers a `MessageTransport.verifyWebhook` receives.
 */
function deliveryHeaders(entryCount: number, timestampSecondsAgoValue = 0): Record<string, string> {
  const timestamp = timestampSecondsAgo(timestampSecondsAgoValue);
  const matching = signNovuWebhook({
    secret: TEST_NOVU_WEBHOOK_SECRET,
    id: WEBHOOK_ID,
    timestamp,
    rawBody: RAW_BODY,
  });
  return {
    "content-type": "application/json",
    "webhook-id": WEBHOOK_ID,
    "webhook-timestamp": timestamp,
    "webhook-signature": [...decoyEntries(entryCount - 1, timestamp), matching].join(" "),
  };
}

/**
 * Verify one delivery and report how many HMACs it computed.
 *
 * The counter is reset immediately before the call, so building the fixtures
 * (which signs them with the same wrapped `createHmac`) is not counted.
 *
 * @param headers - The delivery headers to verify.
 * @param secret - The signing secret the verifier reads.
 * @returns The verifier's verdict and its HMAC call count.
 */
function verifyCountingHmacs(
  headers: Record<string, string>,
  secret = TEST_NOVU_WEBHOOK_SECRET
): { verified: boolean; hmacs: number } {
  hmacCalls.count = 0;
  const verified = verifySvixDelivery({ secret, rawBody: RAW_BODY, headers });
  return { verified, hmacs: hmacCalls.count };
}

describe("verifySvixDelivery — one HMAC per delivery, not per signature entry", () => {
  beforeEach(() => {
    hmacCalls.count = 0;
  });

  it("computes exactly one HMAC for a 256-entry header whose matching entry is last", () => {
    // Arrange — 255 entries that cannot match, the real one last.
    const headers = deliveryHeaders(256);

    // Act
    const { hmacs } = verifyCountingHmacs(headers);

    // Assert — one hash for the whole header, not one per entry.
    expect(hmacs).toBe(1);
  });

  it("computes exactly one HMAC for a two-entry header", () => {
    // Arrange
    const headers = deliveryHeaders(2);

    // Act
    const { hmacs } = verifyCountingHmacs(headers);

    // Assert
    expect(hmacs).toBe(1);
  });

  it("accepts the 256-entry delivery, so the count is not a refusal that never hashed", () => {
    // Arrange
    const headers = deliveryHeaders(256);

    // Act
    const { verified } = verifyCountingHmacs(headers);

    // Assert
    expect(verified).toBe(true);
  });

  it("computes no HMAC when the replay window refuses the delivery", () => {
    // Arrange — correctly signed, but 301 s old: outside the ±300 s window.
    const headers = deliveryHeaders(2, REPLAY_WINDOW_MS / 1000 + 1);

    // Act
    const { verified, hmacs } = verifyCountingHmacs(headers);

    // Assert — refused before the signing key is ever used.
    expect(verified).toBe(false);
    expect(hmacs).toBe(0);
  });
});
