/**
 * ADR guard, invariant (ix) — the merge gate's **G2** rule is stated twice, and
 * the evidence read that makes it checkable must survive. The guard's
 * invariants are tabulated once, in `0302` (`## Decision`, the invariant table),
 * and that row is this invariant's whole decision record: the rule below states
 * it.
 *
 * **Why this exists.** ADR-0318 §2 states the merge gate's seven conditions and
 * `docs/CONVENTIONS.md` §9.1 restates them for the lander, so G2 has **two**
 * homes. The landing that closed the old "no `CANCELLED`" wording (PR #1048
 * squash `78a50cb1`, PR #1049 squash `20090574`, card `t_8bc0b5cc`) had to touch
 * both files in one commit, and nothing kept them together: invariant (viii)
 * reads only the *count* of conditions and its `G1…Gk` enumeration, never the
 * **text** of a condition. Two statements of one rule can therefore disagree
 * again — the exact failure the landing was written to end — and a lander who
 * reads the stale copy skips the gate the other copy demands.
 *
 * The same transcript hole is the second check: G2 accepts a `CANCELLED` entry
 * only when a `SUCCESS` run of the same workflow exists at the same SHA, and the
 * lander proves that by quoting **both** run ids. The read that produces those
 * ids is one line of §9.1's command transcript
 * (`gh api "repos/…/actions/runs?head_sha=$SHA" …`); drop that line while the
 * prose still demands two run ids and the clause becomes unverifiable with a
 * green suite.
 *
 * **A comment is not evidence.** A transcript line whose trimmed text starts
 * with `#` reads nothing: a comment-out edit leaves the marker text on the page
 * behind a `# ` prefix, so the read, the `SHA=` definition and the absent-read
 * anchor are all resolved against non-comment lines only.
 *
 * **A second bullet is a defect.** Each document is swept for every
 * `- **G2**` bullet. The parity comparison uses the first, and each extra bullet
 * is one `duplicate-g2-bullet` against its own document and its own line, so a
 * pasted-twice bullet cannot hide behind the first.
 *
 * **The two rules.**
 *
 * 1. **Parity of the G2 rule.** The `- **G2** …` bullet of §9.1 and the
 *    `- **G2** …` bullet of ADR-0318 §2 are normalised (continuation lines
 *    joined, every whitespace run collapsed to one space, `*` and backticks
 *    stripped, the `- G2` list marker removed) and split into sentences. The
 *    sentences must then agree **position by position**: sentence `i` of the
 *    record must be sentence `i` of §9.1, and §9.1 may append sentences the
 *    record does not state **only when they cite a pull request** (`#NNNN`) —
 *    the measurements the conventions may carry beyond the rule
 *    ("Measured on PR #1047: … PR #1032 is the standing precedent."). A
 *    mismatch is `rule-drift`, quoting the sentence and naming the document that
 *    lacks it: a record sentence §9.1 does not state names §9.1, and an appended
 *    §9.1 sentence that is not a measurement names the record. The contract is
 *    deliberate — a future rewording of G2 must touch both files in one commit —
 *    and the sentence-by-sentence (not merely set-shaped) comparison is what
 *    makes a reordering visible too.
 * 2. **The evidence read.** §9.1's gate transcript must carry a line invoking
 *    `actions/runs?head_sha=` and must define `SHA=` **before** it, because the
 *    read cannot resolve a head that is not yet defined. A read that is absent,
 *    or that appears before its definition, is `evidence-read-missing`: either
 *    way the transcript cannot produce the run ids G2's prose demands.
 *
 * **What a report can be trusted to mean.** `checked` lists every statement the
 * rule evaluated — one `g2-rule` entry per document that carries a `- **G2**`
 * bullet (even when it carries several: only the bullet that was compared is a
 * check) and one `evidence-read` entry per transcript read — so a sweep that
 * lost a document, a bullet or the transcript shows up as a shorter list instead
 * of as a silent green. `ok === (issues.length === 0)`,
 * and both lists are ordered by `file`, then `line`, then (`statement`/`code`),
 * then the quoted text, so the same bytes produce the same report whatever order
 * the files arrive in.
 *
 * See {@link checkGateRuleParity} and {@link checkRepositoryGateRuleParity}.
 */

import { join } from "node:path";

