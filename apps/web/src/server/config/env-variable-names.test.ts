import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEnv, toProcessEnv, type EnvInput } from "@/test/factories/env";

/**
 * Contract under test — the OPERATOR-FACING environment key names of
 * `src/server/config/env.ts` and the three accessors that read the
 * capability-scoped credentials.
 *
 * `docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md` D3 and D4
 * decide the vocabulary, and this spec is the executable version of it:
 *
 * D3 — a knob the deployment controls is named after the capability, not the
 * vendor that happens to implement it today:
 *
 *   R2_ENDPOINT            -> STORAGE_ENDPOINT
 *   R2_REGION              -> STORAGE_REGION
 *   R2_ACCESS_KEY_ID       -> STORAGE_ACCESS_KEY_ID
 *   R2_SECRET_ACCESS_KEY   -> STORAGE_SECRET_ACCESS_KEY
 *   NOVU_TIMEOUT_MS        -> MESSAGE_TRANSPORT_TIMEOUT_MS
 *   BETTERSTACK_INGEST_HOST-> LOG_INGEST_HOST
 *
 * `R2_BUCKET_ORIGINALS`/`_THUMBNAILS`/`_EXPORTS`/`_BRANDING` do **not** move:
 * a bucket name is the deployment's own physical resource, not a vendor knob.
 *
 * D4 — one capability owns one credential pair:
 *
 *   UPSTASH_REDIS_REST_URL   -> RATE_LIMIT_UPSTASH_REST_URL | QUEUE_UPSTASH_REST_URL
 *   UPSTASH_REDIS_REST_TOKEN -> RATE_LIMIT_UPSTASH_REST_TOKEN | QUEUE_UPSTASH_REST_TOKEN
 *
 * The migration reads **no** retired name: there is no compatibility shim, no
 * old-name fallback and no deprecation read. Setting a retired name must be
 * indistinguishable from setting nothing, which is what the "are dead"
 * describes below pin — on the accessors, on the composition roots that build
 * the adapters, and in the operator template.
 *
 * Internal TS field names do not change (`StorageRuntimeConfig.r2`,
 * `upstashUrl`, `betterStackIngestHost`, …); only the env keys move, so this
 * spec never asserts a field rename.
 *
 * Records: ADR-0998 D3/D4.
 */

/**
 * The S3 wiring's values, one per name the `s3` arm reads. The four `R2_BUCKET_*`
 * names are included because they are deliberately NOT renamed.
 */
const STORAGE_VALUES = {
  STORAGE_ENDPOINT: "https://op142.r2.cloudflarestorage.com",
  STORAGE_REGION: "auto",
  STORAGE_ACCESS_KEY_ID: "op142-access-key-id",
  STORAGE_SECRET_ACCESS_KEY: "op142-secret-access-key",
  R2_BUCKET_ORIGINALS: "op142-originals",
  R2_BUCKET_THUMBNAILS: "op142-thumbnails",
  R2_BUCKET_EXPORTS: "op142-exports",
  R2_BUCKET_BRANDING: "op142-branding",
} as const satisfies Record<string, string>;

/** The four names that replace `R2_ENDPOINT`/`R2_REGION`/the access-key pair. */
const STORAGE_CREDENTIAL_NAMES = [
  "STORAGE_ENDPOINT",
  "STORAGE_REGION",
  "STORAGE_ACCESS_KEY_ID",
  "STORAGE_SECRET_ACCESS_KEY",
] as const;

/** The four bucket names D3 explicitly keeps. */
const STORAGE_BUCKET_NAMES = [
  "R2_BUCKET_ORIGINALS",
  "R2_BUCKET_THUMBNAILS",
  "R2_BUCKET_EXPORTS",
  "R2_BUCKET_BRANDING",
] as const;

/** The rate limiter's own Upstash REST pair (D4). */
const RATE_LIMIT_NAMES = ["RATE_LIMIT_UPSTASH_REST_URL", "RATE_LIMIT_UPSTASH_REST_TOKEN"] as const;

/** The work queue's own Upstash REST pair (D4). */
const QUEUE_NAMES = ["QUEUE_UPSTASH_REST_URL", "QUEUE_UPSTASH_REST_TOKEN"] as const;

