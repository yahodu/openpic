/**
 * Guard — a frozen ADR must not state, in the **present tense**, an admitted set
 * for a `PROVIDER_SPECS` selector that disagrees with
 * `apps/web/src/server/config/env.ts`.
 *
 * The defect class is measured, not imagined: ADR-0998 D2 renamed
 * `MESSAGE_TRANSPORT`'s `ses` → `novu` and `QUEUE_PROVIDER`'s `mongo` →
 * `upstash`, and removed `PAYMENT_PROVIDER`'s `stripe` because no adapter was
 * ever built for it. Ten frozen records kept spelling the old vocabulary in the
 * present tense, and four review rounds found them **by hand, one record at a
 * time** (PR #1034 ADR-1000; #1035 ADR-0108; #1037 ADR-0380/-0383/-0680/-0681/
 * -0682/-0999; #1039 ADR-0384/-0420), each costing a docs-only correction PR.
 * No guard read `PROVIDER_SPECS` next to `docs/adr/**`.
 *
 * The rule and its precise contract live in the spec that pins them,
 * `apps/web/src/test/unit/adr-selector-vocabulary.test.ts`; this module is the
 * machinery, and `docs/adr/ADR-1003-op142-frozen-record-selector-vocabulary-guard.md`
 * is its decision record. Its one design constraint is the same as
 * `provider-specs.ts`'s: the admitted vocabulary is **read from the
 * declaration** (`providerSpecs()`), never restated here, so a value added to or
 * renamed in `env.ts` lands with no edit to this file — a second copy would be
 * the same drift with a new home.
 *
 * This module opens no new `fs` call site: it reads the directory and the files
 * only through `readDirectoryEntries` and `readTextFile`, the two wrappers
 * `adr-source-references.ts` exposes, so the security preset keeps one warning
 * per API instead of one per sweep.
 */

import { join } from "node:path";

import { IN_SCOPE_ADR_NAME_PATTERN, compareStrings } from "./adr-guard-types.js";
import type { SourceFileText } from "./adr-guard-types.js";
import { readDirectoryEntries, readTextFile } from "./adr-source-references.js";
import { providerSpecs } from "./provider-specs.js";
import type { ProviderSpec } from "./provider-specs.js";

/** One named value that the key the claim is about does not admit. */
export interface SelectorVocabularyIssue {
  /** Always `"unadmitted-selector-value"`. */
  code: "unadmitted-selector-value";

  /** Repo-relative POSIX path of the record carrying the claim. */
  file: string;

  /** 1-based line on which the claim's clause starts. */
  line: number;

  /** The `PROVIDER_SPECS` key the claim is about, e.g. `PAYMENT_PROVIDER`. */
  key: string;

  /** The value the claim names that the key does not admit, e.g. `stripe`. */
  value: string;
}

/** The report shape returned by both entry points. */
export interface SelectorVocabularyResult {
  /** `true` exactly when {@link SelectorVocabularyResult.issues} is empty. */
  ok: boolean;

  /** One entry per unadmitted value, sorted by file, line, key, then value. */
  issues: SelectorVocabularyIssue[];

  /** Records swept, so "no issues" can never be a vacuous pass. */
  scannedRecords: number;

  /** Present-tense admitted-set claims read — the rule fired this many times. */
  checkedClaims: number;
}

/** One clause of prose: its text, and the 1-based line it starts on. */
interface Clause {
  /** The clause's prose, with every double-quoted span blanked out. */
  text: string;

  /** 1-based line of the clause's first character. */
  line: number;
}

/** One value-shaped token a clause names, and the offsets of the spelling. */
interface Candidate {
  /** The value as written, e.g. `stripe`. */
  value: string;

  /** Offset of the start of the spelling that names it. */
  at: number;

  /** Offset just past that spelling. */
  end: number;

  /** The key it spells out explicitly, when the spelling is `KEY=value`. */
  key?: string;
}

/**
 * The sentence-ending characters that end a clause. A relative `, which …`
 * stays in its clause: it reports the same subject, as `… admitted values,
 * which today reads …` does. A `:` is provisional — {@link clausesOf} keeps it
 * when it introduces a value list (see {@link colonIntroducesValues}).
 */
const CLAUSE_BOUNDARY = /[.;:!?]|,\s+(?:and|but|so|while|whereas|yet|nor|then)\s+/;

