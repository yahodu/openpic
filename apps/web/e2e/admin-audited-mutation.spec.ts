import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import { E2E_BASE_URL } from "./ports";

/**
 * E1 — an admin with 2FA performs an audited mutation over the deployed surface
 * (OP-143, contract §9.1 + §9.2).
 *
 * The integration suite proves the guard, the audit row and the invitation by
 * calling route handlers in-process. This spec proves the same chain through a
 * real `next start` server — the middleware's CSRF check, a real Better Auth
 * session, the real 2FA enrolment flow and the route registry in a built app:
 *
 *   sign up (email OTP) → the caller is a `client` → a **test-only** seam grants
 *   the platform role (nothing in production may hand it out; §9.2's invitation
 *   flow is the only path, and it needs an admin to start) → bind and verify a
 *   phone number → enrol and confirm the second factor → `GET /me` now reports
 *   `platformRole: "admin"` with `twoFactorEnabled: true` →
 *   `POST /admin/invitations` `201` → the audit reader shows the very row that
 *   mutation wrote.
 *
 * The two `/api/v1/test-support/**` routes this needs are the e2e-only seams the
 * suite already uses for OTPs: they answer `200` in `test`/`e2e` and `404` in
 * production (asserted in `admin-test-support-production.spec.ts`). The
 * production surface for reading audit rows is `GET /admin/audit-logs` (§9.9),
 * which OP-151 owns; this spec deliberately does not enter that route.
 */

const CLIENT_IP = clientIpFor("admin-audited-mutation.spec.ts");

/** The audit action `POST /admin/invitations` declares (§9.1, §9.2). */
const INVITATION_ACTION = "admin.invitation.sent";

/** One entry of the e2e-only audit dump. */
interface AuditEntry {
  readonly action?: string;
  readonly actor?: { readonly kind?: string; readonly id?: string };
  readonly target?: { readonly kind?: string; readonly id?: string };
  readonly reason?: string;
}

test.describe("an admin's audited mutation over the real HTTP surface", () => {
  test("E1: a 2FA admin creates a platform-admin invitation and the audit reader shows it", async ({
    request,
  }) => {
    const stamp = randomUUID();
    const email = `e2e-op143-admin-${stamp}@example.com`;
    const phone = `+91${String(100000000 + (parseInt(stamp.replace(/-/g, "").slice(0, 9), 16) % 900000000))}`;

    // 1. Sign up with the email OTP handshake (real Better Auth flow).
    const sent = await request.post("/api/auth/email-otp/send-verification-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { email, type: "sign-in" },
    });
    expect(sent.status()).toBe(200);

    const emailOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(email)}&channel=email`
    );
    expect(emailOtp.status()).toBe(200);
    const emailCode = ((await emailOtp.json()) as { code: string | null }).code;
    expect(typeof emailCode).toBe("string");

    const signedIn = await request.post("/api/auth/sign-in/email-otp", {
      headers: { origin: E2E_BASE_URL },
      data: { email, otp: emailCode },
    });
    expect(signedIn.status()).toBe(200);

    const bootstrap = await request.get("/api/v1/me");
    expect(bootstrap.status()).toBe(200);
    const bootstrapBody = (await bootstrap.json()) as { id: string; platformRole: string };
    expect(bootstrapBody.platformRole).toBe("client");

    // 2. The e2e-only seam grants the platform role: the invitation flow cannot
    //    bootstrap the first admin, and no production route may grant it.
    const granted = await request.post("/api/v1/test-support/platform-role", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "x-forwarded-for": CLIENT_IP,
      },
      data: { userId: bootstrapBody.id, platformRole: "admin" },
    });
    expect(granted.status()).toBe(200);

    // 3. Complete the account: bind and verify a phone number.
    const phoneSent = await request.post("/api/auth/phone-number/send-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { phoneNumber: phone },
    });
    expect(phoneSent.status()).toBe(200);

    const phoneOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(phone)}&channel=sms`
    );
    expect(phoneOtp.status()).toBe(200);
    const phoneCode = ((await phoneOtp.json()) as { code: string | null }).code;
    expect(typeof phoneCode).toBe("string");

    const phoneVerified = await request.post("/api/auth/phone-number/verify", {
      headers: { origin: E2E_BASE_URL },
      data: { phoneNumber: phone, code: phoneCode },
    });
    expect(phoneVerified.status()).toBe(200);

    // 4. Enrol and confirm the second factor on this session.
    const enabled = await request.post("/api/auth/two-factor/enable", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: {},
    });
    expect(enabled.status()).toBe(200);

    const twoFactorOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(phone)}&channel=sms`
    );
    expect(twoFactorOtp.status()).toBe(200);
    const twoFactorCode = ((await twoFactorOtp.json()) as { code: string | null }).code;
    expect(typeof twoFactorCode).toBe("string");

    const confirmed = await request.post("/api/auth/two-factor/verify-otp", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: { code: twoFactorCode },
    });
    expect(confirmed.status()).toBe(200);

    const admin = await request.get("/api/v1/me");
    expect(admin.status()).toBe(200);
    const adminBody = (await admin.json()) as {
      platformRole: string;
      twoFactorEnabled: boolean;
    };
    expect(adminBody.platformRole).toBe("admin");
    expect(adminBody.twoFactorEnabled).toBe(true);

    // 5. The audited mutation: invite a second admin.
    const invited = await request.post("/api/v1/admin/invitations", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "idempotency-key": randomUUID(),
      },
      data: {
        kind: "platform_admin",
        invitee: { kind: "email", email: `e2e-op143-invitee-${stamp}@example.com` },
      },
    });
    expect(invited.status()).toBe(201);
    const invitation = (await invited.json()) as { id?: string; kind?: string };
    expect(invitation.kind).toBe("platform_admin");
    expect(typeof invitation.id).toBe("string");

    // 6. The audit reader shows the row the mutation wrote.
    const audit = await request.get(
      `/api/v1/test-support/audit-logs?action=${encodeURIComponent(INVITATION_ACTION)}`
    );
    expect(audit.status()).toBe(200);
    const { entries } = (await audit.json()) as { entries: AuditEntry[] };

    expect(entries.length).toBeGreaterThan(0);
    const row = entries.find((entry) => entry.target?.id === invitation.id);
    expect(row).toBeDefined();
    expect(row?.action).toBe(INVITATION_ACTION);
    expect(row?.actor?.kind).toBe("admin");
    expect(row?.actor?.id).toBe(bootstrapBody.id);
    expect(row?.target?.kind).toBe("invitation");
  });
});
