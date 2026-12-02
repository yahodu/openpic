import { afterEach, describe, expect, it } from "vitest";

import { featureEnabled, type FeatureFlagName } from "./feature-flags";

/**
 * Unit / contract — the phase-flag guard `featureEnabled` (OP-141 U2,
 * contract §1.1 `POST /me/whatsapp-capability:probe` "Phase 2" and §1.2
 * `GET|POST|DELETE /me/push-tokens` "Phase 3 (mobile)").
 *
 * Both OP-141 surfaces are **phased stubs**: they ship on the trunk before the
 * provider that backs them exists, and a deployment turns each one on when it
 * is ready. The card's acceptance criterion is "flags gate the routes (404 when
 * off)", so the gate has to be a decision the routes can ask **per request** —
 * not a value frozen into the validated `getConfig()` cache at first read,
 * which a test (or a rollback) could never change without a restart.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * module  apps/web/src/server/config/feature-flags.ts
 *
 * type FeatureFlagName = "whatsapp" | "push";
 * function featureEnabled(
 *   name: FeatureFlagName,
 *   env?: Readonly<Record<string, string | undefined>>
 * ): boolean;
 * ```
 *
 * - `whatsapp` is read from `FEATURE_WHATSAPP`, `push` from `FEATURE_PUSH`.
 * - The flag is **on** only when its variable is the exact string `"true"`.
 *   Everything else — absent, blank, `"false"`, `"1"`, `"TRUE"` — is off, so a
 *   typo in a deployment's value fails closed (the route answers `404`, its
 *   stub is never reached) instead of half-enabling a channel whose provider
 *   does not exist yet.
 * - The optional `env` bag is the whole lookup, so a spec can state both sides
 *   of the truth table without touching the process environment; omitting it
 *   reads `process.env` at call time.
 * - Each name reads **its own** variable: enabling `push` must never enable
 *   `whatsapp`, because the two stubs ship in different phases.
 */

/** The variable each flag is read from (the operator-facing names). */
const FLAG_ENV: Readonly<Record<FeatureFlagName, string>> = {
  whatsapp: "FEATURE_WHATSAPP",
  push: "FEATURE_PUSH",
};

/** Every value that must NOT enable a flag. */
const DISABLED_VALUES = ["", "false", "0", "1", "yes", "no", "on", "TRUE", "True", " true"];

describe("featureEnabled — the phased-stub gate (U2)", () => {
  afterEach(() => {
    delete process.env.FEATURE_WHATSAPP;
    delete process.env.FEATURE_PUSH;
  });

  it("treats an absent variable as off", () => {
    expect(featureEnabled("whatsapp", {})).toBe(false);
    expect(featureEnabled("push", {})).toBe(false);
  });

  it('turns the flag on when its variable is exactly "true"', () => {
    expect(featureEnabled("whatsapp", { FEATURE_WHATSAPP: "true" })).toBe(true);
    expect(featureEnabled("push", { FEATURE_PUSH: "true" })).toBe(true);
  });

  it.each(DISABLED_VALUES)("keeps both flags off for a value of %j", (value) => {
    expect(featureEnabled("whatsapp", { [FLAG_ENV.whatsapp]: value })).toBe(false);
    expect(featureEnabled("push", { [FLAG_ENV.push]: value })).toBe(false);
  });

  it("reads each capability's own variable, so push does not enable whatsapp", () => {
    expect(featureEnabled("whatsapp", { [FLAG_ENV.push]: "true" })).toBe(false);
    expect(featureEnabled("push", { [FLAG_ENV.whatsapp]: "true" })).toBe(false);
  });

  it("reads the process environment when no bag is supplied", () => {
    process.env[FLAG_ENV.push] = "true";

    expect(featureEnabled("push")).toBe(true);
    expect(featureEnabled("whatsapp")).toBe(false);
  });

  it("re-reads the process environment on every call, so a flip needs no restart", () => {
    process.env[FLAG_ENV.whatsapp] = "false";
    expect(featureEnabled("whatsapp")).toBe(false);

    process.env[FLAG_ENV.whatsapp] = "true";
    expect(featureEnabled("whatsapp")).toBe(true);
  });
});