/** A heading line — a subject that never lends itself to the paragraph below. */
const HEADING_LINE = /^\s*#{1,6}\s/;

/** A markdown table row — one row is one claim, never joined to its neighbours. */
const TABLE_ROW = /^\s*\|/;

/** The opening or closing line of a fenced code block. */
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * The present-tense admission verbs, as a regex alternation. The past-tense
 * forms (`admitted`, `accepted`, …) deliberately do not match: a record that
 * stamps the vocabulary **as history** is not making a present claim.
 */
const ADMISSION_VERBS = "admits|admit|accepts|accept|supports|support|allows|allow|permits|permit";

/** A present-tense admission verb. */
const PRESENT_ADMISSION = new RegExp(`\\b(?:${ADMISSION_VERBS})\\b`, "g");

/** A negation in front of the verb — "does not admit", "no longer admits". */
const NEGATION = /\b(not|never|no longer)\s+$/;

/**
 * A historical cue: the clause reports what the vocabulary **was**, not what it
 * is. Used only by the widened arm, which has no verb to read the tense from;
 * an admission verb keeps the shipped tense test.
 */
const HISTORICAL_CUE =
  /\b(?:was|were|had|formerly|then|previously|earlier|once|used to|renamed|removed|dropped|deprecated|written|measured)\b/;

/**
 * A cue in front of a named value that says the value is **not** the admission:
 * a negation, the source of a replacement ("from `stripe`"), a removal, or a
 * refusal ("admits `cashfree` and refuses `stripe`").
 */
const EXCLUDED_BEFORE =
  /\b(?:not|never|nor|no longer|from|instead of|rather than|replac(?:es|ed|ing)|remov(?:es|ed|ing)|drop(?:s|ped|ping)?|excluding|except|refus(?:e|es|ed|ing)|reject(?:s|ed|ing)?|den(?:y|ies|ied|ying)|declin(?:e|es|ed|ing)|disall(?:ow|ows|owed|owing))\s*$/;