import type { SourceFileText } from "./adr-guard-types.js";
import { compareStrings } from "./adr-guard-types.js";
import { readTextFile } from "./adr-source-references.js";

/**
 * One defect the invariant reports.
 *
 * `rule-drift` — one document states the G2 rule and the other does not state
 * the same sentence at the same position (or appends a sentence that is not a
 * measurement). `evidence-read-missing` — §9.1's gate transcript carries no
 * `actions/runs?head_sha=` read (a commented-out read is no read), or carries it
 * before its `SHA=` definition, so the run ids G2's prose demands cannot be
 * produced. `duplicate-g2-bullet` — the document carries a second `- **G2**`
 * bullet beyond the first, which is the one compared; a duplicated,
 * contradictory copy would otherwise sit in the document unread. `file` names
 * the document that lacks the statement and `line` is its 1-based `- **G2**`
 * bullet line (0 when that document carries no bullet at all), except for
 * `evidence-read-missing`, whose `file` is always §9.1's document and whose
 * `line` is the offending read line or, when the read is absent, the anchor
 * line that was quoted instead, and for `duplicate-g2-bullet`, whose `line` is
 * the extra bullet's own line.
 */
export interface GateRuleParityIssue {
  /** The defect family; the discriminant for this issue family. */
  code: "rule-drift" | "evidence-read-missing" | "duplicate-g2-bullet";

  /** Repo-relative POSIX path of the document that lacks the statement. */
  file: string;

  /** 1-based line of the offending statement, or 0 when there is no bullet. */
  line: number;

  /** The sentence (normalised) or transcript line as written. */
  quoted: string;
}

/**
 * One statement the rule evaluated: a `- **G2**` bullet, or the run-id read
 * inside §9.1's gate transcript.
 *
 * A statement that is missing produces an issue and no entry, so an entry here
 * is the proof that the rule really read that surface.
 */
export interface GateRuleParityCheck {
  /** Repo-relative POSIX path of the document read. */
  file: string;

  /** 1-based line of the bullet, or of the run-id read. */
  line: number;

  /** Which statement this entry accounts for. */
  statement: "g2-rule" | "evidence-read";
}

/** The report shape returned by both entry points. */
export interface GateRuleParityResult {
  /** `true` exactly when {@link GateRuleParityResult.issues} is empty. */
  ok: boolean;

  /**
   * The defects found, deterministically ordered: file, then line, then code,
   * then the quoted text.
   */
  issues: GateRuleParityIssue[];

  /**
   * Every statement the rule evaluated, ordered like the issues. A caller that
   * expects both G2 bullets and the transcript pins this list so silence can
   * never be a vacuous pass.
   */
  checked: GateRuleParityCheck[];
}

/** The document that restates the gate for the lander (`docs/CONVENTIONS.md` §9.1). */
const CONVENTIONS_PATH = "docs/CONVENTIONS.md";

/** The record that owns the gate's decision (`ADR-0318` §2). */
const RECORD_PATH = "docs/adr/ADR-0318-agent-enforced-merge-gate.md";

/**
 * The two documents that state the merge gate's G2 rule. Both are read whole —
 * every `- **G2**` bullet and the gate transcript — and no other file is read at
 * all.
 */
export const GATE_RULE_SOURCES: readonly string[] = [CONVENTIONS_PATH, RECORD_PATH];

/** The heading that opens the section carrying the bullet, per document. */
const SECTION_HEADING: Readonly<Record<string, string>> = {
  [CONVENTIONS_PATH]: "### 9.1 ",
  [RECORD_PATH]: "### 2. ",
};

/**
 * A `- **G2**` bullet, wherever in the document it sits. The leading indent is
 * tolerated; the bold gate token is what identifies the bullet.
 */
const G2_BULLET_PATTERN = /^\s*-\s+\*\*G2\*\*/;

