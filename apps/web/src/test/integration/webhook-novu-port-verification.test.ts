import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The two seams this suite needs to observe. `next/server`'s `after` is mocked
 * so an accepted delivery's deferred projection is observable but never run;
 * `@/server/services/notification-transport` is mocked so the route's
 * verification source is the test's, not the process configuration's.
 *
 * Both mocks are hoisted above the module graph, so the route binds to them on
 * import. The service is the port's route-facing accessor (`getNotificationTransport`,
 * the documented "routes depend on services, never on `@/server/adapters/**`"
 * seam in `eslint.config.mjs`); mocking it is what makes "the route trusts the
 * port" observable.
 */
const afterMock = vi.hoisted(() => vi.fn<(callback: () => unknown) => void>());

const verifyWebhook = vi.hoisted(() =>
  vi.fn<(rawBody: string, headers: Readonly<Record<string, string | undefined>>) => boolean>(
    () => true
  )
);

vi.mock("next/server", () => ({ after: afterMock }));

vi.mock("@/server/services/notification-transport", () => ({
  getNotificationTransport: () => ({
    send: () => Promise.resolve({ providerMessageId: "port-double-0001" }),
    verifyWebhook,
  }),
}));

import { POST as receiveNovuReceipt } from "@/app/api/v1/webhooks/novu/route";
import { COLLECTIONS } from "@/server/db/collections";

import {
  makeNovuReceiptBody,
  makeNovuWebhookHeaders,
  TEST_NOVU_WEBHOOK_SECRET,
} from "../factories/novu-webhook";
import { body } from "../helpers/auth-requests";
import { APP_ORIGIN, startTestApp, type TestApp } from "../helpers/authed-app";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";

/**
 * Integration / contract — `POST /api/v1/webhooks/novu` takes its answer from
 * the `MessageTransport` port's `verifyWebhook` member (ADR-0998 D5, recorded
 * here as ADR-1000).
 *
 * The user story: *as the platform I want the notification webhook inbox to be
 * vendor-neutral, so that a change of notification vendor edits the adapter and
 * never this route handler.*
 *
 * The three arms are chosen so that **only** a route whose verification comes
 * from the port can pass all of them:
 *
 *   1. a delivery that the Svix scheme would accept is refused when the port
 *      answers `false` — the route may not keep its own copy of the algorithm;
 *   2. a delivery that the Svix scheme would refuse is accepted when the port
 *      answers `true` — the route may not arbitrate the scheme;
 *   3. the port is handed the **raw** body (byte for byte, never a parsed and
 *      re-serialised one) and the three `webhook-*` headers.
 *
 * The `401` body and the no-write guarantee are part of the contract the
 * existing suite already pins (`webhook-novu-receipts.test.ts` I7/I11/I12), so
 * a refusal here asserts `invalid_signature` and that nothing reached the
 * inbox.
 */

/** The path the receipt webhook is served on. */
const RECEIPT_PATH = "/api/v1/webhooks/novu";

/** The environment the suite boots with: the Svix secret only this lane reads. */
const PORT_SEAM_ENV: Record<string, string> = {
  MESSAGE_TRANSPORT: "memory",
  NOVU_WEBHOOK_SECRET: TEST_NOVU_WEBHOOK_SECRET,
};

/** Fields of a `providerWebhookEvents` row this suite reads (schema §18.4). */
interface StoredInboxRow {
  readonly provider?: unknown;
  readonly eventType?: unknown;
  readonly providerEventId?: unknown;
  readonly signatureValid?: unknown;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op142-port-seam", env: PORT_SEAM_ENV });
}, MONGO_READY_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  afterMock.mockClear();
  verifyWebhook.mockReset();
  // The default: the port accepts everything, so a case that expects a refusal
  // must arm its own answer and a case that expects acceptance cannot pass by
  // accident of a stale `false`.
  verifyWebhook.mockReturnValue(true);
  await app.db.collection(COLLECTIONS.providerWebhookEvents).deleteMany({});
});

/** Seconds since the epoch, the unit Svix's `webhook-timestamp` uses. */
function nowSeconds(): string {
  return String(Math.floor(Date.now() / 1000));
}

