/**
 * The shared secret-shape list for log hygiene (OP-142 §8, ADR-1005).
 *
 * One list, three consumers — the vitest helper `expectNoSecretsInLogs`
 * (`./log-assertions.ts`), the Playwright helper `expectNoSecretsInE2eLogs`
 * (`apps/web/e2e/log-hygiene.ts`) and any future sink — so the two suites cannot
 * drift into disagreeing about what "a leak" is.
 *
 * This module is deliberately dependency-free: `log-assertions.ts` imports
 * `vitest`, and a Playwright spec that reached it would pull the vitest runner
 * into the browser-server process.
 */

/** One sensitive value shape and the name a failure should print. */
export interface SecretValuePattern {
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * Sensitive value shapes that must never survive redaction (CONVENTIONS §5.3).
 *
 * Every pattern is global-free on purpose: `RegExp.prototype.test` mutates
 * `lastIndex` on a `/g` regex, so a shared list would answer differently on the
 * second call.
 */
export const SECRET_VALUE_PATTERNS: readonly SecretValuePattern[] = [
  { name: "Bearer token", pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/ },
  { name: "opat_ token", pattern: /opat_[A-Za-z0-9_-]{6,}/ },
  { name: "email address", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: "E.164 phone number", pattern: /\+[1-9]\d{7,14}\b/ },
];

/**
 * Find every secret shape present in a set of log entries.
 *
 * The whole entry graph is serialized, so a leak anywhere — message, nested
 * object or array — is found.
 *
 * @param entries - The captured log entries.
 * @returns The names of the patterns that matched, in list order.
 */
export function findSecretLeaks(entries: readonly unknown[]): readonly string[] {
  const serialized = JSON.stringify(entries);
  return SECRET_VALUE_PATTERNS.filter(({ pattern }) => pattern.test(serialized)).map(
    ({ name }) => name
  );
}
