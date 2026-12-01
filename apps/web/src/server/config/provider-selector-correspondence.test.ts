import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEnv, makeProductionEnv, toProcessEnv, type EnvInput } from "@/test/factories/env";
import { providerSpecs, providerSpecsOf, type ProviderSpec } from "@/test/helpers/provider-specs";

/**
 * Contract under test — the selector vocabulary of `src/server/config/env.ts`
 * (`PROVIDER_SPECS`) against the five composition roots that build the adapters.
 *
 * `docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md` D2 records the
 * rule this spec pins: **the value of a provider selector must name the adapter
 * the composition root actually builds.** Three admitted values broke the rule on
 * the merged tree and shipped, because nothing measured the correspondence:
 *
 *   `MESSAGE_TRANSPORT=ses`   -> the Novu transport
 *   `QUEUE_PROVIDER=mongo`    -> the Upstash REST queue
 *   `PAYMENT_PROVIDER=stripe` -> no adapter at all (the root throws at first use)
 *
 * The value list is **derived from `PROVIDER_SPECS`** (read out of `env.ts` by
 * `provider-specs.ts`), never written here, so a value added to the declaration
 * is pinned without editing this spec — it runs and fails until the composition
 * root builds the adapter it names. That is also why this spec names no value:
 * the GREEN card renames `ses`→`novu` and `mongo`→`upstash` and drops `stripe`,
 * and this spec needs no edit for that to land.
 *
 * The adapter seam is observed at the composition root, which is the only place
 * a vendor is chosen (ADR-0001, `docs/CONVENTIONS.md` §6). The adapters
 * themselves are replaced by a brand object carrying the selector value that
 * adapter implements, so the assertion is "which adapter was built", not "which
 * private call was made":
 *
 *   - `memory`  — the in-process double, for every capability;
 *   - `redis`   — the Redis-protocol rate limiter (Upstash REST), the value
 *                 ADR-0998 keeps because it names the protocol it speaks;
 *   - `s3`      — the S3-protocol object store (`@aws-sdk/client-s3`), likewise
 *                 kept by ADR-0998 D3;
 *   - `upstash` — the Upstash REST work queue;
 *   - `novu`    — the Novu message transport;
 *   - `cashfree`— the Cashfree payment provider.
 *
 * Records: ADR-0998.
 */

vi.mock("@/server/rate-limit/adapters/memory", () => ({
  memoryRateLimiter: () => ({ selectorValue: "memory" }),
}));
vi.mock("@/server/rate-limit/adapters/upstash", () => ({
  upstashRateLimiter: () => ({ selectorValue: "redis" }),
}));
vi.mock("@/server/adapters/memory-object-storage", () => ({
  memoryObjectStorage: () => ({ selectorValue: "memory" }),
}));
vi.mock("@/server/adapters/r2/r2-object-storage", () => ({
  createR2ObjectStorage: () => ({ selectorValue: "s3" }),
}));
vi.mock("@/server/adapters/memory-queue", () => ({
  memoryWorkQueue: () => ({ selectorValue: "memory" }),
}));
vi.mock("@/server/adapters/upstash-queue", () => ({
  createUpstashQueue: () => ({ selectorValue: "upstash" }),
}));
vi.mock("@/server/adapters/memory-payment-provider", () => ({
  memoryPaymentProvider: () => ({ selectorValue: "memory" }),
}));
vi.mock("@/server/adapters/cashfree/cashfree-provider", () => ({
  createCashfreeProvider: () => ({ selectorValue: "cashfree" }),
}));
vi.mock("@/server/adapters/memory-message-transport", () => ({
  memoryMessageTransport: () => ({ selectorValue: "memory" }),
}));
vi.mock("@/server/adapters/novu/novu-transport", () => ({
  novuTransport: () => ({ selectorValue: "novu" }),
}));

/** One capability selector and one value it admits. */
interface SelectorValue {
  readonly selector: string;
  readonly value: string;
}

/** A selector whose non-memory selection demands a named credential set. */
interface CredentialCase extends SelectorValue {
  readonly names: readonly string[];
}

/**
 * The five capabilities and the variables each one demands once a non-memory
 * value is selected — the list `docs/Configuration.md`'s "Provider selection"
 * row names for that selector.
 *
 * This is the only hand-maintained table in the spec: credentials belong to the
 * *capability*, not to the value name, so it survives a rename untouched. A
 * sixth capability is a sixth root (`ROOTS` below) and fails loudly until it is
 * added here too, because every admitted non-memory value must be covered by
 * one of the two describes below.
 */
