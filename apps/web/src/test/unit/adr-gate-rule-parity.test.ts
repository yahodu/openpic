/**
 * ADR guard, invariant (ix) — the merge gate's G2 rule is stated in two files,
 * and §9.1's transcript must keep the read that makes the rule checkable (review
 * findings F2 and F3 of the landing reviewed on card `t_8bc0b5cc`). The guard's
 * invariants are tabulated once, in `ADR-0302` (`## Decision`, the invariant
 * table); this file owns one row of it.
 *
 * **Why this exists.** ADR-0318 §2 states the gate's seven conditions and
 * `docs/CONVENTIONS.md` §9.1 restates them for the lander, so G2 has two homes.
 * Invariant (viii) pins only the *count* of conditions and its `G1…Gk`
 * enumeration, so the old "no `CANCELLED`" wording could sit in both files for a
 * day, be unsatisfiable on any edited PR, and leave the suite green. The landing
 * that fixed it (PR [#1048](https://github.com/yahodu/openpic-webapp/pull/1048),
 * PR [#1049](https://github.com/yahodu/openpic-webapp/pull/1049)) had to touch
 * both files in one commit and nothing kept them together afterwards.
 *
 * **Contract pinned here** (RED and GREEN must not diverge):
 *
 * ```
 * interface GateRuleParityIssue {
 *   code: "rule-drift" | "evidence-read-missing" | "duplicate-g2-bullet";
 *   file: string;   // repo-relative POSIX path of the document that lacks it
 *   line: number;   // 1-based G2 bullet line; 0 when the document has none
 *   quoted: string; // the sentence (normalised) or transcript line as written
 * }
 * interface GateRuleParityCheck { file: string; line: number; statement: "g2-rule" | "evidence-read" }
 * interface GateRuleParityResult { ok: boolean; issues: GateRuleParityIssue[]; checked: GateRuleParityCheck[] }
 * checkGateRuleParity(files: SourceFileText[]): GateRuleParityResult
 * checkRepositoryGateRuleParity(root: string): GateRuleParityResult
 * GATE_RULE_SOURCES: readonly string[]
 * ```
 *
 * **The rule.** Each `- **G2** …` bullet is read whole (continuation lines
 * joined), normalised — whitespace runs collapsed, `*` and backticks stripped —
 * and split into sentences. The record's sentences and §9.1's are compared
 * **position by position**: a differing position is one `rule-drift` naming
 * `docs/CONVENTIONS.md` and quoting the record's sentence, because the
 * restatement no longer restates the rule; a sentence §9.1 appends beyond the
 * record's count is allowed **only when it cites a pull request** (`#NNNN`) —
 * the "Measured on PR #1047 … PR #1032 is the standing precedent." sentence —
 * and any other appended sentence is `rule-drift` naming the record. A rewording
 * of G2 therefore has to touch both files in one commit.
 *
 * The second rule: §9.1's gate transcript must carry a line invoking
 * `actions/runs?head_sha=` (the read that produces the two run ids G2's
 * `CANCELLED`-superseded clause demands) and must define `SHA=` before it. The
 * read absent, or before its definition, is `evidence-read-missing` quoting the
 * offending line, or the nearest anchor when the line is gone.
 *
 * **Two shapes that read green without these pins** (both measured on the
 * landing's bytes, card `t_6bff2cfd`):
 *
 *   - The read is recognised by its marker text alone, so the line a careless
 *     comment-out edit leaves behind — `# gh api
 *     "repos/yahodu/openpic-webapp/actions/runs?head_sha=$SHA" \` — satisfies
 *     the rule although a shell comment reads no runs. A commented-out read is
 *     `evidence-read-missing`, reported exactly like a deleted one (quoting the
 *     rollup anchor), and the same document with the markers removed is green.
 *   - Only the **first** `- **G2**` bullet is read, so a duplicated,
 *     contradictory second bullet is invisible although the module's contract
 *     speaks of *every* `- **G2**` bullet. A second bullet is
 *     `duplicate-g2-bullet` against its own document and the extra bullet's
 *     line, in the record and in §9.1 alike. `quoted` is deliberately left
 *     unconstrained for this code: either the duplicated sentence or the bullet
 *     line is a defensible report.
 *
 * **Ordering.** `issues` sort by `file`, then `line`, then `code`, then the
 * quoted text; `checked` by `file`, then `line`, then `statement`. The same bytes
 * produce the same report whatever order the files arrive in.
 *
 * **Green on arrival, load-bearing by probe.** The trunk already states one rule
 * in both files and carries the read, so this spec passes at its head and opens
 * no GREEN sibling. What proves it is not vacuous: separating one G2 sentence
 * between the two documents on a throwaway probe reds the trunk case with an
 * actionable `rule-drift`, and restoring the bytes byte-identically
 * (`sha256` unchanged) reads green again.
 *
 * **Assumptions resolved in this spec** (flagged in the handoff):
 *   - A reworded **shared** clause is reported once, naming
 *     `docs/CONVENTIONS.md`: the record is the rule's home, so a restatement
 *     that no longer states the record's sentence is the defect to repair. A
 *     reworded clause that only §9.1 carries is reported naming the record. The
 *     two directions are pinned by separate cases below.
 *   - "May carry more" is bounded by the pull-request citation: an appended
 *     §9.1 sentence is a measurement only when it names `#NNNN`. Without that
 *     bound the exemption would let any rule-shaped text into §9.1.
 *   - §9.1 ends at the next heading of level 1–3, so a deleted §9.1 transcript
 *     cannot be satisfied by §9.2's own fence (pinned below).
 *   - The read is reported against the **first** line carrying
 *     `actions/runs?head_sha=` and the **first** line carrying `SHA=`; the
 *     transcript is the first fenced block inside §9.1.
 */

import { rmSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { makeTempRepoRoot, repoRoot, tempDirs } from "../helpers/adr-guard-fixtures.js";
import {
  checkGateRuleParity,
  checkRepositoryGateRuleParity,
  GATE_RULE_SOURCES,
} from "../helpers/adr-gate-rule-parity.js";
import type { SourceFileText } from "../helpers/adr-guard-types.js";

/** The three sentences both files must state, in the plain form the report
 * quotes. The normalisation case re-emphasises them inline.
 */
const VERDICT_SENTENCE =
  "every gating name of G3 has a COMPLETED / SUCCESS verdict at the head SHA, and no gating name has a FAILURE, PENDING or SKIPPED verdict.";
const CANCELLED_SENTENCE =
  "A CANCELLED entry is not a failure when a SUCCESS run of the same workflow exists at the same SHA — a superseded run is not missing evidence.";
const RUN_IDS_SENTENCE = "A lander that relies on this quotes both run ids in the PR.";
const RULE_SENTENCES = [VERDICT_SENTENCE, CANCELLED_SENTENCE, RUN_IDS_SENTENCE];

/** §9.1's extra sentence: it cites PRs, so it is a measurement, not rule text. */
const MEASUREMENT_SENTENCE =
  "Measured on PR #1047: `PR Checks` run 2054 was cancelled at 10:12:12Z and run 2055, started at the same head, was `SUCCESS`; PR #1032 is the standing precedent.";

/** §9.1's gate transcript, read off the trunk's `docs/CONVENTIONS.md` §9.1. */
const TRANSCRIPT_LINES = [
  'N=<pr>; SHA=$(gh pr view "$N" --json headRefOid -q .headRefOid)',
  'gh pr view "$N" --json statusCheckRollup \\',
  "  -q '.statusCheckRollup[] | \"\\(.name)\\t\\(.status)\\t\\(.conclusion)\"'",
  "# G2: the run ids behind a CANCELLED entry, so a superseded run can be quoted",
  'gh api "repos/yahodu/openpic-webapp/actions/runs?head_sha=$SHA" \\',
  "  --jq '.workflow_runs[] | \"\\(.run_number)\\t\\(.name)\\t\\(.conclusion)\"'",
];

/** The transcript with the run-id read dropped, as a later edit could leave it. */
const TRANSCRIPT_WITHOUT_READ = [
  TRANSCRIPT_LINES[0] ?? "",
  TRANSCRIPT_LINES[1] ?? "",
  TRANSCRIPT_LINES[2] ?? "",
  TRANSCRIPT_LINES[3] ?? "",
];

/** The transcript with the run-id read moved above its `SHA=` definition. */
const TRANSCRIPT_READ_FIRST = [
  TRANSCRIPT_LINES[4] ?? "",
  TRANSCRIPT_LINES[5] ?? "",
  TRANSCRIPT_LINES[0] ?? "",
  TRANSCRIPT_LINES[1] ?? "",
];

/**
 * The transcript with the run-id read **commented out**: the shell lines are
 * still on the page, each prefixed with `# `, which is what a careless
 * comment-out edit leaves behind. The marker `actions/runs?head_sha=` is still
 * in the fence, the read it names is not.
 */
const TRANSCRIPT_WITH_COMMENTED_READ = [
  ...TRANSCRIPT_LINES.slice(0, 4),
  ...TRANSCRIPT_LINES.slice(4).map((line) => `# ${line}`),
];

/** The clause a duplicated `- **G2**` bullet rewords, so the two copies disagree. */
const DUPLICATE_CLAUSE_SENTENCE =
  "A lander that relies on this quotes the superseding run id in the PR.";

/** The sentences a duplicated `- **G2**` bullet states: the rule, one clause reworded. */
const DUPLICATE_BULLET_SENTENCES = [
  VERDICT_SENTENCE,
  CANCELLED_SENTENCE,
  DUPLICATE_CLAUSE_SENTENCE,
];

/** The 1-based line of the first line carrying `needle`; 0 when absent. */
function lineOf(text: string, needle: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(needle));
  return index + 1;
}

