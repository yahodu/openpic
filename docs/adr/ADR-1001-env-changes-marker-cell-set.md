# ADR-1001 — The `env-changes` marker cell is the documented marker set, each optionally followed by U+FE0F

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** kanban card `t_53e963c6` (the TEST half of OP-142, found while landing PR #995); branch `OP-142-task-env-changes-marker-pin`, worktree `/root/openpic/openpic-webapp/.worktrees/t_53e963c6`, off `origin/main` `fb8351cb`
- **Lane:** board-wide / process · **Consumes:** `1001` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). `1000` is not free at this cut: two in-flight OP-142 lanes already hold it (`t_038a90fd`, `ADR-1000-novu-webhook-verification-port-seam.md`; `t_4bd8b1cc`, `ADR-1000-op142-selector-adapter-correspondence-pins.md`). The four pool-mirror cells that read `1000` (`board-wide / process`, `OP-129 attendee identity lane`, `OP-136 jobs lane`, `unallocated (future lanes)`) advance to `1002`; no cell is lowered and no range is re-cut
- **Relates to:** [ADR-0303](ADR-0303-workflow-shell-safety-guard.md) (the `pr_checks.yml` guard precedent), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md), `apps/web/src/test/unit/env-changes-marker-cell.test.ts`, `apps/web/src/test/unit/workflow-shell-safety.test.ts`, `.github/pull_request_template.md`

## Context

`.github/workflows/pr_checks.yml` refuses a PR that changed `.env.example` without documenting the
change in the `🔐 Environment Variables` table. Its third guard (line 147) decides that with one
PCRE test over the PR body:

```sh
if ! echo "$PR_BODY" | grep -qP '\|\s*[➕❌✏️]\s*\|'; then
```

The third class member is `✏️` — U+270F PLUS U+FE0F VARIATION SELECTOR-16 — and the cell frame is
`\|`, `\s*`, marker, `\s*`, `\|`. **`\s` cannot consume U+FE0F**: it is a combining mark, not
whitespace. The job's own guidance line (line 149) tells the operator to write exactly that glyph
(`Use ➕ for added, ❌ for removed, ✏️ for modified.`), and `.github/pull_request_template.md` ships
the table the operator fills in, so the predicate and the documented marker set disagree.

Measured, 2026-11-30:

- **In CI**, on PR #995 with a complete and correct table — run `46362183459`, job `141659604583`:
  `2026-11-30T05:49:55.1887986Z ❌ No documented env variable changes found in the table.` The PR
  passed only after its body was edited to a bare `✏`, a workaround an operator writing a normal PR
  does not know to apply.
- **Locally**, `grep -qP` on the same bytes: a table row whose status cell is `✏️` does not match;
  the same row with a bare `✏` matches; a row with `❌` matches. The defect is exactly one code point
  wide, and it hits only the marker documented for "modified".
- Nothing in the repository pins the accepted marker set, so the defect was invisible until a PR
  body happened to use the glyph the template documents.

## Decision

**P1 — the accepted marker cell set is `➕` (U+2795), `❌` (U+274C) and `✏` (U+270F), each
optionally followed by U+FE0F.** The predicate must accept all six forms and stay anchored to a
whole table cell. The one-character-class repair satisfies this — `\|\s*[➕❌✏]️?\s*\|` — but the
decision is the behaviour, not that spelling.

**P2 — the negative side of the set is part of the contract.** A table header row, a delimiter row,
an undocumented marker (`✅` U+2705) and an empty status cell stay rejected, and the job's own prose
sentence about the markers must not satisfy the predicate. The guard exists to catch an undocumented
env change; a predicate that accepts any cell would pass a PR with an empty table.

**P3 — the spec evaluates the workflow's own pattern.** `apps/web/src/test/unit/env-changes-marker-cell.test.ts`
reads `pr_checks.yml`, extracts the single-quoted argument of the `-qP` invocation **inside the
`env-changes` job block** (so a `-qP` added to another job cannot be mistaken for this contract)
and applies that string to fixture PR bodies. So the GREEN fix edits the workflow only, the spec
turns green without being touched, and any later drift of the pattern reddens the spec again.

