import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as logging from "@/server/logging";

/**
 * Contract — ADR-0999 **K1**: the logging façade exports no vendor transport.
 *
 * `@/server/logging` is the only logging import an outside caller has (the
 * ESLint `no-restricted-imports` boundary forbids `server/logging/**`
 * everywhere else), so a vendor factory or its options type on this barrel is a
 * second, unselected way to build a transport. It bypasses `LOG_TRANSPORTS`,
 * which is the one seam a log-shipping swap is priced at (ADR-0998 **D6**).
 *
 * Seven directions are pinned:
 *   1. the runtime namespace does not carry `betterStackTransport`;
 *   2. no *export statement* in `index.ts` names `betterStackTransport` or
 *      `BetterStackTransportOptions`;
 *   3. the neutral logger port and the in-process transports are still
 *      exported — the GREEN deletes two names, not the barrel;
 *   4. no export statement is a star re-export: `export * from "./types"` (and
 *      the `export type *` spelling) puts `BetterStackTransportOptions` back on
 *      the barrel without naming it, so directions 1 and 2 are both blind to
 *      it. The report keeps the fail-closed arm — an export form the contract
 *      does not recognise — in its own bucket, so a failure names the shape
 *      that widened the barrel instead of sending the reader after a star
 *      export that does not exist;
 *   5. no import statement names `BetterStackTransportOptions`, not even under
 *      an alias: `import type { … as VendorOptions } …` plus
 *      `export type { VendorOptions }` re-exports the vendor options type while
 *      the export list (2) reads only an invented name and the runtime
 *      namespace (1) is blind to types;
 *   6. no module the barrel re-exports one hop away (`export … from "./…"`)
 *      mentions the vendor factory: directions 1, 2, 4 and 5 are text-scoped to
 *      `index.ts`, so `export { buildVendorTransport } from "./probe-bridge"`
 *      over a sibling that re-exports the factory passes every one of them;
 *   7. no such one-hop module re-exports the vendor *module* by path:
 *      `export * as vendor from "./transports/better-stack"` carries no factory
 *      literal, so direction 6 reads it as clean while `vendor.betterStackTransport`
 *      is back on the barrel. The rule is the resolved path — a nested specifier
 *      that resolves to the vendor transport module is an offence on its own — and
 *      it is reported as the offending module specifier, never as file text. All
 *      three spellings a one-hop module can reach a sibling by are pinned, at the
 *      barrel level and inside the module: relative (`./transports/better-stack`),
 *      alias (`@/server/logging/transports/better-stack`, resolved through a
 *      one-entry table that mirrors `apps/web/tsconfig.json` `paths`,
 *      `{ "@/*": ["./src/*"] }`, with the `src` root derived positionally from this
 *      spec's own location, so the tsconfig is never read: this spec still reads
 *      exactly one file, the barrel it scans) and extensioned (`…/better-stack.js`,
 *      whose `.js`/`.ts`/`.tsx` suffix is stripped before the candidate shapes are
 *      appended, because `moduleResolution: "Bundler"` maps `./x.js` to `x.ts`).
 *      One reading stays out of scope: a bare package specifier (`pino`,
 *      `@scope/pkg`). It cannot name a file inside the logging directory without an
 *      alias, and resolving a package entry would need `node_modules`.
 *
 * Directions 6 and 7 stop at one hop and at the factory name / module path. They
 * stay blind to the type-only *name* bridge at the barrel (`export type {
 * VendorOptions } from "./probe-bridge"`, the bridge re-aliasing the vendor
 * options type) on purpose: a type cannot build a transport. Direction 7 is
 * path-based and does not special-case `export type`, so a one-hop module that
 * re-exports the vendor module by path under a type-only clause is reported
 * (fail closed; `types.ts` is the declared home of that options type). The
 * factory name is also the determinate rule for a module's *contents*, because
 * `types.ts` itself declares `BetterStackTransportOptions`.
 *
 * Directions 2, 4, 5, 6 and 7 read text, not types: TypeScript cannot assert the
 * absence of an export (`@ts-expect-error` passes in both states of the world,
 * and the repository uses none under `apps/web/src/test/**`). The scans are
 * scoped to statements on purpose — `index.ts` imports the vendor factory and
 * calls it inside `resolveTransport`, so a whole-file text match would be
 * wrong.
 */