/** The 1-based line of the `occurrence`-th (1-based) line carrying `needle`; 0 when absent. */
function nthLineOf(text: string, needle: string, occurrence: number): number {
  const matching = text
    .split("\n")
    .flatMap((line, index) => (line.includes(needle) ? [index + 1] : []));
  return matching[occurrence - 1] ?? 0;
}

/**
 * §9.1 as `docs/CONVENTIONS.md` writes it: the heading, the `- **G2**` bullet,
 * a `- **G3**` bullet to end it, then the fenced gate transcript.
 *
 * `duplicateG2` adds a second `- **G2**` bullet right after the first — the
 * shape a copy-paste edit leaves when the bullet is duplicated instead of
 * reworded.
 */
function conventionsDocument(
  sentences: readonly string[],
  transcript: readonly string[],
  duplicateG2?: readonly string[]
): string {
  const bullets = [`- **G2** ${sentences.join(" ")}`];
  if (duplicateG2 !== undefined) {
    bullets.push(`- **G2** ${duplicateG2.join(" ")}`);
  }
  return [
    "### 9.1 The merge gate (ADR-0318)",
    "",
    "Before `gh pr merge`, evaluate these conditions against the PR's head SHA:",
    "",
    ...bullets,
    "- **G3** the gating name set is present on the head.",
    "",
    "```",
    ...transcript,
    "```",
  ].join("\n");
}

/**
 * `ADR-0318` §2 as the record writes it: one `- **G2**` line per bullet.
 *
 * `duplicateG2` appends a second `- **G2**` bullet after the conditions, which
 * is what an edit that pastes the bullet twice leaves in the record.
 */
function recordDocument(sentences: readonly string[], duplicateG2?: readonly string[]): string {
  const lines = [
    "### 2. The seven conditions",
    "",
    `- **G2** ${sentences.join(" ")}`,
    "- **G3** the gating name set is present on the head.",
  ];
  if (duplicateG2 !== undefined) {
    lines.push(`- **G2** ${duplicateG2.join(" ")}`);
  }
  return lines.join("\n");
}

const CONVENTIONS_FILE = "docs/CONVENTIONS.md";
const RECORD_FILE = "docs/adr/ADR-0318-agent-enforced-merge-gate.md";