/** The ten capability names D3/D4 require `rawSchema` to declare. */
const NEW_NAMES = [
  ...STORAGE_CREDENTIAL_NAMES,
  "MESSAGE_TRANSPORT_TIMEOUT_MS",
  "LOG_INGEST_HOST",
  ...RATE_LIMIT_NAMES,
  ...QUEUE_NAMES,
] as const;

/**
 * The eight names the rename retires: the six D3 renames plus the D4 shared
 * pair. Every one of them must be dead — absent from the schema, refused by
 * the accessors and gone from the operator template.
 */
const RETIRED_NAMES = [
  "R2_ENDPOINT",
  "R2_REGION",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "NOVU_TIMEOUT_MS",
  "BETTERSTACK_INGEST_HOST",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
] as const;

/** The rate limiter's credentials: deliberately different from the queue's. */
const RATE_URL = "https://rate-limit-upstash.example.test";
const RATE_TOKEN = "rate-limit-upstash-token";

/** The queue's credentials: deliberately different from the rate limiter's. */
const QUEUE_URL = "https://queue-upstash.example.test";
const QUEUE_TOKEN = "queue-upstash-token";

const ORIGINAL_ENV = process.env;

type EnvModule = typeof import("./env");

/**
 * Install a fixture as `process.env` and drop the module graph, so the config
 * module's "parse once" cache and the memoised composition roots cannot leak
 * one case's environment into the next.
 *
 * @param env - Environment fixture; `undefined` values are dropped.
 */
function installEnv(env: EnvInput): void {
  vi.resetModules();
  process.env = toProcessEnv(env);
}

/**
 * Import a fresh copy of the config module with a fixture installed.
 *
 * @param env - Environment fixture.
 * @returns The freshly imported config module.
 */
async function loadConfigEnv(env: EnvInput): Promise<EnvModule> {
  installEnv(env);
  return import("./env");
}

/** The refusal an accessor raised: its `name` and its sorted key list. */
interface Refusal {
  readonly name: string;
  readonly keys: readonly string[];
}

/**
 * Run an accessor that must refuse, and describe the refusal.
 *
 * @param run - The accessor call.
 * @returns The error's `name` and its sorted key list.
 * @throws If the accessor returned a value instead of refusing.
 */
function refusalOf(run: () => unknown): Refusal {
  try {
    run();
  } catch (error) {
    const thrown = error as { name?: string; keys?: readonly string[] };
    return { name: thrown.name ?? "", keys: [...(thrown.keys ?? [])].sort() };
  }

  throw new Error("expected the accessor to refuse, but it returned a value");
}

/** An environment that selects the S3 arm with every name it reads. */
function s3Env(overrides: EnvInput = {}): EnvInput {
  return makeEnv({ STORAGE_PROVIDER: "s3", ...STORAGE_VALUES, ...overrides });
}

/**
 * An environment where BOTH Redis capabilities are selected and each one has
 * its own, different URL/token — the only arrangement in which cross-talk is
 * observable.
 */
function bothPairsEnv(): EnvInput {
  return makeEnv({
    RATE_LIMIT_PROVIDER: "redis",
    RATE_LIMIT_UPSTASH_REST_URL: RATE_URL,
    RATE_LIMIT_UPSTASH_REST_TOKEN: RATE_TOKEN,
    QUEUE_PROVIDER: "upstash",
    QUEUE_UPSTASH_REST_URL: QUEUE_URL,
    QUEUE_UPSTASH_REST_TOKEN: QUEUE_TOKEN,
  });
}

/**
 * Read a repository file as UTF-8 text.
 *
 * @param relativePath - Path from this spec's directory to the file to read.
 * @returns The file's contents.
 */
