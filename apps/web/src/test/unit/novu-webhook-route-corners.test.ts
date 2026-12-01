import { afterEach, describe, expect, it, vi } from "vitest";

import { makeEnv, type EnvInput } from "@/test/factories/env";
import {
  makeNovuWebhookHeaders,
  TEST_NOVU_WEBHOOK_SECRET,
  TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
} from "@/test/factories/novu-webhook";

/**
 * Unit / characterization — the two `POST /api/v1/webhooks/novu` refusals the
 * verification port seam moved (OP-142, contract §10.1: the vendor wire scheme
 * belongs to the `MessageTransport` adapter, not to the route handler).
 *
 * Both pins are **green on arrival**: they describe the route as the seam left
 * it and exist so a later change is visible, not to drive new production code.
 * Each one was measured on both sides of the seam's squash (`4328bfe9^` and
 * `4328bfe9`), by importing the real route after `vi.resetModules()` and
 * calling `POST` with a `Request`:
 *
 *   1. `MESSAGE_TRANSPORT=memory` with a blank `NOVU_WEBHOOK_SECRET` and a
 *      timestamp 3600 s old — `401 invalid_signature` before, `401
 *      stale_signature` after. The route now keeps its timestamp pre-check
 *      ahead of the port call, so the published stale body survives the seam.
 *   2. `MESSAGE_TRANSPORT=novu` with a blank `NOVU_API_KEY` and a
 *      valid-shaped-but-wrong signature — `401 invalid_signature` before, `500
 *      internal_error` after. Inbound verification now resolves through
 *      `getNotificationTransport()`, so the **outbound** adapter must be
 *      constructible first; the composition root refuses the selected adapter
 *      without an API key (`ConfigError(["NOVU_API_KEY"])`) and the pipeline
 *      answers `500`. That is the accepted cost of owning verification on the
 *      port, and this pin keeps it honest.
 *
 * The second corner was first measured with the selector value `ses`, which
 * ADR-0998 D2 has since retired; the shape is the same under the admitted
 * `novu` value, and `novu` is what this pin selects so it keeps naming the
 * missing API key rather than the selector.
 *
 * Neither corner reaches Mongo: both are refused before the inbox write, so the
 * suite needs no database and no server.
 */

/** The path the receipt webhook is served on. */
const RECEIPT_PATH = "/api/v1/webhooks/novu";

/** The `webhook-id` this suite signs; Svix puts the provider's id here. */
const WEBHOOK_ID = "msg_op142_corner_0001";

/** The raw receipt body the fixtures sign — signing covers these exact bytes. */
const RAW_BODY = JSON.stringify({
  eventId: "evt_op142_corner_0001",
  transactionId: WEBHOOK_ID,
  status: "delivered",
});

/** The Novu origin the `novu` branch is built against; the test never sends. */
const NOVU_BASE_URL = "https://novu.example.test";

/** The outbound credential the control case supplies; the route never sends. */
const TEST_NOVU_API_KEY = "unit-novu-key";

/** The environment each case boots with; restored after every case. */
const ORIGINAL_ENV = process.env;

afterEach(() => {
  process.env = ORIGINAL_ENV;
  vi.resetModules();
});

/** Seconds since the epoch, the unit Svix's `webhook-timestamp` uses. */
function secondsAgo(offsetSeconds: number): string {
  return String(Math.floor(Date.now() / 1000) - offsetSeconds);
}

/**
 * Import a fresh copy of the receipt route under one environment and POST one
 * delivery to it.
 *
 * `vi.resetModules()` is what makes the composition root re-read the
 * environment: `getConfig()` parses `process.env` exactly once per module
 * instance, so a shared instance would pin the first case's selection.
 *
 * @param overrides - Environment overrides on top of a valid development env.
 * @param headers - The `webhook-*` headers the delivery carries.
 * @returns The route's response.
 */
async function postReceipt(
  overrides: EnvInput,
  headers: Record<string, string>
): Promise<Response> {
  const env = makeEnv({ APP_ENV: "development", ...overrides });
  const clean = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  process.env = { ...clean } as unknown as NodeJS.ProcessEnv;
  vi.resetModules();
  const { POST } = await import("@/app/api/v1/webhooks/novu/route");
  return POST(
    new Request(`http://localhost:3000${RECEIPT_PATH}`, {
      method: "POST",
      headers,
      body: RAW_BODY,
    })
  );
}

/**
 * Read the catalogue code out of the shared error envelope.
 *
 * @param response - The response the route served.
 * @returns `error.code`, or an empty string when the envelope is absent.
 */
async function errorCodeOf(response: Response): Promise<string> {
  const body = (await response.json()) as { readonly error?: { readonly code?: string } };
  return body.error?.code ?? "";
}

describe("POST /api/v1/webhooks/novu — the verification seam's moved refusals", () => {
  it("answers 401 stale_signature when the memory transport's secret is blank and the timestamp is 3600 s old", async () => {
    // Arrange — all three `webhook-*` headers are present and the signature is
    // well formed for the bytes sent; only the replay window can refuse it.
    const headers = makeNovuWebhookHeaders({
      secret: "",
      id: WEBHOOK_ID,
      timestamp: secondsAgo(3600),
      rawBody: RAW_BODY,
    });

    // Act
    const response = await postReceipt(
      { MESSAGE_TRANSPORT: "memory", NOVU_WEBHOOK_SECRET: "" },
      headers
    );

    // Assert — the published stale body, not the blank-secret refusal.
    expect(response.status).toBe(401);
    expect(await errorCodeOf(response)).toBe("stale_signature");
  });

  it("answers 500 internal_error when novu is selected without an API key and the signature is wrong", async () => {
    // Arrange — valid-shaped but wrong: signed with a key this deployment does
    // not hold. The signature is never reached, because building the outbound
    // transport refuses the blank `NOVU_API_KEY` first.
    const headers = makeNovuWebhookHeaders({
      secret: TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
      id: WEBHOOK_ID,
      timestamp: secondsAgo(0),
      rawBody: RAW_BODY,
    });

    // Act
    const response = await postReceipt(
      {
        MESSAGE_TRANSPORT: "novu",
        NOVU_API_KEY: "",
        NOVU_BASE_URL,
        NOVU_WEBHOOK_SECRET: TEST_NOVU_WEBHOOK_SECRET,
      },
      headers
    );

    // Assert — owning verification on the port makes the outbound adapter part
    // of the inbound path, so a missing key surfaces as 500.
    expect(response.status).toBe(500);
    expect(await errorCodeOf(response)).toBe("internal_error");
  });

  it("answers 401 invalid_signature for the same novu selection once the API key is present", async () => {
    // Control for the case above: it holds everything else fixed and supplies
    // the key, so the `500` there can only come from the blank `NOVU_API_KEY`.
    // Without this, retiring the `novu` selector value would make that pin
    // answer 500 for the selector instead and it would keep passing silently.
    const headers = makeNovuWebhookHeaders({
      secret: TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
      id: WEBHOOK_ID,
      timestamp: secondsAgo(0),
      rawBody: RAW_BODY,
    });

    // Act
    const response = await postReceipt(
      {
        MESSAGE_TRANSPORT: "novu",
        NOVU_API_KEY: TEST_NOVU_API_KEY,
        NOVU_BASE_URL,
        NOVU_WEBHOOK_SECRET: TEST_NOVU_WEBHOOK_SECRET,
      },
      headers
    );

    // Assert
    expect(response.status).toBe(401);
    expect(await errorCodeOf(response)).toBe("invalid_signature");
  });
});
