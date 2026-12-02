# ADR-0318 — The merge gate is enforced by the merging agent, not by the branch ruleset

- **Status:** Accepted · **Date:** 2026-11-18 · **Amended:** 2026-12-02 — §Amendment (card `t_8bc0b5cc`): G2 accepts a `CANCELLED` entry superseded by a `SUCCESS` run at the same SHA
- **Card:** board process (`t_b38fd67e`, Medium; the decision was taken on `t_72d33d02` by Ashish, 2026-11-18T13:49Z) · **Branch:** `OP-135-task-agent-merge-gate` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/op135-merge-gate-adr`
- **Lane:** board-wide / process (orchestrator), reserved range `0300`–`0319` · **Consumes:** `0318`
- **Relates to:** [ADR-0305](ADR-0305-ci-evidence-conflicting-pr-suppression.md) (CI evidence is a `pull_request` run on the head SHA; a missing check is never green — the rule this record finally gives an enforcement point), [ADR-0316](ADR-0316-pr-run-pinned-merge-ref-refresh.md) (a `pull_request` run is pinned to its own merge commit: refresh stale evidence by synchronizing, never by `gh run rerun` — the precondition of G6), [ADR-0301](ADR-0301-ci-audit-dev-vs-prod-scope.md) (the blocking `audit` / non-blocking `audit-dev` split), [ADR-0313](ADR-0313-audit-dev-check-run-non-failing.md) (the always-`success` `audit-dev` check-run), [ADR-0307](ADR-0307-unmerged-pr-blocks-card-completion.md) (a card does not complete on an unmerged deliverable)
- **Schema:** n/a · **Contract:** n/a (process rule; no application code)
- **Implementation:** none — no repository-settings change, and no file under `.github/`, `apps/` or `packages/` changes · **Spec:** none (no code, no test)

## Context

Main is protected by exactly one ruleset, and that ruleset does not require a
single check. Measured with `gh api repos/yahodu/openpic-webapp/rulesets/11577307`
at `origin/main` `1167db2d` (2026-11-18):

| Fact                                   | Measured value                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Ruleset                                | `11577307`, `main branch ruleset`, `target: branch`, `enforcement: active`, `conditions.ref_name.include: ~DEFAULT_BRANCH`                   |
| `required_status_checks`               | `[]` — **no check is required to merge**                                                                                                     |
| `strict_required_status_checks_policy` | `true` — vacuous while the required list is empty                                                                                            |
| Other rules                            | `deletion`, `non_fast_forward`, `required_linear_history`, `pull_request` (1 approval, code-owner review, thread resolution), `code_quality` |
| `bypass_actors`                        | Integration `3251029` and User `77051732`, both `bypass_mode: always`                                                                        |
| `current_user_can_bypass`              | `"always"`                                                                                                                                   |
| The identity `gh` authenticates as     | `getwithashish`, `id: 77051732` — the User bypass actor above                                                                                |
| The command merges run                 | `gh pr merge --squash --admin`                                                                                                               |
| `updated_at`                           | `2026-10-01T10:51:33Z` (unchanged by this record)                                                                                            |

The consequence is structural. The only identity that merges a PR here is the
same identity that opens it, so it cannot satisfy the one-reviewer rule and must
merge through `--admin`. That identity is an `always` bypass actor, so it would
pass a `required_status_checks` list the same way: the list would render as
required in the UI and stop nothing at merge time. Adding `audit` and `ci` to it
would produce a gate that _looks_ enforced and is bypassed on every merge.

The decision source (Ashish, 2026-11-18T13:49Z, card `t_72d33d02`) is therefore:
**do not change the repository settings** — the plan does not permit the
strict-validation configuration — and put the gate where the decision is
actually made, in the merging agent. The requirement is one sentence: the agent
that merges must check that all checks are passing before it merges.

The gap this closes is measurable. [ADR-0305](ADR-0305-ci-evidence-conflicting-pr-suppression.md)
already states that a missing check is no evidence, and
[ADR-0316](ADR-0316-pr-run-pinned-merge-ref-refresh.md) already states that a
stale green cannot be refreshed by rerunning it — but neither rule had an
enforcement point. Between them sits the merge: a green with no freshness check,
or a green whose audited tree is not the tree the merge would produce, passes
every existing rule because no rule reads the evidence at merge time. The two
open PRs at this head show both shapes: `#279` carries a full `COMPLETED` /
`SUCCESS` rollup (14 entries), and `#272` answered `mergeable: UNKNOWN` on one
read and `CONFLICTING` / `mergeStateStatus: DIRTY` on every `gh pr view` read
seconds later — which is why condition G1 re-polls instead of reading a single
`UNKNOWN` as a pass.

