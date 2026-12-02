import { createHash, randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { memoryPaymentProvider } from "../src/server/adapters/memory-payment-provider";

import { clientIpFor } from "./client-ip";
import {
  completeAccount,
  createPublishedEvent,
  provisionTenant,
  signInWithEmail,
  JPEG_BYTES,
} from "./contract-journey";
import { CSRF_HEADERS, expectNoSecretsInE2eLogs, expectSecured } from "./log-hygiene";
import { E2E_BASE_URL } from "./ports";

const CLIENT_IP = clientIpFor("contract-organizer-journey.spec.ts");

/**
 * E1 — the organizer journey, end to end over the deployed HTTP surface
 * (OP-142 §7, ADR-1005).
 *
 * This is the **regression** journey the contract-conformance suite exists to
 * protect: one account walks every surface a real organizer walks, in the order
 * a real client walks it, over a real `next start` server with the real
 * middleware, a real Better Auth session, the in-process memory payment and
 * storage providers, and a signed provider webhook:
 *
 *   sign up (email OTP) → complete the account (phone OTP) → provision the
 *   workspace → checkout (`201`, `incomplete`) → signed activation webhook →
 *   subscription `active` → create and publish an event → presign, PUT the
 *   bytes straight to storage, complete the upload → invite a co-organizer →
 *   the invitee signs up and accepts → **the log transport carries no secret**.
 *
 * Each `/api/v1` response is checked for the §0.12 headers as it is read, so the
 * security-header gate is a property of the journey and not a side suite that a
 * lane can forget to run.
 *
 * The preceding specs already own the fine-grained pins for each step
 * (`billing-checkout`, `webhook-inbox`, `uploads-single-put`,
 * `collaboration-invitations`); this spec owns the **composition**, which is
 * what regressions actually break.
 */

/** The memory provider's hosted-mandate URL prefix (ADR-0383). */
const MEMORY_CHECKOUT_PREFIX = "https://memory.openpic.local/checkout/";

/** The amount the seeded `starter-monthly-inr` price charges, in minor units. */
const STARTER_AMOUNT_MINOR = 49_900;

/** The content hash the client computes (the upload's identity, §5.1). */
const CONTENT_HASH = createHash("sha256").update(JPEG_BYTES).digest("hex");

test.describe("contract conformance: the organizer journey", () => {
  test("E1: sign up, pay, create, upload and invite — then the logs carry no secret", async ({
    request,
    playwright,
  }) => {
    const stamp = randomUUID();
    const organizerEmail = `e2e-op142-organizer-${stamp}@example.com`;
    const inviteeEmail = `e2e-op142-invitee-${stamp}@example.com`;
    const phone = `+91${String(700000000 + (parseInt(stamp.replace(/-/g, "").slice(0, 9), 16) % 200000000))}`;

    // 1. Sign up and complete the account.
    await signInWithEmail(request, organizerEmail, CLIENT_IP);
    await completeAccount(request, phone, CLIENT_IP);

    // 2. Provision the workspace, then start a mandate for the self-serve tier.
    await provisionTenant(request, "E2E Contract Studio");

    const checkout = await request.post("/api/v1/tenants/current/billing/checkout", {
      headers: { ...CSRF_HEADERS, "idempotency-key": randomUUID() },
      data: {
        planKey: "starter",
        priceKey: "starter-monthly-inr",
        returnUrl: `${E2E_BASE_URL}/billing/return`,
      },
    });
    expect(checkout.status(), "POST /tenants/current/billing/checkout").toBe(201);
    expectSecured(checkout, "POST /tenants/current/billing/checkout");

    const envelope = (await checkout.json()) as {
      readonly status?: unknown;
      readonly checkout?: { readonly url?: unknown };
    };
    expect(envelope.status).toBe("incomplete");
    const rawCheckoutUrl = envelope.checkout?.url;
    if (typeof rawCheckoutUrl !== "string") {
      throw new Error("expected the checkout envelope to carry a hosted-mandate url");
    }
    const checkoutUrl = rawCheckoutUrl;
    expect(checkoutUrl.startsWith(MEMORY_CHECKOUT_PREFIX)).toBe(true);
    const mandateId = new URL(checkoutUrl).pathname.split("/").filter(Boolean).at(-1) ?? "";
    expect(mandateId).toMatch(/^mem_sub_/);

    // 3. The provider's activation, signed with the memory adapter's own signer.
    const webhookBody = JSON.stringify({
      provider: "memory",
      kind: "subscription_activated",
      occurredAt: new Date().toISOString(),
      providerEventId: `mem_evt_op142_${stamp}`,
      externalRefs: [{ provider: "memory", env: "sandbox", kind: "subscription", id: mandateId }],
      status: "active",
      mandateStatus: "active",
      transaction: {
        kind: "authorization",
        status: "succeeded",
        amountMinor: STARTER_AMOUNT_MINOR,
        currency: "INR",
        failureCategory: null,
      },
    });
    const signature = memoryPaymentProvider({ env: "sandbox" }).signWebhook(webhookBody);

    const delivered = await request.post("/api/v1/webhooks/memory", {
      headers: { "content-type": "application/json", ...signature },
      data: webhookBody,
    });
    expect(delivered.status(), "POST /webhooks/memory").toBe(200);
    expect(await delivered.json()).toEqual({ status: "received" });

    // The projection is deferred (§10.1 step 5/6), so the paid state is polled.
    await expect
      .poll(async () => {
        const response = await request.get("/api/v1/tenants/current/subscription");
        return ((await response.json()) as { status?: unknown }).status;
      })
      .toBe("active");

    const subscription = await request.get("/api/v1/tenants/current/subscription");
    expect(subscription.status()).toBe(200);
    expectSecured(subscription, "GET /tenants/current/subscription");
    expect(((await subscription.json()) as { activePlanKey?: unknown }).activePlanKey).toBe(
      "starter"
    );

    // 4. The event the rest of the journey works on.
    const event = await createPublishedEvent(request, "E2E Contract Wedding", randomUUID());

    // 5. Upload one image: presign → PUT the bytes straight to storage → complete.
    const uploadBase = `/api/v1/tenants/${event.tenantId}/events/${event.eventId}/uploads`;
    const params = await request.post(`${uploadBase}/params`, {
      headers: { ...CSRF_HEADERS, "idempotency-key": randomUUID() },
      data: {
        batchId: randomUUID(),
        hash: CONTENT_HASH,
        size: JPEG_BYTES.byteLength,
        fileName: "DSC_0142.JPG",
        mimeType: "image/jpeg",
      },
    });
    expect(params.status(), "POST …/uploads/params").toBe(201);
    expectSecured(params, "POST …/uploads/params");

    const presigned = (await params.json()) as {
      readonly uploadSessionId?: unknown;
      readonly url?: unknown;
      readonly headers?: Record<string, string>;
      readonly completeUrl?: unknown;
    };
    expect(typeof presigned.url).toBe("string");
    expect(presigned.completeUrl).toBe(
      `${uploadBase}/${String(presigned.uploadSessionId)}/complete`
    );
    const put = await request.put(String(presigned.url), {
      headers: { ...(presigned.headers ?? {}), ...CSRF_HEADERS },
      data: JPEG_BYTES,
    });
    expect([200, 204]).toContain(put.status());
    const etag = put.headers().etag ?? "";
    expect(etag).not.toBe("");

    const completed = await request.post(String(presigned.completeUrl), {
      headers: { ...CSRF_HEADERS, "idempotency-key": randomUUID() },
      data: { etag, bytes: JPEG_BYTES.byteLength },
    });
    expect(completed.status(), "POST …/uploads/{id}/complete").toBe(201);
    expectSecured(completed, "POST …/uploads/{id}/complete");
    const image = (await completed.json()) as { readonly id?: unknown };
    expect(typeof image.id).toBe("string");

    // 6. Invite a co-organizer; the row starts pending.
    const invited = await request.post(
      `/api/v1/tenants/${event.tenantId}/events/${event.eventId}/invitations`,
      {
        headers: { ...CSRF_HEADERS, "idempotency-key": randomUUID() },
        data: { invitee: { kind: "email", email: inviteeEmail }, role: "co_organizer" },
      }
    );
    expect(invited.status(), "POST …/invitations").toBe(201);
    expectSecured(invited, "POST …/invitations");
    const invitation = (await invited.json()) as {
      readonly id?: unknown;
      readonly status?: unknown;
    };
    expect(invitation.status).toBe("pending");
    if (typeof invitation.id !== "string") {
      throw new Error("expected the invitation id in the response body");
    }

    // 7. The invitee signs up with the invited address and accepts in-app.
    const invitee = await playwright.request.newContext({ baseURL: E2E_BASE_URL });
    try {
      await signInWithEmail(invitee, inviteeEmail, CLIENT_IP);

      const accepted = await invitee.post(`/api/v1/me/invitations/${invitation.id}/accept`, {
        headers: CSRF_HEADERS,
      });
      expect(accepted.status(), "POST /me/invitations/{id}/accept").toBe(200);
      expectSecured(accepted, "POST /me/invitations/{id}/accept");
      const decision = (await accepted.json()) as Record<string, unknown>;
      expect(decision.status).toBe("accepted");
      expect(decision.membership).toEqual({ eventId: event.eventId, role: "co_organizer" });

      // The membership is real: the invitee reads the event it now co-runs.
      const readBack = await invitee.get(
        `/api/v1/tenants/${event.tenantId}/events/${event.eventId}`
      );
      expect(readBack.status(), "GET …/events/{eventId} as co-organizer").toBe(200);
      expectSecured(readBack, "GET …/events/{eventId}");
      expect(((await readBack.json()) as { name?: unknown }).name).toBe(event.name);
    } finally {
      await invitee.dispose();
    }

    // 8. E3 — the whole journey above logged nothing secret.
    await expectNoSecretsInE2eLogs(request);
  });
});
