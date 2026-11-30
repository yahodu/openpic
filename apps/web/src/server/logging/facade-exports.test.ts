import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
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
 * Nine directions are pinned:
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
 *      spec's own location, so the tsconfig is never read: the files this spec
 *      reads are the barrel and the one-hop modules it re-exports, never the
 *      tsconfig) and extensioned (`…/better-stack.js`,
 *      whose `.js`/`.ts`/`.tsx` suffix is stripped before the candidate shapes are
 *      appended, because `moduleResolution: "Bundler"` maps `./x.js` to `x.ts`).
 *      One reading stays out of scope: a bare package specifier (`pino`,
 *      `@scope/pkg`). It cannot name a file inside the logging directory without an
 *      alias, and resolving a package entry would need `node_modules`;
 *   8. no module the barrel re-exports one hop away *imports* the vendor module
 *      either: `import * as vendorModule from "./transports/better-stack"`
 *      followed by `export { vendorModule as vendor }` binds the factory to a
 *      local name and hands it back, so no statement names the factory (6) and
 *      no *export* specifier names the vendor path (7) — the barrel carries
 *      `vendor.betterStackTransport` while all of 1–7 stay green. The rule is
 *      the resolved path of an imported module, reported as the bridge's own
 *      specifier, for every import clause: a type-only or side-effect import of
 *      the vendor module is reported too (fail closed, as 7 does for `export
 *      type`).
 *   9. no module the barrel re-exports one hop away *loads* the vendor module
 *      with an `import(…)` expression either: `export const vendor = await
 *      import("./transports/better-stack")` is not an import statement, so
 *      direction 8's static reader cannot see it, and the barrel carries
 *      `vendor.betterStackTransport` while 1–8 stay green. The rule is the same
 *      resolved path, read from the expression's own argument, so the
 *      relative, alias and extensioned arms are shared with direction 8, and a
 *      nested specifier resolves against the module's own directory. The rule
 *      is the first argument: a literal path — a plain string literal or a
 *      no-substitution template literal — followed by the `,` or `)` that ends
 *      the argument, so every such spelling is read, with or without a second
 *      (import-attributes) argument: `import("./x")`, `import(`./x`)` and
 *      `import(`./x`, { with: { type: "json" } })` all name the file
 *      statically. Every first argument that is not a literal path like that
 *      stays unread: a template literal with a substitution is computed at run
 *      time, so the specifier it names is not a literal this text scan can
 *      resolve (`import(`./${name}`)` is silent); a template literal carrying
 *      an escape sequence is silent too, its text being a source spelling
 *      rather than a path; and a computed concatenation
 *      (`import("./x" + suffix)`) is silent because the closing quote is not
 *      followed by the `,` or `)` that ends the first argument;
 *
 * Directions 6, 7, 8 and 9 stop at one hop and at the factory name / module path.
 * They stay blind to the type-only *name* bridge at the barrel (`export type {
 * VendorOptions } from "./probe-bridge"`, the bridge re-aliasing the vendor
 * options type) on purpose: a type cannot build a transport. Direction 7 is
 * path-based and does not special-case `export type`, so a one-hop module that
 * re-exports the vendor module by path under a type-only clause is reported
 * (fail closed; `types.ts` is the declared home of that options type). The
 * factory name is also the determinate rule for a module's *contents*, because
 * `types.ts` itself declares `BetterStackTransportOptions`.
 *
 * Direction 9 reads text, so a plain string literal that only *mentions* the
 * call is an offence too: a module carrying `const note = 'see
 * import("./transports/better-stack") for details'` is reported, although it
 * loads nothing. That false positive is measured and kept (fail closed): telling
 * a mention from a call needs a parser, and a false report reds the spec for a
 * human to look at, while a missed bridge ships the factory. A mention inside a
 * comment is silent, because every text reader here drops comments first; any
 * other mention is reported, because the scan reads text, not syntax.
 *
 * The one-hop bound is a recorded residual, not a claim of completeness. A
 * two-hop chain — the barrel re-exports `./probe-bridge`, which re-exports
 * `./transports/probe-mid`, which re-exports `./transports/better-stack` —
 * restores the factory at `vendor.vendor.betterStackTransport` and no direction
 * here sees it: measured `7 passed (7)` with that chain live when this pin was
 * reviewed, and `22 passed (22)` once direction 8 was added. It stays out
 * of scope because an unbounded walk over re-exports can cycle, and a bounded
 * two-hop walk is a wider contract than ADR-0999 K1 asks for: widening it needs
 * an explicit depth bound and its own card, not a looser assertion here. The
 * residual is recorded, never asserted as correct. The dynamic-import bridge —
 * `export const vendor = await import("./transports/better-stack")` with the
 * barrel re-exporting `vendor` — was a residual of the same class: measured
 * `22 passed (22)` with the factory at `vendor.betterStackTransport` when
 * direction 8 was reviewed. It is now pinned by direction 9, not recorded.
 *
 * Directions 2, 4, 5, 6, 7, 8 and 9 read text, not types: TypeScript cannot assert the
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
 * tsconfig is deliberately not read: this spec reads the barrel plus the
 * one-hop modules it re-exports, never the tsconfig.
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