## Decision

### 1. The merging agent runs the gate on the exact head SHA, immediately before the merge

The gate is a **pre-flight of the merge**, not a CI job and not a repository
setting. Whoever runs `gh pr merge` — an agent or a human — reads the PR's
current head SHA and evaluates the seven conditions below against **that** SHA.
The gate's output is pasted into the PR (body or a comment) before the merge, so
the evidence for the merge lives where the merge is reviewed.

`--admin` is not a gate bypass in this scenario: it exists to bypass the
one-reviewer rule that the sole `gh` identity cannot satisfy by approving its own
PR. **A failed gate is never merged with `--admin`.**

### 2. The seven conditions

- **G1** `mergeable == "MERGEABLE"` and `mergeStateStatus` ∉ {`DIRTY`, `UNKNOWN`}; re-poll up to 5 × 3 s when `UNKNOWN`.
- **G2** every gating name of **G3** has a `COMPLETED` / `SUCCESS` verdict at the head SHA, and no gating name has a `FAILURE`, `PENDING` or `SKIPPED` verdict. A `CANCELLED` entry is not a failure when a `SUCCESS` run of the same workflow exists at the same SHA — a superseded run is not missing evidence, because `.github/workflows/pr_checks.yml` cancels its in-flight run when an `edited` event arrives at the same SHA. A lander that relies on this quotes **both** run ids in the PR.
- **G3** the gating name set is present on the head: `ci`, `audit`, `audit-dev`, `secret-scan`, `lint`, `unit_test`, `test_coverage`, `env-changes`, `validate-branch-name`, `validate-pr-title`, `Assert CI evidence for the pushed head`.
- **G4 (audit freshness)** No commit on `origin/main` in `<merge-base>..origin/main` may touch the **audit input surface** — `pnpm-lock.yaml`, `pnpm-workspace.yaml` (carries `audit.ignore`), `package.json`, `.github/workflows/ci.yml` (carries the `audit`/`audit-dev` jobs and thresholds) — with a commit date _later_ than the head's `audit` check `completedAt`. If one did, the green predates a change in what `audit` means: **STALE**.
- **G5** `git diff --quiet <merge-base> origin/main -- pnpm-lock.yaml pnpm-workspace.yaml package.json .github/workflows/ci.yml` — if false, the merge would change the audited tree, so the head's evidence cannot cover the merge result.
- **G6** on any failure: **do not merge**, do not rebase, do not `gh run rerun`, do not `--admin`. Comment the failing condition on the PR and route — reconcile through the lane owner (merge `origin/main` in, push to re-trigger CI and get a fresh merge ref) or close as superseded.
- **G7** (added 2026-11-24, `ADR-0300` §11 item 28): on an ADR-carrying PR the number the PR adds must be absent from every other open PR head at the merge instant — `docs/CONVENTIONS.md` §9.1.

### 3. The commands (read-only; `gh` and `git` only)

```
N=<pr>; SHA=$(gh pr view "$N" --json headRefOid -q .headRefOid)
gh pr view "$N" --json mergeable,mergeStateStatus
gh pr view "$N" --json statusCheckRollup \
  -q '.statusCheckRollup[] | "\(.name)\t\(.status)\t\(.conclusion)\t\(.completedAt)"'
BASE=$(git merge-base "$SHA" origin/main)
git log --format='%cI %h %s' "$BASE"..origin/main -- \
  pnpm-lock.yaml pnpm-workspace.yaml package.json .github/workflows/ci.yml
git diff --quiet "$BASE" origin/main -- \
  pnpm-lock.yaml pnpm-workspace.yaml package.json .github/workflows/ci.yml && echo G5-pass
```

