/**
 * Environment fixture factory for the Zod-validated config module
 * (`src/server/config/env.ts`).
 *
 * Builds a complete, valid set of environment variables so each test only has
 * to state the keys it cares about. The defaults are valid in every
 * environment: every secret is at least 32 characters long and providers
 * default to `memory`, which is only legal outside production.
 *
 * Keys are the raw environment variable names; a key mapped to `undefined` is
 * treated as absent (mirroring how a missing variable reaches the process).
 */
import { providerSpecs } from "../helpers/provider-specs";

export type EnvInput = Partial<Record<string, string>>;

/**
 * Provider selections that are legal in production (no `memory`).
 *
 * **Derived from `PROVIDER_SPECS`, never written here.** A selector's admitted
 * values are the configuration contract (`apps/web/src/server/config/env.ts`,
 * read by `../helpers/provider-specs`), and `docs/adr/ADR-0998-provider-naming-
 * and-selector-vocabulary.md` D2 changes them: `MESSAGE_TRANSPORT` admits `novu`
 * and not `ses`, `QUEUE_PROVIDER` admits `upstash` and not `mongo`, and
 * `PAYMENT_PROVIDER` stops admitting `stripe`. A literal here would have to be
 * edited in the same breath, and a fixture that stubs a value the validator
 * refuses would red every production spec for a reason that is not its own.
 *
 * The **last** non-memory value is chosen, because the declaration lists
 * default-first and the value that builds an adapter comes last: `PAYMENT_PROVIDER`
 * is `["memory", "stripe", "cashfree"]` and only `cashfree` names an adapter,
 * so a production fixture must not select `stripe`.
 */
const NON_MEMORY_PROVIDERS: Record<string, string> = Object.fromEntries(
  providerSpecs().map((spec) => [
    spec.key,
    spec.values.filter((value) => value !== "memory").at(-1) ?? "memory",
  ])
);

const DEFAULTS: Record<string, string> = {
  APP_ENV: "development",
  APP_BASE_URL: "http://localhost:3000",
  PORT: "3000",
  ALLOWED_ORIGINS: "http://localhost:3000",
  MONGODB_URI: "mongodb://localhost:27017/openpic",
  BETTER_AUTH_SECRET: "dev-better-auth-secret-0123456789abcdef",
  INTERNAL_API_SECRET: "dev-internal-api-secret-0123456789abcdef",
  CRON_SECRET: "dev-cron-secret-0123456789abcdefghijklmnop",
  UNSUBSCRIBE_SIGNING_SECRET: "dev-unsubscribe-signing-secret-0123456789ab",
  MEDIA_SIGNING_SECRET_CURRENT: "dev-media-signing-secret-0123456789abcdef",
  MEDIA_SIGNING_SECRET_PREVIOUS: "dev-media-signing-secret-previous-0123456789",
  LOG_LEVEL: "info",
  LOG_TRANSPORTS: "stdout",
  LOG_PRETTY: "false",
  RATE_LIMIT_PROVIDER: "memory",
  STORAGE_PROVIDER: "memory",
  QUEUE_PROVIDER: "memory",
  PAYMENT_PROVIDER: "memory",
  MESSAGE_TRANSPORT: "memory",
};

/**
 * Build a valid development/test environment.
 *
 * @param overrides - Keys to override (or set to `undefined` to omit).
 * @returns A complete environment fixture.
 */
export function makeEnv(overrides: EnvInput = {}): EnvInput {
  return { ...DEFAULTS, ...overrides };
}

/**
 * Build a valid production environment: `APP_ENV=production`, non-memory
 * providers, 32+ character secrets and a named trusted client-IP header.
 * Override a single key to make exactly one thing invalid.
 *
 * `TRUSTED_CLIENT_IP_HEADER` is required in production (OP-85 follow-up,
 * ADR-0032): a production deploy must never silently fall back to the
 * client-writable `x-forwarded-for` list. The default here keeps every
 * production-env spec valid under that contract; override it to `undefined`
 * or a blank string to exercise the refusal.
 *
 * @param overrides - Keys to override.
 * @returns A production environment fixture.
 */
export function makeProductionEnv(overrides: EnvInput = {}): EnvInput {
  return makeEnv({
    APP_ENV: "production",
    ...NON_MEMORY_PROVIDERS,
    TRUSTED_CLIENT_IP_HEADER: "x-real-ip",
    ...overrides,
  });
}

/**
 * Materialise a fixture into the plain `string -> string` record a child
 * process needs, dropping keys whose value is `undefined`.
 *
 * Returned as `NodeJS.ProcessEnv` because that is the type `spawnSync`'s `env`
 * option expects (Next augments it with a required `NODE_ENV`).
 *
 * @param env - Environment fixture.
 * @returns A record safe to pass to `spawnSync`'s `env` option.
 */
export function toProcessEnv(env: EnvInput): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  ) as unknown as NodeJS.ProcessEnv;
}
