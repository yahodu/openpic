import { afterEach, describe, expect, it, vi } from "vitest";

import { memoryMessageTransport } from "@/server/adapters/memory-message-transport";
import { novuTransport } from "@/server/adapters/novu/novu-transport";
import type { MessageTransport } from "@/server/notifications/message-transport";
import { makeEnv, type EnvInput } from "@/test/factories/env";
import {
  makeNovuWebhookHeaders,
  signNovuWebhook,
  TEST_NOVU_WEBHOOK_SECRET,
  TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
  withExtraSignature,
} from "@/test/factories/novu-webhook";

/**
 * Unit / contract — inbound webhook verification on the `MessageTransport`
 * port (ADR-0998 D5, recorded here as ADR-1000).
 *
 * The user story: *as the platform I want a webhook inbox that does not know
 * the notification vendor's wire scheme, so that changing the vendor is an
 * adapter change and never a route-handler change.*
 *
 * The payment half already has the seam: `PaymentProvider.verifyWebhook(rawBody,
 * headers): boolean`, so `app/api/v1/webhooks/[provider]/route.ts` is one generic
 * inbox. The notification half does not — the Novu route implemented Svix itself
 * (`createHmac` + `timingSafeEqual`, the `webhook-*` headers and a direct
 * `getNovuRuntimeConfig()` read). This suite pins the symmetric seam:
 *
 *   1. the `MessageTransport` port declares
 *      `verifyWebhook(rawBody: string, headers): boolean`, taking the **raw**
 *      body (never a re-serialised one) and the request headers, and the header
 *      record admits `undefined` values — a missing header is `undefined`, not
 *      an absent key, exactly as `webhooks/[provider]/route.ts` builds it;
 *   2. **both shipped adapters** implement it — the Novu adapter (the vendor's
 *      Svix scheme) and the in-memory adapter (the same scheme, so test and e2e
 *      deliverys verify through the identical path);
 *   3. the method owns the ±300 s replay window, as both `PaymentProvider`
 *      implementations do, so a stale-but-correctly-signed delivery is refused
 *      by the port rather than by the route;
 *   4. the composition root (`getMessageTransport()`) wires the configured
 *      `NOVU_WEBHOOK_SECRET` into the adapter it builds, so a deployment that
 *      selects `memory` in test/e2e still verifies the real scheme;
 *   5. a blank or absent secret refuses every delivery — an unconfigured
 *      deployment accepts nothing, never everything.
 *
 * The signature scheme is pinned through the shipped factory
 * (`@/test/factories/novu-webhook`), which reproduces Svix exactly, so this
 * suite never re-implements the HMAC it is pinning.
 */

/** The `webhook-id` every fixture signs; Svix puts the provider's id here. */
const WEBHOOK_ID = "msg_op142_verify_0001";

/** The raw receipt body the fixtures sign — signing covers these exact bytes. */
const RAW_BODY = JSON.stringify({
  eventId: "evt_op142_verify_0001",
  transactionId: WEBHOOK_ID,
  status: "delivered",
});

/** The Novu origin the adapter is built against; the tests never send. */
const NOVU_BASE_URL = "https://novu.example.test";

/** A key the adapter accepts; `send` is never exercised here. */
const NOVU_API_KEY = "unit-novu-key";

/** The header record the port must accept: a header may be missing. */
type Headers = Readonly<Record<string, string | undefined>>;

/** Seconds since the epoch, the unit Svix's `webhook-timestamp` uses. */
function secondsAgo(offsetSeconds: number): string {
  return String(Math.floor(Date.now() / 1000) - offsetSeconds);
}

/** The headers a correct delivery of `rawBody` carries. */
function signedHeaders(rawBody: string, timestamp: string = secondsAgo(0)): Record<string, string> {
  return makeNovuWebhookHeaders({
    secret: TEST_NOVU_WEBHOOK_SECRET,
    id: WEBHOOK_ID,
    timestamp,
    rawBody,
  });
}

/**
 * Call the port's verification member.
 *
 * The member is the contract under test, so a transport that has not gained it
 * fails with a message naming the contract instead of a bare `TypeError`.
 */
function verify(transport: MessageTransport, rawBody: string, headers: Headers): boolean {
  const member = (transport as unknown as { readonly verifyWebhook?: unknown }).verifyWebhook;
  if (typeof member !== "function") {
    throw new Error(
      "the MessageTransport port must declare verifyWebhook(rawBody, headers): boolean (ADR-1000)"
    );
  }
  return (member as (rawBody: string, headers: Headers) => boolean).call(
    transport,
    rawBody,
    headers
  );
}

/**
 * Compile-time pin: the port declares the member with the
 * `PaymentProvider.verifyWebhook` shape, including a headers record that admits
 * `undefined` values. A port without the member makes this `never`, so `tsc`
 * refuses the assignment and the contract cannot be dropped silently.
 */
