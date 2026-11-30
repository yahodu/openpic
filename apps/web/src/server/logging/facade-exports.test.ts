import { readFileSync } from "node:fs";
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
 * Five directions are pinned:
 *   1. the runtime namespace does not carry `betterStackTransport`;
 *   2. no *export statement* in `index.ts` names `betterStackTransport` or
 *      `BetterStackTransportOptions`;
 *   3. the neutral logger port and the in-process transports are still
 *      exported — the GREEN deletes two names, not the barrel;
 *   4. no export statement is a star re-export: `export * from "./types"` (and
 *      the `export type *` spelling) puts `BetterStackTransportOptions` back on
 *      the barrel without naming it, so directions 1 and 2 are both blind to
 *      it;
 *   5. no import statement names `BetterStackTransportOptions`, not even under
 *      an alias: `import type { … as VendorOptions } …` plus
 *      `export type { VendorOptions }` re-exports the vendor options type while
 *      the export list (2) reads only an invented name and the runtime
 *      namespace (1) is blind to types.
 *
 * Directions 2, 4 and 5 read text, not types: TypeScript cannot assert the
 * absence of an export (`@ts-expect-error` passes in both states of the world,
 * and the repository uses none under `apps/web/src/test/**`). The scans are
 * scoped to statements on purpose — `index.ts` imports the vendor factory and
 * calls it inside `resolveTransport`, so a whole-file text match would be
 * wrong.
 */

/** The vendor names the façade must never hand to a caller (ADR-0999 K1). */
const VENDOR_NAMES = ["betterStackTransport", "BetterStackTransportOptions"] as const;

/** The façade source this spec scans, resolved from the spec's own location. */
const FACADE_SOURCE = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");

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
 * Return the export statements of `source` that widen the barrel through
 * anything but a named export: a star re-export, or an export form this
 * contract does not recognise.
 */
function wideningExportStatementsOf(source: string): string[] {
  return exportStatementsOf(source).filter(
    (statement) =>
      STAR_EXPORT_STATEMENT.test(statement) ||
      !NAMED_EXPORT_STATEMENT.some((form) => form.test(statement))
  );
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

  it("cannot widen its barrel through a star re-export", () => {
    const statements = exportStatementsOf(FACADE_SOURCE);

    // A scan that finds nothing proves nothing: the export list must be read.
    expect(statements.length).toBeGreaterThan(0);

    // Controls: both star spellings are widening shapes the filter must catch
    // (a `\b`-anchored `export type` arm would miss the second), while a named
    // re-export list stays allowed — direction 2 already scans it for names.
    expect(wideningExportStatementsOf('export * from "./types";')).toHaveLength(1);
    expect(wideningExportStatementsOf('export type * from "./types";')).toHaveLength(1);
    expect(wideningExportStatementsOf('export type { LogEntry } from "./types";')).toEqual([]);

    expect(wideningExportStatementsOf(FACADE_SOURCE)).toEqual([]);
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
});