/**
 * A module specifier named by an import statement: the `from "…"` clause of a
 * binding import, or the specifier of a side-effect `import "…"`.
 */
const IMPORT_SPECIFIER = /\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/;

/** The module specifier of every top-level import statement in `source`. */
function importSpecifiersOf(source: string): string[] {
  const specifiers: string[] = [];

  for (const statement of importStatementsOf(source)) {
    const match = IMPORT_SPECIFIER.exec(statement);
    const specifier = match?.[1] ?? match?.[2];

    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }

  return specifiers;
}

/**
 * The import specifiers of `module` that resolve to the vendor transport module.
 *
 * An import binds the vendor module to a local name, and `export { vendorModule
 * as vendor }` hands that binding to the barrel: no statement names the factory
 * (direction 6 reads text) and no *export* specifier names the vendor path
 * (direction 7 reads re-export specifiers), yet the factory is on the barrel.
 * The rule is therefore the resolved path of an import, whatever the clause —
 * a type-only or side-effect import is reported too, the same fail-closed
 * choice direction 7 makes for `export type`.
 */
function vendorModuleImportSpecifiersOf(module: OneHopModuleSource): string[] {
  return importSpecifiersOf(module.text).filter((specifier) =>
    exportTargetPathsOf(module.dir, specifier).includes(VENDOR_MODULE_PATH)
  );
}

/**
 * Return the specifiers of the one-hop modules that import the vendor module.
 *
 * A module is reported by its own specifier, never by its text: the failure
 * names the bridge the barrel gained, not a line inside it.
 */
function vendorModuleImportBridgesOf(modules: OneHopModuleSource[]): string[] {
  return modules
    .filter((module) => vendorModuleImportSpecifiersOf(module).length > 0)
    .map((module) => module.specifier);
}

/**
 * A module specifier named by a dynamic `import(…)` expression, wherever in the
 * module it sits: `await import("./x")`, `import("./x").then(…)` and a call
 * inside a function body all read the same way.
 *
 * The rule is a first argument that is a literal path — a plain string literal
 * or a no-substitution template literal — followed by the `,` or `)` that ends
 * it, so the spelling is read with or without a second (import-attributes)
 * argument. Each alternative stops at its closing quote or backtick and that
 * lookahead must match, which is what keeps every non-literal spelling silent:
 * a template literal with a substitution (`import(`./${name}`)`) or an escape
 * sequence has no alternative to match, its specifier being computed at run
 * time or a source spelling rather than a path, and a computed concatenation
 * (`import("./x" + suffix)`) has a literal head but no `,` or `)` right after
 * it.
 *
 * `importSpecifiersOf` reads top-level *static* `import` statements only, so
 * the expression form — the one piece of syntax that loads a module without a
 * statement — is invisible to direction 8.
 */
const DYNAMIC_IMPORT_SPECIFIER =
  /\bimport\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`$\\\n]+)`)\s*(?=[,)])/g;

/** The module specifier of every `import(…)` expression in `source`. */
function dynamicImportSpecifiersOf(source: string): string[] {
  const specifiers: string[] = [];

  for (const match of withoutComments(source).matchAll(DYNAMIC_IMPORT_SPECIFIER)) {
    const specifier = match[1] ?? match[2] ?? match[3];

    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }

  return specifiers;
}