function readRepositoryFile(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

/**
 * Extract the keys of the `rawSchema` zod object from `env.ts`.
 *
 * The block is sliced from its `z.object({` opener to the first `});` line and
 * every `KEY:` entry is matched — the same text-slicing technique as
 * `env-example.test.ts` — so the key set under test comes from the declaration
 * itself, never from a literal in this spec. A missing block, a missing closing
 * line or an empty block throws: a silent empty list would make every derived
 * case below vacuous.
 *
 * @param envSource - Contents of `apps/web/src/server/config/env.ts`.
 * @returns The schema's key names, in declaration order.
 */
function schemaKeysOf(envSource: string): string[] {
  const opener = "const rawSchema = z.object({";
  const start = envSource.indexOf(opener);
  if (start === -1) {
    throw new Error(`env.ts no longer declares \`${opener}\``);
  }

  const end = envSource.indexOf("\n});", start);
  if (end === -1) {
    throw new Error("env.ts's rawSchema block has no closing `});` line");
  }

  const block = envSource.slice(start + opener.length, end);
  const keys = [...block.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map(([, key = ""]) => key);
  if (keys.length === 0) {
    throw new Error("env.ts's rawSchema block declares no `KEY:` entries");
  }

  return keys;
}

/**
 * Extract every `KEY=` declaration of `.env.example`, commented-out ones
 * included (`# UPSTASH_REDIS_REST_URL=` is still a declaration an operator can
 * uncomment, and D4 says the retired names must be gone).
 *
 * @param template - Contents of `.env.example`.
 * @returns The declared key names, in file order.
 */
function declaredTemplateNamesOf(template: string): string[] {
  const names = [...template.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(([, key = ""]) => key);
  if (names.length === 0) {
    throw new Error(".env.example declares no `KEY=` line");
  }

  return names;
}

/**
 * Extract the ACTIVE (uncommented) `KEY=` assignments of `.env.example`.
 *
 * @param template - Contents of `.env.example`.
 * @returns The template's active key names, in file order.
 */
function activeTemplateNamesOf(template: string): string[] {
  const names = [...template.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map(([, key = ""]) => key);
  if (names.length === 0) {
    throw new Error(".env.example declares no active `KEY=` line");
  }

  return names;
}

/** A captured request: the raw input and init the adapter passed to `fetch`. */
interface CapturedRequest {
  readonly input: RequestInfo | URL;
  readonly init: RequestInit;
}

/**
 * Replace the global `fetch` with a stub that answers every call with `payload`
 * and records the request, so the URL an adapter actually posts to is
 * assertable at the composition root.
 *
 * @param payload - The JSON body every call answers with.
 * @returns The recorded requests, filled as the adapter calls `fetch`.
 */
function stubGlobalFetch(payload: unknown): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ input, init: init ?? {} });
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    })
  );

  return requests;
}

/**
 * Render a captured `fetch` input as the URL string the adapter posted to.
 *
 * `RequestInfo` is `string | URL | Request`, so reading the right field keeps
 * the assertion exact instead of relying on an input's `toString()`.
 *
 * @param input - The first argument the adapter passed to `fetch`.
 * @returns The absolute URL the request was sent to.
 */
function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }

  return input instanceof URL ? input.href : input.url;
}

const ENV_SOURCE = readRepositoryFile("./env.ts");
const TEMPLATE = readRepositoryFile("../../../../../.env.example");

const SCHEMA_KEYS = schemaKeysOf(ENV_SOURCE);
const DECLARED_TEMPLATE_NAMES = declaredTemplateNamesOf(TEMPLATE);
const ACTIVE_TEMPLATE_NAMES = activeTemplateNamesOf(TEMPLATE);

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rawSchema declares the capability names and none of the retired ones", () => {
  it.each(NEW_NAMES)("declares %s in rawSchema", (name) => {
    expect(SCHEMA_KEYS).toContain(name);
  });

  it.each(RETIRED_NAMES)("no longer declares %s in rawSchema", (name) => {
    expect(SCHEMA_KEYS).not.toContain(name);
  });

  it("derives the schema key set from env.ts rather than a literal", () => {
    expect(SCHEMA_KEYS).toEqual(
      expect.arrayContaining([
        "APP_ENV",
        "MONGODB_URI",
        "RATE_LIMIT_PROVIDER",
        "STORAGE_PROVIDER",
        "QUEUE_PROVIDER",
      ])
    );
    expect(SCHEMA_KEYS.length).toBeGreaterThan(20);
  });
});