G1 and G2 are the output of the first two `gh pr view` calls. G3 is read from
the rollup names. G4 is the `git log` output compared against the `audit`
entry's `completedAt` — an empty log passes G4, and a non-empty log whose newest
commit date is older than `completedAt` passes it too. G5 is the printed
`G5-pass`; its absence is a failure, not a warning.

### 4. A failed gate stops the merge and the branch work

A failing condition ends the card's landing step (G6). The response is a PR
comment naming the condition and the value that failed, then a route: the lane
owner merges `origin/main` in and pushes (a new head, a new merge ref, fresh
evidence) or the PR is closed as superseded. Refreshing evidence by rerunning a
check is explicitly excluded — a `pull_request` run replays its own frozen merge
commit ([ADR-0316](ADR-0316-pr-run-pinned-merge-ref-refresh.md)), so a rerun of a
stale green can only turn it red, never make it current.

### 5. What does not change

- No ruleset, protection rule, required check or bypass actor is edited. The
  ruleset must read identically after the gate is adopted —
  `gh api repos/yahodu/openpic-webapp/rulesets/11577307` before and after.
- `.github/workflows/ci_evidence_guard.yml` stays as it is. It is the visibility
  arm (ADR-0305): it annotates a pushed head that has no evidence, and it cannot
  stop a merge made by an `always` bypass actor.
- No application code, no spec and no workflow changes. This record adds a
  process rule, one Definition-of-Done bullet, one line in `AGENTS.md` and one
  checkbox in the PR template.

## Consequences

- Every merge now costs one gate run — two `gh pr view` calls, one
  `git merge-base`, one `git log` and one `git diff` on four paths. Seconds, and
  no network round trip beyond GitHub's own API.
- The evidence for a merge is durable: the printed gate output sits in the PR
  that was merged, so a later reader can re-evaluate the decision against the
  same head SHA instead of trusting the merge.
- The gate replaces nothing. The ruleset still requires linear history, a code
  owner and one approval; `--admin` still bypasses the approval the sole `gh`
  identity cannot give. The seven conditions are added on top, at the one moment
  the bypass actor decides.
- The residual risk is stated plainly: this is a process rule, so a merger that
  does not run it can still merge a red or conflicted PR. That risk is accepted
  by the decision source, because the settings route is out of bounds and would
  be bypassable by the same identity anyway. The mitigation is that every merge
  lane's handoff now has to carry the gate output, so a missing run is visible
  in the record.
- A `BLOCKED` `mergeStateStatus` passes G1 by design (G1 excludes `DIRTY` and
  `UNKNOWN`): `BLOCKED` is the missing-review state that `--admin` exists for, and
  turning it into a failure would make every merge in this repository fail.
- The `audit` freshness rule (G4) is what keeps a green meaningful across a
  dependency change on `main`. It is deliberately narrow — four paths that
  define what `audit` audits — so it does not redden on unrelated trunk work.

## Alternatives considered

- **(a) Add `audit` and `ci` to `required_status_checks`.** Rejected twice over.
  The settings change is out of bounds for the plan that owns this work, and it
  would be ineffective even if it were permitted: the merging identity is an
  `always` bypass actor (`current_user_can_bypass: "always"`), so a required
  check would be enforced on everyone except the one identity that merges. The
  gate would read as enforced in the repository settings and stay bypassable at
  the command line — a worse outcome than an honest process rule.
- **(b) Make the gate a CI job.** Rejected. `.github/workflows/ci_evidence_guard.yml`
  is the right shape and already exists, but a check cannot stop a merge made
  through an `always` bypass: it can only annotate the head. It stays as the
  visibility arm and is not edited here. A job that reports PASS while the merge
  decision ignores it would add a green without adding a gate.
