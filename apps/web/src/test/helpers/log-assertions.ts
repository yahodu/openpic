import { expect } from "vitest";

import type { LogEntry, MemoryTransport } from "../../server/logging";

import { SECRET_VALUE_PATTERNS } from "./secret-patterns";

/**
 * Shared log-hygiene helpers.
 *
 * `expectNoSecretsInLogs` is the security control for OP-71's redaction list
 * (CONVENTIONS §5.3) and is meant to be reused by every later story that emits
 * logs (auth, payments, webhooks, media): capture with a `memoryTransport()`
 * and assert the captured entries carry nothing sensitive.
 *
 * The patterns live in `./secret-patterns.ts` so the Playwright hygiene helper
 * (`apps/web/e2e/log-hygiene.ts`) scans for exactly the same shapes — that
 * module cannot import this one, because this one imports the vitest runner.
 */

/**
 * Assert that no captured entry contains a secret-shaped value.
 *
 * The whole entry graph is serialized and scanned, so a leak anywhere — message,
 * nested object or array — fails the calling test and names the exact offending
 * value in the assertion message.
 *
 * @param transport - The memory transport whose captured entries are checked.
 */
export function expectNoSecretsInLogs(transport: MemoryTransport): void {
  const serialized = JSON.stringify(transport.entries);

  for (const { name, pattern } of SECRET_VALUE_PATTERNS) {
    const match = pattern.exec(serialized);
    expect(match?.[0], `${name} leaked into logs`).toBeUndefined();
  }
}

/**
 * Build a valid `LogEntry` fixture for transport-level tests that must emit an
 * already-assembled entry without going through `createLogger`.
 *
 * @param overrides - Fields to override on the default entry.
 * @returns A complete log entry.
 */
export function makeLogEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    ts: "2026-01-02T03:04:05.000Z",
    level: "info",
    msg: "hello",
    event: "test.event",
    service: "openpic-web",
    env: "test",
    version: "test-sha",
    requestId: "req-test-1",
    ...overrides,
  };
}