describe("getStorageRuntimeConfig — the s3 arm reads the STORAGE_ names", () => {
  it("carries the endpoint, region, access-key pair and bucket map from the environment", async () => {
    const { getStorageRuntimeConfig } = await loadConfigEnv(s3Env());

    expect(getStorageRuntimeConfig()).toEqual({
      r2: {
        endpoint: STORAGE_VALUES.STORAGE_ENDPOINT,
        region: STORAGE_VALUES.STORAGE_REGION,
        credentials: {
          accessKeyId: STORAGE_VALUES.STORAGE_ACCESS_KEY_ID,
          secretAccessKey: STORAGE_VALUES.STORAGE_SECRET_ACCESS_KEY,
        },
        buckets: {
          originals: STORAGE_VALUES.R2_BUCKET_ORIGINALS,
          thumbnails: STORAGE_VALUES.R2_BUCKET_THUMBNAILS,
          exports: STORAGE_VALUES.R2_BUCKET_EXPORTS,
          branding: STORAGE_VALUES.R2_BUCKET_BRANDING,
        },
      },
    });
  });

  it.each(STORAGE_CREDENTIAL_NAMES)(
    "refuses when %s is missing, naming exactly that name",
    async (name) => {
      const { getStorageRuntimeConfig } = await loadConfigEnv(s3Env({ [name]: undefined }));

      const raised = refusalOf(() => getStorageRuntimeConfig());

      expect(raised.name).toBe("ConfigError");
      expect(raised.keys).toEqual([name]);
    }
  );

  it("keeps the four R2_BUCKET_ names unchanged", async () => {
    const { getStorageRuntimeConfig } = await loadConfigEnv(s3Env());

    const wiring = getStorageRuntimeConfig().r2;

    expect(wiring?.buckets).toEqual({
      originals: STORAGE_VALUES.R2_BUCKET_ORIGINALS,
      thumbnails: STORAGE_VALUES.R2_BUCKET_THUMBNAILS,
      exports: STORAGE_VALUES.R2_BUCKET_EXPORTS,
      branding: STORAGE_VALUES.R2_BUCKET_BRANDING,
    });
  });
});

describe("getStorageRuntimeConfig — the retired R2_ credential names are dead", () => {
  it("refuses an s3 arm wired with only the retired R2_ names, naming the STORAGE_ names", async () => {
    const { getStorageRuntimeConfig } = await loadConfigEnv(
      makeEnv({
        STORAGE_PROVIDER: "s3",
        R2_ENDPOINT: STORAGE_VALUES.STORAGE_ENDPOINT,
        R2_REGION: STORAGE_VALUES.STORAGE_REGION,
        R2_ACCESS_KEY_ID: STORAGE_VALUES.STORAGE_ACCESS_KEY_ID,
        R2_SECRET_ACCESS_KEY: STORAGE_VALUES.STORAGE_SECRET_ACCESS_KEY,
        R2_BUCKET_ORIGINALS: STORAGE_VALUES.R2_BUCKET_ORIGINALS,
        R2_BUCKET_THUMBNAILS: STORAGE_VALUES.R2_BUCKET_THUMBNAILS,
        R2_BUCKET_EXPORTS: STORAGE_VALUES.R2_BUCKET_EXPORTS,
        R2_BUCKET_BRANDING: STORAGE_VALUES.R2_BUCKET_BRANDING,
      })
    );

    const raised = refusalOf(() => getStorageRuntimeConfig());

    expect(raised.name).toBe("ConfigError");
    expect(raised.keys).toEqual([...STORAGE_CREDENTIAL_NAMES].sort());
  });
});