**P4 — the evaluation engine is chosen by measurement, not by assumption.** `grep -P` and an
ECMAScript `RegExp` are different engines, so the translation was measured before it was relied on:
on 11 fixture rows (all six marker/U+FE0F combinations, the header, the delimiter, the guidance
prose, a `✅` cell and an empty cell) `grep -qP pattern` and `new RegExp(pattern, "u").test(row)`
returned the same verdict on every one. The fixtures pad with U+0020 only, so the two engines' `\s`
sets (ECMA adds U+00A0, U+FEFF and the Unicode space separators) cannot disagree here. The cost is
one standing requirement on the workflow: its pattern stays representable as an ECMAScript `RegExp`
— no PCRE-only construct — which the one-character-class repair satisfies.

## Consequences

- The GREEN card edits one character class in `.github/workflows/pr_checks.yml` and nothing else.
  This card does not touch the workflow: it delivers the RED spec, and the satisfiability probe below
  restored the file byte-identically (`sha256 87d17a6b49e17c72a91314e5d9995c7d53977528a7b5217f2704f06e4fdeb12d`).
- RED, measured on the same defect: `Tests 4 failed | 9 passed (13)` — the three `… + U+FE0F` marker
  cases (`➕️`, `❌️`, `✏️`) and the full-body case that writes the template's `✏️`, each
  `AssertionError: expected false to be true`. The bare markers and the five negative cases pass on
  the defect, which is the honest split: the defect is the variation selector, not the marker set.
- Satisfiability, measured with the candidate repair applied to a throwaway copy of the workflow: all
  `13 passed (13)`, and GNU `grep -qP` on the repaired pattern accepted the same six marker rows and
  rejected the same five non-marker lines. The RED is therefore satisfiable by the prescribed fix and
  cannot be satisfied by loosening P2.
- Landed by the GREEN card `t_fc369c89` on this same branch (PR [#1000](https://github.com/yahodu/openpic-webapp/pull/1000)):
  the class is `[\u2795\u274c\u270f]` with an optional U+FE0F, and neither the job's guidance line nor
  `.github/pull_request_template.md` changed. Measured at that head: focused `13 passed (13)` and GNU
  `grep -qP` accepting the six marker rows and rejecting the five non-marker lines.
- Two `eslint` warnings ship with the spec — `security/detect-non-literal-fs-filename` (the
  repository-file read every tree-scanning spec carries, e.g. `readme-badges.test.ts`) and
  `security/detect-non-literal-regexp` (precedent: `apps/web/src/test/helpers/plan-name-scan.ts:64`).
  Both are warnings, and `eslint` exits `0`.
- Not pinned, deliberately: that the guidance sentence and the predicate stay _lexically_ identical
  (only the extracted pattern's behaviour is pinned, so a GREEN may reword the guidance), and the
  job's other two guards (the `No env changes` placeholder and the section heading).
- If a later lane rewrites this job, the pattern must keep a `-qP '<pattern>'` invocation. The spec
  fails loudly, naming that requirement, rather than silently skipping.

## Rejected alternatives

- **Assert on a hard-coded copy of the pattern inside the spec.** Rejected: the spec would pin a
  string it owns rather than the workflow, so the GREEN would have to edit test and workflow together
  — the classic test-and-code change — and no regression alarm would survive.
- **Run `grep -qP` as a subprocess from the spec.** Rejected: the most faithful engine, but the
  `unit` project is hermetic and cross-platform, GNU `grep -P` is absent on macOS/BSD development
  machines, and a missing binary would fail the suite for a reason unrelated to the contract. P4
  shows the in-process engine agrees with GNU `grep` on every fixture this contract cares about.
- **Change the template and the guidance line to a bare `✏`.** Rejected: it normalizes the operator's
  input instead of the predicate, so every existing PR body and every editor that emits U+FE0F stays
  rejected — the workaround #995 needed, encoded as policy.
- **Widen the predicate to any non-empty cell (`\|[^|]+\|`).** Rejected: it destroys the guard P2
  describes; a PR with a header and delimiter row and no documented variable would pass.
- **Pin the guidance sentence lexically.** Rejected: over-pins prose that reviewers legitimately
  reword, and it does not add behaviour the six marker cases do not already pin.
