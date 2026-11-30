import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Unit contract — the `env-changes` marker-cell predicate in
 * `.github/workflows/pr_checks.yml` (card `t_53e963c6`, the TEST half of OP-142).
 *
 * **Why this exists.** The `env-changes` job refuses a PR whose
 * `🔐 Environment Variables` table documents no variable, and it decides that
 * with one PCRE test over the PR body:
 *
 * ```sh
 * if ! echo "$PR_BODY" | grep -qP '\|\s*[➕❌✏️]\s*\|'; then
 * ```
 *
 * The third member of that class is `✏️` — U+270F PLUS U+FE0F VARIATION
 * SELECTOR-16 — but the cell frame is `\|`, `\s*`, marker, `\s*`, `\|`, and
 * **`\s` cannot consume U+FE0F**: it is a combining mark, not whitespace. So the
 * one glyph the job's own guidance line tells the operator to use for a modified
 * variable (`Use ➕ for added, ❌ for removed, ✏️ for modified.`) is the one the
 * predicate rejects.
 *
 * Measured on PR #995 (run `46362183459`, job `141659604583`) with a complete,
 * correct table:
 *
 * ```
 * 2026-11-30T05:49:55.1887986Z ❌ No documented env variable changes found in the table.
 * ```
 *
 * and reproduced on the same bytes this spec uses: `grep -qP` on
 * ``| ✏️ | `VAR` | note |`` exits `1`, while ``| ✏ | …`` and ``| ❌ | …`` exit
 * `0`. #995 passed only after its body was edited to a bare `✏` — a workaround
 * no operator writing a normal PR knows to apply.
 *
 * **What is pinned.** The accepted status-cell marker set is the documented set
 * — `➕` (U+2795), `❌` (U+274C) and `✏` (U+270F) — each optionally followed by
 * U+FE0F, and nothing else: a header row, a delimiter row, an undocumented
 * marker and an empty cell stay rejected, and the predicate stays anchored to a
 * whole table cell (the job's own prose sentence about the markers must not
 * satisfy it). The job exists to catch an undocumented env change, so the
 * negative cases are part of the contract, not decoration.
 *
 * **The predicate under test is the workflow's own.** The spec reads
 * `pr_checks.yml`, extracts the single-quoted argument of the `-qP` invocation
 * inside the `env-changes` job block and evaluates *that* string, so the GREEN fix
 * — one character class, e.g. `[➕❌✏]️?` — turns this file green without editing
 * it, and any later drift of the pattern reddens it again.
 *
 * **Engine equivalence (measured).** `grep -P` and an ECMAScript `RegExp` are
 * different engines, so the translation was measured rather than assumed: on 11
 * fixture rows (all six marker/U+FE0F combinations, the header, the delimiter,
 * the guidance prose, a `✅` cell and an empty cell) `grep -qP` and
 * ``new RegExp(pattern, "u").test(row)`` returned the same verdict on every one.
 * The fixtures pad with U+0020 only, so the two engines' `\s` sets (ECMA adds
 * U+00A0, U+FEFF and the Unicode space separators) cannot disagree here. The
 * cost of that choice is one contract requirement: the pattern must stay
 * representable as an ECMAScript `RegExp` — no PCRE-only construct — which the
 * one-character-class fix satisfies.
 *
 * **RED (this spec, before the GREEN).** Three of the six marker cases fail
 * (`✏️`, and the same U+FE0F shape on `➕` and `❌`) and so does the full-body
 * case that writes the template's own `✏️`; the bare markers and the five
 * negative cases pass on the defect. `expected false to be true` is the
 * measured assertion, not a missing module.
 *
 * **Scope boundaries.** `NODE_ENV` and the network are untouched — this pins a
 * text predicate and reads one repository file. Not pinned here: whether the
 * guidance sentence and the predicate stay *lexically* identical (only the
 * behaviour of the extracted pattern is pinned, so a GREEN may reword the
 * guidance), and the job's other two guards (the `No env changes` placeholder
 * and the section heading).
 */

/** Path from this spec's directory to the workflow that owns the job. */
const WORKFLOW_PATH = "../../../../../.github/workflows/pr_checks.yml";

/**
 * The single-quoted argument of the `-qP` invocation. The tool's own name is
 * left out on purpose: the job may call it by path, and the argument is what the
 * contract is about.
 */
const PCRE_ARGUMENT = /-qP\s+'([^']+)'/u;

/** U+FE0F VARIATION SELECTOR-16, the combining mark `\s` cannot consume. */
const VARIATION_SELECTOR_16 = "\ufe0f";

/** The template's table header row, rejected as a "documented change". */
const TABLE_HEADER_ROW = "| Status | Variable Name | Required? | Description / Where to get it |";

/** The template's table delimiter row, rejected as a "documented change". */
const TABLE_DELIMITER_ROW =
  "| ------ | ------------- | --------- | ----------------------------- |";

/**
 * Read the workflow that owns the `env-changes` job.
 *
 * The path is resolved relative to this spec, so the suite asserts against the
 * real tree in whatever worktree it runs (`readme-badges.test.ts` is the
 * precedent) instead of a fixture that can drift from the workflow.
 *
 * @returns The workflow's UTF-8 source.
 */
function readWorkflowSource(): string {
  return readFileSync(fileURLToPath(new URL(WORKFLOW_PATH, import.meta.url)), "utf8");
}