const CREDENTIALS: Readonly<Record<string, readonly string[]>> = {
  RATE_LIMIT_PROVIDER: ["RATE_LIMIT_UPSTASH_REST_URL", "RATE_LIMIT_UPSTASH_REST_TOKEN"],
  STORAGE_PROVIDER: [
    "STORAGE_ENDPOINT",
    "STORAGE_REGION",
    "STORAGE_ACCESS_KEY_ID",
    "STORAGE_SECRET_ACCESS_KEY",
    "R2_BUCKET_ORIGINALS",
    "R2_BUCKET_THUMBNAILS",
    "R2_BUCKET_EXPORTS",
    "R2_BUCKET_BRANDING",
  ],
  QUEUE_PROVIDER: ["QUEUE_UPSTASH_REST_URL", "QUEUE_UPSTASH_REST_TOKEN"],
  PAYMENT_PROVIDER: [
    "CASHFREE_CLIENT_ID",
    "CASHFREE_CLIENT_SECRET",
    "CASHFREE_API_VERSION",
    "CASHFREE_WEBHOOK_SECRET",
  ],
  MESSAGE_TRANSPORT: ["NOVU_API_KEY"],
};

/**
 * The payment values that build a payment adapter.
 *
 * `PAYMENT_PROVIDER` is the one selector whose credentials belong to a **value**
 * rather than to the capability: `cashfree` is the adapter that exists, and the
 * four `CASHFREE_*` names are demanded when and only when it is selected. Any
 * other admitted non-memory value names no adapter, and the boot validator must
 * refuse it instead of accepting a deployment that cannot take a payment — see
 * the "names no adapter" describe below and `src/instrumentation.test.ts`.
 */
const PAYMENT_ADAPTER_VALUES: readonly string[] = ["cashfree"];

/** The selector that admits more than one non-memory value today. */
const PAYMENT_SELECTOR = "PAYMENT_PROVIDER";

/** The composition root of each capability, imported fresh for every case. */
const ROOTS: Readonly<Record<string, () => Promise<unknown>>> = {
  RATE_LIMIT_PROVIDER: async () =>
    (await import("@/server/rate-limit/factory")).createRateLimiter(),
  STORAGE_PROVIDER: async () =>
    (await import("@/server/storage/get-object-storage")).getObjectStorage(),
  QUEUE_PROVIDER: async () => (await import("@/server/queue/get-work-queue")).getWorkQueue(),
  PAYMENT_PROVIDER: async () =>
    (await import("@/server/payments/get-payment-provider")).getPaymentProvider(),
  MESSAGE_TRANSPORT: async () =>
    (await import("@/server/adapters/message-transport-provider")).getMessageTransport(),
};

/** Every selector and value `PROVIDER_SPECS` admits, as one flat table. */
const SELECTOR_VALUES: readonly SelectorValue[] = providerSpecs().flatMap((spec) =>
  spec.values.map((value) => ({ selector: spec.key, value }))
);

/**
 * One case per credential-bearing selection: every non-memory value of a
 * single-arm selector, plus the payment adapter's own value.
 *
 * `QUEUE_PROVIDER=mongo` and `MESSAGE_TRANSPORT=ses` are the values admitted on
 * this tree; the rename to `upstash`/`novu` changes the case *names* only,
 * because the demanded variables belong to the capability.
 */
const CREDENTIAL_CASES: readonly CredentialCase[] = [
  ...SELECTOR_VALUES.filter(
    ({ selector, value }) => value !== "memory" && selector !== PAYMENT_SELECTOR
  ).map((selectorValue) => ({
    ...selectorValue,
    names: CREDENTIALS[selectorValue.selector] ?? [],
  })),
  ...PAYMENT_ADAPTER_VALUES.map((value) => ({
    selector: PAYMENT_SELECTOR,
    value,
    names: CREDENTIALS[PAYMENT_SELECTOR] ?? [],
  })),
];

/** One case per (selection, credential) pair: a single blank name must refuse. */
const SINGLE_BLANK_CASES: readonly (CredentialCase & { readonly blank: string })[] =
  CREDENTIAL_CASES.flatMap((credentialCase) =>
    credentialCase.names.map((blank) => ({ ...credentialCase, blank }))
  );