/** A line that opens a new markdown block, so a bullet ends before it. */
const BLOCK_START_PATTERN = /^\s*(?:[-*]\s|\||#|```)/;

/** A heading that closes the section the bullet was read from. */
const SECTION_END_PATTERN = /^#{1,3}\s/;

/** A pull-request citation: the shape that marks a §9.1 measurement sentence. */
const PULL_REQUEST_CITATION_PATTERN = /#\d+/;

/** The run-id read G2's `CANCELLED`-superseded clause needs. */
const RUN_ID_READ_MARKER = "actions/runs?head_sha=";

/** The head-SHA definition the run-id read resolves. */
const SHA_DEFINITION_MARKER = "SHA=";

/** The rollup read the run-id read annotates. */
const ROLLUP_READ_MARKER = "statusCheckRollup";

/** The file name of `path`, POSIX separators only. */
function baseNameOf(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? "";
}

/** Order issues: file, then line, then code, then the quoted text. */
function compareIssues(left: GateRuleParityIssue, right: GateRuleParityIssue): number {
  const byFile = compareStrings(left.file, right.file);
  if (byFile !== 0) {
    return byFile;
  }
  if (left.line !== right.line) {
    return left.line - right.line;
  }
  const byCode = compareStrings(left.code, right.code);
  if (byCode !== 0) {
    return byCode;
  }
  return compareStrings(left.quoted, right.quoted);
}

/** Order checks: file, then line, then the statement name. */
function compareChecks(left: GateRuleParityCheck, right: GateRuleParityCheck): number {
  const byFile = compareStrings(left.file, right.file);
  if (byFile !== 0) {
    return byFile;
  }
  if (left.line !== right.line) {
    return left.line - right.line;
  }
  return compareStrings(left.statement, right.statement);
}

/**
 * A located section of a document: the index of its heading and the index of the
 * line that ends it (one past the last line when no heading follows).
 *
 * The bound is every heading of level 1–3 **outside a fenced block**, so §9.1
 * stops at §9.2 and ADR-0318 §2 stops at §3, while the `# G2: …` shell comment
 * inside §9.1's own transcript is not read as a heading. Widening it to the next
 * level-2 heading would let §9.1's transcript read be satisfied by §9.2's fence
 * when §9.1's own fence is gone.
 */
function sectionBoundsOf(
  lines: readonly string[],
  headingPrefix: string
): { readonly start: number; readonly end: number } | null {
  const start = lines.findIndex((line) => line.startsWith(headingPrefix));
  if (start < 0) {
    return null;
  }
  let insideFence = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().startsWith("```")) {
      insideFence = !insideFence;
      continue;
    }
    if (index > start && !insideFence && SECTION_END_PATTERN.test(line)) {
      return { start, end: index };
    }
  }
  return { start, end: lines.length };
}

/**
 * Every `- **G2**` bullet inside a section, in document order: each bullet's own
 * line plus every indented continuation line, stopping at a blank line or the
 * next block.
 */
function g2BulletsOf(
  lines: readonly string[],
  section: { readonly start: number; readonly end: number }
): { readonly line: number; readonly parts: string[] }[] {
  const bullets: { readonly line: number; readonly parts: string[] }[] = [];
  for (let start = section.start; start < section.end; start += 1) {
    const first = lines[start];
    if (first === undefined || !G2_BULLET_PATTERN.test(first)) {
      continue;
    }
    const parts: string[] = [first];
    for (let index = start + 1; index < section.end; index += 1) {
      const line = lines[index];
      if (line === undefined || line.trim() === "" || BLOCK_START_PATTERN.test(line)) {
        break;
      }
      parts.push(line);
    }
    bullets.push({ line: start + 1, parts });
  }
  return bullets;
}

/**
 * The bullet as one normalised sentence stream: continuation lines joined,
 * whitespace collapsed, `*` and backticks stripped, the `- G2` marker removed.
 */