type PortDeclaresVerification = MessageTransport extends {
  verifyWebhook: (rawBody: string, headers: Headers) => boolean;
}
  ? true
  : never;

const PORT_DECLARES_VERIFICATION: PortDeclaresVerification = true;

/** One shipped adapter, built with an explicit signing secret. */
interface AdapterUnderTest {
  readonly label: string;
  readonly build: (webhookSecret: string) => MessageTransport;
}

/** Both shipped adapters must verify the same scheme through the same member. */
const ADAPTERS: readonly AdapterUnderTest[] = [
  {
    label: "memoryMessageTransport",
    build: (webhookSecret) => memoryMessageTransport({ webhookSecret }),
  },
  {
    label: "novuTransport",
    build: (webhookSecret) =>
      novuTransport({ baseUrl: NOVU_BASE_URL, apiKey: NOVU_API_KEY, webhookSecret }),
  },
];

/** One delivery the port must refuse, with the headers that carry it. */
interface RefusalArm {
  readonly label: string;
  readonly headers: (rawBody: string) => Headers;
}

const REFUSAL_ARMS: readonly RefusalArm[] = [
  {
    label: "the body was modified after signing",
    // The signature covers other bytes than the ones handed to the port.
    headers: (rawBody) => signedHeaders(`${rawBody} `),
  },
  {
    label: "the timestamp is outside the ±300 s replay window",
    headers: (rawBody) => signedHeaders(rawBody, secondsAgo(3600)),
  },
  {
    label: "the timestamp is not a number",
    // The signature covers `webhook-id.not-a-number.<body>`, so it is well
    // formed for the header as sent; only the finite-number guard refuses it.
    headers: (rawBody) => signedHeaders(rawBody, "not-a-number"),
  },
  {
    label: "the signature header's version prefix is not v1",
    headers: (rawBody) => {
      const headers = signedHeaders(rawBody);
      const signature = headers["webhook-signature"] ?? "";
      return { ...headers, "webhook-signature": signature.replace(/^v1,/, "v2,") };
    },
  },
  {
    label: "no webhook headers are present",
    headers: () => ({}),
  },
  {
    label: "the signature header is missing",
    headers: () => ({ "webhook-id": WEBHOOK_ID, "webhook-timestamp": secondsAgo(0) }),
  },
  {
    label: "the signature header is present but empty",
    headers: (rawBody) => ({ ...signedHeaders(rawBody), "webhook-signature": "" }),
  },
  {
    label: "the signature header reads as undefined",
    headers: (rawBody) => ({ ...signedHeaders(rawBody), "webhook-signature": undefined }),
  },
  {
    label: "the signature was made with a key this deployment does not hold",
    headers: (rawBody) =>
      makeNovuWebhookHeaders({
        secret: TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
        id: WEBHOOK_ID,
        timestamp: secondsAgo(0),
        rawBody,
      }),
  },
];

describe("the MessageTransport port declares the verification seam", () => {
  it("declares verifyWebhook(rawBody, headers) with the PaymentProvider shape", () => {
    // Arrange — the compile-time pin above already refuses a port without the
    // member; this case states the runtime half so the contract is visible.
    const transport: MessageTransport = memoryMessageTransport({
      webhookSecret: TEST_NOVU_WEBHOOK_SECRET,
    });

    // Act
    const member: unknown = transport.verifyWebhook;

    // Assert
    expect(PORT_DECLARES_VERIFICATION).toBe(true);
    expect(typeof member).toBe("function");
  });
});

describe.each(ADAPTERS)("$label — verifyWebhook", ({ build }) => {
  it("accepts a delivery signed with the configured secret", () => {
    // Arrange
    const transport = build(TEST_NOVU_WEBHOOK_SECRET);

    // Act / Assert
    expect(verify(transport, RAW_BODY, signedHeaders(RAW_BODY))).toBe(true);
  });

  it("accepts a rotated header when any v1 entry matches the configured secret", () => {
    // Arrange — during a key rotation Svix sends one entry per active key; the
    // current key signs the *second* entry, so "first entry only" is refused.
    const timestamp = secondsAgo(0);
    const headers = withExtraSignature(
      makeNovuWebhookHeaders({
        secret: TEST_NOVU_WEBHOOK_SECRET_PREVIOUS,
        id: WEBHOOK_ID,
        timestamp,
        rawBody: RAW_BODY,
      }),
      signNovuWebhook({
        secret: TEST_NOVU_WEBHOOK_SECRET,
        id: WEBHOOK_ID,
        timestamp,
        rawBody: RAW_BODY,
      })
    );
    const transport = build(TEST_NOVU_WEBHOOK_SECRET);

    // Act / Assert
    expect(verify(transport, RAW_BODY, headers)).toBe(true);
  });

  it.each(REFUSAL_ARMS)("refuses a delivery where $label", (arm) => {
    // Arrange
    const transport = build(TEST_NOVU_WEBHOOK_SECRET);

    // Act / Assert
    expect(verify(transport, RAW_BODY, arm.headers(RAW_BODY))).toBe(false);
  });

  it("refuses every delivery when its secret is blank, even one signed with the empty key", () => {
    // Arrange — HMAC-SHA256 under a zero-length key is legal, so this signature
    // is well formed; only the fail-closed guard refuses it.
    const headers = makeNovuWebhookHeaders({
      secret: "",
      id: WEBHOOK_ID,
      timestamp: secondsAgo(0),
      rawBody: RAW_BODY,
    });
    const transport = build("");

    // Act / Assert
    expect(verify(transport, RAW_BODY, headers)).toBe(false);
  });
});