- **(c) Rebase, or `gh run rerun`, to refresh stale evidence.** Rejected as a
  refresh mechanism and as a gate remedy. A `pull_request` run is pinned to the
  merge commit GitHub built for its own event, so a rerun replays a pre-fix tree
  and can manufacture reds ([ADR-0316](ADR-0316-pr-run-pinned-merge-ref-refresh.md),
  card `t_8f0c9915`). Freshness comes from a **synchronize** event — a push, or a
  merge of `origin/main` into the branch — which is exactly what G6 routes to.

## Numbering

Allocated as **`0318`** from the allocator-owned **board-wide / process** range
(`0300`–`0319`) under [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md),
on the value the allocator reserved at card creation. The sweep for `0318` at
`origin/main` `1167db2d` was empty: no `ADR-0318` file on the trunk, in
`git rev-list --objects --all -- docs/adr`, in any live `.worktrees/*/docs/adr`
tree, on a remote head or in an open PR. This record advances the block cell to
`0319`. No number outside `0300`–`0319` is touched.

## Evidence

Measured in this card's run at `origin/main` `1167db2d` (2026-11-18). The ruleset
table in §Context is the raw `gh api repos/yahodu/openpic-webapp/rulesets/11577307`
response; `gh api user` answers `getwithashish` / `77051732`, which is the User
entry in `bypass_actors`.

Where each gating name of G3 comes from (measured in this tree, not inferred
from a check name seen on a PR):

| Gating name                                                                                      | Source                                                                |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `ci`, `audit`, `audit-dev`, `secret-scan`                                                        | `.github/workflows/ci.yml` jobs                                       |
| `lint`, `unit_test`, `test_coverage`, `env-changes`, `validate-branch-name`, `validate-pr-title` | `.github/workflows/pr_checks.yml` jobs                                |
| `Assert CI evidence for the pushed head`                                                         | `.github/workflows/ci_evidence_guard.yml` job `ci-evidence` (`name:`) |

The two open PRs at this head, both untouched by this record:

| PR     | `mergeable`                           | `mergeStateStatus` | Rollup                                                                                                                                        |
| ------ | ------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `#279` | `MERGEABLE`                           | `BLOCKED`          | 14 entries, every one `COMPLETED` / `SUCCESS` — the eleven gating names plus `CodeQL`, `Analyze (actions)`, `Analyze (javascript-typescript)` |
| `#272` | `CONFLICTING` (`UNKNOWN` on one read) | `DIRTY`            | a draft; a `CONFLICTING` branch fails G1, and the single `UNKNOWN` a list read returned is why G1 re-polls                                    |

`#279` is the reference shape a passing head produces: the eleven names of G3 are
all present, and no advisory entry was red either. `#272` is why `UNKNOWN`
is a re-poll rather than a verdict: the same PR answered `UNKNOWN` on one read
and `CONFLICTING` / `DIRTY` on the next, so a single answer is not a measurement
of the merge state — and a gate that read either answer alone would block a good
merge or wave a bad one through.

This record's own PR was merged under the gate it defines; the printed output of
the six conditions as they then stood, for its head SHA, is in that PR's body,
and the merge metadata on card `t_b38fd67e` repeats the verdict.

## Amendment — a superseded `CANCELLED` entry is not a failure (`t_8bc0b5cc`, 2026-12-02)

Decisions 1–5 are unchanged; only G2's wording changed, and no ADR number, ledger
row or other record is touched.

**Defect.** G2 required every rollup entry to be `COMPLETED` / `SUCCESS` and named
`CANCELLED` a failure. `.github/workflows/pr_checks.yml` triggers on
`opened, edited, synchronize, reopened` and holds
`concurrency: group: ${{ github.workflow }}-${{ github.ref }}` with
`cancel-in-progress: true`, so an `edited` event — a retitle, a draft→ready —
cancels the in-flight run for that ref while the head SHA does not change, and
its jobs stay in the rollup as `COMPLETED` / `CANCELLED`. On such a PR the old G2
was unsatisfiable: a lander had to fail a fully green head (G6) or waive the
literal text in silence, and the second is how a gate rots.

