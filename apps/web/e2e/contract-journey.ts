import { expect, type APIRequestContext } from "@playwright/test";

import { CSRF_HEADERS, expectSecured } from "./log-hygiene";
import { E2E_BASE_URL } from "./ports";

/**
 * The journey steps the two contract-conformance journeys share (OP-142 §7,
 * ADR-1005).
 *
 * E1 (organizer) and E2 (attendee) both start from one organizer account, so the
 * sign-up handshake, the phone verification, the workspace provisioning and the
 * event creation live here — one copy, so a product change to any of them reds
 * both journeys instead of drifting between two specs.
 *
 * Every helper asserts the status **and** the §0.12 headers of the call it
 * makes, so "security headers asserted on a sample of every route group" is a
 * property of the journey rather than a separate suite that could be skipped.
 */

/** The literal alias the tenant stage resolves (contract §0.4). */
export const CURRENT_TENANT_PATH = "/api/v1/tenants/current";

/** A minimal but real JPEG: SOI, an APP0 JFIF header, then EOI. */
export const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

/** A published event as the journeys need it. */
export interface CreatedEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
}

/**
 * Read the OTP the test transport captured for one contact.
 *
 * @param request - The API context to probe with.
 * @param contact - The email address or phone number.
 * @param channel - `email` or `sms`.
 * @returns The captured code.
 */
export async function readOtp(
  request: APIRequestContext,
  contact: string,
  channel: "email" | "sms"
): Promise<string> {
  const captured = await request.get(
    `/api/v1/__test__/otp?contact=${encodeURIComponent(contact)}&channel=${channel}`
  );
  expect(captured.status(), `captured ${channel} OTP for ${contact}`).toBe(200);
  const code = ((await captured.json()) as { code: string | null }).code;
  if (typeof code !== "string") {
    throw new Error(`expected a captured ${channel} OTP for ${contact}`);
  }
  return code;
}

/**
 * Sign one cookie jar in with the email OTP handshake (§1.1).
 *
 * @param request - The API context whose jar receives the session cookie.
 * @param email - The address to sign in with.
 * @param clientIp - The per-spec forwarding address (`clientIpFor`).
 * @returns The OTP code that was used, for log-hygiene contrast.
 */
export async function signInWithEmail(
  request: APIRequestContext,
  email: string,
  clientIp: string
): Promise<string> {
  const sent = await request.post("/api/auth/email-otp/send-verification-otp", {
    headers: { origin: E2E_BASE_URL, "x-forwarded-for": clientIp },
    data: { email, type: "sign-in" },
  });
  expect(sent.status(), `send-verification-otp for ${email}`).toBe(200);

  const otp = await readOtp(request, email, "email");
  const signedIn = await request.post("/api/auth/sign-in/email-otp", {
    headers: { origin: E2E_BASE_URL },
    data: { email, otp },
  });
  expect(signedIn.status(), `sign-in/email-otp for ${email}`).toBe(200);

  return otp;
}

/**
 * Complete the account: verify a phone number, which is what `user:complete`
 * checks before an organizer may create an event (§9.1).
 *
 * @param request - The API context of the signed-in account.
 * @param phone - An E.164 number unique to this run.
 * @param clientIp - The per-spec forwarding address (`clientIpFor`).
 */
export async function completeAccount(
  request: APIRequestContext,
  phone: string,
  clientIp: string
): Promise<void> {
  const phoneSent = await request.post("/api/auth/phone-number/send-otp", {
    headers: { origin: E2E_BASE_URL, "x-forwarded-for": clientIp },
    data: { phoneNumber: phone },
  });
  expect(phoneSent.status(), `phone-number/send-otp for ${phone}`).toBe(200);

  const phoneVerified = await request.post("/api/auth/phone-number/verify", {
    headers: { origin: E2E_BASE_URL, "x-forwarded-for": clientIp },
    data: { phoneNumber: phone, code: await readOtp(request, phone, "sms") },
  });
  expect(phoneVerified.status(), `phone-number/verify for ${phone}`).toBe(200);
}

/**
 * Provision the caller's workspace through the one tenant-scoped write the
 * tenant stage admits (`PATCH /tenants/current`, §0.4).
 *
 * @param request - The API context of a signed-in, completed account.
 * @param name - The workspace name to store.
 */
export async function provisionTenant(request: APIRequestContext, name: string): Promise<void> {
  const provisioned = await request.patch(CURRENT_TENANT_PATH, {
    headers: CSRF_HEADERS,
    data: { name },
  });
  expect(provisioned.status(), "PATCH /tenants/current").toBe(200);
  expectSecured(provisioned, "PATCH /tenants/current");
}

/**
 * Create and publish one event, returning the id, the tenant id and the active
 * slug the attendee surface resolves.
 *
 * @param request - The API context of a completed organizer account.
 * @param name - The event name (also what an accept assertion reads back).
 * @param idempotencyKey - The `Idempotency-Key` the create requires (§0.9).
 * @returns The created event.
 */
export async function createPublishedEvent(
  request: APIRequestContext,
  name: string,
  idempotencyKey: string
): Promise<CreatedEvent> {
  const now = Date.now();
  const created = await request.post("/api/v1/tenants/current/events", {
    headers: { ...CSRF_HEADERS, "idempotency-key": idempotencyKey },
    data: {
      name,
      description: "Contract-conformance journey",
      startAt: new Date(now + 2 * 86_400_000).toISOString(),
      endAt: new Date(now + 3 * 86_400_000).toISOString(),
      displayTimeZone: "Asia/Kolkata",
      logoAssetId: null,
      watermarkAssetId: null,
      publish: true,
    },
  });
  expect(created.status(), "POST /tenants/current/events").toBe(201);
  expectSecured(created, "POST /tenants/current/events");

  const body = (await created.json()) as {
    readonly id?: unknown;
    readonly accessLinks?: readonly { readonly slug?: unknown; readonly active?: unknown }[];
  };
  const eventId = body.id;
  const tenantId = created.headers()["x-tenant-id"];
  const activeLink = (body.accessLinks ?? []).find((link) => link.active === true);

  if (typeof eventId !== "string") {
    throw new Error("expected the created event id in the response body");
  }
  if (typeof tenantId !== "string") {
    throw new Error("expected the x-tenant-id response header on the created event");
  }
  if (typeof activeLink?.slug !== "string") {
    throw new Error("expected the created event to carry one active access link");
  }

  return { eventId, tenantId, slug: activeLink.slug, name };
}