/** The same cue after the value: "`ses` is not an admitted value". */
const EXCLUDED_AFTER = /^[`)\s,]*(?:is|are|was|were)?\s*(?:not|no longer|never)\b/;

/**
 * The metalinguistic cues the mention arm reads: a clause that names a value
 * through one of these words is talking about the value's **spelling** — what a
 * note, a table or a transcript says — and not about what the selector admits.
 */
const MENTION_CUE = /\b(?:naming|assignment|echoes|spelling|written)\b/g;

/** What may sit between a cue and the token it governs: whitespace and markup. */
const CUE_GAP = /^[\s`'"()[\]*_-]*$/;

/**
 * Whether a metalinguistic cue in the same clause governs `candidate`.
 *
 * Clause-scoped by construction: `text` is one clause, so a cue in a
 * neighbouring clause clears nothing. The cue must end before the token, and
 * only whitespace and markup may sit between the two, so a cue that governs the
 * key rather than the value leaves that value reported. A hard wrap is joined
 * with a space before this runs, so a cue and its value may straddle one.
 *
 * @param text - The claim's clause.
 * @param candidate - A value the clause names.
 * @returns `true` when the candidate is a mention and contributes no issue.
 */
function isMention(text: string, candidate: Candidate): boolean {
  const before = text.slice(0, candidate.at);

  for (const match of before.matchAll(MENTION_CUE)) {
    const end = match.index + match[0].length;
    if (CUE_GAP.test(before.slice(end))) {
      return true;
    }
  }

  return false;
}

/** A `KEY=value` spelling, with or without spaces and quotes around the value. */
const KEY_VALUE = /([A-Z][A-Z0-9_]{2,})\s*=\s*"?([a-z][a-z0-9-]*)"?/g;

/** One inline code span's content. */
const CODE_SPAN = /`([^`\n]+)`/g;

/** A single value-shaped token, e.g. `cashfree`. */
const BARE_VALUE = /^[a-z][a-z0-9-]*$/;

/** A `|`-separated list of value-shaped tokens, read without a nested quantifier. */
function pipeValues(content: string): string[] | null {
  if (!content.includes("|")) {
    return null;
  }

  const parts = content.split("|").map((part) => part.trim());

  return parts.every((part) => BARE_VALUE.test(part)) ? parts : null;
}

/** Whether `char` can be part of an environment-variable name. */
function isNameChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Z0-9_]/.test(char);
}

/**
 * Replace every double-quoted span in `text` with spaces, keeping the text's
 * length and its line breaks.
 *
 * An attributed quotation is another author's words — a record that reports the
 * stale claim of an earlier revision, as `ADR-0999` and `ADR-0384` do, is not
 * making that claim itself. Both the straight (`"…"`) and the typographic
 * (`“…”`) pair are read: records use both. Blanking rather than deleting keeps
 * every later offset, and therefore every line number, unchanged.
 *
 * @param text - One record's prose.
 * @returns The same prose with each quoted span blanked out.
 */
function blankQuotations(text: string): string {
  const quoted = text.replace(/"[^"]*"/g, (span: string) => span.replace(/[^\n]/g, " "));

  return quoted.replace(/“[^”]*”/g, (span: string) => span.replace(/[^\n]/g, " "));
}

/**
 * Blank every quoted span in the prose, keeping the line count.
 *
 * Blanked **before** a record is split into clauses, because a quoted span can
 * carry a `.` (`e2e/start-production-server.mjs`) that is not a sentence end;
 * splitting first would cut the quotation in half and expose its stale claim.
 * Fenced lines are left alone, so a quote inside a block cannot pair with one in
 * the prose, and a run of consecutive prose lines is blanked as one run so a
 * quotation that hard-wraps stays blanked.
 *
 * @param text - One record's whole markdown.
 * @returns The same text with the prose's quoted spans blanked out.
 */
function blankProseQuotations(text: string): string {
  const lines = text.split("\n");
  const fenced = fencedLineIndexes(lines);
  const blanked: string[] = [];
  let run: string[] = [];

  const flushRun = (): void => {
    if (run.length > 0) {
      blanked.push(...blankQuotations(run.join("\n")).split("\n"));
      run = [];
    }
  };

  for (const [index, line] of lines.entries()) {
    if (fenced.has(index) || line.trim() === "" || HEADING_LINE.test(line)) {
      flushRun();
      blanked.push(line);
      continue;
    }
    run.push(line);
  }

  flushRun();

  return blanked.join("\n");
}

/**
 * Whether a `.` sits inside a name — `PROVIDER_SPECS.PAYMENT_PROVIDER`,
 * `env.ts` — and therefore does not end the clause.
 *
 * @param before - The text before the `.`.
 * @param after - The text after it.
 * @returns `true` when the dot joins two name fragments.
 */
function dotJoinsName(before: string, after: string): boolean {
  return /[A-Za-z0-9_$]$/.test(before) && /^[A-Za-z0-9_$]/.test(after);
}

/**
 * The indexes of the lines that belong to a matched fenced code block, both
 * delimiter lines included. An unmatched opening fence is not a fence: its lines
 * stay prose, so one dropped closing delimiter cannot silence the rest of a
 * record.
 *
 * @param lines - The record's lines, without newlines.
 * @returns The 0-based indexes of every fenced line.
 */
function fencedLineIndexes(lines: readonly string[]): Set<number> {
  const fenced = new Set<number>();
  let open: { marker: string; length: number; start: number } | null = null;

  for (const [index, line] of lines.entries()) {
    const match = FENCE_LINE.exec(line);
    const run = match?.[1] ?? "";
    const marker = run.slice(0, 1);

    if (open === null) {
      if (match !== null) {
        open = { marker, length: run.length, start: index };
      }
      continue;
    }

    const closes =
      match !== null &&
      marker === open.marker &&
      run.length >= open.length &&
      (match[2] ?? "").trim() === "";

    if (closes) {
      for (let at = open.start; at <= index; at += 1) {
        fenced.add(at);
      }
      open = null;
    }
  }

  return fenced;
}

/**
 * Split one record into the clauses the rule reads.
 *
 * A clause ends at `.`, `;`, `!` or `?`; at a blank line; at a heading line;
 * and at a fenced block's edges. A single line break is a **soft** break:
 * records are hard-wrapped at 100 columns, so a key and its values routinely sit
 * on different lines of one clause and must still be read together. A markdown
 * table row is a clause of its own — its cells are never joined to a
 * neighbouring row's. A `:` ends the clause unless `keepsColon` says it
 * introduces a value list. Fenced lines are code, not prose, and are dropped.
 *
 * @param text - One record's whole markdown.
 * @param keepsColon - Whether the text before a `:` continues the same claim.
 * @returns Every prose clause, in document order.
 */
function clausesOf(text: string, keepsColon: (before: string) => boolean): Clause[] {
  const lines = blankProseQuotations(text).split("\n");
  const fenced = fencedLineIndexes(lines);
  const clauses: Clause[] = [];
  let buffer = "";
  let bufferLine = 1;

  const flush = (): void => {
    const clause = buffer.trim();
    if (clause !== "") {
      clauses.push({ text: clause, line: bufferLine });
    }
    buffer = "";
  };

  for (const [index, line] of lines.entries()) {
    if (fenced.has(index) || line.trim() === "" || HEADING_LINE.test(line)) {
      flush();
      continue;
    }

    if (TABLE_ROW.test(line)) {
      flush();
      bufferLine = index + 1;
      buffer = line;
      flush();
      continue;
    }

    let rest = line;
    for (;;) {
      const boundary = CLAUSE_BOUNDARY.exec(rest);
      if (boundary === null) {
        break;
      }

      const piece = rest.slice(0, boundary.index + boundary[0].length);
      const after = rest.slice(boundary.index + boundary[0].length);
      if (buffer === "") {
        bufferLine = index + 1;
      }

      const continues =
        (boundary[0] === ":" && keepsColon(`${buffer}${rest.slice(0, boundary.index)}`)) ||
        (boundary[0] === "." && dotJoinsName(`${buffer}${rest.slice(0, boundary.index)}`, after));

      if (continues) {
        buffer += piece;
        rest = after;
        continue;
      }

      buffer += piece;
      flush();
      rest = after;
    }

    if (rest.trim() !== "") {
      if (buffer === "") {
        bufferLine = index + 1;
      }
      buffer += `${rest} `;
    }
  }

  flush();

  return clauses;
}

/**
 * Every occurrence of a declared key in `clause`, in text order. A key matches
 * only as a whole name: `PAYMENT_PROVIDER` matches, and a longer identifier that
 * merely contains it does not.
 *
 * @param clause - One clause's text.
 * @param keys - The declared selector names.
 * @returns Each key occurrence with its offset.
 */
function keyOccurrences(clause: string, keys: readonly string[]): { key: string; at: number }[] {
  const found: { key: string; at: number }[] = [];

  for (const key of keys) {
    for (let at = clause.indexOf(key); at !== -1; at = clause.indexOf(key, at + key.length)) {
      if (!isNameChar(clause[at - 1]) && !isNameChar(clause[at + key.length])) {
        found.push({ key, at });
      }
    }
  }

  return found.sort((left, right) => left.at - right.at);
}

/**
 * The declared key nearest to `at` in the clause's own list of key occurrences.
 *
 * @param occurrences - The clause's key occurrences, in text order.
 * @param at - Offset of the value being attributed.
 * @returns The nearest key.
 */
function nearestKey(occurrences: readonly { key: string; at: number }[], at: number): string {
  let best = occurrences[0] as { key: string; at: number };
  for (const occurrence of occurrences) {
    if (Math.abs(occurrence.at - at) < Math.abs(best.at - at)) {
      best = occurrence;
    }
  }

  return best.key;
}

/**
 * The value-shaped candidates a clause names, with the offsets of each spelling.
 *
 * Two spellings are read: an inline code span that is a bare value or a
 * `|`-separated list of them, and a `KEY=value` assignment. A span that is not
 * value-shaped (a path, a count, a sentence) contributes nothing, which is what
 * keeps ordinary prose out of the rule.
 *
 * @param clause - One clause's text.
 * @returns Each candidate value with its spelling's offsets and, when the
 *   spelling names it, its explicit key.
 */
function candidatesOf(clause: string): Candidate[] {
  const candidates: Candidate[] = [];

  for (const match of clause.matchAll(KEY_VALUE)) {
    const key = match[1];
    const value = match[2];
    if (key !== undefined && value !== undefined) {
      const at = match.index;
      candidates.push({ value, at, end: at + match[0].length, key });
    }
  }

  for (const match of clause.matchAll(CODE_SPAN)) {
    const content = (match[1] ?? "").trim();
    const at = match.index;
    const end = at + match[0].length;
    if (BARE_VALUE.test(content)) {
      candidates.push({ value: content, at, end });
      continue;
    }
    const parts = pipeValues(content);
    if (parts !== null) {
      for (const part of parts) {
        candidates.push({ value: part, at, end });
      }
    }
  }

  return candidates;
}

/**
 * Whether a `:` introduces a value list — it follows a declared key, or an
 * admission verb and at most three words ("admits these values:") — instead of
 * ending the clause.
 *
 * @param before - Everything in the clause before the `:`.
 * @param keys - The declared selector names.
 * @returns `true` when the colon belongs to the claim that precedes it.
 */
function colonIntroducesValues(before: string, keys: readonly string[]): boolean {
  const text = before.replace(/`?\s*$/, "");
  if (keys.some((key) => text.endsWith(key) && !isNameChar(text[text.length - key.length - 1]))) {
    return true;
  }

  return new RegExp(`\\b(?:${ADMISSION_VERBS})\\b(?:\\s+[^\\s:]+){0,3}\\s*$`).test(before);
}

