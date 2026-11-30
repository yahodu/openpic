/**
 * Svix delivery verification, shared by both shipped `MessageTransport`
 * adapters (ADR-1000 D2).
 *
 * One implementation, so the in-memory adapter — what `test` and `e2e` select —
 * verifies exactly the scheme the Novu adapter verifies, under the same secret.
 * The scheme is Svix's, which is what Novu sends:
 *
 * ```
 * key      = base64decode(secret after the "whsec_" prefix)
 * content  = `${webhook-id}.${webhook-timestamp}.${rawBody}`
 * entry    = "v1," + base64(HMAC-SHA256(key, content))
 * ```
 *
 * A `webhook-signature` header may carry several space-separated `v1,` entries
 * (Svix rotates its key); the delivery verifies when **any** entry matches. A
 * blank or absent secret refuses everything: HMAC-SHA256 under a zero-length key
 * is legal, so "no secret" must never mean "no required key".
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import type { WebhookHeaders } from "../notifications/message-transport";
import { systemClock } from "../runtime/clock";

/** The replay window a delivery's timestamp must fall inside: ±300 s. */
const REPLAY_WINDOW_MS = 300_000;

/** The HMAC key Svix derives from a `whsec_`-prefixed secret. */
function signingKey(secret: string): Buffer {
  return Buffer.from(secret.replace(/^whsec_/, ""), "base64");
}

/** The HMAC a `v1,` entry of one delivery must carry. */
function expectedSignature(input: {
  readonly secret: string;
  readonly id: string;
  readonly timestamp: string;
  readonly rawBody: string;
}): Buffer {
  return createHmac("sha256", signingKey(input.secret))
    .update(`${input.id}.${input.timestamp}.${input.rawBody}`, "utf8")
    .digest();
}

/** True when one space-separated `v1,` entry matches the recomputed HMAC. */
function entryMatches(input: {
  readonly secret: string;
  readonly id: string;
  readonly timestamp: string;
  readonly rawBody: string;
  readonly entry: string;
}): boolean {
  const [version, signature] = input.entry.split(",");
  if (version !== "v1" || signature === undefined || signature === "") {
    return false;
  }
  const expected = expectedSignature(input);
  const given = Buffer.from(signature, "base64");
  // Constant-time, and a length mismatch can never be a match.
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Verify one Svix delivery.
 *
 * @param input - The signing secret, the raw body and the request headers.
 * @returns `true` when any `v1,` entry matches inside the replay window.
 */
export function verifySvixDelivery(input: {
  readonly secret: string;
  readonly rawBody: string;
  readonly headers: WebhookHeaders;
}): boolean {
  if (input.secret.trim() === "") {
    return false;
  }
  const id = input.headers["webhook-id"];
  const timestamp = input.headers["webhook-timestamp"];
  const signature = input.headers["webhook-signature"];
  if (id === undefined || timestamp === undefined || signature === undefined) {
    return false;
  }
  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) {
    return false;
  }
  if (Math.abs(systemClock.now().getTime() - timestampSeconds * 1000) > REPLAY_WINDOW_MS) {
    return false;
  }
  return signature
    .split(" ")
    .some((entry) =>
      entryMatches({ secret: input.secret, id, timestamp, rawBody: input.rawBody, entry })
    );
}