/** A `POST` to the receipt webhook: a raw body, its headers, no session. */
function receiptRequest(input: {
  readonly rawBody: string;
  readonly headers?: Record<string, string>;
}): Request {
  return new Request(new URL(RECEIPT_PATH, APP_ORIGIN).toString(), {
    method: "POST",
    headers: { "content-type": "application/json", ...input.headers },
    body: input.rawBody,
  });
}

/** Every inbox row. */
async function inboxRows(): Promise<readonly StoredInboxRow[]> {
  return app.db.collection<StoredInboxRow>(COLLECTIONS.providerWebhookEvents).find({}).toArray();
}

describe("POST /api/v1/webhooks/novu — verification comes from the MessageTransport port", () => {
  it("refuses a correctly signed delivery when the port answers false, and writes nothing", async () => {
    // Arrange — the signature is valid Svix under the real secret: the route's
    // own implementation would accept it, so only a port-driven refusal passes.
    const rawBody = JSON.stringify(
      makeNovuReceiptBody({ transactionId: "msg_op142_port_refused" })
    );
    const headers = makeNovuWebhookHeaders({
      secret: TEST_NOVU_WEBHOOK_SECRET,
      id: "msg_op142_port_refused",
      timestamp: nowSeconds(),
      rawBody,
    });
    verifyWebhook.mockReturnValue(false);

    // Act
    const response = await receiveNovuReceipt(receiptRequest({ rawBody, headers }));

    // Assert — the shipped refusal, no inbox row, no deferred projection.
    expect(response.status).toBe(401);
    expect(await body(response)).toMatchObject({ error: { code: "invalid_signature" } });
    expect(await inboxRows()).toEqual([]);
    expect(afterMock).not.toHaveBeenCalled();
    expect(verifyWebhook).toHaveBeenCalledTimes(1);
  });

  it("accepts a delivery the port answers true for, even though its signature is not valid Svix", async () => {
    // Arrange — a structurally valid header carrying a signature no Svix
    // implementation would accept; the port is the only authority left.
    const rawBody = JSON.stringify(
      makeNovuReceiptBody({ transactionId: "msg_op142_port_accepted" })
    );
    const headers: Record<string, string> = {
      "webhook-id": "msg_op142_port_accepted",
      "webhook-timestamp": nowSeconds(),
      "webhook-signature": "v1,bm90LXRoZS1yZWFsLXNpZ25hdHVyZQ==",
    };

    // Act
    const response = await receiveNovuReceipt(receiptRequest({ rawBody, headers }));

    // Assert — accepted, recorded once, and the projection scheduled.
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ status: "received" });
    const rows = await inboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "novu",
      eventType: "receipt",
      providerEventId: "msg_op142_port_accepted",
      signatureValid: true,
    });
    expect(afterMock).toHaveBeenCalledTimes(1);
  });

  it("hands the port the raw body and the three webhook headers", async () => {
    // Arrange — the body is signed over these exact bytes; a re-serialised body
    // would differ in whitespace and a parsed payload is not a string at all.
    const rawBody = JSON.stringify(
      makeNovuReceiptBody({
        transactionId: "msg_op142_port_arguments",
        to: "arguments.recipient@example.com",
      })
    );
    const timestamp = nowSeconds();
    const headers: Record<string, string> = {
      "webhook-id": "msg_op142_port_arguments",
      "webhook-timestamp": timestamp,
      "webhook-signature": "v1,arguments-do-not-matter",
    };

    // Act
    await receiveNovuReceipt(receiptRequest({ rawBody, headers }));

    // Assert
    expect(verifyWebhook).toHaveBeenCalledTimes(1);
    const call = verifyWebhook.mock.calls[0];
    expect(call).toBeDefined();
    if (call === undefined) {
      throw new Error("expected the route to hand the delivery to the port's verifyWebhook");
    }
    expect(call[0]).toBe(rawBody);
    expect(call[1]).toMatchObject({
      "webhook-id": "msg_op142_port_arguments",
      "webhook-timestamp": timestamp,
      "webhook-signature": "v1,arguments-do-not-matter",
    });
  });
});