describe("checkGateRuleParity — the two statements of G2", () => {
  it("accepts the two documents when both bullets state the same rule", () => {
    // Arrange — the files are handed in the order that needs a sort, so the
    // `checked` list also pins the report's deterministic order.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES);
    const record = recordDocument(RULE_SENTENCES);
    const files: SourceFileText[] = [
      { path: RECORD_FILE, text: record },
      { path: CONVENTIONS_FILE, text: conventions },
    ];

    // Act
    const report = checkGateRuleParity(files);

    // Assert — every statement the rule evaluated is accounted for: both G2
    // bullets and the transcript's read.
    expect(report).toEqual({
      ok: true,
      issues: [],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        {
          file: RECORD_FILE,
          line: lineOf(record, "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });

  it("accepts a copy that wraps the bullet and re-emphasises the same sentences", () => {
    // Arrange — the same three sentences as `ADR-0318` states them, wrapped over
    // five lines with different indentation, `**G3**` and backticked words. Only
    // the normalisation makes these two bullets equal.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES);
    const record = [
      "### 2. The seven conditions",
      "",
      "- **G2** every gating name of **G3** has a `COMPLETED` / `SUCCESS` verdict at the",
      "      head SHA, and no gating name has a `FAILURE`, `PENDING` or `SKIPPED`",
      "      verdict. A `CANCELLED` entry is not a failure when a `SUCCESS` run of the",
      "      same workflow exists at the same SHA — a superseded run is not missing",
      "      evidence. A lander that relies on this quotes **both** run ids in the PR.",
      "- **G3** the gating name set is present on the head.",
    ].join("\n");

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: record },
    ]);

    // Assert
    expect(report).toEqual({
      ok: true,
      issues: [],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        { file: RECORD_FILE, line: lineOf(record, "- **G2**"), statement: "g2-rule" },
      ],
    });
  });

  it("accepts the measurement sentence §9.1 appends after the rule", () => {
    // Arrange — the trunk's shape: §9.1 carries the rule and then one sentence
    // naming PR #1047 and PR #1032. A measurement may go beyond the record.
    const conventions = conventionsDocument(
      [...RULE_SENTENCES, MEASUREMENT_SENTENCE],
      TRANSCRIPT_LINES
    );

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert
    expect(report).toEqual({
      ok: true,
      issues: [],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        {
          file: RECORD_FILE,
          line: lineOf(recordDocument(RULE_SENTENCES), "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });

  it("reports rule-drift naming docs/CONVENTIONS.md when the record rewords one clause", () => {
    // Arrange — the record now demands "the superseding run id", and §9.1 still
    // states the old rule: the restatement no longer states the record's rule.
    const reworded = "A lander that relies on this quotes the superseding run id in the PR.";
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES);
    const record = recordDocument([VERDICT_SENTENCE, CANCELLED_SENTENCE, reworded]);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: record },
    ]);

    // Assert — the message names the file that has to change and quotes the
    // record's sentence verbatim, normalised.
    expect(report).toEqual({
      ok: false,
      issues: [
        {
          code: "rule-drift",
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          quoted: reworded,
        },
      ],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        { file: RECORD_FILE, line: lineOf(record, "- **G2**"), statement: "g2-rule" },
      ],
    });
  });

  it("reports rule-drift naming the record when §9.1 states a clause the record does not", () => {
    // Arrange — §9.1 grows a second obligation that cites no PR, so it is rule
    // text the record does not state; "may carry more" is bounded by the
    // measurement shape.
    const extra = "A lander must also paste the workflow names in the PR.";
    const conventions = conventionsDocument([...RULE_SENTENCES, extra], TRANSCRIPT_LINES);
    const record = recordDocument(RULE_SENTENCES);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: record },
    ]);

    // Assert
    expect(report).toEqual({
      ok: false,
      issues: [
        {
          code: "rule-drift",
          file: RECORD_FILE,
          line: lineOf(record, "- **G2**"),
          quoted: extra,
        },
      ],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        { file: RECORD_FILE, line: lineOf(record, "- **G2**"), statement: "g2-rule" },
      ],
    });
  });

  it("orders the drift by document and then by the quoted sentence", () => {
    // Arrange — one paired reword plus two appended sentences that cite no PR:
    // three issues across two documents, handed in with the record first.
    const firstExtra = "A lander must quote the workflow names.";
    const secondExtra = "Zero runs is not a verdict.";
    const conventions = conventionsDocument(
      [VERDICT_SENTENCE, RUN_IDS_SENTENCE, firstExtra, secondExtra],
      TRANSCRIPT_LINES
    );
    const record = recordDocument([VERDICT_SENTENCE, CANCELLED_SENTENCE]);

    // Act
    const report = checkGateRuleParity([
      { path: RECORD_FILE, text: record },
      { path: CONVENTIONS_FILE, text: conventions },
    ]);

    // Assert — CONVENTIONS sorts before `docs/adr/…`, and the two record issues
    // sort by their quoted sentence.
    expect(report.issues.map((issue) => [issue.file, issue.quoted])).toEqual([
      [CONVENTIONS_FILE, CANCELLED_SENTENCE],
      [RECORD_FILE, firstExtra],
      [RECORD_FILE, secondExtra],
    ]);
    expect(report.ok).toBe(false);
  });
});

