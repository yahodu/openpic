/**
 * The phased-stub feature flags (OP-141, ADR-1004 D1).
 *
 * Both OP-141 surfaces ship before the provider behind them exists, so a
 * deployment turns each one on when it is ready. The flag is read **per
 * request**, deliberately outside the deep-frozen `getConfig()` cache: a
 * rollback (or a spec) must be able to flip it without a process restart.
 */

/** A phased capability a route may be gated on. */
export type FeatureFlagName = "whatsapp" | "push";

/**
 * Whether a phase flag is on.
 *
 * Each name reads **its own** variable, so enabling one phase never enables the
 * other, and only the exact string `"true"` turns a flag on: absent, blank,
 * `"false"`, `"1"`, `"TRUE"` and `" true"` all fail **closed** (the route
 * answers `404`) rather than half-enable a channel whose provider does not
 * exist yet.
 *
 * @param name - The capability to ask about.
 * @param env - The environment bag to read; defaults to `process.env` at call time.
 * @returns `true` only when the flag's variable is exactly `"true"`.
 */
export function featureEnabled(
  name: FeatureFlagName,
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  switch (name) {
    case "whatsapp":
      return env.FEATURE_WHATSAPP === "true";
    case "push":
      return env.FEATURE_PUSH === "true";
  }
}