**Measurement — PR #1047, head `efede9b1` (squash `4d77827`, 2026-12-02).** The
rollup carried 20 entries: 17 `SUCCESS` and 3 `CANCELLED` — `lint`, `unit_test`,
`test_coverage` — all three from `PR Checks` run **2054**, cancelled at
10:12:10–11Z. The `edited` event at 10:12:07Z started run **2055 at the same
SHA**, whose matching jobs are `SUCCESS` at 10:13:03Z / 10:14:34Z / 10:17:01Z.
Both run numbers come from
`gh api "repos/yahodu/openpic-webapp/actions/runs?head_sha=efede9b1d8c87ea9abb9d6ac015a0da84eda436d"`.

**Precedent — PR #1032**, merged 2026-12-01T08:19:09Z by `getwithashish`, head
`3199c1a4`: six `CANCELLED` rollup entries at that SHA, superseded by the
`SUCCESS` `PR Checks` run 2033 of the same SHA (the cancelled run 2034).

**Rule (G2 as amended).** Every gating name of G3 has a `COMPLETED` / `SUCCESS`
verdict at the head SHA; no gating name has a `FAILURE`, `PENDING` or `SKIPPED`
verdict; and a `CANCELLED` entry is not a failure when a `SUCCESS` run of the same
workflow exists at the same SHA. A lander that relies on the last clause quotes
**both** run ids — the cancelled run and the successful one — in the PR, so the
evidence travels with the merge. `docs/CONVENTIONS.md` §9.1 gains the matching
run-id read, which prints evidence and adds no condition: the gate stays G1–G7.

**Rejected alternative — "tell landers to ignore `CANCELLED`."** Unbounded: it
makes every cancelled entry invisible, so a run cancelled for a real reason — a
cancelled workflow whose replacement never started — passes with no evidence at
all, and a reader of the PR cannot tell a superseded run from a hole. The
accepted rule bounds the exemption to one shape (a `SUCCESS` run of the same
workflow at the same SHA) and makes the lander publish the two run ids.

## Review sign-off (round 1, artifact lens) — 2026-12-02

**Verdict: APPROVED WITH FINDINGS** by `openpic-webapp-reviewer` (card `t_967c10d2`, OP-157 follow-up DOCS). No Critical or High finding. **Nothing in this record is retracted**: §Decision and §Amendment stand as merged, and every figure below was re-measured on `origin/main` instead of taken from the implementer's handoff.

### Scope

- **Two PRs, both merged:** PR #1048 head `c94586b2` → squash `78a50cb1`, tree `73f25daa`, merged 2026-12-02T11:23:56Z; PR #1049 head `ba869a5f` → squash `20090574`, tree `c5894ac3`, merged 2026-12-02T11:34:42Z.
- **Both squashes are ancestors of `origin/main`** (`git merge-base --is-ancestor` exits 0 for each), and the two are linear: `20090574`'s parent is `78a50cb1`, whose parent is `58a42718`.
- **The change is exactly two paths** over `58a42718..20090574`: `docs/CONVENTIONS.md` (`+12/−3`) and this record (`+45/−4`), `git diff --stat` reading `2 files changed, 57 insertions(+), 7 deletions(-)`; no third path moves.
- **No number is minted and the ledger row is byte-identical:** `git diff --stat 78a50cb1^ 78a50cb1 -- docs/adr/README.md` and the same range for `20090574` are both empty, so this record's own row in `docs/adr/README.md` carries no hunk; the trunk `20090574` holds 508 records and the landing base `3b5b419a` holds 510, each with an empty duplicate-number sweep.

### Reproduced, not taken from the handoff