/**
 * Whether `text` names a declared key as a property of `PROVIDER_SPECS`.
 *
 * @param text - One clause's text.
 * @param keys - The declared selector names.
 * @returns `true` when `PROVIDER_SPECS.<declared key>` appears in the clause.
 */
function namesProviderSpecs(text: string, keys: readonly string[]): boolean {
  const match = /\bPROVIDER_SPECS\s*\.\s*([A-Z][A-Z0-9_]*)/.exec(text);

  return match !== null && keys.includes(match[1] ?? "");
}

/**
 * Whether a clause presents a key's vocabulary without a present-tense
 * admission verb: a `KEY=value` stamp naming a value the key does not admit,
 * `PROVIDER_SPECS.<key>`, a `|`-table row, a key or admission verb introducing
 * its list with a colon, or a present-tense `reads` report.
 *
 * A historical cue suppresses the whole arm: a clause that says the vocabulary
 * **was** something is not making a present claim, however it spells the values.
 *
 * @param text - One clause's text.
 * @param keys - The declared selector names.
 * @param candidates - The value candidates the clause names.
 * @param valuesByKey - The declared values, by key.
 * @returns `true` when the clause must be read as a present-tense claim.
 */
function presentsVocabulary(
  text: string,
  keys: readonly string[],
  candidates: readonly Candidate[],
  valuesByKey: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  if (HISTORICAL_CUE.test(text)) {
    return false;
  }

  if (namesProviderSpecs(text, keys)) {
    return true;
  }

  if (/^\s*\|/.test(text) || /\breads\b/.test(text)) {
    return true;
  }

  if (keys.some((key) => text.includes(`${key}\`:`) || text.includes(`${key}:`))) {
    return true;
  }

  if (new RegExp(`\\b(?:${ADMISSION_VERBS})\\b[^.;!?:]{0,40}:`).test(text)) {
    return true;
  }

  return candidates.some((candidate) => {
    const key = candidate.key;
    if (key === undefined || !keys.includes(key)) {
      return false;
    }

    return !(valuesByKey.get(key)?.has(candidate.value) ?? false);
  });
}