describe("getRateLimitConfig — the redis arm reads its own RATE_LIMIT_ pair", () => {
  it("refuses a redis selection without the pair, naming exactly those two names", async () => {
    const { getRateLimitConfig } = await loadConfigEnv(makeEnv({ RATE_LIMIT_PROVIDER: "redis" }));

    const raised = refusalOf(() => getRateLimitConfig());

    expect(raised.name).toBe("ConfigError");
    expect(raised.keys).toEqual([...RATE_LIMIT_NAMES].sort());
  });

  it("carries the rate-limit URL and token", async () => {
    const { getRateLimitConfig } = await loadConfigEnv(
      makeEnv({
        RATE_LIMIT_PROVIDER: "redis",
        RATE_LIMIT_UPSTASH_REST_URL: RATE_URL,
        RATE_LIMIT_UPSTASH_REST_TOKEN: RATE_TOKEN,
      })
    );

    const config = getRateLimitConfig();

    expect(config.provider).toBe("redis");
    expect(config.upstashUrl).toBe(RATE_URL);
    expect(config.upstashToken).toBe(RATE_TOKEN);
  });

  it.each(RATE_LIMIT_NAMES)("treats a blank %s as missing, naming it alone", async (name) => {
    const { getRateLimitConfig } = await loadConfigEnv(
      makeEnv({
        RATE_LIMIT_PROVIDER: "redis",
        RATE_LIMIT_UPSTASH_REST_URL: RATE_URL,
        RATE_LIMIT_UPSTASH_REST_TOKEN: RATE_TOKEN,
        [name]: "",
      })
    );

    const raised = refusalOf(() => getRateLimitConfig());

    expect(raised.keys).toEqual([name]);
  });
});

describe("getQueueRuntimeConfig — a non-memory queue reads its own QUEUE_ pair", () => {
  it("refuses an upstash selection without the pair, naming exactly those two names", async () => {
    const { getQueueRuntimeConfig } = await loadConfigEnv(makeEnv({ QUEUE_PROVIDER: "upstash" }));

    const raised = refusalOf(() => getQueueRuntimeConfig());

    expect(raised.name).toBe("ConfigError");
    expect(raised.keys).toEqual([...QUEUE_NAMES].sort());
  });

  it("carries the queue URL and token", async () => {
    const { getQueueRuntimeConfig } = await loadConfigEnv(
      makeEnv({
        QUEUE_PROVIDER: "upstash",
        QUEUE_UPSTASH_REST_URL: QUEUE_URL,
        QUEUE_UPSTASH_REST_TOKEN: QUEUE_TOKEN,
      })
    );

    expect(getQueueRuntimeConfig()).toEqual({
      provider: "upstash",
      upstashUrl: QUEUE_URL,
      upstashToken: QUEUE_TOKEN,
    });
  });

  it.each(QUEUE_NAMES)("treats a blank %s as missing, naming it alone", async (name) => {
    const { getQueueRuntimeConfig } = await loadConfigEnv(
      makeEnv({
        QUEUE_PROVIDER: "upstash",
        QUEUE_UPSTASH_REST_URL: QUEUE_URL,
        QUEUE_UPSTASH_REST_TOKEN: QUEUE_TOKEN,
        [name]: "",
      })
    );

    const raised = refusalOf(() => getQueueRuntimeConfig());

    expect(raised.keys).toEqual([name]);
  });
});

describe("the two Redis capabilities never share a credential pair (D4)", () => {
  it("returns the rate-limit pair from getRateLimitConfig() while the queue pair is also set", async () => {
    const { getRateLimitConfig } = await loadConfigEnv(bothPairsEnv());

    const config = getRateLimitConfig();

    expect(config.upstashUrl).toBe(RATE_URL);
    expect(config.upstashToken).toBe(RATE_TOKEN);
  });

  it("returns the queue pair from getQueueRuntimeConfig() while the rate-limit pair is also set", async () => {
    const { getQueueRuntimeConfig } = await loadConfigEnv(bothPairsEnv());

    expect(getQueueRuntimeConfig()).toEqual({
      provider: "upstash",
      upstashUrl: QUEUE_URL,
      upstashToken: QUEUE_TOKEN,
    });
  });

  it("resolves each pair from its own names when the queue accessor runs first", async () => {
    const config = await loadConfigEnv(bothPairsEnv());

    const queue = config.getQueueRuntimeConfig();
    const rateLimit = config.getRateLimitConfig();

    expect(queue).toEqual({
      provider: "upstash",
      upstashUrl: QUEUE_URL,
      upstashToken: QUEUE_TOKEN,
    });
    expect(rateLimit.upstashUrl).toBe(RATE_URL);
    expect(rateLimit.upstashToken).toBe(RATE_TOKEN);
  });

  it("resolves each pair from its own names when the rate-limit accessor runs first", async () => {
    const config = await loadConfigEnv(bothPairsEnv());

    const rateLimit = config.getRateLimitConfig();
    const queue = config.getQueueRuntimeConfig();

    expect(rateLimit.upstashUrl).toBe(RATE_URL);
    expect(rateLimit.upstashToken).toBe(RATE_TOKEN);
    expect(queue).toEqual({
      provider: "upstash",
      upstashUrl: QUEUE_URL,
      upstashToken: QUEUE_TOKEN,
    });
  });
});