/** Every credential of a selection, as a value a stub can carry. */
function credentialsFor(selector: string): Record<string, string> {
  return Object.fromEntries(
    (CREDENTIALS[selector] ?? []).map((name) => [name, `test-${name.toLowerCase()}`])
  );
}

/**
 * Materialise one selection's environment.
 *
 * @param selector - The selector key (`STORAGE_PROVIDER`, …).
 * @param value - The admitted value under test.
 * @param credentials - The credential names to provide; a name mapped to `""`
 *   is present but blank, which every accessor must treat as absent. Defaults to
 *   every name of the capability, so the selection reaches its adapter.
 * @returns The environment the next `build()` call reads.
 */
function envFor(
  selector: string,
  value: string,
  credentials: Record<string, string> = credentialsFor(selector)
): EnvInput {
  return makeEnv({ ...credentials, [selector]: value });
}

/**
 * Build the adapter one selection names, in a fresh module graph.
 *
 * `vi.resetModules()` gives every case its own copy of the config module (whose
 * "parse once" cache would otherwise leak the first case's environment into the
 * rest) and of the memoised composition roots.
 *
 * @param selector - The selector key.
 * @param value - The admitted value under test.
 * @param credentials - The credential names to provide (see {@link envFor}).
 * @returns Whatever the composition root returned.
 * @throws If the selector has no root here, or if the root refused to build.
 */
async function build(
  selector: string,
  value: string,
  credentials?: Record<string, string>
): Promise<unknown> {
  const root = ROOTS[selector];
  if (root === undefined) {
    throw new Error(
      `\`${selector}\` is admitted by PROVIDER_SPECS but this spec has no composition root for it — add one to ROOTS and its credential row to CREDENTIALS (ADR-0998 D2)`
    );
  }

  vi.resetModules();
  process.env = toProcessEnv(envFor(selector, value, credentials));

  return root();
}

/** The refusal a composition root raised, with its offending names sorted. */
interface Refusal {
  readonly name: string;
  readonly keys: readonly string[];
}

/**
 * Run a build that must refuse, and describe the refusal.
 *
 * @param selector - The selector key.
 * @param value - The admitted value under test.
 * @param credentials - The credential names to provide (see {@link envFor}).
 * @returns The error's `name` and its sorted key list.
 * @throws If the composition root built an adapter instead of refusing.
 */
async function refusal(
  selector: string,
  value: string,
  credentials?: Record<string, string>
): Promise<Refusal> {
  try {
    await build(selector, value, credentials);
  } catch (error) {
    const thrown = error as { name?: string; keys?: readonly string[] };
    return { name: thrown.name ?? "", keys: [...(thrown.keys ?? [])].sort() };
  }

  throw new Error(
    `expected ${selector}=${value} to refuse when its prerequisites are missing, but the composition root built an adapter`
  );
}

/**
 * Run the production boot validator against one payment selection.
 *
 * The guard is `getConfig()` under `APP_ENV=production` on an otherwise valid
 * production environment — the only validation the production boot performs
 * (`src/instrumentation.ts`); the boot's own propagation of the refusal is
 * pinned in `src/instrumentation.test.ts`.
 *
 * @param value - The `PAYMENT_PROVIDER` value to try.
 * @returns Whether the validator refused, and the names it reported.
 * @throws If the environment under test is invalid for an unrelated reason.
 */
async function bootRefusalOf(
  value: string
): Promise<{ refused: boolean; keys: readonly string[] }> {
  vi.resetModules();
  process.env = toProcessEnv(makeProductionEnv({ [PAYMENT_SELECTOR]: value }));
  const config = await import("@/server/config/env");
  try {
    config.getConfig();
    return { refused: false, keys: [] };
  } catch (error) {
    const thrown = error as { name?: string; keys?: readonly string[] };
    return { refused: true, keys: thrown.keys ?? [] };
  }
}

const ORIGINAL_ENV = process.env;

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  vi.resetModules();
});

describe("PROVIDER_SPECS — the declaration this spec derives from", () => {
  it("declares the five capability selectors", () => {
    expect(
      providerSpecs()
        .map((spec: ProviderSpec) => spec.key)
        .sort()
    ).toEqual(Object.keys(ROOTS).sort());
  });

  it("gives every selector a memory default and at least one real backend", () => {
    const unsound = providerSpecs()
      .filter((spec) => spec.values[0] !== "memory" || spec.values.length < 2)
      .map((spec) => spec.key);

    expect(unsound).toEqual([]);
  });
});

