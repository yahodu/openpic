import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Parser for `PROVIDER_SPECS` in `apps/web/src/server/config/env.ts`.
 *
 * `PROVIDER_SPECS` is the one place that says which value each capability
 * selector admits, so a pin that hard-codes those values drifts the moment a
 * value is added or renamed. The pins in
 * `apps/web/src/server/config/provider-selector-correspondence.test.ts` and the
 * production fixture in `apps/web/src/test/factories/env.ts` therefore read the
 * declaration out of the source, exactly as `env-example.test.ts` reads
 * `rawSchema` out of the same file.
 *
 * The loud-failure contract is deliberate: a block that cannot be found, an
 * entry whose shape the parser does not recognise, and an entry that admits no
 * value each throw, so a reformatted declaration fails the run instead of
 * quietly shrinking the pinned value set to nothing.
 *
 * Records: ADR-0998 (`docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md`)
 * D2 — a selector value must name the adapter a composition root builds.
 */

/** One selector and the values it admits, as declared in `PROVIDER_SPECS`. */
export interface ProviderSpec {
  /** The environment variable that selects the backend, e.g. `QUEUE_PROVIDER`. */
  readonly key: string;
  /** The admitted values, in declaration order; `memory` is always the default. */
  readonly values: readonly string[];
}

/** The declaration this parser reads, as it is written in `env.ts`. */
const DECLARATION = "const PROVIDER_SPECS";

/** One `{ key: "…", values: ["…"] }` entry of the declaration. */
const ENTRY = /key:\s*"([A-Z][A-Z0-9_]*)",\s*values:\s*\[([^\]]*)\]/g;

/** One string literal inside an entry's `values` array. */
const VALUE = /"([a-z0-9-]+)"/g;

/**
 * Read `PROVIDER_SPECS` out of the source of `env.ts`.
 *
 * @param envSource - Contents of `apps/web/src/server/config/env.ts`.
 * @returns One entry per selector, in declaration order.
 * @throws If the declaration or its array literal is missing, if any entry does
 *   not match the `{ key, values }` shape, or if an entry admits no value — an
 *   empty list would make every derived case vacuous.
 */
export function providerSpecsOf(envSource: string): ProviderSpec[] {
  const declared = envSource.indexOf(DECLARATION);
  if (declared === -1) {
    throw new Error(`env.ts no longer declares \`${DECLARATION}\``);
  }

  const arrayStart = envSource.indexOf("= [", declared);
  const arrayEnd = arrayStart === -1 ? -1 : envSource.indexOf("\n];", arrayStart + 2);
  if (arrayStart === -1 || arrayEnd === -1) {
    throw new Error("env.ts's PROVIDER_SPECS declaration has no `= [` … `\\n];` array literal");
  }

  const block = envSource.slice(arrayStart + 2, arrayEnd);
  const entries = [...block.matchAll(ENTRY)].map(([, key = "", values = ""]) => ({
    key,
    values: [...values.matchAll(VALUE)].map(([, value = ""]) => value),
  }));

  const declaredEntries = block.split('key: "').length - 1;
  if (declaredEntries !== entries.length) {
    throw new Error(
      `env.ts's PROVIDER_SPECS block declares ${String(declaredEntries)} \`key: "…"\` entries but only ${String(entries.length)} parse as \`{ key, values }\``
    );
  }
  if (entries.length === 0) {
    throw new Error("env.ts's PROVIDER_SPECS block declares no selector");
  }

  for (const entry of entries) {
    if (entry.values.length === 0) {
      throw new Error(`env.ts's PROVIDER_SPECS entry \`${entry.key}\` admits no value`);
    }
  }

  return entries;
}

/**
 * Read `PROVIDER_SPECS` out of the real `apps/web/src/server/config/env.ts`.
 *
 * The path is resolved relative to this helper, so the pins and the production
 * fixture assert against the real tree rather than a copy of it.
 *
 * @returns One entry per selector, in declaration order.
 * @throws If the file cannot be read or the declaration does not parse.
 */
export function providerSpecs(): ProviderSpec[] {
  return providerSpecsOf(
    readFileSync(fileURLToPath(new URL("../../server/config/env.ts", import.meta.url)), "utf8")
  );
}
