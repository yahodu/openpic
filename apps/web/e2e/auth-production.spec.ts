import { expect, test } from "@playwright/test";

import { E2E_LOG_DUMP_PATH } from "./log-hygiene";
import { E2E_BASE_URL } from "./ports";

/**
 * E2 — the test-only surfaces (`__test__/otp`, `__test__/logs`) are reachable
 * only outside production (OP-85; OP-142 for the log dump).
 *
 * This spec runs in the `api-production` project, whose server boots with
 * `APP_ENV=production` (see `start-production-server.mjs`). It asserts both
 * halves of the guard so it cannot pass vacuously:
 *
 *   - the same route answers `200` on the e2e server (the positive control —
 *     without it, a route that simply does not exist would also "pass" the
 *     404 assertion);
 *   - it answers `404` on the production server, so a leaked OTP reader is
 *     never exposed to real users.
 *
 * The e2e server URL comes from the shared `ports` module, so the control probe
 * cannot drift from `playwright.config.ts`. `playwright.request.newContext` is
 * used for the cross-server control probe because the project's default
 * `request` fixture is pinned to the production base URL.
 */

test.describe("test-only OTP route — environment guard", () => {
  test("E2: 200 on the e2e server, 404 under APP_ENV=production", async ({
    request,
    playwright,
  }) => {
    const e2e = await playwright.request.newContext({
      baseURL: E2E_BASE_URL,
      extraHTTPHeaders: { accept: "application/json" },
    });

    try {
      const reachable = await e2e.get("/api/v1/__test__/otp?contact=a@b.com&channel=email");
      expect(reachable.status()).toBe(200);
    } finally {
      await e2e.dispose();
    }

    const denied = await request.get("/api/v1/__test__/otp?contact=a@b.com&channel=email");
    expect(denied.status()).toBe(404);
  });
});

/**
 * E2/D6 — the test-only log dump is reachable only outside production
 * (OP-142 §8, ADR-1005 D6).
 *
 * The E3 log-hygiene journeys read the server's own log capture through
 * `GET /api/v1/__test__/logs`, and they run in `APP_ENV=e2e` only. Without this
 * pin a handler that dropped the environment guard would still go green, and a
 * dump of every log entry is exactly the surface §0.15 forbids exposing to real
 * users.
 *
 * Both halves live in one case so neither can pass vacuously: a route that does
 * not exist would also "pass" the `404`, which is why the e2e server's `200`
 * with an `entries` array comes first.
 */
test.describe("test-only log dump route — environment guard", () => {
  test("E2/D6: 200 with { entries } on the e2e server, 404 under APP_ENV=production", async ({
    request,
    playwright,
  }) => {
    const e2e = await playwright.request.newContext({
      baseURL: E2E_BASE_URL,
      extraHTTPHeaders: { accept: "application/json" },
    });

    try {
      const reachable = await e2e.get(E2E_LOG_DUMP_PATH);
      expect(
        reachable.status(),
        `${E2E_LOG_DUMP_PATH} must serve the captured entries under APP_ENV=e2e`
      ).toBe(200);

      const body = (await reachable.json()) as { entries?: unknown };
      expect(
        Array.isArray(body.entries),
        `${E2E_LOG_DUMP_PATH} must answer { entries: unknown[] }`
      ).toBe(true);
    } finally {
      await e2e.dispose();
    }

    const denied = await request.get(E2E_LOG_DUMP_PATH);
    expect(denied.status(), `${E2E_LOG_DUMP_PATH} must answer 404 under APP_ENV=production`).toBe(
      404
    );

    expect(
      await denied.text(),
      `${E2E_LOG_DUMP_PATH} must not leak the captured entries under APP_ENV=production`
    ).not.toContain("entries");
  });
});