describe("the composition roots build each adapter from its own pair", () => {
  it("the built rate limiter posts to RATE_LIMIT_UPSTASH_REST_URL with the rate-limit token", async () => {
    installEnv(bothPairsEnv());
    const requests = stubGlobalFetch({ result: [["cur", "1"], [], 1] });

    const { createRateLimiter } = await import("@/server/rate-limit/factory");
    await createRateLimiter().limit("op142:probe", { limit: 10, windowSeconds: 60 });

    expect(requests.map(({ input }) => requestUrlOf(input))).toEqual([RATE_URL]);
    expect(new Headers(requests[0]?.init.headers).get("authorization")).toBe(
      `Bearer ${RATE_TOKEN}`
    );
  });

  it("the built queue posts to QUEUE_UPSTASH_REST_URL with the queue token", async () => {
    installEnv(bothPairsEnv());
    const requests = stubGlobalFetch({ result: null });

    const { getWorkQueue } = await import("@/server/queue/get-work-queue");
    await getWorkQueue().claim("q:selfie", 1);

    expect(requests.map(({ input }) => requestUrlOf(input))).toEqual([QUEUE_URL]);
    expect(new Headers(requests[0]?.init.headers).get("authorization")).toBe(
      `Bearer ${QUEUE_TOKEN}`
    );
  });
});

describe("the retired shared UPSTASH_REDIS_REST_ pair is dead on both arms", () => {
  it("getRateLimitConfig() refuses a redis selection that only sets the retired pair", async () => {
    const { getRateLimitConfig } = await loadConfigEnv(
      makeEnv({
        RATE_LIMIT_PROVIDER: "redis",
        UPSTASH_REDIS_REST_URL: RATE_URL,
        UPSTASH_REDIS_REST_TOKEN: RATE_TOKEN,
      })
    );

    const raised = refusalOf(() => getRateLimitConfig());

    expect(raised.name).toBe("ConfigError");
    expect(raised.keys).toEqual([...RATE_LIMIT_NAMES].sort());
  });

  it("getQueueRuntimeConfig() refuses an upstash selection that only sets the retired pair", async () => {
    const { getQueueRuntimeConfig } = await loadConfigEnv(
      makeEnv({
        QUEUE_PROVIDER: "upstash",
        UPSTASH_REDIS_REST_URL: QUEUE_URL,
        UPSTASH_REDIS_REST_TOKEN: QUEUE_TOKEN,
      })
    );

    const raised = refusalOf(() => getQueueRuntimeConfig());

    expect(raised.name).toBe("ConfigError");
    expect(raised.keys).toEqual([...QUEUE_NAMES].sort());
  });
});

describe("the retired D3 scalar names are dead (no deprecation read)", () => {
  it("reads the transport timeout from MESSAGE_TRANSPORT_TIMEOUT_MS", async () => {
    const { getConfig } = await loadConfigEnv(makeEnv({ MESSAGE_TRANSPORT_TIMEOUT_MS: "2500" }));

    expect(getConfig().transport.timeoutMs).toBe(2500);
  });

  it("ignores NOVU_TIMEOUT_MS and keeps the 10000 ms default", async () => {
    const { getConfig } = await loadConfigEnv(makeEnv({ NOVU_TIMEOUT_MS: "2500" }));

    expect(getConfig().transport.timeoutMs).toBe(10_000);
  });

  it("reads the ingest host from LOG_INGEST_HOST", async () => {
    const ingestHost = "https://in.logs.example.test";
    const { getConfig } = await loadConfigEnv(makeEnv({ LOG_INGEST_HOST: ingestHost }));

    expect(getConfig().logging.betterStackIngestHost).toBe(ingestHost);
  });

  it("ignores BETTERSTACK_INGEST_HOST", async () => {
    const { getConfig } = await loadConfigEnv(
      makeEnv({ BETTERSTACK_INGEST_HOST: "https://in.logs.example.test" })
    );

    expect(getConfig().logging.betterStackIngestHost).toBeUndefined();
  });
});