/** The vendor names the façade must never hand to a caller (ADR-0999 K1). */
const VENDOR_NAMES = ["betterStackTransport", "BetterStackTransportOptions"] as const;

/** The one name a re-exported module must not mention — it builds a transport. */
const VENDOR_FACTORY = "betterStackTransport";

/** Directory of this spec — the façade's own directory, one hop's origin. */
const FACADE_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The vendor transport module, by path — the one module a hop must not name. */
const VENDOR_MODULE_PATH = join(FACADE_DIR, "transports", "better-stack.ts");

/** Read a UTF-8 file. This spec's single `readFileSync` call site. */
function readUtf8(path: string): string {
  return readFileSync(path, "utf8");
}

/** The façade source this spec scans, resolved from the spec's own location. */
const FACADE_SOURCE = readUtf8(fileURLToPath(new URL("./index.ts", import.meta.url)));

/**
 * The export forms the barrel may widen through. A star re-export is
 * deliberately absent from the list and is matched separately below, because a
 * bare `\b`-anchored `export type` arm would otherwise accept `export type *`.
 */
const NAMED_EXPORT_STATEMENT = [
  /^export (?:type )?\{/,
  /^export (?:const|function|class|interface|enum|namespace|default)\b/,
  /^export type (?!\*)\S/,
] as const;

/** A star re-export — `export * from "…"` or `export type * from "…"`. */
const STAR_EXPORT_STATEMENT = /^export (?:type )?\*/;

/**
 * A module specifier named by an `export … from "…"` statement: relative
 * (`./`, `../`) or alias (`@/`). A bare package specifier (`pino`,
 * `@scope/pkg`) is deliberately not a specifier this scan reads — see
 * `exportBasePathOf`.
 */
const RE_EXPORT_SPECIFIER = /^export\b[\s\S]*?\bfrom\s+["']((?:\.{1,2}\/|@\/)[^"']*)["']/;

/** Drop comments so a docblock mention of a name is not read as an export. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/**
 * Return the text of every top-level export statement in `source`.
 *
 * A re-export list (`export type { … } from "…"`, `export { … } from "…"`) may
 * wrap over several lines, so the statement runs to its closing brace. A
 * declaration (`export function …`) contributes only its header line, never its
 * body: the body of `createLogger` is not an export statement.
 */
function exportStatementsOf(source: string): string[] {
  const lines = withoutComments(source).split("\n");
  const statements: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines.at(index) ?? "";

    if (!/^export\b/.test(line)) {
      continue;
    }

    if (!/^export (?:type )?\{/.test(line)) {
      statements.push(line);
      continue;
    }

    let statement = line;
    while (!statement.includes("}") && index + 1 < lines.length) {
      index += 1;
      statement += `\n${lines.at(index) ?? ""}`;
    }
    statements.push(statement);
  }

  return statements;
}

/**
 * The two ways an `export` statement can widen the barrel past a named export.
 *
 * They are reported apart on purpose: a star re-export and a declaration form
 * this contract does not recognise are different shapes, and a single list
 * would send a reader hunting a star export that does not exist.
 */
interface WideningReport {
  /** `export * from "…"` / `export type * from "…"` — the star shapes. */
  starReExports: string[];
  /** Export forms the contract does not recognise. Fail closed on them. */
  unrecognisedForms: string[];
}

/**
 * Classify the export statements of `source` that widen the barrel through
 * anything but a named export: a star re-export, or an export form this
 * contract does not recognise.
 */
function wideningReportOf(source: string): WideningReport {
  const report: WideningReport = { starReExports: [], unrecognisedForms: [] };

  for (const statement of exportStatementsOf(source)) {
    if (STAR_EXPORT_STATEMENT.test(statement)) {
      report.starReExports.push(statement);
    } else if (!NAMED_EXPORT_STATEMENT.some((form) => form.test(statement))) {
      report.unrecognisedForms.push(statement);
    }
  }

  return report;
}

/** A module the barrel re-exports, with the source that module carries. */
interface OneHopSource {
  specifier: string;
  text: string;
}

/** The relative module specifiers of every `export … from "…"` statement. */
function reExportSpecifiersOf(source: string): string[] {
  const specifiers: string[] = [];

  for (const statement of exportStatementsOf(source)) {
    const specifier = RE_EXPORT_SPECIFIER.exec(statement)?.[1];

    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }

  return specifiers;
}

/**
 * The alias table this spec resolves `@/` specifiers through. It mirrors
 * `apps/web/tsconfig.json` `paths` (`{ "@/*": ["./src/*"] }`) — one entry — and
 * is derived positionally from this spec's own location: the façade directory
 * is `<web-app>/src/server/logging`, so two levels up is `<web-app>/src`. The
 * tsconfig is deliberately not read: this spec reads exactly one file, the
 * barrel it scans.
 */
const ALIAS_TABLE = [{ prefix: "@/", target: join(FACADE_DIR, "..", "..") }] as const;

/**
 * The path a specifier is resolved against, or `undefined` when no reading
 * applies. Relative (`./`, `../`) specifiers resolve against `dir`; an alias
 * (`@/…`) resolves against its table entry's target. A bare package specifier
 * (`pino`, `@scope/pkg`) has no reading: it cannot name a file inside the
 * logging directory without an alias, and resolving a package entry would need
 * `node_modules`.
 */
function exportBasePathOf(dir: string, specifier: string): string | undefined {
  const alias = ALIAS_TABLE.find((entry) => specifier.startsWith(entry.prefix));

  if (alias !== undefined) {
    return join(alias.target, specifier.slice(alias.prefix.length));
  }

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return join(dir, specifier);
  }

  return undefined;
}