describe("a selector value builds the adapter it names", () => {
  it.each(SELECTOR_VALUES)(
    "$selector=$value builds the $value adapter",
    async ({ selector, value }) => {
      const built = (await build(selector, value)) as {
        readonly selectorValue?: string | undefined;
      };

      expect(
        built.selectorValue,
        `${selector}=${value} must build the ${value} adapter, but the process built ${String(
          built.selectorValue
        )}. A selector value that names another adapter (or none) makes the deployment read as one thing and behave as another (ADR-0998 D2). A value whose adapter this spec does not know about needs its module mocked above.`
      ).toBe(value);
    }
  );
});

describe("a non-memory selection refuses without its credentials", () => {
  it.each(CREDENTIAL_CASES)(
    "$selector=$value refuses when every prerequisite is absent, naming exactly them",
    async ({ selector, value, names }) => {
      const raised = await refusal(selector, value, {});

      expect(raised.name, `${selector}=${value} must refuse with a ConfigError`).toBe(
        "ConfigError"
      );
      expect(
        raised.keys,
        `${selector}=${value} must name exactly the variables docs/Configuration.md lists for that selector`
      ).toEqual([...names].sort());
    }
  );

  it.each(SINGLE_BLANK_CASES)(
    "$selector=$value treats a blank $blank as missing",
    async ({ selector, value, blank }) => {
      const raised = await refusal(selector, value, { ...credentialsFor(selector), [blank]: "" });

      expect(raised.name, `${selector}=${value} must refuse with a ConfigError`).toBe(
        "ConfigError"
      );
      expect(
        raised.keys,
        `${selector}=${value} must name the blank ${blank} alone, never the whole set`
      ).toEqual([blank]);
    }
  );
});

describe("a value that names no adapter is refused at boot", () => {
  const unadapted = providerSpecs()
    .find((spec) => spec.key === PAYMENT_SELECTOR)
    ?.values.filter((value) => value !== "memory" && !PAYMENT_ADAPTER_VALUES.includes(value));

  it("refuses every admitted PAYMENT_PROVIDER value that builds no adapter, naming the selector", async () => {
    // Collect one line per value the boot validator did not refuse correctly,
    // then assert the report is empty: the failure names every offending value
    // and the reason, in one run.
    const unexplained: string[] = [];
    for (const value of unadapted ?? []) {
      const raised = await bootRefusalOf(value);
      if (!raised.refused) {
        unexplained.push(`${value}: accepted at boot (the process would start)`);
      } else if (!raised.keys.includes(PAYMENT_SELECTOR)) {
        unexplained.push(`${value}: refused naming ${raised.keys.join(", ")}`);
      }
    }

    expect(
      unexplained,
      `PAYMENT_PROVIDER values that no composition root builds an adapter for must be refused by the boot validator, naming PAYMENT_PROVIDER: an unimplemented backend that passes the validator boots and only the first payment call fails (ADR-0998 D2, D7).`
    ).toEqual([]);
  });
});

describe("the PROVIDER_SPECS parser", () => {
  const declaration = (body: string): string =>
    `const PROVIDER_SPECS: readonly ProviderSpec[] = [\n${body}\n];\n`;

  it("reads one entry per selector, in declaration order", () => {
    const source = declaration('  { key: "A_PROVIDER", values: ["memory", "real"] },');

    expect(providerSpecsOf(source)).toEqual([{ key: "A_PROVIDER", values: ["memory", "real"] }]);
  });

  it("throws when env.ts no longer declares PROVIDER_SPECS", () => {
    expect(() => providerSpecsOf("const SOMETHING_ELSE = [];\n")).toThrow(/no longer declares/);
  });

  it("throws when an entry admits no value", () => {
    expect(() => providerSpecsOf(declaration('  { key: "A_PROVIDER", values: [] },'))).toThrow(
      /A_PROVIDER` admits no value/
    );
  });

  it("throws when an entry does not parse as a key/values pair", () => {
    expect(() =>
      providerSpecsOf(
        declaration('  { key: "A_PROVIDER", values: ["memory"] },\n  { key: "B_PROVIDER" },')
      )
    ).toThrow(/declares 2 `key: "…"` entries but only 1 parse/);
  });

  it("throws when the declaration carries no array literal", () => {
    expect(() => providerSpecsOf("const PROVIDER_SPECS = undefined;\n")).toThrow(
      /no `= \[` … `\\n\];` array literal/
    );
  });
});