/**
 * Check that no clause of `records` states, in the present tense, an admitted
 * set for a declared selector that disagrees with `specs`. Pure — it never
 * touches the filesystem, so the rule is testable without fixtures on disk.
 *
 * A clause is a claim when it names a declared key and either carries a
 * present-tense admission verb or presents the key's vocabulary through one of
 * the shapes {@link presentsVocabulary} names; a negated verb ("does not
 * admit", "no longer admits") is not a claim, and neither is a past-tense one
 * (`admitted`, `accepted`). Inside a claim, a `KEY=value` spelling is
 * attributed to its own key and any other value to the nearest key mention; a
 * value that a metalinguistic cue in its own clause governs is a mention, not
 * an admission (see {@link isMention}), so it stays silent while the clause is
 * still counted.
 *
 * @param records - The records to scan, in any order.
 * @param specs - The declared selectors and their admitted values, from
 *   `providerSpecs()` or a narrowed copy of it.
 * @returns `ok: true` with no issues when every claim matches the declaration.
 * @example
 * ```ts
 * checkSelectorVocabulary(
 *   [{ path: "docs/adr/ADR-9001-a.md", text: "`PAYMENT_PROVIDER` admits `memory | stripe`." }], // adr-fixture: synthetic record number
 *   providerSpecs()
 * );
 * // { ok: false, issues: [{ code: "unadmitted-selector-value", key: "PAYMENT_PROVIDER", value: "stripe", … }], … }
 * ```
 */