/**
 * One trailing module extension a bundler-style specifier may carry.
 * `moduleResolution: "Bundler"` maps `./x.js` to `x.ts`, so the suffix is
 * stripped before the candidate shapes are appended; without it
 * `./transports/better-stack.js` would only ever name `better-stack.js.ts`.
 */
const MODULE_EXTENSION = /\.(?:js|ts|tsx)$/;

/**
 * The file paths a specifier can name, one hop from `dir`: `./x` is
 * `<dir>/x.ts`, or `<dir>/x/index.ts`. Order matters — the file shape wins.
 * An alias or bare specifier is resolved by `exportBasePathOf`, so both
 * directions share this one resolver.
 */
function exportTargetPathsOf(dir: string, specifier: string): string[] {
  const base = exportBasePathOf(dir, specifier.replace(MODULE_EXTENSION, ""));

  return base === undefined ? [] : [`${base}.ts`, join(base, "index.ts")];
}

/**
 * Read the module a specifier names, one hop from `dir`: `./x` is `<dir>/x.ts`,
 * or `<dir>/x/index.ts` when that is the file that exists. Returns `undefined`
 * when no candidate exists, so the caller can report it.
 */
function readOneHopModule(dir: string, specifier: string): string | undefined {
  for (const candidate of exportTargetPathsOf(dir, specifier)) {
    try {
      return readUtf8(candidate);
    } catch {
      // Not this shape; try the next candidate.
    }
  }

  return undefined;
}

/**
 * Return every re-exported module of `source` that `readModule` can resolve.
 *
 * `readModule` is injected so the case can run the same predicate over a
 * synthetic bridge: a resolver that silently resolves nothing would otherwise
 * pass the scan.
 */