describe(".env.example — the retired names are gone and the kept ones remain", () => {
  it.each(RETIRED_NAMES)("declares no %s line, not even a commented one", (name) => {
    expect(DECLARED_TEMPLATE_NAMES.filter((declared) => declared === name)).toEqual([]);
  });

  it.each(NEW_NAMES)("declares the %s key, commented or not", (name) => {
    expect(DECLARED_TEMPLATE_NAMES).toContain(name);
  });

  it.each(STORAGE_BUCKET_NAMES)("keeps declaring the %s key", (name) => {
    expect(ACTIVE_TEMPLATE_NAMES).toContain(name);
  });
});

describe("the rawSchema key parser", () => {
  it("reads one key per `KEY:` entry of the sliced block", () => {
    const source = [
      "const rawSchema = z.object({",
      "  APP_ENV: z.string(),",
      "  STORAGE_ENDPOINT: optionalString,",
      "});",
    ].join("\n");

    expect(schemaKeysOf(source)).toEqual(["APP_ENV", "STORAGE_ENDPOINT"]);
  });

  it("throws when env.ts no longer declares the block", () => {
    expect(() => schemaKeysOf("const OTHER = z.object({});\n")).toThrow(
      /no longer declares `const rawSchema = z\.object\(\{`/
    );
  });

  it("throws when the block has no closing line", () => {
    expect(() => schemaKeysOf("const rawSchema = z.object({\n  APP_ENV: z.string(),\n")).toThrow(
      /no closing `\}\);` line/
    );
  });

  it("throws when the block declares no key", () => {
    expect(() => schemaKeysOf("const rawSchema = z.object({\n});\n")).toThrow(
      /declares no `KEY:` entries/
    );
  });
});

/**
 * `declaredTemplateNamesOf` matches declaration lines only (`^\s*#?\s*KEY=`),
 * so a retired name named in a comment or a prose sentence is invisible to
 * every case above — exactly the shape `.env.example` carried at `fff721ae`
 * ("…so it also needs the `UPSTASH_REDIS_REST_*` pair below."). An operator
 * reads the whole template, so the whole template is the surface.
 *
 * The scan is word-bounded on purpose: a bare `R2_` prefix match would flag the
 * four `R2_BUCKET_*` names D3 deliberately keeps, and `\b` refuses a partial
 * match such as `R2_ENDPOINT_HOST`.
 */
describe(".env.example — no retired name survives anywhere in the file", () => {
  it("mentions no retired key name, in a declaration, a comment or a prose line", () => {
    const occurrences = RETIRED_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(TEMPLATE));

    expect(occurrences).toEqual([]);
  });

  /**
   * The pre-rename template named the D4 pair as a wildcard — "so it also needs
   * the UPSTASH_REDIS_REST_* pair below." — which the exact-name scan above
   * cannot see, because `\bUPSTASH_REDIS_REST_URL\b` does not match
   * `UPSTASH_REDIS_REST_*`. The shared prefix is therefore a retired spelling
   * in its own right. No surviving key contains it:
   * `RATE_LIMIT_UPSTASH_REST_URL` carries `UPSTASH_REST_URL`, not
   * `UPSTASH_REDIS_REST_`, so the substring scan has no false positive.
   */
  it("mentions no retired UPSTASH_REDIS_REST_ prefix, not even as a wildcard", () => {
    const mentioning = TEMPLATE.split("\n").filter((line) => line.includes("UPSTASH_REDIS_REST_"));

    expect(mentioning).toEqual([]);
  });
});

/** The eight retired names as a lookup set, for the whole-file text sweeps. */
const RETIRED_NAME_SET: ReadonlySet<string> = new Set(RETIRED_NAMES);

/** The rate limiter's two owned names as a lookup set. */
const RATE_LIMIT_NAME_SET: ReadonlySet<string> = new Set(RATE_LIMIT_NAMES);

