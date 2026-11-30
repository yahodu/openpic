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
 * Three directions are pinned:
 *   1. the runtime namespace does not carry `betterStackTransport`;
 *   2. no *export statement* in `index.ts` names `betterStackTransport` or
 *      `BetterStackTransportOptions`;
 *   3. the neutral logger port and the in-process transports are still
 *      exported — the GREEN deletes two names, not the barrel.
 *
 * Direction 2 reads text, not types: TypeScript cannot assert the absence of an
 * export (`@ts-expect-error` passes in both states of the world, and the
 * repository uses none under `apps/web/src/test/**`). The scan is scoped to
 * export statements on purpose — `index.ts` imports the factory at line 5 and
 * calls it inside `resolveTransport` at line 146, so a whole-file text match
 * would be wrong.
 */

/** The vendor names the façade must never hand to a caller (ADR-0999 K1). */
const VENDOR_NAMES = ["betterStackTransport", "BetterStackTransportOptions"] as const;

/** The façade source this spec scans, resolved from the spec's own location. */
const FACADE_SOURCE = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");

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
});