describe("checkGateRuleParity — the evidence read inside §9.1", () => {
  it("reports evidence-read-missing when the transcript drops the run-id read", () => {
    // Arrange — the prose still demands both run ids, the read that produces
    // them is gone.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_WITHOUT_READ);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert — the issue quotes the nearest anchor: the rollup read the run-id
    // read exists to annotate.
    expect(report).toEqual({
      ok: false,
      issues: [
        {
          code: "evidence-read-missing",
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "statusCheckRollup"),
          quoted: 'gh pr view "$N" --json statusCheckRollup \\',
        },
      ],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: RECORD_FILE,
          line: lineOf(recordDocument(RULE_SENTENCES), "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });

  it("reports evidence-read-missing when the read precedes the SHA= definition", () => {
    // Arrange — a transcript that reads the runs before the head it reads them
    // for is defined cannot resolve `$SHA`, so it cannot produce the run ids.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_READ_FIRST);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert — the offending read line is quoted, not the anchor.
    expect(report.issues).toEqual([
      {
        code: "evidence-read-missing",
        file: CONVENTIONS_FILE,
        line: lineOf(conventions, "actions/runs?head_sha="),
        quoted: 'gh api "repos/yahodu/openpic-webapp/actions/runs?head_sha=$SHA" \\',
      },
    ]);
  });

  it("does not read §9.2's transcript when §9.1 carries none", () => {
    // Arrange — §9.1 with the rules but no fence, and a §9.2 whose fence holds a
    // run-id read. A section bound on the next level-2 heading would read that
    // fence and pass.
    const conventions = [
      "### 9.1 The merge gate (ADR-0318)",
      "",
      `- **G2** ${RULE_SENTENCES.join(" ")}`,
      "- **G3** the gating name set is present on the head.",
      "",
      "### 9.2 The post-merge step (ADR-0967)",
      "",
      "```",
      ...TRANSCRIPT_LINES,
      "```",
    ].join("\n");

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert — §9.1 owns no transcript, so the report quotes the heading.
    expect(report).toEqual({
      ok: false,
      issues: [
        {
          code: "evidence-read-missing",
          file: CONVENTIONS_FILE,
          line: 1,
          quoted: "### 9.1 The merge gate (ADR-0318)",
        },
      ],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: RECORD_FILE,
          line: lineOf(recordDocument(RULE_SENTENCES), "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });

  it("reports evidence-read-missing when the run-id read is commented out", () => {
    // Arrange — a comment-out edit leaves the shell lines in place behind a
    // `# ` prefix. The marker text is still on the page, but a comment reads no
    // runs, so the two run ids G2's prose demands cannot be produced.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_WITH_COMMENTED_READ);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert — the same report as a read that was deleted outright: the issue
    // quotes the rollup anchor the run-id read exists to annotate.
    expect(report).toEqual({
      ok: false,
      issues: [
        {
          code: "evidence-read-missing",
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "statusCheckRollup"),
          quoted: 'gh pr view "$N" --json statusCheckRollup \\',
        },
      ],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: RECORD_FILE,
          line: lineOf(recordDocument(RULE_SENTENCES), "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });

  it("accepts the same transcript once the read is not commented out", () => {
    // Arrange — the control for the case above: the same document, with the two
    // `# ` prefixes absent. Nothing else differs, so the pin is about the
    // comment marker and not about the document having changed otherwise.
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: recordDocument(RULE_SENTENCES) },
    ]);

    // Assert — the read is a statement the rule evaluated, at its own line.
    expect(report).toEqual({
      ok: true,
      issues: [],
      checked: [
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "- **G2**"),
          statement: "g2-rule",
        },
        {
          file: CONVENTIONS_FILE,
          line: lineOf(conventions, "actions/runs?head_sha="),
          statement: "evidence-read",
        },
        {
          file: RECORD_FILE,
          line: lineOf(recordDocument(RULE_SENTENCES), "- **G2**"),
          statement: "g2-rule",
        },
      ],
    });
  });
});

describe("checkGateRuleParity — a second G2 bullet", () => {
  it("reports duplicate-g2-bullet for a second bullet in the record", () => {
    // Arrange — the record's §2 grows a second `- **G2**` bullet whose last
    // clause is reworded, so the two copies of the rule disagree. Only the
    // first bullet is read today, so the duplicate is invisible.
    const record = recordDocument(RULE_SENTENCES, DUPLICATE_BULLET_SENTENCES);
    const conventions = conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES);
    const duplicateLine = nthLineOf(record, "- **G2**", 2);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: record },
    ]);

    // Assert — exactly one defect, against the document that states the rule
    // twice and the line of the extra bullet.
    expect(report.issues.map((issue) => issue.code)).toContain("duplicate-g2-bullet");
    expect(report.issues).toHaveLength(1);
    expect(report.issues.map((issue) => [issue.file, issue.line])).toEqual([
      [RECORD_FILE, duplicateLine],
    ]);
    expect(report.ok).toBe(false);
  });

  it("reports duplicate-g2-bullet for a second bullet in §9.1", () => {
    // Arrange — the same duplicated bullet, this time in §9.1, right after the
    // copy that still states the record's rule. Invariant (viii)'s count window
    // does not read this bullet, so only this rule can catch it.
    const conventions = conventionsDocument(
      RULE_SENTENCES,
      TRANSCRIPT_LINES,
      DUPLICATE_BULLET_SENTENCES
    );
    const record = recordDocument(RULE_SENTENCES);
    const duplicateLine = nthLineOf(conventions, "- **G2**", 2);

    // Act
    const report = checkGateRuleParity([
      { path: CONVENTIONS_FILE, text: conventions },
      { path: RECORD_FILE, text: record },
    ]);

    // Assert — exactly one defect, naming the document that restates the rule
    // and the line of the extra bullet.
    expect(report.issues.map((issue) => issue.code)).toContain("duplicate-g2-bullet");
    expect(report.issues).toHaveLength(1);
    expect(report.issues.map((issue) => [issue.file, issue.line])).toEqual([
      [CONVENTIONS_FILE, duplicateLine],
    ]);
    expect(report.ok).toBe(false);
  });
});

describe("checkRepositoryGateRuleParity — the trunk and a probe tree", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads both documents on the trunk and reports them consistent", () => {
    // Act — green on arrival. The `checked` list is what makes the silence mean
    // something: it names both documents read and all three statements
    // evaluated, so a sweep that lost a file, a bullet or the transcript fails
    // here instead of passing vacuously.
    const report = checkRepositoryGateRuleParity(repoRoot);

    // Assert
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
    expect(GATE_RULE_SOURCES).toEqual([CONVENTIONS_FILE, RECORD_FILE]);
    expect(report.checked.map((entry) => [entry.file, entry.statement])).toEqual([
      [CONVENTIONS_FILE, "g2-rule"],
      [CONVENTIONS_FILE, "evidence-read"],
      [RECORD_FILE, "g2-rule"],
    ]);
  });

  it("reports the drift from a tree whose §9.1 copy rewords one clause", () => {
    // Arrange — a throwaway tree carrying the same pair with one clause reworded
    // in §9.1 only, which is what the guard exists to catch.
    const conventions = conventionsDocument(
      [VERDICT_SENTENCE, CANCELLED_SENTENCE, "A lander quotes the run ids in the PR."],
      TRANSCRIPT_LINES
    );
    const root = makeTempRepoRoot({
      [CONVENTIONS_FILE]: conventions,
      [RECORD_FILE]: recordDocument(RULE_SENTENCES),
    });

    // Act
    const report = checkRepositoryGateRuleParity(root);

    // Assert — one defect, naming the file that no longer states the record's
    // sentence.
    expect(report.issues).toEqual([
      {
        code: "rule-drift",
        file: CONVENTIONS_FILE,
        line: lineOf(conventions, "- **G2**"),
        quoted: RUN_IDS_SENTENCE,
      },
    ]);
    expect(report.ok).toBe(false);
  });

  it.each([CONVENTIONS_FILE, RECORD_FILE])(
    "throws an ENOENT error when the tree carries no %s",
    (missingPath) => {
      // Arrange — a wrong root must fail loudly, never pass on the one document
      // it did find.
      const present: Record<string, string> = {
        [CONVENTIONS_FILE]: conventionsDocument(RULE_SENTENCES, TRANSCRIPT_LINES),
        [RECORD_FILE]: recordDocument(RULE_SENTENCES),
      };
      const root = makeTempRepoRoot(
        Object.fromEntries(Object.entries(present).filter(([path]) => path !== missingPath))
      );

      // Act + Assert
      expect(() => checkRepositoryGateRuleParity(root)).toThrow(
        expect.objectContaining({ code: "ENOENT" })
      );
    }
  );
});