describe("memoryMessageTransport built without a secret", () => {
  it("refuses every delivery, including one signed with the empty key", () => {
    // Arrange
    const headers = makeNovuWebhookHeaders({
      secret: "",
      id: WEBHOOK_ID,
      timestamp: secondsAgo(0),
      rawBody: RAW_BODY,
    });

    // Act / Assert
    expect(verify(memoryMessageTransport(), RAW_BODY, headers)).toBe(false);
  });
});

describe("getMessageTransport wires the configured signing secret into the adapter", () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.resetModules();
  });

  /**
   * Import a fresh copy of the composition root under one environment, so the
   * config module's parse-once cache cannot leak between cases.
   *
   * @param overrides - Environment overrides on top of a valid development env.
   * @returns The transport the validated selector builds.
   */
  async function loadSelectedTransport(overrides: EnvInput): Promise<MessageTransport> {
    const env = makeEnv({ APP_ENV: "development", MESSAGE_TRANSPORT: "memory", ...overrides });
    const clean = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );
    process.env = { ...clean } as unknown as NodeJS.ProcessEnv;
    vi.resetModules();
    const { getMessageTransport } = await import("@/server/adapters/message-transport-provider");
    return getMessageTransport();
  }

  it("verifies a delivery signed with the configured NOVU_WEBHOOK_SECRET", async () => {
    // Arrange
    const transport = await loadSelectedTransport({
      NOVU_WEBHOOK_SECRET: TEST_NOVU_WEBHOOK_SECRET,
    });

    // Act / Assert
    expect(verify(transport, RAW_BODY, signedHeaders(RAW_BODY))).toBe(true);
  });

  it("refuses the empty-key signature when NOVU_WEBHOOK_SECRET is blank", async () => {
    // Arrange — an unconfigured deployment must accept nothing.
    const transport = await loadSelectedTransport({ NOVU_WEBHOOK_SECRET: "" });
    const headers = makeNovuWebhookHeaders({
      secret: "",
      id: WEBHOOK_ID,
      timestamp: secondsAgo(0),
      rawBody: RAW_BODY,
    });

    // Act / Assert
    expect(verify(transport, RAW_BODY, headers)).toBe(false);
  });

  describe("when MESSAGE_TRANSPORT selects the production novu branch", () => {
    /**
     * A valid `novu` selection. The provider refuses to build the Novu adapter
     * without a non-blank `NOVU_API_KEY`, so every case here must set one or the
     * factory throws `ConfigError` before the assertion is reached.
     */
    const NOVU_SELECTION: EnvInput = {
      MESSAGE_TRANSPORT: "novu",
      NOVU_API_KEY,
      NOVU_BASE_URL,
    };

    it("verifies a delivery signed with the configured NOVU_WEBHOOK_SECRET", async () => {
      // Arrange — `novu` is the branch production runs, so the composition root
      // itself — not the adapter — must read the vendor secret (ADR-1000 D5).
      // An adapter built without it fails closed, and every production receipt
      // answers `401 invalid_signature` while the suite stays green.
      const transport = await loadSelectedTransport({
        ...NOVU_SELECTION,
        NOVU_WEBHOOK_SECRET: TEST_NOVU_WEBHOOK_SECRET,
      });

      // Act / Assert
      expect(verify(transport, RAW_BODY, signedHeaders(RAW_BODY))).toBe(true);
    });

    it("refuses the empty-key signature when NOVU_WEBHOOK_SECRET is blank", async () => {
      // Arrange — an unconfigured `novu` deployment must accept nothing, exactly
      // as the memory branch does.
      const transport = await loadSelectedTransport({ ...NOVU_SELECTION, NOVU_WEBHOOK_SECRET: "" });
      const headers = makeNovuWebhookHeaders({
        secret: "",
        id: WEBHOOK_ID,
        timestamp: secondsAgo(0),
        rawBody: RAW_BODY,
      });

      // Act / Assert
      expect(verify(transport, RAW_BODY, headers)).toBe(false);
    });
  });
});
