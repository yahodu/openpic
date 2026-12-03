import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import { E2E_BASE_URL } from "./ports";

/**
 * The private `auth.otp` bucket this spec announces (OP-117, ADR-0601 §D2): the
 * `auth.otp` limiter counts by contact *and* client IP, so a spec that sends an
 * OTP without its own forwarding address spends the suite's shared 15 / hour.
 */
const CLIENT_IP = clientIpFor("admin-test-support-production.spec.ts");

/**
 * The admin test-only seams are reachable only outside production (OP-143 §4).
 *
 * `POST /api/v1/test-support/platform-role` grants the platform role and
 * `GET /api/v1/test-support/audit-logs` returns audit rows. Both exist because
 * the e2e server runs in another process and the suite has no other way to
 * bootstrap the **first** admin (§9.2's invitation flow needs an admin to start)
 * or to read back what an audited mutation wrote before OP-151 ships the §9.9
 * reader. A leaked grant route would be a privilege-escalation primitive, so the
 * guard is pinned in both directions, exactly as `auth-production.spec.ts` pins
 * the OTP read-back:
 *
 *   - the routes answer on the e2e server (the positive control — without it a
 *     route that simply does not exist would also "pass" the 404 assertion);
 *   - they answer `404` under `APP_ENV=production`.
 *
 * This spec runs in the `api-production` project; the e2e-server probes use their
 * own context because the project's `request` fixture is pinned to the
 * production base URL.
 */

test.describe("admin test-only seams — environment guard", () => {
  test("E1: the audit dump answers 200 on the e2e server and 404 under APP_ENV=production", async ({
    request,
    playwright,
  }) => {
    const e2e = await playwright.request.newContext({
      baseURL: E2E_BASE_URL,
      extraHTTPHeaders: { accept: "application/json" },
    });

    try {
      const reachable = await e2e.get(
        "/api/v1/test-support/audit-logs?action=admin.invitation.sent"
      );
      expect(reachable.status()).toBe(200);
    } finally {
      await e2e.dispose();
    }

    const denied = await request.get(
      "/api/v1/test-support/audit-logs?action=admin.invitation.sent"
    );
    expect(denied.status()).toBe(404);
  });

  test("E1: the platform-role grant works on the e2e server and is 404 under APP_ENV=production", async ({
    request,
    playwright,
  }) => {
    const e2e = await playwright.request.newContext({
      baseURL: E2E_BASE_URL,
      extraHTTPHeaders: {
        accept: "application/json",
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
      },
    });

    let userId = "";
    try {
      // A real account, so the positive control proves the seam grants a role
      // rather than merely existing.
      const email = `e2e-op143-guard-${randomUUID()}@example.com`;
      expect(
        (
          await e2e.post("/api/auth/email-otp/send-verification-otp", {
            headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
            data: { email, type: "sign-in" },
          })
        ).status()
      ).toBe(200);

      const code = (
        (await (
          await e2e.get(`/api/v1/__test__/otp?contact=${encodeURIComponent(email)}&channel=email`)
        ).json()) as { code: string | null }
      ).code;
      expect(typeof code).toBe("string");

      expect(
        (
          await e2e.post("/api/auth/sign-in/email-otp", {
            headers: { origin: E2E_BASE_URL },
            data: { email, otp: code },
          })
        ).status()
      ).toBe(200);

      const me = (await (await e2e.get("/api/v1/me")).json()) as { id: string };
      userId = me.id;

      const granted = await e2e.post("/api/v1/test-support/platform-role", {
        data: { userId, platformRole: "admin" },
      });
      expect(granted.status()).toBe(200);

      const after = (await (await e2e.get("/api/v1/me")).json()) as { platformRole: string };
      expect(after.platformRole).toBe("admin");
    } finally {
      await e2e.dispose();
    }

    const denied = await request.post("/api/v1/test-support/platform-role", {
      data: { userId, platformRole: "admin" },
    });
    expect(denied.status()).toBe(404);
  });
});