- **The retired prohibition is gone:** the regex the review used — the word `no`, one character, `CANCELLED`, one character — exits 1 on both `docs/CONVENTIONS.md` and this record at `20090574`.
- **Both citations occur once each in both files:** `2054`, `2055`, `#1047` and `#1032` each appear exactly once in `docs/CONVENTIONS.md` and once in this record, so §9.1 and §Amendment point at the same evidence.
- **Formatting:** `prettier --check` is clean on both files at `20090574`.
- **Guards on the trunk:** `adr-gate-conditions` and `adr-numbering` read **50 passed (50)** over 2 files at `20090574` — the same 50 at the landing base `3b5b419a`, where the `adr-*` family reads **477 passed (477)** over 12 files.
- **Every check is `pass` at both heads:** 15 of 15 check-runs `success` and none `CANCELLED` on `c94586b2`, and the same on `ba869a5f`.
- **The measurement is stable from the API, not from the record:** `gh api "repos/yahodu/openpic-webapp/actions/runs?head_sha=efede9b1…"` returns `PR Checks` **2054** `cancelled` 10:11:51Z → 10:12:12Z and **2055** `success` 10:12:07Z → 10:17:02Z, and PR #1032 at head `3199c1a4` (merged 2026-12-01T08:19:09Z) carries **6** `CANCELLED` rollup entries against 15 `SUCCESS`.

### The rollup count is a pre-merge measurement (finding F1 — recorded; nothing above changes)

- **§Amendment's "20 entries: 17 `SUCCESS` and 3 `CANCELLED`" stays as written.** It is the value a lander read before the merge, and an entry created after the merge cannot make it wrong.
- **A re-read of the same head today returns 21 entries: 18 `SUCCESS` and 3 `CANCELLED`.** The extra entry is `notify-discord` from the `Notify Discord on PR Close` workflow — run **886**, created at 10:44:53Z, its check-run written at 10:44:56Z — on `efede9b1`, four and seven seconds after the merge at 10:44:49Z, so it did not exist in any pre-merge read.
- **The stable evidence is the two run ids, not the total.** 2054 is the cancelled run and 2055 the `SUCCESS` run at the same SHA; re-read those two numbers, and the rule holds whatever the rollup grows to.
- **Nothing in §Decision, §Amendment or §9.1 is retracted.** The amended rule reads the gating names and the run ids, and no sentence of it depends on the entry count.

### Findings routed beyond the pinned criteria

- **F2 (Medium) and F3 (Low) → card `t_36539c6c`** (TEST, in flight at the time of writing; cited by card id because its own record may take a number while its PR is open). F2: no guard pins that §9.1 G2 and this record's §2 G2 state one rule — `adr-gate-conditions` pins a stated count and its window (invariant viii), not the clause text, so the two statements can drift apart while both still count seven. F3: the §9.1 run-id read (`gh api "…/actions/runs?head_sha=$SHA"`) is unpinned, so it can be deleted while the prose still demands two run ids in the PR.
- **What the routed guard will pin:** the two G2 bullets asserted against one rule text, and the `actions/runs?head_sha=` read required to survive in the §9.1 command block, so neither clause can be softened without a red spec.
- **F4 (Info) and F5 (Info) — recorded, no card:** the §Evidence sentence lost the clause that G2's stricter reading held (the amended G2 no longer reads every entry, so the clause had to go), and the two G2 bullets are deliberately not byte-identical because §9.1 carries the measurement sentence. Both are behaviour-neutral.

### Post-review status (2026-12-02)

At review time `t_36539c6c` was the only follow-up routed from this sign-off, and no other card was. It has
since landed: PR #1050, head `0da0d4c7` → squash `79d1cf25` (2026-12-02T19:34:45Z), which adds invariant
(ix) — `checkGateRuleParity` in `adr-gate-rule-parity.ts`, pinned by `adr-gate-rule-parity.test.ts` — and
records it as §13 of [ADR-0302](ADR-0302-adr-number-guard-contract.md), the guard's one invariant table.
F2 and F3 are therefore closed by a spec that reddens on drift, not by prose; F4 and F5 stay info-only, and
no finding re-opens the decision. Measured at the landing base `3b5b419a`.