function oneHopReExportSourcesOf(
  source: string,
  readModule: (specifier: string) => string | undefined
): OneHopSource[] {
  const sources: OneHopSource[] = [];

  for (const specifier of reExportSpecifiersOf(source)) {
    const text = readModule(specifier);

    if (text !== undefined) {
      sources.push({ specifier, text });
    }
  }

  return sources;
}

/**
 * A module the barrel re-exports, resolved to the directory that module lives in.
 */
interface OneHopModuleSource {
  specifier: string;
  dir: string;
  text: string;
}

/**
 * Return every re-exported module of `source`, one hop from `dir`, with the
 * directory that module itself lives in.
 *
 * That directory is what a *nested* specifier is resolved against:
 * `./better-stack` inside `transports/composite.ts` names
 * `transports/better-stack.ts`, not the file beside the façade.
 */
function oneHopModuleSourcesOf(dir: string, source: string): OneHopModuleSource[] {
  const modules: OneHopModuleSource[] = [];

  for (const specifier of reExportSpecifiersOf(source)) {
    for (const candidate of exportTargetPathsOf(dir, specifier)) {
      try {
        modules.push({ specifier, dir: dirname(candidate), text: readUtf8(candidate) });
        break;
      } catch {
        // Not this shape; try the next candidate.
      }
    }
  }

  return modules;
}

/**
 * The nested specifiers of `module` that resolve to the vendor transport module.
 *
 * A resolved path is the offence, not a name: `export * as vendor from
 * "./transports/better-stack"` re-exports the vendor module without ever
 * mentioning the factory, so the module's text cannot be the rule.
 */
function vendorModuleSpecifiersOf(module: OneHopModuleSource): string[] {
  return reExportSpecifiersOf(module.text).filter((specifier) =>
    exportTargetPathsOf(module.dir, specifier).includes(VENDOR_MODULE_PATH)
  );
}

/**
 * Return the specifiers of the one-hop modules that re-export the vendor module.
 *
 * A module is reported by its own specifier, never by its text: the failure
 * names the bridge the barrel gained, not a line inside it.
 */
function vendorModuleBridgesOf(modules: OneHopModuleSource[]): string[] {
  return modules
    .filter((module) => vendorModuleSpecifiersOf(module).length > 0)
    .map((module) => module.specifier);
}

/**
 * Return the text of every top-level import statement in `source`.
 *
 * A braced binding list may wrap over several lines, and the statement ends at
 * its module specifier — the last quoted string — never at its first line, so
 * an aliased binding on a wrapped line stays visible to the scan.
 */
function importStatementsOf(source: string): string[] {
  const lines = withoutComments(source).split("\n");
  const statements: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines.at(index) ?? "";

    if (!/^import\b/.test(line)) {
      continue;
    }

    let statement = line;
    while (!/["']\s*;?$/.test(statement) && index + 1 < lines.length) {
      index += 1;
      statement += `\n${lines.at(index) ?? ""}`;
    }
    statements.push(statement);
  }

  return statements;
}