/**
 * The `import(…)` specifiers of `module` that resolve to the vendor transport
 * module.
 *
 * `export const vendor = await import("./transports/better-stack")` in a
 * one-hop module binds the vendor namespace to the barrel without a statement
 * naming the factory (6), an export specifier naming the vendor path (7) or a
 * static import naming it (8). The rule is that same resolved path, resolved by
 * the same `exportTargetPathsOf`, so the relative, alias and extensioned arms
 * are shared with direction 8.
 */
function vendorModuleDynamicImportSpecifiersOf(module: OneHopModuleSource): string[] {
  return dynamicImportSpecifiersOf(module.text).filter((specifier) =>
    exportTargetPathsOf(module.dir, specifier).includes(VENDOR_MODULE_PATH)
  );
}

/**
 * Return the specifiers of the one-hop modules that load the vendor module with
 * an `import(…)` expression. As direction 8, a module is reported by its own
 * specifier, never by its text.
 */
function vendorModuleDynamicImportBridgesOf(modules: OneHopModuleSource[]): string[] {
  return modules
    .filter((module) => vendorModuleDynamicImportSpecifiersOf(module).length > 0)
    .map((module) => module.specifier);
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

  // Direction 7 reads the *export* specifiers of every one-hop module. One case
  // per shape, so a broken arm is named by its own case: with all the controls
  // in one case, the first failing control hides the rest, and a reverted
  // resolver names only the first broken arm.

  it("resolves every one-hop module the barrel re-exports and finds no vendor module among them", () => {
    const specifiers = reExportSpecifiersOf(FACADE_SOURCE);
    const modules = oneHopModuleSourcesOf(FACADE_DIR, FACADE_SOURCE);

    // A scan that finds nothing proves nothing: every re-exported module must
    // resolve to a file whose text was read, and every one of those texts must
    // carry the export statements this scan reads. None of today's one-hop
    // modules re-exports the vendor module, so every shape below is proven by
    // its own control, not by live data.
    expect(specifiers.length).toBeGreaterThan(0);
    expect(modules.map((module) => module.specifier)).toEqual(specifiers);
    expect(modules.map((module) => exportStatementsOf(module.text).length > 0)).toEqual(
      modules.map(() => true)
    );

    expect(vendorModuleBridgesOf(modules)).toEqual([]);
  });

  it("reports a one-hop module that re-exports the vendor module by relative path", () => {
    // Control: the predicate over the synthetic bridge must report exactly one
    // offending specifier. A resolver that reads nothing, or resolves nothing,
    // would pass the live scan above silently.
    const bridge = 'export * as vendor from "./transports/better-stack";\n';

    expect(reExportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleBridgesOf([{ specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge }])
    ).toEqual(["./probe-bridge"]);
  });

  it("reports a nested re-export resolved against the one-hop module's own directory", () => {
    // `./better-stack` inside `transports/composite.ts` names
    // `transports/better-stack.ts`, not the file beside the façade.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export * as vendor from "./better-stack";\n',
        },
      ])
    ).toEqual(["./transports/composite"]);
  });

  it("reports an aliased nested re-export of the vendor module", () => {
    // `@/` names the web-app `src` root, not the module's own directory, so the
    // alias is resolved through the mirrored `paths` table.
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@/server/logging/transports/better-stack";\n',
        },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("reports an extensioned nested re-export of the vendor module", () => {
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
  });

  it("resolves a barrel-level alias to the one-hop module's real directory", () => {
    // The one-hop module reader must reach the real file and report that
    // module's own directory, which is what a nested specifier resolves against.
    expect(
      oneHopModuleSourcesOf(
        FACADE_DIR,
        'export { compositeTransport } from "@/server/logging/transports/composite";\n'
      ).map((module) => ({ specifier: module.specifier, dir: module.dir }))
    ).toEqual([
      { specifier: "@/server/logging/transports/composite", dir: join(FACADE_DIR, "transports") },
    ]);
  });

  it("resolves the `@/` alias to a real file, so the alias arm cannot resolve nothing", () => {
    // ALIAS_TABLE mirrors `apps/web/tsconfig.json` `paths` positionally and the
    // tsconfig is never read, so a `paths` edit would silently turn every alias
    // arm into a miss while all eight pins stayed green. This case is the
    // liveness control for that table: today the alias reaches the real
    // `types.ts` in this very directory.
    const aliased = oneHopModuleSourcesOf(FACADE_DIR, 'export * from "@/server/logging/types";\n');

    expect(aliased.map((module) => module.specifier)).toEqual(["@/server/logging/types"]);
    // `relative` ignores the trailing separator `FACADE_DIR` carries, so this is
    // exactly "the resolved module lives in the façade directory".
    expect(aliased.map((module) => relative(FACADE_DIR, module.dir))).toEqual([""]);
    expect(aliased.map((module) => module.text.includes("BetterStackTransportOptions"))).toEqual([
      true,
    ]);
  });

  it("never reads a bare package specifier as a re-export path", () => {
    // A bare package specifier has no candidate path by design: the specifier
    // scan does not read it at all (it names no file inside the logging
    // directory without an alias, and resolving a package entry would need
    // `node_modules`), so it can never be an offence.
    expect(reExportSpecifiersOf('export * as vendor from "@scope/pkg";\n')).toEqual([]);
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-bare-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@scope/pkg";\n',
        },
      ])
    ).toEqual([]);
  });

  it("stays silent on one-hop modules that re-export something other than the vendor module", () => {
    // Near misses: an aliased sibling (`types.ts`) is not the vendor module, and
    // `../types` from `transports/` names the façade directory's `types.ts` one
    // level up.
    expect(reExportSpecifiersOf('export * as vendor from "../types";\n')).toEqual(["../types"]);
    expect(reExportSpecifiersOf('export * as vendor from "@/server/logging/types";\n')).toEqual([
      "@/server/logging/types",
    ]);
    expect(
      vendorModuleBridgesOf([
        {
          specifier: "./probe-alias-bridge",
          dir: FACADE_DIR,
          text: 'export * as vendor from "@/server/logging/types";\n',
        },
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export * as vendor from "../types";\n',
        },
      ])
    ).toEqual([]);
  });

  // Direction 8 reads the *imports* of every one-hop module: a module that
  // imports the vendor module and re-exports the binding carries neither the
  // factory name (direction 6) nor an export specifier naming the vendor path
  // (direction 7), yet the barrel hands out the factory through it.

  it("does not reach the vendor module through an import inside a one-hop module", () => {
    const specifiers = reExportSpecifiersOf(FACADE_SOURCE);
    const modules = oneHopModuleSourcesOf(FACADE_DIR, FACADE_SOURCE);

    // A resolver that reads nothing must not pass: every re-exported module has
    // to resolve, and the live tree's imports have to be read from real text.
    expect(specifiers.length).toBeGreaterThan(0);
    expect(modules.map((module) => module.specifier)).toEqual(specifiers);
    expect(modules.flatMap((module) => importSpecifiersOf(module.text)).length).toBeGreaterThan(0);

    expect(vendorModuleImportBridgesOf(modules)).toEqual([]);

    // The recorded residual (option (b) of this card's row 2): the
    // walk reads one hop only. A two-hop chain — the barrel re-exports
    // `./probe-bridge`, which re-exports `./transports/probe-mid`, which
    // re-exports `./transports/better-stack` — leaves the factory at
    // `vendor.vendor.betterStackTransport` with every case here green. That is a
    // known hole, recorded in the file docblock and not hidden behind an
    // assertion: closing it needs an explicit depth bound and its own card.
  });

  it("reports an import-shaped bridge that binds the vendor module", () => {
    // The hole this direction closes, measured on the review tree: a one-hop
    // module that imports the vendor module as a namespace and re-exports the
    // binding. No statement names the factory and no export specifier names the
    // vendor path, yet `logging.vendor.betterStackTransport` is a function.
    const bridge =
      'import * as vendorModule from "./transports/better-stack";\n' +
      "\n" +
      "export { vendorModule as vendor };\n";

    expect(importSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleImportBridgesOf([{ specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge }])
    ).toEqual(["./probe-bridge"]);
  });

  it.each([
    ["the alias", 'import * as vendorModule from "@/server/logging/transports/better-stack";\n'],
    ["the .js extension", 'import * as vendorModule from "./transports/better-stack.js";\n'],
    ["a type-only clause", 'import type * as vendorModule from "./transports/better-stack";\n'],
    ["a side-effect import", 'import "./transports/better-stack";\n'],
  ])("reports an import of the vendor module through %s", (_shape, bridge) => {
    expect(
      vendorModuleImportBridgesOf([{ specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge }])
    ).toEqual(["./probe-bridge"]);
  });

  it("stays silent on a one-hop module that imports a sibling, a package or nothing", () => {
    expect(
      vendorModuleImportBridgesOf([
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'import type { LogEntry, LogTransport } from "../types";\n',
        },
        {
          specifier: "./transports/stdout-json",
          dir: join(FACADE_DIR, "transports"),
          text: 'import pino from "pino";\n',
        },
        {
          specifier: "./probe-alias-near-miss",
          dir: FACADE_DIR,
          text: 'import * as vendorModule from "@/server/logging/types";\n',
        },
        {
          specifier: "./transports/memory",
          dir: join(FACADE_DIR, "transports"),
          text: "",
        },
      ])
    ).toEqual([]);
  });

  // Direction 9 reads the `import(…)` *expression* specifiers of every one-hop
  // module: `export const vendor = await import("./transports/better-stack")`
  // is not an import statement, so direction 8's static reader cannot see it,
  // and the barrel hands out the factory through it all the same.

  it("does not reach the vendor module through a dynamic import inside a one-hop module", () => {
    const specifiers = reExportSpecifiersOf(FACADE_SOURCE);
    const modules = oneHopModuleSourcesOf(FACADE_DIR, FACADE_SOURCE);

    // A resolver that reads nothing must not pass: every re-exported module has
    // to resolve to a file whose text was read. No one-hop module uses an
    // `import(…)` expression today, so this case cannot tell a working reader
    // from a dead one — the per-shape controls below are that proof, and they
    // are why a reader that returns nothing reds every one of them.
    expect(specifiers.length).toBeGreaterThan(0);
    expect(modules.map((module) => module.specifier)).toEqual(specifiers);

    expect(vendorModuleDynamicImportBridgesOf(modules)).toEqual([]);
  });

  it("reports a dynamic-import bridge that loads the vendor module", () => {
    // The hole this direction closes, measured when direction 8 was reviewed: a
    // one-hop module that loads the vendor namespace with `import(…)` and
    // re-exports it. No statement names the factory, no export specifier names
    // the vendor path and no static import names it either, yet
    // `logging.vendor.betterStackTransport` is a function.
    const bridge = 'export const vendor = await import("./transports/better-stack");\n';

    expect(dynamicImportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it.each([
    [
      "the alias",
      'export const vendor = await import("@/server/logging/transports/better-stack");\n',
    ],
    ["the .js extension", 'export const vendor = await import("./transports/better-stack.js");\n'],
    ["the .ts extension", 'export const vendor = await import("./transports/better-stack.ts");\n'],
    [
      "the .tsx extension",
      'export const vendor = await import("./transports/better-stack.tsx");\n',
    ],
    [
      "a call inside a function body",
      'async function load(): Promise<unknown> {\n  return import("./transports/better-stack");\n}\n',
    ],
  ])("reports a dynamic import of the vendor module through %s", (_shape, bridge) => {
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("reports a dynamic-import bridge spelled as a no-substitution template literal", () => {
    // `import(`./x`)` has no substitution: the whole specifier is still a
    // literal, so the file it names is known before run time and the bridge is
    // as real as the plain string spelling above.
    const bridge = "export const vendor = await import(`./transports/better-stack`);\n";

    expect(dynamicImportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("reports a dynamic-import bridge whose string specifier carries import attributes", () => {
    // The import-attributes form adds a second argument; the first argument is
    // still the plain string literal that names the module.
    const bridge =
      'export const vendor = await import("./transports/better-stack", { with: { type: "json" } });\n';

    expect(dynamicImportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("reports a dynamic-import bridge whose template specifier carries import attributes", () => {
    // The fourth read spelling: a no-substitution template literal followed by
    // the `,` of an import-attributes second argument. The first argument is
    // still a literal path, so the file it names is known before run time and
    // the bridge is as real as the string spelling beside it.
    const bridge =
      "export const vendor = await import(`./transports/better-stack`, { with: {} });\n";

    expect(dynamicImportSpecifiersOf(bridge)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("reads no specifier from a template literal carrying an escape sequence", () => {
    // `\u0061` below is written `\\u0061` in this TypeScript string, so the
    // source text the reader sees carries a backslash. The backtick
    // alternative's character class excludes it, so the template has no
    // alternative to match: its text is a source spelling rather than a path,
    // and a bridge spelled this way stays unread.
    const bridge = "export const vendor = await import(`./transports/better-\\u0061ck`);\n";

    expect(dynamicImportSpecifiersOf(bridge)).toEqual([]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual([]);
  });

  it("reads no specifier from a computed concatenation after a string literal", () => {
    // The literal head names the vendor module, but the first argument is not
    // a literal: the `(?=[,)])` lookahead of `DYNAMIC_IMPORT_SPECIFIER` wants
    // the closing quote followed by the `,` or `)` that ends the first
    // argument, and a ` + suffix` follows instead, so the reader stays silent.
    // Removing that lookahead makes this case report a bridge.
    const bridge = 'export const vendor = await import("./transports/better-stack" + suffix);\n';

    expect(dynamicImportSpecifiersOf(bridge)).toEqual([]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual([]);
  });

  it.each([
    ["the whole specifier", "export const vendor = await import(`./${name}`);\n"],
    ["only its head", "export const vendor = await import(`${dir}/transports/better-stack`);\n"],
  ])("reads no specifier from a template literal that substitutes %s", (_shape, bridge) => {
    // A substituted template is computed at run time: its text holds no
    // literal path, so the reader stays silent instead of matching a prefix
    // and reporting a bridge it cannot resolve.
    expect(dynamicImportSpecifiersOf(bridge)).toEqual([]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: bridge },
      ])
    ).toEqual([]);
  });

  it("reports a string literal that only mentions a dynamic import of the vendor module", () => {
    // Fail closed, and measured rather than incidental: without a parser the
    // reader cannot tell a call from a mention, so an ordinary string that
    // spells the call is reported and a human reads the failure.
    const mention =
      "export const note = 'see import(\"./transports/better-stack\") for details';\n";

    expect(dynamicImportSpecifiersOf(mention)).toEqual(["./transports/better-stack"]);
    expect(
      vendorModuleDynamicImportBridgesOf([
        { specifier: "./probe-bridge", dir: FACADE_DIR, text: mention },
      ])
    ).toEqual(["./probe-bridge"]);
  });

  it("stays silent on a dynamic import that only appears in a comment", () => {
    // The true negative beside the mention case: every reader drops comments
    // before it reads, so neither a line nor a block comment can red this spec.
    const commented = [
      '// import("./transports/better-stack") loads the vendor transport',
      '/* import("./transports/better-stack") */',
      "export const value = 1;",
      "",
    ].join("\n");

    expect(dynamicImportSpecifiersOf(commented)).toEqual([]);
  });

  it("resolves a nested dynamic import against the one-hop module's own directory", () => {
    // `./better-stack` inside `transports/composite.ts` names
    // `transports/better-stack.ts`, not the file beside the façade.
    expect(
      vendorModuleDynamicImportBridgesOf([
        {
          specifier: "./transports/composite",
          dir: join(FACADE_DIR, "transports"),
          text: 'export const vendor = await import("./better-stack");\n',
        },
      ])
    ).toEqual(["./transports/composite"]);
  });

  it("stays silent on a dynamic import of a sibling, a prefixed module or a package", () => {
    // Near misses: `./types` and the aliased `types.ts` are not the vendor
    // module, a bare package specifier has no candidate path by design, and a
    // sibling whose name only starts with the vendor module's name resolves to
    // its own file, never to the vendor transport.
    expect(
      vendorModuleDynamicImportBridgesOf([
        {
          specifier: "./probe-types-bridge",
          dir: FACADE_DIR,
          text: 'export const types = await import("./types");\n',
        },
        {
          specifier: "./probe-alias-types-bridge",
          dir: FACADE_DIR,
          text: 'export const types = await import("@/server/logging/types");\n',
        },
        {
          specifier: "./probe-prefix-bridge",
          dir: FACADE_DIR,
          text: 'export const options = await import("./transports/better-stack-options");\n',
        },
        {
          specifier: "./probe-package-bridge",
          dir: FACADE_DIR,
          text: 'export const pino = await import("pino");\n',
        },
        {
          specifier: "./probe-scoped-package-bridge",
          dir: FACADE_DIR,
          text: 'export const vendor = await import("@scope/pkg");\n',
        },
      ])
    ).toEqual([]);
  });

  it("reads a static import statement as no dynamic import at all", () => {
    // The two readers stay separate: a static import of the vendor module is
    // direction 8's offence and must never be reported twice, so the expression
    // reader ignores it.
    expect(
      dynamicImportSpecifiersOf('import * as vendorModule from "./transports/better-stack";\n')
    ).toEqual([]);
  });
});
