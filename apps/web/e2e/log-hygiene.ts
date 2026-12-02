import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";

import { findSecretLeaks } from "../src/test/helpers/secret-patterns";

import { E2E_BASE_URL } from "./ports";

/**
 * The E3 log-hygiene gate, over the deployed HTTP surface (OP-142 §8,
 * ADR-1005).
 *
 * The vitest suites capture log entries through `memoryTransport()` in the
 * process that emits them. A Playwright spec cannot: the server runs in its own
 * process, so the only way to read what it logged is an endpoint that serves the
 * captured entries — and that endpoint must exist **only** in the e2e/test
 * configuration, exactly like the OTP read-back route
 * (`src/app/api/v1/test-support/otp/route.ts`).
 *
 * ## Contract this module pins (RED and GREEN must not diverge)
 *
 * `GET /api/v1/__test__/logs` answers `200` with `{ entries: LogEntry[] }` when
 * `APP_ENV` is `test` or `e2e`, and `404` everywhere else (the OTP route's
 * guard). Next.js treats an underscore-prefixed segment as a private folder, so
 * the public path needs a rewrite onto a normal handler folder
 * (`test-support/logs`), the precedent `next.config.ts` already documents.
 */

/** The e2e-only log dump path (§8). */
export const E2E_LOG_DUMP_PATH = "/api/v1/__test__/logs";

/**
 * Read every log entry the e2e server has captured.
 *
 * @param request - The API context to probe with.
 * @returns The captured entries, oldest first.
 */
export async function readE2eLogs(request: APIRequestContext): Promise<readonly unknown[]> {
  const response = await request.get(E2E_LOG_DUMP_PATH);
  expect(
    response.status(),
    `${E2E_LOG_DUMP_PATH} must serve the captured log entries in APP_ENV=e2e`
  ).toBe(200);

  const body = (await response.json()) as { entries?: unknown };
  expect(
    Array.isArray(body.entries),
    `${E2E_LOG_DUMP_PATH} must answer { entries: LogEntry[] }`
  ).toBe(true);

  return body.entries as readonly unknown[];
}

/**
 * Assert the server logged something and that none of it carries a secret.
 *
 * The non-vacuous arm matters: an endpoint that always answered `{ entries: [] }`
 * would satisfy "no secret in the logs" without measuring anything, which is the
 * one failure mode this gate exists to prevent.
 *
 * @param request - The API context to probe with.
 */
export async function expectNoSecretsInE2eLogs(request: APIRequestContext): Promise<void> {
  const entries = await readE2eLogs(request);

  expect(
    entries.length,
    "the e2e server must have logged at least one entry for this journey"
  ).toBeGreaterThan(0);

  const leaks = findSecretLeaks(entries);
  expect(
    leaks,
    `secret-shaped values leaked into the e2e log transport: ${leaks.join(", ")}`
  ).toEqual([]);
}

/**
 * Read the raw session cookie values Better Auth issued into one cookie jar
 * (§0.3).
 *
 * A cookie value is the credential itself (§0.15: "raw bearer tokens after their
 * single issuance response"), and it is long and random enough that a substring
 * match cannot fire by accident — unlike a six-digit OTP, which is why this is
 * the canary the E3 spec uses.
 *
 * @param request - The API context whose cookie jar holds the session.
 * @returns The session cookie values, in jar order.
 */
export async function sessionCookieValues(request: APIRequestContext): Promise<string[]> {
  const state = await request.storageState();

  return state.cookies
    .filter(
      (cookie) =>
        cookie.name === "better-auth.session_token" ||
        cookie.name === "__Secure-better-auth.session_token"
    )
    .map((cookie) => cookie.value);
}

/** The CSRF pair every state-changing cookie request must carry (§0.12). */
export const CSRF_HEADERS = {
  origin: E2E_BASE_URL,
  "x-requested-with": "XMLHttpRequest",
} as const;

/**
 * The response headers §0.12 fixes for every JSON endpoint, with the value this
 * service sends today.
 *
 * `cache-control` is **not** in this list: §0.12 makes `no-store` the default and
 * lists its exceptions in Appendix E, and two shipped route groups are
 * exceptions (`GET /p/events/{slug}` answers `private, max-age=30`;
 * `GET /plans` and `GET /addons` answer `public, max-age=300`). Each call names
 * its expectation through {@link SecuredOptions.cacheControl}, so the default is
 * asserted by omission and an exception has to be written down.
 *
 * `referrer-policy` and the `strict-transport-security` value are the shipped
 * ones (`src/server/http/respond.ts`, already pinned by
 * `src/test/integration/http-pipeline.test.ts`); the contract's prose differs on
 * both and that divergence is recorded as an open item in ADR-1005 rather than
 * forced here, because a gate that contradicts another pin cannot be satisfied.
 */
const SECURITY_HEADER_VALUES: readonly (readonly [string, string])[] = [
  ["content-security-policy", "default-src 'none'"],
  ["x-content-type-options", "nosniff"],
  ["referrer-policy", "no-referrer"],
  ["strict-transport-security", "max-age=63072000; includeSubDomains"],
  ["content-type", "application/json; charset=utf-8"],
];

/** The `cache-control` value §0.12 makes the default for every JSON endpoint. */
export const DEFAULT_CACHE_CONTROL = "no-store";

/** Per-call header expectations for {@link expectSecured}. */
export interface SecuredOptions {
  /** The §0.12 Appendix E exception this route group legitimately sends. */
  readonly cacheControl?: string;
}

/** A correlation id: `req_` plus a 26-character Crockford base32 ULID. */
const REQUEST_ID = /^req_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Assert one `/api/v1` response carries the §0.12 headers.
 *
 * @param response - The response to inspect.
 * @param label - What the call was, so a failure names the step.
 * @param options - The route group's legitimate `cache-control` exception.
 */
export function expectSecured(
  response: APIResponse,
  label: string,
  options: SecuredOptions = {}
): void {
  const headers = response.headers();

  for (const [name, value] of SECURITY_HEADER_VALUES) {
    expect(headers[name], `${label}: ${name}`).toBe(value);
  }
  expect(headers["cache-control"], `${label}: cache-control`).toBe(
    options.cacheControl ?? DEFAULT_CACHE_CONTROL
  );
  expect(headers["x-request-id"], `${label}: x-request-id`).toMatch(REQUEST_ID);
}