describe("logging façade — no vendor transport (ADR-0999 K1)", () => {
  it("does not expose the Better Stack transport factory on its namespace", () => {
    expect("betterStackTransport" in logging).toBe(false);
  });

  it("has no export statement naming the vendor factory or its options type", () => {
    const statements = exportStatementsOf(FACADE_SOURCE);

    // A scan that finds nothing proves nothing: the export list must be read.
    expect(statements.length).toBeGreaterThan(0);

    const offending = statements.filter((statement) =>
      VENDOR_NAMES.some((name) => statement.includes(name))
    );

    expect(offending).toEqual([]);
  });

  it("still exports the neutral logger port and the in-process transports", () => {
    expect(Object.keys(logging)).toEqual(
      expect.arrayContaining([
        "createLogger",
        "createLoggerFromEnv",
        "getLogger",
        "requestLogger",
        "setLogger",
        "compositeTransport",
        "memoryTransport",
        "stdoutJsonTransport",
      ])
    );
  });

  it("cannot widen its barrel through a star re-export or an unrecognised export form", () => {
    const statements = exportStatementsOf(FACADE_SOURCE);

    // A scan that finds nothing proves nothing: the export list must be read.
    expect(statements.length).toBeGreaterThan(0);

    // Controls: both star spellings are widening shapes the report must catch
    // (a `\b`-anchored `export type` arm would miss the second), the
    // fail-closed arm must report an unrecognised declaration form as an
    // unrecognised form rather than as a star, and a named re-export list stays
    // allowed — direction 2 already scans it for names.
    expect(wideningReportOf('export * from "./types";').starReExports).toHaveLength(1);
    expect(wideningReportOf('export type * from "./types";').starReExports).toHaveLength(1);
    expect(
      wideningReportOf("export async function probeWidened(): Promise<void> {}").unrecognisedForms
    ).toHaveLength(1);
    expect(
      wideningReportOf("export async function probeWidened(): Promise<void> {}").starReExports
    ).toEqual([]);
    expect(wideningReportOf('export type { LogEntry } from "./types";')).toEqual({
      starReExports: [],
      unrecognisedForms: [],
    });

    expect(wideningReportOf(FACADE_SOURCE)).toEqual({
      starReExports: [],
      unrecognisedForms: [],
    });
  });

  it("never imports the vendor options type, not even under an alias", () => {
    const statements = importStatementsOf(FACADE_SOURCE);

    // A scan that finds nothing proves nothing: the import list must be read.
    expect(statements.length).toBeGreaterThan(0);

    // Control: the aliased, wrapped shape this direction exists for must stay
    // visible to the reader — a line-splitting scan would see only `import type {`.
    const aliasedImport =
      'import type {\n  BetterStackTransportOptions as VendorOptions,\n} from "./types";';
    expect(importStatementsOf(aliasedImport)).toHaveLength(1);
    expect(
      importStatementsOf(aliasedImport).filter((statement) =>
        statement.includes("BetterStackTransportOptions")
      )
    ).toHaveLength(1);

    const offending = statements.filter((statement) =>
      statement.includes("BetterStackTransportOptions")
    );

    expect(offending).toEqual([]);
  });

  it("cannot reach the vendor factory through a one-hop re-exported module", () => {
    const specifiers = reExportSpecifiersOf(FACADE_SOURCE);

    // A scan that finds nothing proves nothing: the re-export list must be read.
    expect(specifiers.length).toBeGreaterThan(0);

    const resolved = oneHopReExportSourcesOf(FACADE_SOURCE, (specifier) =>
      readOneHopModule(FACADE_DIR, specifier)
    );

    // Every re-exported module must resolve to a file: a partial scan proves
    // less than it claims, so an unresolved specifier fails here, by name.
    expect(resolved.map((entry) => entry.specifier)).toEqual(specifiers);

    // Control: the same predicate over the synthetic one-hop bridge must report
    // exactly one offending source. A resolver that reads nothing, or the wrong
    // file, would pass the real scan below silently.
    const bridge = new Map([
      [
        "./probe-bridge",
        'import { betterStackTransport } from "./transports/better-stack";\n' +
          "export const buildVendorTransport = betterStackTransport;\n",
      ],
      ["./transports/composite", "export const compositeTransport = {};\n"],
    ]);
    const controlled = oneHopReExportSourcesOf(
      'export { buildVendorTransport } from "./probe-bridge";\n' +
        'export { compositeTransport } from "./transports/composite";\n',
      (specifier) => bridge.get(specifier)
    ).filter((entry) => entry.text.includes(VENDOR_FACTORY));

    expect(controlled.map((entry) => entry.specifier)).toEqual(["./probe-bridge"]);

    const offending = resolved.filter((entry) => entry.text.includes(VENDOR_FACTORY));

    expect(offending.map((entry) => entry.specifier)).toEqual([]);
  });

  it("cannot reach the vendor module through a re-export inside a one-hop module", () => {
    // Direction 6 reads each one-hop module for the factory *name*. A module
    // that re-exports the vendor *module* — `export * as vendor from
    // "./transports/better-stack"` — carries no such name, so the rule here is
    // the resolved path: a nested specifier naming the vendor transport module
    // is an offence on its own.
    const specifiers = reExportSpecifiersOf(FACADE_SOURCE);
    const modules = oneHopModuleSourcesOf(FACADE_DIR, FACADE_SOURCE);

    // A scan that finds nothing proves nothing: every re-exported module must
    // resolve to a file whose text was read, and every one of those texts must
    // carry the export statements this scan reads. None of today's four
    // one-hop modules re-exports anything, so the nested scan itself is proven
    // by the synthetic controls below, not by live data.
    expect(specifiers.length).toBeGreaterThan(0);
    expect(modules.map((module) => module.specifier)).toEqual(specifiers);
    expect(modules.map((module) => exportStatementsOf(module.text).length > 0)).toEqual(
      modules.map(() => true)
    );

    // Control: the same predicate over the synthetic pair the hole was measured
    // with must report exactly one offending specifier. A two-level resolver
    // that reads nothing, or resolves nested specifiers against the façade
    // directory, would pass the real scan below silently.
    const bridge = 'export * as vendor from "./transports/better-stack";\n';
    expect(reExportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export { compositeTransport } from "./composite";\n',
        },
      ])
    ).toEqual(["./probe-bridge"]);

    // Control: a nested specifier resolves against the module's own directory,
    // so `./better-stack` inside `transports/composite.ts` names the vendor
    // module too — the near miss above stays clean, this one must not.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export * as vendor from "./better-stack";\n',
        },
      ])
    ).toEqual(["./transports/composite"]);

    // Control: an aliased nested re-export is the same offence. `@/` names the
    // web-app `src` root, not the module's own directory, so the alias is
    // resolved through the mirrored `paths` table.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@/server/logging/transports/better-stack";\n',
        },
      ])
    ).toEqual(["./probe-bridge"]);

    // Control: an extensioned nested specifier names `better-stack.ts` too —
    // `moduleResolution: "Bundler"` maps `./x.js` to `x.ts`, so the trailing
    // module extension is stripped before the candidate shapes are appended.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "./transports/better-stack.js";\n',
        },
      ])
    ).toEqual(["./probe-bridge"]);

    // Control: the alias arm also resolves at the barrel level — the one-hop
    // module reader must reach the real file and report that module's own
    // directory, which is what a nested specifier is resolved against.
    expect(
      oneHopModuleSourcesOf(
        FACADE_DIR,
        'export { compositeTransport } from "@/server/logging/transports/composite";\n'
      ).map((module) => ({ specifier: module.specifier, dir: module.dir }))
    ).toEqual([
      {
        specifier: "@/server/logging/transports/composite",
        dir: join(FACADE_DIR, "transports"),
      },
    ]);

    // The scan must see each shape it excludes, or the near misses pass
    // vacuously: `../types` and the alias are extracted as paths, the bare
    // package specifier is not a path this scan reads at all.
    expect(reExportSpecifiersOf('export * as vendor from "../types";\n')).toEqual(["../types"]);
    expect(reExportSpecifiersOf('export * as vendor from "@/server/logging/types";\n')).toEqual([
      "@/server/logging/types",
    ]);

    // Near misses: an aliased sibling (`types.ts`) is not the vendor module, a
    // bare package specifier has no candidate path by design (it cannot name a
    // file inside the logging directory without an alias, and a package entry
    // would need `node_modules`), and `../types` from `transports/` names the
    // façade directory's `types.ts` one level up.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-alias-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@/server/logging/types";\n',
        },
        {
          specifier: "./probe-bare-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@scope/pkg";\n',
        },
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export * as vendor from "../types";\n',
        },
      ])
    ).toEqual([]);

    expect(vendorModuleBridgesOf(modules)).toEqual([]);
  });
});