/** The factory whose fail-closed guard names the rate limiter's env keys. */
const FACTORY_SOURCE = readRepositoryFile("../rate-limit/factory.ts");

/**
 * Extract the key names of every `ConfigError(...)` call in a source file.
 *
 * `getRateLimitConfig()` refuses before the factory's own guard can run, so that
 * guard's key array is unreachable from any behaviour test and only a source
 * slice can see it. A source pin can only see names the call spells as string
 * literals, so an argument that is not an inline array of string literals
 * throws instead of being skipped — skipping would hide a retired name behind a
 * variable. An inline list that names nothing throws for the same reason:
 * `ConfigError([])` would satisfy every assertion derived from it without
 * evidence. A file that no longer calls `ConfigError(...)` at all yields `[]`,
 * because the fail-closed guard may legitimately be deleted and this pin is
 * about the absence of retired names, not the presence of a guard.
 *
 * @param source - Contents of a TypeScript source file.
 * @returns One key-name array per `ConfigError(...)` call, in file order.
 */
function configErrorKeyListsOf(source: string): string[][] {
  return [...source.matchAll(/\bConfigError\(([^)]*)\)/g)].map(([, args = ""]) => {
    const inline = /^\s*\[([^\]]*)\]\s*$/.exec(args);
    if (inline === null) {
      throw new Error(`\`ConfigError(${args.trim()})\` carries no inline key-name array`);
    }

    const body = inline[1] ?? "";
    const stray = body.replace(/"[^"]*"/g, "").replace(/[\s,]/g, "");
    if (stray !== "") {
      throw new Error(`\`ConfigError([${body}])\` names a key that is not a string literal`);
    }

    const keys = [...body.matchAll(/"([A-Z][A-Z0-9_]*)"/g)].map(([, key = ""]) => key);
    if (keys.length === 0) {
      throw new Error("`ConfigError([])` names no env key");
    }

    return keys;
  });
}

/**
 * The factory's own fail-closed guard throws `ConfigError([...])` with the env
 * key names spelled inside the array. `getRateLimitConfig()` refuses first, so
 * that array is unreachable by any behaviour test — a renamed or stale array
 * there is invisible to every case above, which is what this slice exists for.
 */
describe("the rate-limit factory's ConfigError names no retired key", () => {
  it("reads the factory that composes the rate limiter", () => {
    expect(FACTORY_SOURCE).toContain("getRateLimitConfig");
  });

  it("names no retired env key in any ConfigError key list", () => {
    const retired = configErrorKeyListsOf(FACTORY_SOURCE)
      .flat()
      .filter((name) => RETIRED_NAME_SET.has(name));

    expect(retired).toEqual([]);
  });

  it("names no key another capability owns in any ConfigError key list", () => {
    const foreign = configErrorKeyListsOf(FACTORY_SOURCE)
      .flat()
      .filter((name) => !RATE_LIMIT_NAME_SET.has(name));

    expect(foreign).toEqual([]);
  });
});

describe("the ConfigError key-name parser", () => {
  it("reads every key of an inline list", () => {
    expect(configErrorKeyListsOf('throw new ConfigError(["A_KEY", "B_KEY"]);\n')).toEqual([
      ["A_KEY", "B_KEY"],
    ]);
  });

  it("returns no list when the file declares no ConfigError call", () => {
    expect(configErrorKeyListsOf("export const value = 1;\n")).toEqual([]);
  });

  it("throws when a ConfigError call carries no inline array", () => {
    expect(() => configErrorKeyListsOf("throw new ConfigError(keys);\n")).toThrow(
      /carries no inline key-name array/
    );
  });

  it("throws when a ConfigError call names a key that is not a string literal", () => {
    expect(() => configErrorKeyListsOf('throw new ConfigError(["A_KEY", key]);\n')).toThrow(
      /names a key that is not a string literal/
    );
  });

  it("throws when the inline list names no env key", () => {
    expect(() => configErrorKeyListsOf("throw new ConfigError([]);\n")).toThrow(
      /`ConfigError\(\[\]\)` names no env key/
    );
  });
});