/**
 * Extract the `env-changes` job's own source, from its key to the next job key.
 *
 * The predicate is searched inside this slice only, so a `-qP` that a later
 * lane adds to another job cannot be mistaken for this contract.
 *
 * @param source - The workflow's raw YAML.
 * @returns The job's source text.
 * @throws If the workflow no longer carries an `env-changes` job.
 */
function envChangesJobSource(source: string): string {
  const header = /^ {2}env-changes:[ \t]*$/mu.exec(source);
  if (header === null) {
    throw new Error(
      "`.github/workflows/pr_checks.yml` must keep the `env-changes` job; its `env-changes` key was not found."
    );
  }
  const body = source.slice(header.index + header[0].length);
  const nextJob = /^ {2}[a-z0-9_-]+:[ \t]*$/mu.exec(body);
  return nextJob === null ? body : body.slice(0, nextJob.index);
}

/**
 * Extract the PCRE pattern the `env-changes` job evaluates against the PR body.
 *
 * @returns The pattern exactly as the YAML single-quoted it.
 * @throws If the job no longer carries a `-qP '<pattern>'` invocation — this
 *   spec asserts on the job's own pattern, so the job must keep one.
 */
function envMarkerPattern(): string {
  const pattern = PCRE_ARGUMENT.exec(envChangesJobSource(readWorkflowSource()))?.[1];
  if (pattern === undefined) {
    throw new Error(
      "`.github/workflows/pr_checks.yml` must keep the `env-changes` job's `-qP '<pattern>'` predicate; no single-quoted argument was found."
    );
  }
  return pattern;
}

/**
 * Apply the job's pattern to one line of PR-body text, the way the job does.
 *
 * @param body - A line of a PR description.
 * @returns `true` when the job would count a documented env variable change.
 */
function accepts(body: string): boolean {
  return new RegExp(envMarkerPattern(), "u").test(body);
}

/**
 * Build one row of the template's `Environment Variables` table.
 *
 * @param marker - The status cell's contents, verbatim.
 * @returns The row, four columns wide, in the template's own shape.
 */
function envTableRow(marker: string): string {
  return `| ${marker} | \`NEW_VAR\` | Yes | Added for the pin. |`;
}

/**
 * Wrap the table in the section heading and frame a real PR body carries, so the
 * pattern is exercised against the text the job actually reads.
 *
 * @param rows - The table's body rows, in order.
 * @returns The PR body.
 */
function prBodyWithRows(...rows: readonly string[]): string {
  return [
    "## \u{1f510} Environment Variables",
    "",
    TABLE_HEADER_ROW,
    TABLE_DELIMITER_ROW,
    ...rows,
    "",
  ].join("\n");
}

/** The documented markers, alone and followed by U+FE0F, as the template writes them. */
const DOCUMENTED_MARKERS = [
  { label: "the added marker ➕ (U+2795) alone", marker: "\u2795" },
  {
    label: "the added marker ➕ followed by U+FE0F",
    marker: `\u2795${VARIATION_SELECTOR_16}`,
  },
  { label: "the removed marker ❌ (U+274C) alone", marker: "\u274c" },
  {
    label: "the removed marker ❌ followed by U+FE0F",
    marker: `\u274c${VARIATION_SELECTOR_16}`,
  },
  { label: "the modified marker ✏ (U+270F) alone", marker: "\u270f" },
  {
    label: "the modified marker ✏ followed by U+FE0F",
    marker: `\u270f${VARIATION_SELECTOR_16}`,
  },
];

/** Lines that are not a documented marker cell and must stay rejected. */
const NON_MARKER_LINES = [
  { label: "the table header row", line: TABLE_HEADER_ROW },
  { label: "the table delimiter row", line: TABLE_DELIMITER_ROW },
  {
    label: "a ✅ (U+2705) status cell, which the job never documents",
    line: "| \u2705 | `NEW_VAR` | Yes | Added for the pin. |",
  },
  {
    label: "an empty status cell",
    line: "|  | `NEW_VAR` | Yes | Added for the pin. |",
  },
  {
    label: "the job's own guidance line, which names all three markers in prose",
    line: `   Use \u2795 for added, \u274c for removed, \u270f${VARIATION_SELECTOR_16} for modified.`,
  },
];

describe("the env-changes marker-cell predicate", () => {
  describe("when the status cell holds a documented marker", () => {
    it.each(DOCUMENTED_MARKERS)("accepts $label", ({ marker }) => {
      expect(accepts(envTableRow(marker)), `the status cell ${marker} must count`).toBe(true);
    });
  });

  describe("when the line is not a documented marker cell", () => {
    it.each(NON_MARKER_LINES)("rejects $label", ({ line }) => {
      expect(accepts(line), `the line ${line} must not count`).toBe(false);
    });
  });

  describe("when the body is the template's Environment Variables table", () => {
    it("accepts a modified variable written with the template's U+270F + U+FE0F marker", () => {
      const body = prBodyWithRows(envTableRow(`\u270f${VARIATION_SELECTOR_16}`));

      expect(accepts(body)).toBe(true);
    });

    it("rejects a table that carries only its header and delimiter rows", () => {
      const body = prBodyWithRows();

      expect(accepts(body)).toBe(false);
    });
  });
});