function normalizeBullet(parts: readonly string[]): string {
  return parts
    .map((part) => part.trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/[*`]/g, "")
    .replace(/^-\s*G2\s+/, "")
    .trim();
}

/** Split a normalised bullet into sentences on terminal punctuation and space. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");
}

/** One line of §9.1's gate transcript, with its 1-based document line. */
interface TranscriptLine {
  readonly line: number;
  readonly text: string;
}

/**
 * The lines of the first fenced block inside the section, with their absolute
 * line numbers. `null` when the section carries no fence.
 */
function transcriptLinesOf(
  lines: readonly string[],
  section: { readonly start: number; readonly end: number }
): TranscriptLine[] | null {
  const open = lines.findIndex(
    (line, index) => index >= section.start && index < section.end && line.trim() === "```"
  );
  if (open < 0) {
    return null;
  }
  const transcript: TranscriptLine[] = [];
  for (let index = open + 1; index < section.end; index += 1) {
    const line = lines[index];
    if (line === undefined || line.trim() === "```") {
      break;
    }
    transcript.push({ line: index + 1, text: line });
  }
  return transcript;
}

/** A shell comment inside the transcript reads nothing, so it is not evidence. */
function isEvidenceLine(entry: TranscriptLine): boolean {
  return !entry.text.trim().startsWith("#");
}

/** The entry whose text carries `needle`, or `undefined`; comments never match. */
function firstLineCarrying(
  transcript: readonly TranscriptLine[],
  needle: string
): TranscriptLine | undefined {
  return transcript.find((entry) => isEvidenceLine(entry) && entry.text.includes(needle));
}

/**
 * The line an absent run-id read is reported against: the rollup read the
 * run-id read exists to annotate, then the `SHA=` definition, then the
 * transcript's first non-comment line, then the section's first line.
 */
function anchorOf(
  transcript: readonly TranscriptLine[],
  lines: readonly string[],
  sectionStart: number
): { readonly line: number; readonly text: string } {
  const anchor =
    firstLineCarrying(transcript, ROLLUP_READ_MARKER) ??
    firstLineCarrying(transcript, SHA_DEFINITION_MARKER) ??
    transcript[0];
  if (anchor !== undefined) {
    return { line: anchor.line, text: anchor.text };
  }
  return { line: sectionStart + 1, text: lines[sectionStart] ?? "" };
}

/** The report both entry points return, built from two ordered lists. */
function reportOf(
  issues: GateRuleParityIssue[],
  checks: GateRuleParityCheck[]
): GateRuleParityResult {
  issues.sort(compareIssues);
  checks.sort(compareChecks);
  return { ok: issues.length === 0, issues, checked: checks };
}

/**
 * Check that the two statements of the merge gate's G2 rule agree, and that
 * §9.1's transcript still carries the read that makes G2 checkable. Pure — it
 * never touches the filesystem, so the rule is testable without fixtures on
 * disk.
 *
 * The two documents are identified by name: `CONVENTIONS.md` is the restatement
 * §9.1 owns, and `ADR-0318-*.md` is the record §2 owns. A file that matches
 * neither is ignored — a report that carried it would claim a comparison it did
 * not make — and a document that is absent from `files` is reported as lacking
 * every statement the other one makes, never as a pass.
 *
 * @param files - The markdown documents to read, in any order.
 * @returns The report; `ok` is true when `issues` is empty.
 * @example
 * ```ts
 * checkGateRuleParity([
 *   { path: "docs/CONVENTIONS.md", text: "### 9.1 …\n\n- **G2** every gating name …\n" },
 *   { path: "docs/adr/ADR-0318-agent-enforced-merge-gate.md", text: "### 2. …\n\n- **G2** every gating name …\n" },
 * ]);
 * // { ok: true, issues: [], checked: [ … ] }
 * ```
 */
export function checkGateRuleParity(files: SourceFileText[]): GateRuleParityResult {
  const issues: GateRuleParityIssue[] = [];
  const checks: GateRuleParityCheck[] = [];

  const conventions = files.find((file) => baseNameOf(file.path) === "CONVENTIONS.md");
  const record = files.find((file) => /^ADR-0318-[a-z0-9-]+\.md$/.test(baseNameOf(file.path)));

  const conventionsLines = conventions?.text.split("\n") ?? [];
  const recordLines = record?.text.split("\n") ?? [];

  const conventionsPath = conventions?.path ?? CONVENTIONS_PATH;
  const recordPath = record?.path ?? RECORD_PATH;

  const conventionsSection = sectionBoundsOf(
    conventionsLines,
    SECTION_HEADING[CONVENTIONS_PATH] ?? ""
  );
  const recordSection = sectionBoundsOf(recordLines, SECTION_HEADING[RECORD_PATH] ?? "");

  const conventionsBullets =
    conventionsSection === null ? [] : g2BulletsOf(conventionsLines, conventionsSection);
  const recordBullets = recordSection === null ? [] : g2BulletsOf(recordLines, recordSection);

  const conventionsBullet = conventionsBullets[0] ?? null;
  const recordBullet = recordBullets[0] ?? null;

  for (const extra of conventionsBullets.slice(1)) {
    issues.push({
      code: "duplicate-g2-bullet",
      file: conventionsPath,
      line: extra.line,
      quoted: normalizeBullet(extra.parts),
    });
  }
  for (const extra of recordBullets.slice(1)) {
    issues.push({
      code: "duplicate-g2-bullet",
      file: recordPath,
      line: extra.line,
      quoted: normalizeBullet(extra.parts),
    });
  }

  const conventionsSentences = sentencesOf(normalizeBullet(conventionsBullet?.parts ?? []));
  const recordSentences = sentencesOf(normalizeBullet(recordBullet?.parts ?? []));

  const conventionsBulletLine = conventionsBullet?.line ?? 0;
  const recordBulletLine = recordBullet?.line ?? 0;

  if (conventionsBullet !== null) {
    checks.push({ file: conventionsPath, line: conventionsBulletLine, statement: "g2-rule" });
  }
  if (recordBullet !== null) {
    checks.push({ file: recordPath, line: recordBulletLine, statement: "g2-rule" });
  }

  const paired = Math.min(conventionsSentences.length, recordSentences.length);
  for (let index = 0; index < paired; index += 1) {
    const stated = recordSentences[index] ?? "";
    if ((conventionsSentences[index] ?? "") !== stated) {
      issues.push({
        code: "rule-drift",
        file: conventionsPath,
        line: conventionsBulletLine,
        quoted: stated,
      });
    }
  }
  for (let index = paired; index < recordSentences.length; index += 1) {
    issues.push({
      code: "rule-drift",
      file: conventionsPath,
      line: conventionsBulletLine,
      quoted: recordSentences[index] ?? "",
    });
  }
  for (let index = paired; index < conventionsSentences.length; index += 1) {
    const extra = conventionsSentences[index] ?? "";
    if (!PULL_REQUEST_CITATION_PATTERN.test(extra)) {
      issues.push({
        code: "rule-drift",
        file: recordPath,
        line: recordBulletLine,
        quoted: extra,
      });
    }
  }

  if (conventionsSection === null) {
    issues.push({
      code: "evidence-read-missing",
      file: conventionsPath,
      line: 0,
      quoted: SECTION_HEADING[CONVENTIONS_PATH] ?? "",
    });
  } else {
    const transcript = transcriptLinesOf(conventionsLines, conventionsSection);
    if (transcript === null) {
      issues.push({
        code: "evidence-read-missing",
        file: conventionsPath,
        line: conventionsSection.start + 1,
        quoted: conventionsLines[conventionsSection.start]?.trim() ?? "",
      });
    } else {
      const readLine = firstLineCarrying(transcript, RUN_ID_READ_MARKER);
      const shaLine = firstLineCarrying(transcript, SHA_DEFINITION_MARKER);
      if (readLine === undefined) {
        const anchor = anchorOf(
          transcript.filter(isEvidenceLine),
          conventionsLines,
          conventionsSection.start
        );
        issues.push({
          code: "evidence-read-missing",
          file: conventionsPath,
          line: anchor.line,
          quoted: anchor.text.trim(),
        });
      } else if (shaLine === undefined || shaLine.line > readLine.line) {
        issues.push({
          code: "evidence-read-missing",
          file: conventionsPath,
          line: readLine.line,
          quoted: readLine.text.trim(),
        });
      } else {
        checks.push({ file: conventionsPath, line: readLine.line, statement: "evidence-read" });
      }
    }
  }

  return reportOf(issues, checks);
}

/**
 * Apply {@link checkGateRuleParity} to a real working tree: read §9.1 of
 * `docs/CONVENTIONS.md` and §2 of
 * `docs/adr/ADR-0318-agent-enforced-merge-gate.md`.
 *
 * No third file is read and no directory is walked, so the report cannot be
 * widened or slowed by the tree's size. Nothing about the rule's wording is
 * hardcoded, so the pin follows the tree it runs in.
 *
 * @param root - Absolute path to the repository root.
 * @returns The same report as {@link checkGateRuleParity}.
 * @throws If either document is missing: a wrong root must fail loudly instead
 * of reading one document and reporting a vacuous pass.
 */
export function checkRepositoryGateRuleParity(root: string): GateRuleParityResult {
  const files: SourceFileText[] = GATE_RULE_SOURCES.map((path) => ({
    path,
    text: readTextFile(join(root, path)),
  }));

  return checkGateRuleParity(files);
}