export function checkSelectorVocabulary(
  records: readonly SourceFileText[],
  specs: readonly ProviderSpec[]
): SelectorVocabularyResult {
  const valuesByKey = new Map(specs.map((spec) => [spec.key, new Set(spec.values)]));
  const keys = specs.map((spec) => spec.key);
  const issues: SelectorVocabularyIssue[] = [];
  const keepsColon = (before: string): boolean => colonIntroducesValues(before, keys);
  let checkedClaims = 0;

  for (const record of records) {
    for (const clause of clausesOf(record.text, keepsColon)) {
      const occurrences = keyOccurrences(clause.text, keys);
      if (occurrences.length === 0) {
        continue;
      }

      const candidates = candidatesOf(clause.text);
      const verbs = [...clause.text.matchAll(PRESENT_ADMISSION)].filter(
        (match) => !NEGATION.test(clause.text.slice(0, match.index))
      );
      if (verbs.length === 0 && !presentsVocabulary(clause.text, keys, candidates, valuesByKey)) {
        continue;
      }

      checkedClaims += 1;
      const reported = new Set<string>();

      for (const candidate of candidates) {
        const before = clause.text.slice(Math.max(0, candidate.at - 32), candidate.at);
        const after = clause.text.slice(candidate.end, candidate.end + 48);
        if (
          EXCLUDED_BEFORE.test(before) ||
          EXCLUDED_AFTER.test(after) ||
          isMention(clause.text, candidate)
        ) {
          continue;
        }

        const key = candidate.key ?? nearestKey(occurrences, candidate.at);
        const admitted = valuesByKey.get(key);
        if (admitted === undefined || admitted.has(candidate.value)) {
          continue;
        }

        const signature = `${key}\u0000${candidate.value}`;
        if (reported.has(signature)) {
          continue;
        }
        reported.add(signature);
        issues.push({
          code: "unadmitted-selector-value",
          file: record.path,
          line: clause.line,
          key,
          value: candidate.value,
        });
      }
    }
  }

  issues.sort(
    (left, right) =>
      compareStrings(left.file, right.file) ||
      left.line - right.line ||
      compareStrings(left.key, right.key) ||
      compareStrings(left.value, right.value)
  );

  return { ok: issues.length === 0, issues, scannedRecords: records.length, checkedClaims };
}

/**
 * Apply {@link checkSelectorVocabulary} to a real working tree: read every
 * in-scope record under `<root>/docs/adr`.
 *
 * The default `specs` is `providerSpecs()`, which parses the declaration out of
 * `apps/web/src/server/config/env.ts`, so the sweep follows the tree it runs in
 * — a worktree, the shared checkout or a CI clone — and a rename lands with no
 * edit to the spec.
 *
 * @param root - Absolute path to the repository root.
 * @returns The same report shape as {@link checkSelectorVocabulary}.
 * @throws If `<root>/docs/adr` cannot be read — a wrong root must fail loudly
 *   instead of sweeping nothing and reporting a vacuous pass.
 */
export function checkRepositorySelectorVocabulary(
  root: string,
  specs: readonly ProviderSpec[] = providerSpecs()
): SelectorVocabularyResult {
  // The directory read comes first on purpose: a bad root throws here, before
  // any record is read, so "nothing to report" can never be a false pass.
  const records: SourceFileText[] = readDirectoryEntries(join(root, "docs/adr"))
    .filter((entry) => entry.isFile() && IN_SCOPE_ADR_NAME_PATTERN.test(entry.name))
    .map((entry) => ({
      path: `docs/adr/${entry.name}`,
      text: readTextFile(join(root, "docs/adr", entry.name)),
    }))
    .sort((left, right) => compareStrings(left.path, right.path));

  return checkSelectorVocabulary(records, specs);
}
