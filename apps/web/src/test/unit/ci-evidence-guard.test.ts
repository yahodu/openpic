import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  CI_EVIDENCE_GUARD_WORKFLOW,
  extractRunBodies,
  inspectCiEvidenceGuard,
  loadCiEvidenceGuardSource,
} from "../helpers/ci-evidence-guard.js";

/**
 * Unit contract — `src/test/helpers/ci-evidence-guard.ts` (OP-101 card
 * `t_fe3b946f`, the RED half of the `t_fe3b946f`/`t_22f95e1f` TDD pair).
 *
 * **Why this exists.** GitHub creates **no `pull_request` workflow run while a
 * PR has a merge conflict**. `CI` and `PR Checks` both trigger on
 * `pull_request`, so a lane head whose PR conflicts with `main` gets **no run at
 * all**; the only checks left are CodeQL *default setup* runs
 * (`event=dynamic`, push-triggered, not conflict-suppressed) — three green
 * checks, so the head **reads green** although the suite never ran. The eight
 * closed draft branches each hit this: every one conflicted on
 * `docs/adr/README.md`, and `main` has no required status checks to catch it.
 *
 * The remedy is a new workflow, `.github/workflows/ci_evidence_guard.yml`,
 * triggered by **`on: push`** — the one trigger proved not to be
 * conflict-suppressed — that reads the GitHub API and fails the pushed head when
 * its open PR is conflicting, or when no `CI`/`PR Checks` run exists for that
 * head SHA. This spec pins the *shape* of that workflow; the GREEN sibling card
 * `t_22f95e1f` writes it.
 *
 * **RED.** Four cases are red against today's workflow, and nothing else:
 * case A (the lagging run list hides a fresh `CI`/`PR Checks` pair), case B's
 * fail-path counts (the fail text must say which source held what, and today's
 * text names no source), case E (a pass must cite both run URLs), and the real
 * file's absence check (which does not read the commit's check runs at all).
 * Every other case and invariants 1–6 stay green. Case B's *verdict* half
 * (exit 1 plus `::error::`) is already green; only its counts half reds, and it
 * is the same new fail-path behaviour the GREEN card's "append the two source
 * counts" step owes, so it cannot be made green without weakening the contract.
 *
 * **Scope.** Exactly six invariants, each asserted **twice** — once on a
 * synthetic fixture (so the scanner is a scanner, not a snapshot of today's
 * file) and once on the repository's real workflow:
 *   1. triggered by `on: push` with `branches-ignore: [main]` (and *not* by
 *      `pull_request` / `pull_request_target`);
 *   2. minimal permissions — `contents: read`, `pull-requests: read`,
 *      `checks: read` — with **no** `write` scope;
 *   3. **no `actions/checkout`** step (the job only reads the API);
 *   4. a **conflict assertion**: a `run:` body references the commits→pulls
 *      endpoint and `mergeable`, and emits `::error::`;
 *   5. the **belt-and-braces absence check**: a `run:` body names both `CI` and
 *      `PR Checks` and references `head_sha`;
 *   6. **no `${{ … }}` in any `run:` body** — `github.sha` /
 *      `github.repository` / the token are transported through the step `env:`
 *      map. The *untrusted* half reuses `scanWorkflowSource` from
 *      `apps/web/src/test/helpers/workflow-shell-safety.ts`.
 *
 * **Contract pinned here** (RED and GREEN must not diverge):
 *
 * ```
 * const CI_EVIDENCE_GUARD_WORKFLOW = "ci_evidence_guard.yml"
 * loadCiEvidenceGuardSource(workflowsDir: string): string | null
 * inspectCiEvidenceGuard(file: string, source: string): CiEvidenceGuardReport
 * extractRunBodies(source: string): string[]
 * ```
 *
 * `extractRunBodies` returns one dedented shell script per `run:` body, in file
 * order, so a fixture can execute the **real** guard script instead of a copy
 * of it.
 *
 * `loadCiEvidenceGuardSource` reads `join(workflowsDir,
 * CI_EVIDENCE_GUARD_WORKFLOW)` and returns `null` (never throws) when the file
 * is absent, so a spec can assert existence with a message naming the file.
 * `inspectCiEvidenceGuard` is pure.
 *
 * ```
 * CiEvidenceGuardReport = {
 *   ok: boolean;
 *   pushTrigger: { push; pullRequest; pullRequestTarget; branchesIgnore: string[] };
 *   permissions: { entries: { key; value }[]; writeKeys: string[]; minimal: boolean };
 *   checkoutUses: { line: number; uses: string }[];
 *   conflictAssertion: { commitsPullsEndpoint; mergeable; errorAnnotation };
 *   absenceCheck: {
 *     ciWorkflow; prChecksWorkflow; headSha;
 *     freshSource: { checkRunsEndpoint; runByIdRead };
 *   };
 *   issues: ("absence-source-missing")[];
 *   runBodyInterpolations: { file; line; expression }[];
 *   untrustedInterpolations: UntrustedRunInterpolation[];
 * }
 * ```
 *
 * - `permissions.entries` is sorted ascending by `key`; `minimal` is `true`
 *   exactly when the entries are the three read scopes above.
 * - `ok` is the roll-up: `true` only when all six invariants **and** the fresh
 *   absence-check source hold.
 * - `issues` carries `absence-source-missing` when the source does not read the
 *   commit's check runs or does not resolve the run object by id.
 * - `runBodyInterpolations` reports **every** `${{ … }}` in a `run:` body
 *   (whatever its context), pinning the `env:`-transport rule;
 *   `untrustedInterpolations` is `scanWorkflowSource(file, source)`.
 *
 * **The source defect (card `t_ecc053c8`).** The absence check resolved runs
 * from `GET /repos/{repo}/actions/runs?head_sha=<sha>` alone, whose list index
 * **lags `pull_request` runs by minutes**: at 19:17:18Z on 2026-12-02 that list
 * answered `total_count=1` (a CodeQL `dynamic` run) for a head whose `CI` run
 * `46949394705` existed and whose `ci`/`audit`/`audit-dev`/`secret-scan` check
 * runs had started at 19:15:11Z. The absence check must therefore *also* read
 * the commit's check runs (`GET /repos/{repo}/commits/<sha>/check-runs`), take
 * each check run's run id out of its `details_url`
 * (`…/actions/runs/<id>/job/<job>`) and read the run object **by id** — check
 * runs carry **job** names (`ci`, `lint`), never the workflow name. A green tree
 * reddened by that lag blocks the merge gate (G2, through G3 of
 * `docs/CONVENTIONS.md` §9.1), which is why the fix is pinned by executable
 * fixtures and not only by text matching.
 *
 * **Executable fixtures.** The seven cases below extract the real `run:` body,
 * write it to a temp file, and run it with `bash` under a temp `bin/` whose
 * `curl` picks its answer by **URL substring** (never by call order; an
 * unmatched URL answers a valid JSON error body) and whose `sleep` returns at
 * once. They therefore pin the behaviour of the shipped script:
 *   A. a lagging run list with fresh check runs must **pass** and print both
 *      run URLs;
 *   B. no `pull_request` run in either source must **fail** with `::error::`
 *      and both source counts;
 *   C. no open PR must **pass**;
 *   D. a conflicting PR must **fail** with the conflict annotation (step 2 is
 *      not weakened by the source change);
 *   E. check runs not yet listed while the run list holds both workflows must
 *      **pass** (the retained fallback) and print both run URLs;
 *   F. a run that *names* a workflow (`CI`, `PR Checks`) but carries
 *      `event: push`, or `event: pull_request` with a **different** `head_sha`,
 *      is not evidence of this head and must **fail** with `::error::` and both
 *      source counts — the by-id match's `.head_sha` and `.event` predicates
 *      (card `t_4ce760c0`, finding 1);
 *   G. a head whose two poll sources answer empty on the first pass and
 *      populated on the second must **pass** and print both run URLs, so the
 *      registration poll stays load-bearing (card `t_4ce760c0`, finding 2);
 *   H. a **non-2xx** fresh read — `403` with the body
 *      `{"message":"Resource not accessible by integration"}` and no
 *      `total_count` — must not be read as an empty source: the guard must still
 *      **pass** on the retained list *and* print a `::warning::` line naming the
 *      source and the body's `message` (card `t_d47dab79`);
 *   I. the same refused read against a run list that holds no `CI` / `PR Checks`
 *      run must **fail**, and the log must keep the two facts apart — the fresh
 *      source could not be read, the list held no run — so no line may report
 *      the fabricated zero, in either word order (`check-runs=0` or
 *      `0 check runs`; card `t_d47dab79`).
 *   J. the **pass** arm's count spelling: the same refused fresh read as case H,
 *      with the retained list holding both workflows, must pass **and** attribute
 *      the check-runs source with a value that is not a number — a fabricated
 *      `check-runs=0` beside a `::warning::` reads as evidence of absence, which
 *      is the defect case I pins on the fail arm and the review of #1063 measured
 *      as still open on the pass arm (finding L2).
 *   K. a **transport** failure of the fresh read: `curl` exits 7 with no body and
 *      a `-w` status of `000` (measured: real `curl` prints `000` for
 *      `%{http_code}` on a connect failure), so the status must be recorded
 *      **once** — `HTTP 000`, never the doubled `HTTP 000000` that the
 *      `|| printf '000'` fallback produced beside `-w` — and the guard must warn
 *      once and pass on the retained list (card `t_1fdc1767`, finding L3).
 *
 * **Log contract on the two paths.** A pass (cases A, E and G) must print the
 * run URL of each workflow it accepted (`…/actions/runs/<id>` for `CI` and for
 * `PR Checks`), so the workflow log cites the evidence. A fail (cases B and F)
 * must carry `::error::` and, on the line that names each source, that source's
 * count — e.g. `check-runs=2 …` and `run list=3 …`; the spelling is free, the
 * *attribution* is not, because the whole point is to tell a lagging list index
 * from a real absence. Case D keeps the existing conflict annotation.
 *
 * **Error-path contract (card `t_d47dab79`, the review of `t_b48d3d10`).** The
 * fresh read ships as `curl -sS` with **no `-f`**, so a non-2xx answer arrives
 * as the read's *body*: `jq -r '.total_count // 0'` prints `0` and
 * `.check_runs[]?` prints nothing. A permission regression on
 * `commits/<sha>/check-runs` therefore drops S1 silently, leaves the guard on
 * the retained list whose lag this fix exists to remove, and reports
 * `check-runs=0` — evidence of absence instead of evidence of a broken read.
 * The decided shape is **warn and keep going**, not fail-fast: a transient 5xx
 * or rate-limit must not redden a green head, which is the very defect this
 * guard was fixed for. So the fresh read gains a status check (and nothing else
 * gains one), one `::warning::` names the source and the body's `message`, and
 * the fail line never spells an unreadable source as `0`. Cases H and I pin
 * that; their stub `curl` honours `-f` / `--fail-with-body`, `-w %{http_code}`
 * and `-o <file>` exactly like curl, so either spelling of the status check is
 * accepted. No ADR number is consumed: ADR-0305 already records the enforcement
 * contract and this card adds only the fresh source's error arm.
 *
 * **Trigger boundary (deliberate).** `pull_request_target` was considered as a
 * trigger and **rejected**: its check attachment to the PR head rollup is
 * unproven here, whereas push-triggered checks are proved to attach to the head
 * SHA (the CodeQL runs). The guard is therefore push-only — both
 * `pushTrigger.pullRequest` and `pushTrigger.pullRequestTarget` must be `false`.
 *
 * **No ADR number is consumed.** This is a pin of a new gap; the enforcement
 * contract is recorded separately (the GREEN card names ADR-0305), and this card
 * deliberately touches no ADR file.
 */

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/**
 * The guard's absence check as it stands on the baseline — the measured defect:
 * it resolves runs from `actions/runs?head_sha=`, whose **list index lags
 * `pull_request` runs by minutes**. At 19:17:18Z on 2026-12-02 that list
 * answered `total_count=1` (a CodeQL `dynamic` run) for a head whose `CI` run
 * `46949394705` existed and whose check runs had started two minutes earlier.
 */
const GUARD_WORKFLOW_WITHOUT_FRESH_SOURCE = [
  "name: CI Evidence Guard",
  "",
  "on:",
  "  push:",
  "    branches-ignore:",
  "      - main",
  "",
  "permissions:",
  "  contents: read",
  "  pull-requests: read",
  "  checks: read",
  "",
  "jobs:",
  "  ci-evidence:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - name: Assert CI evidence for the pushed head",
  "        env:",
  "          REPO: ${{ github.repository }}",
  "          SHA: ${{ github.sha }}",
  "          TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "        run: |",
  '          PRS=$(curl -sS -H "Authorization: Bearer $TOKEN" \\',
  '            "https://api.github.com/repos/$REPO/commits/$SHA/pulls")',
  "          MERGEABLE=$(echo \"$PRS\" | jq -r '.[0].mergeable')",
  '          if [ "$MERGEABLE" = "false" ]; then',
  '            echo "::error::head PR is conflicting with main"',
  "            exit 1",
  "          fi",
  '          RUNS=$(curl -sS -H "Authorization: Bearer $TOKEN" \\',
  '            "https://api.github.com/repos/$REPO/actions/runs?head_sha=$SHA")',
  '          for WF in "CI" "PR Checks"; do',
  '            if ! echo "$RUNS" | jq -e --arg wf "$WF" \'.workflow_runs[] | select(.name == $wf)\' >/dev/null; then',
  '              echo "::error::no $WF run for $SHA"',
  "              exit 1",
  "            fi",
  "          done",
].join("\n");

/**
 * The fresh absence-check source (the OP-101 decision, S1): read the commit's
 * check runs, take each `details_url`'s `/actions/runs/<id>`, and read the run
 * object **by id** — check runs carry **job** names (`ci`, `lint`, …), never
 * the workflow name, so the workflow can only be identified from the run.
 */
const FRESH_SOURCE_SHELL = [
  '          CHECK_RUNS=$(curl -sS -H "Authorization: Bearer ***" \\',
  '            "https://api.github.com/repos/$REPO/commits/$SHA/check-runs?filter=all&per_page=100")',
  '          for DETAILS_URL in $(echo "$CHECK_RUNS" | jq -r ".check_runs[].details_url"); do',
  '            RUN_ID=$(echo "$DETAILS_URL" | sed -E "s#.*/actions/runs/([0-9]+).*#\\1#")',
  '            RUN_JSON=$(curl -sS -H "Authorization: Bearer ***" \\',
  '              "https://api.github.com/repos/$REPO/actions/runs/$RUN_ID")',
  '            echo "$RUN_JSON" | jq -r ".name"',
  "          done",
].join("\n");

/** A minimal guard workflow that satisfies all invariants — the positive fixture. */
const SAFE_GUARD_WORKFLOW = [GUARD_WORKFLOW_WITHOUT_FRESH_SOURCE, FRESH_SOURCE_SHELL].join("\n");

/** The report the positive fixture must produce — freezes the exported shape. */
const SAFE_GUARD_REPORT = {
  ok: true,
  pushTrigger: {
    push: true,
    pullRequest: false,
    pullRequestTarget: false,
    branchesIgnore: ["main"],
  },
  permissions: {
    entries: [
      { key: "checks", value: "read" },
      { key: "contents", value: "read" },
      { key: "pull-requests", value: "read" },
    ],
    writeKeys: [],
    minimal: true,
  },
  checkoutUses: [],
  conflictAssertion: { commitsPullsEndpoint: true, mergeable: true, errorAnnotation: true },
  absenceCheck: {
    ciWorkflow: true,
    prChecksWorkflow: true,
    headSha: true,
    freshSource: { checkRunsEndpoint: true, runByIdRead: true },
  },
  issues: [],
  runBodyInterpolations: [],
  untrustedInterpolations: [],
};

/**
 * Replace `from` with `to` without interpreting `$` sequences in `to` (a plain
 * `String.replace` would mangle a `${{ … }}` replacement string).
 */
function withReplacement(base: string, from: string, to: string): string {
  return base.split(from).join(to);
}

const tempDirs: string[] = [];

function makeWorkflowDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ci-evidence-guard-"));
  tempDirs.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(dir, name), contents);
  }
  return dir;
}

describe("inspectCiEvidenceGuard — synthetic fixtures", () => {
  it("reduces a conforming guard workflow to the frozen report shape", () => {
    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, SAFE_GUARD_WORKFLOW);

    // Assert
    expect(report).toEqual(SAFE_GUARD_REPORT);
  });

  it("flags a pull_request_target trigger as not-push-only", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "on:\n",
      "on:\n  pull_request_target: {}\n"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.pushTrigger.pullRequestTarget).toBe(true);
    expect(report.ok).toBe(false);
  });

  it("flags a pull_request trigger as conflict-suppressed and therefore forbidden", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, "on:\n", "on:\n  pull_request: {}\n");

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.pushTrigger.pullRequest).toBe(true);
    expect(report.ok).toBe(false);
  });

  it("reads a flow-sequence branches-ignore ([main]) as well as the block form", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "    branches-ignore:\n      - main",
      "    branches-ignore: [main]"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.pushTrigger.branchesIgnore).toEqual(["main"]);
    expect(report.ok).toBe(true);
  });

  it("reports push:false when the on: block carries no push trigger", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "  push:\n    branches-ignore:\n      - main",
      "  pull_request:"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.pushTrigger.push).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("reports a write permission scope and drops minimal", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, "contents: read", "contents: write");

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.permissions.writeKeys).toEqual(["contents"]);
    expect(report.permissions.minimal).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("reports an actions/checkout step (the job must only read the API)", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "      - name: Assert CI evidence for the pushed head",
      "      - uses: actions/checkout@v4\n      - name: Assert CI evidence for the pushed head"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.checkoutUses).toEqual([{ line: 17, uses: "actions/checkout@v4" }]);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that never reads mergeable", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "MERGEABLE=$(echo \"$PRS\" | jq -r '.[0].mergeable')",
      "MERGEABLE=$(echo \"$PRS\" | jq -r '.[0].state')"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.conflictAssertion.mergeable).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that never queries the commits→pulls endpoint", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, "commits/$SHA/pulls", "pulls");

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.conflictAssertion.commitsPullsEndpoint).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that emits no ::error:: annotation", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, "::error::", "ERROR:");

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.conflictAssertion.errorAnnotation).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that never references head_sha", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, "?head_sha=$SHA", "?per_page=100");

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.absenceCheck.headSha).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that omits the PR Checks workflow", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, '"CI" "PR Checks"', '"CI" "Unit"');

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.absenceCheck.prChecksWorkflow).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("flags a run body that omits the CI workflow", () => {
    // Arrange
    const source = withReplacement(SAFE_GUARD_WORKFLOW, '"CI" "PR Checks"', '"Build" "PR Checks"');

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.absenceCheck.ciWorkflow).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("reports absence-source-missing when the source drops the commit check-runs read", () => {
    // Arrange — the measured defect in text form: with only the lagging
    // `actions/runs?head_sha=` list, an empty index reads as absence.
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "/commits/$SHA/check-runs",
      "/commits/$SHA/status"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.absenceCheck.freshSource).toEqual({
      checkRunsEndpoint: false,
      runByIdRead: true,
    });
    expect(report.issues).toEqual(["absence-source-missing"]);
    expect(report.ok).toBe(false);
  });

  it("reports absence-source-missing when the source never reads a run object by id", () => {
    // Arrange — check runs carry **job** names (`ci`, `lint`), never the
    // workflow name, so a source that skips the by-id read cannot identify the
    // workflow at all.
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "https://api.github.com/repos/$REPO/actions/runs/$RUN_ID",
      "https://api.github.com/repos/$REPO/actions/runs?head_sha=$SHA"
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.absenceCheck.freshSource).toEqual({
      checkRunsEndpoint: true,
      runByIdRead: false,
    });
    expect(report.issues).toEqual(["absence-source-missing"]);
    expect(report.ok).toBe(false);
  });

  it("flags github.sha interpolated into a run body instead of transported through env:", () => {
    // Arrange — `github.sha` is not an *untrusted* context, so only the
    // all-expressions half notices.
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "          MERGEABLE=",
      '          echo "${{ github.sha }}"\n          MERGEABLE='
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.runBodyInterpolations).toEqual([
      { file: CI_EVIDENCE_GUARD_WORKFLOW, line: 25, expression: "github.sha" },
    ]);
    expect(report.untrustedInterpolations).toEqual([]);
    expect(report.ok).toBe(false);
  });

  it("flags an untrusted context interpolated into a run body via scanWorkflowSource", () => {
    // Arrange
    const source = withReplacement(
      SAFE_GUARD_WORKFLOW,
      "          MERGEABLE=",
      '          echo "${{ github.head_ref }}"\n          MERGEABLE='
    );

    // Act
    const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source);

    // Assert
    expect(report.untrustedInterpolations).toEqual([
      {
        file: CI_EVIDENCE_GUARD_WORKFLOW,
        line: 25,
        expression: "github.head_ref",
        context: "github.head_ref",
      },
    ]);
    expect(report.ok).toBe(false);
  });
});

describe("loadCiEvidenceGuardSource — directory fixtures", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the guard workflow when the file is present", () => {
    // Arrange
    const dir = makeWorkflowDir({ [CI_EVIDENCE_GUARD_WORKFLOW]: SAFE_GUARD_WORKFLOW });

    // Act
    const source = loadCiEvidenceGuardSource(dir);

    // Assert
    expect(source).toBe(SAFE_GUARD_WORKFLOW);
  });

  it("returns null, rather than throwing, when the guard workflow is absent", () => {
    // Arrange — a workflows directory with no `ci_evidence_guard.yml`.
    const dir = makeWorkflowDir({ "ci.yml": "name: CI\n" });

    // Act
    const source = loadCiEvidenceGuardSource(dir);

    // Assert
    expect(source).toBeNull();
  });
});

/**
 * One stubbed GitHub API answer. The stub `curl` selects it by **URL
 * substring** — never by call order — so a fixture cannot silently break when
 * the guard reorders its requests.
 */
interface StubResponse {
  /** A substring of the request URL that selects this answer. */
  readonly url: string;

  /** The JSON body the stub prints (already serialized). */
  readonly body: string;

  /**
   * The HTTP status this answer carries, defaulting to `200`. A status of 400
   * or above is what `curl -f` / `curl --fail-with-body` turn into a non-zero
   * exit, so a case can prove the guard checked the status of a read instead of
   * parsing the body of a refusal.
   */
  readonly status?: number;
}

/** What one fixture execution of the guard script produced. */
interface GuardRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The fixed head SHA every fixture answers for: 40 lowercase hex characters. */
const HEAD_SHA = "647fa1870c9f4c1e8d13f2e5a7b9c0d1e2f3a4b5";

/** The repository the fixtures answer for. */
const FIXTURE_REPO = "yahodu/openpic-webapp";

/** The open, mergeable PR the fixtures resolve for {@link HEAD_SHA}. */
const MERGEABLE_PR = {
  number: 1051,
  base: { ref: "main" },
  mergeable: true,
  mergeable_state: "clean",
};

/** The open PR that conflicts with `main` (step 2 must still fail on it). */
const CONFLICTING_PR = {
  number: 1051,
  base: { ref: "main" },
  mergeable: false,
  mergeable_state: "dirty",
};

/**
 * The body `GET /repos/{repo}/commits/<sha>/check-runs` answers a token that has
 * lost `checks: read` — measured verbatim. It is the reason a status-blind read
 * is indistinguishable from an empty source: `total_count` is absent, so
 * `jq -r '.total_count // 0'` prints `0` and `.check_runs[]?` prints nothing.
 */
const CHECK_RUNS_FORBIDDEN_BODY = '{"message":"Resource not accessible by integration"}';

/** The `message` the 403 body carries; the log must report it with its source. */
const CHECK_RUNS_FORBIDDEN_MESSAGE = "Resource not accessible by integration";

/** The status that body arrives with: the read failed, it did not return zero runs. */
const CHECK_RUNS_FORBIDDEN_STATUS = 403;

/**
 * The fabricated count a status-blind read produces from that body — `check-runs=0`
 * on the fail line reads as evidence of absence rather than a broken read.
 */
const ZERO_CHECK_RUNS_CLAIM = /check[- ]?runs?\s*[=:]\s*0\b/i;

/**
 * The mirror spelling of {@link ZERO_CHECK_RUNS_CLAIM}: with the count first,
 * `0 check runs` reads as evidence of absence exactly as `check-runs=0` does.
 */
const ZERO_CHECK_RUNS_WORD_ORDER_CLAIM = /\b0\s+check[- ]?runs?\b/i;

/** The `sleep` stub: the guard's 6 × 10 s poll must not make the suite wait. */
const SLEEP_STUB = [
  "#!/usr/bin/env bash",
  "# The fixture must not wait for the poll.",
  "exit 0",
].join("\n");

function json(value: unknown): string {
  return JSON.stringify(value);
}

/** The html_url a workflow run object carries: `…/actions/runs/<id>`. */
function runUrl(id: number): string {
  return `https://github.com/${FIXTURE_REPO}/actions/runs/${String(id)}`;
}

/** A `pull_request` workflow run object for {@link HEAD_SHA}. */
function runObject(name: string, id: number): Record<string, unknown> {
  return { id, name, head_sha: HEAD_SHA, event: "pull_request", html_url: runUrl(id) };
}

/**
 * A second 40-hex head SHA: case F's arm 2 answers `event: pull_request` but for
 * **another commit**, so only a `head_sha` predicate rejects it.
 */
const OTHER_HEAD_SHA = "9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4039281706";

/** The `event` / `head_sha` pair a case F run object carries. */
interface LookalikeEvidence {
  /** The run's `event` field, e.g. `push`. */
  readonly event: string;

  /** The run's `head_sha` field; anything but {@link HEAD_SHA} is another commit. */
  readonly headSha: string;
}

/** A run object that names a workflow but carries case F's `event` / `head_sha`. */
function lookalikeRun(
  name: string,
  id: number,
  evidence: LookalikeEvidence
): Record<string, unknown> {
  return { id, name, head_sha: evidence.headSha, event: evidence.event, html_url: runUrl(id) };
}

/**
 * Case F's fixture: case B's conflict-suppressed head, except that the two run
 * objects the check runs' `details_url`s resolve to carry the workflow names
 * (`CI`, `PR Checks`) — so only the by-id match's `.head_sha` and `.event`
 * predicates can refuse them. The run list holds no `CI` / `PR Checks` run, so
 * S2 cannot mask the false evidence either. Counts stay case B's (2 check runs,
 * 3 listed runs) so the fail log is asserted the same way.
 */
function lookalikeEvidenceResponses(evidence: LookalikeEvidence): StubResponse[] {
  return [
    ...mergeablePullResponses(),
    {
      url: `/commits/${HEAD_SHA}/check-runs`,
      body: json({
        total_count: 2,
        check_runs: [
          { name: "ci", details_url: `${runUrl(700)}/job/7001` },
          { name: "validate-branch-name", details_url: `${runUrl(701)}/job/7011` },
        ],
      }),
    },
    {
      url: `/actions/runs?head_sha=${HEAD_SHA}`,
      body: json({
        total_count: 3,
        workflow_runs: [
          { id: 999, name: "PR #1051", event: "dynamic" },
          { id: 700, name: "CodeQL", event: "dynamic" },
          { id: 701, name: "Analyze", event: "dynamic" },
        ],
      }),
    },
    { url: "/actions/runs/700", body: json(lookalikeRun("CI", 700, evidence)) },
    { url: "/actions/runs/701", body: json(lookalikeRun("PR Checks", 701, evidence)) },
  ];
}

/** The two answers that resolve the open PR of {@link HEAD_SHA}. */
function mergeablePullResponses(): StubResponse[] {
  return [
    { url: `/commits/${HEAD_SHA}/pulls`, body: json([MERGEABLE_PR]) },
    { url: "/pulls/1051", body: json(MERGEABLE_PR) },
  ];
}

/**
 * The fresh source as a **refused** read: a `403` with the permission body and
 * no `total_count`. A guard that checks the status notices a failed read; a
 * guard that only parses the body sees an empty source.
 */
function forbiddenCheckRunsResponse(): StubResponse {
  return {
    url: `/commits/${HEAD_SHA}/check-runs`,
    status: CHECK_RUNS_FORBIDDEN_STATUS,
    body: CHECK_RUNS_FORBIDDEN_BODY,
  };
}

/**
 * The two answers of a conflict-suppressed head: the commit's check runs are
 * CodeQL jobs only, and the run list holds `dynamic` runs only. Neither source
 * carries a `pull_request` run of `CI` or of `PR Checks`.
 */
function conflictSuppressedResponses(): StubResponse[] {
  return [
    ...mergeablePullResponses(),
    {
      // Two check runs naming two distinct runs, so "2" is the fresh source's
      // count whether the guard reports `total_count` or deduped run ids.
      url: `/commits/${HEAD_SHA}/check-runs`,
      body: json({
        total_count: 2,
        check_runs: [
          { name: "CodeQL", details_url: `${runUrl(900)}/job/9001` },
          { name: "Analyze (javascript-typescript)", details_url: `${runUrl(901)}/job/9002` },
        ],
      }),
    },
    {
      url: `/actions/runs?head_sha=${HEAD_SHA}`,
      body: json({
        total_count: 3,
        workflow_runs: [
          { id: 999, name: "PR #1051", event: "dynamic" },
          { id: 900, name: "CodeQL", event: "dynamic" },
          { id: 901, name: "Analyze", event: "dynamic" },
        ],
      }),
    },
    {
      url: "/actions/runs/900",
      body: json({ id: 900, name: "CodeQL", head_sha: HEAD_SHA, event: "dynamic" }),
    },
  ];
}

/** Quote one word for bash, so a JSON body cannot break out of the stub. */
function shellWord(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/** The page the counter gates answer while the runs are not registered yet. */
const EMPTY_PAGE = json({ total_count: 0 });

/**
 * The stub `curl`: pick the answer by URL substring; an unmatched URL answers a
 * valid JSON error body, exactly like a real 404 does.
 *
 * The stub also emulates the curl flags with which a guard can **notice** a
 * non-2xx answer, because that is the behaviour the error-path cases measure:
 *
 * - `-f` / `--fail` — print no body and exit 22 when the status is 400 or above;
 * - `--fail-with-body` — print the body and exit 22 when the status is 400 or
 *   above;
 * - `-w <format>` — append `format` after the body, with `%{http_code}`
 *   substituted, so a guard can keep the body *and* read the status;
 * - `-o <file>` — write the body to `file` and print only `-w`'s suffix.
 *
 * A guard that passes none of them gets the body and exit 0 whatever the
 * status, exactly like today's `api()` (`curl -sS`, no `-f`).
 *
 * `emptyFirstAttempt` names answers — by the same URL substring — that reply
 * {@link EMPTY_PAGE} on their **first** invocation and their real body from the
 * second on, counting invocations in `$STUB_DIR`. Case G uses it to hold the
 * poll's second pass responsible; every other case leaves it empty and gets the
 * plain stub, unchanged.
 *
 * `failTransport` names answers that fail **below** HTTP: the stub exits `7`
 * (curl's "could not connect" status) with no body, empties the `-o` file, and
 * prints `-w`'s format with `000` for `%{http_code}` — measured real-curl
 * behaviour for a dead endpoint. The response's own `status` and `body` are
 * ignored on that arm, so the case cannot accidentally read a body where a
 * transport failure happened. Case K uses it; every other case leaves it empty.
 */
function curlStub(
  responses: readonly StubResponse[],
  emptyFirstAttempt: readonly string[] = [],
  failTransport: readonly string[] = []
): string {
  const arms = responses.map((response, index) => {
    const status = String(response.status ?? 200);
    const body = shellWord(response.body);
    if (failTransport.includes(response.url)) {
      return [
        `  *${shellWord(response.url)}*)`,
        "    status=000",
        '    body=""',
        "    transport_fail=1",
        "    ;;",
      ].join("\n");
    }
    if (!emptyFirstAttempt.includes(response.url)) {
      return [
        `  *${shellWord(response.url)}*)`,
        `    status=${status}`,
        `    body=${body}`,
        "    ;;",
      ].join("\n");
    }
    // One counter file per gated answer, so the call order inside a pass does
    // not matter: the answer is empty exactly on that URL's first invocation.
    const counter = `attempt-${String(index + 1)}`;
    return [
      `  *${shellWord(response.url)}*)`,
      `    status=${status}`,
      "    _seen=0",
      `    if [ -f "\${STUB_DIR:?}/${counter}" ]; then _seen=$(cat "\${STUB_DIR:?}/${counter}"); fi`,
      `    printf '%s' "$((_seen + 1))" > "\${STUB_DIR:?}/${counter}"`,
      '    if [ "$_seen" -eq 0 ]; then',
      `      body=${shellWord(EMPTY_PAGE)}`,
      "    else",
      `      body=${body}`,
      "    fi",
      "    ;;",
    ].join("\n");
  });
  return [
    "#!/usr/bin/env bash",
    "# Stub GitHub API: the answer is selected by URL substring, never by call order.",
    "# An unmatched URL answers a valid JSON error body (a real 404 is JSON too).",
    "# -f / --fail, --fail-with-body, -w and -o are emulated like curl's, so a",
    "# case can tell a status check from a body read.",
    "set -euo pipefail",
    'url=""',
    "fail=0",
    "fail_with_body=0",
    'out_file=""',
    'write_out=""',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    http*) url="$1" ;;',
    "    -f|--fail) fail=1 ;;",
    "    --fail-with-body) fail_with_body=1 ;;",
    '    -o|--output) out_file="${2:-}"; shift ;;',
    '    --output=*) out_file="${1#--output=}" ;;',
    '    -w|--write-out) write_out="${2:-}"; shift ;;',
    '    --write-out=*) write_out="${1#--write-out=}" ;;',
    "    -H|--header|-X|--request|-d|--data) shift ;;",
    "  esac",
    "  shift",
    "done",
    "status=404",
    "transport_fail=0",
    `body=${shellWord(json({ message: "Not Found", status: "404" }))}`,
    'case "$url" in',
    ...arms,
    "esac",
    'if [ -n "$out_file" ]; then',
    '  printf \'%s\' "$body" > "$out_file"',
    '  printed=""',
    "else",
    '  printed="$body"',
    "fi",
    'if [ "$status" -ge 400 ] && [ "$fail" -eq 1 ] && [ "$fail_with_body" -eq 0 ]; then',
    '  printed=""',
    "fi",
    "printf '%s' \"$printed\"",
    'if [ -n "$write_out" ]; then',
    "  printf '%b' \"${write_out//%\\{http_code\\}/$status}\"",
    "fi",
    'if [ "$status" -ge 400 ] && { [ "$fail" -eq 1 ] || [ "$fail_with_body" -eq 1 ]; }; then',
    "  exit 22",
    "fi",
    'if [ "$transport_fail" -eq 1 ]; then',
    "  # A transport failure carries no HTTP status: curl exits 7, the body is",
    "  # empty, and -w has already printed 000 for %{http_code}.",
    "  exit 7",
    "fi",
    "exit 0",
  ].join("\n");
}

/**
 * `true` when some single line of `output` both names one source (`label`) and
 * carries that source's count as a standalone number — `check-runs=2`,
 * `check-runs: 2` and `check-runs total_count=2` all satisfy it. The count must
 * be *attributed* on the line, so a reader can tell the lag from a real
 * absence; the spelling of the label is not pinned.
 */
function lineNamesSourceCount(output: string, label: RegExp, count: number): boolean {
  const token = new RegExp(`\\b${String(count)}\\b`);
  return output.split("\n").some((line) => label.test(line) && token.test(line));
}

/** A failure message that shows the executed script's own output. */
function describeRun(run: GuardRun): string {
  return `exit=${String(run.status)}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
}

/**
 * `true` when some single line of `output` names the check-runs source **and**
 * quotes the 403 body's `message` — i.e. the log says *which* source failed and
 * *why*, not merely that it held nothing. When `annotation` is given the same
 * line must carry it (`::warning::` on the pass arm, where the job stays green);
 * when it is omitted any annotation — or none — satisfies the fact itself.
 */
function lineReportsUnreadableCheckRuns(output: string, annotation?: string): boolean {
  return output
    .split("\n")
    .some(
      (line) =>
        /check[- ]?runs/i.test(line) &&
        line.includes(CHECK_RUNS_FORBIDDEN_MESSAGE) &&
        (annotation === undefined || line.includes(annotation))
    );
}

/**
 * `true` when some single line of `output` attributes the check-runs source with
 * a value that is **not** a number — the pass-line spelling of a source that
 * could not be read (`check-runs=unreadable`, `check-runs: n/a`, …). The token
 * itself is free; what is pinned is that the source is *attributed* and that the
 * attribution is not a count, so a fabricated `check-runs=0` fails it.
 */
function lineAttributesUnreadableCheckRuns(output: string): boolean {
  return output.split("\n").some((line) => /check[- ]?runs?\s*[=:]\s*(?!\d)\S/i.test(line));
}

/**
 * Execute the guard's **real** `run:` body against the stubbed API.
 *
 * The body is extracted from the shipped workflow (never copied), written to a
 * temp file, and run with `bash` under `PATH=<tmp>/bin:$PATH` where `curl` and
 * `sleep` are stubs. `REPO`, `SHA` and `TOKEN` are the only variables the guard
 * is given, mirroring the step's `env:` map; `STUB_DIR` points the counter-gated
 * `curl` (case G) at the fixture directory. `failTransport` is handed to
 * {@link curlStub} (case K): the named answers fail at the transport layer.
 */
function runGuardScript(
  responses: readonly StubResponse[],
  emptyFirstAttempt: readonly string[] = [],
  failTransport: readonly string[] = []
): GuardRun {
  const source = loadCiEvidenceGuardSource(join(repoRoot, ".github/workflows"));
  if (source === null) {
    throw new Error(
      ".github/workflows/ci_evidence_guard.yml is missing, so its absence check cannot be executed"
    );
  }
  const body = extractRunBodies(source)[0];
  if (body === undefined) {
    throw new Error("ci_evidence_guard.yml has no run: body to execute");
  }

  const dir = mkdtempSync(join(tmpdir(), "ci-evidence-guard-run-"));
  tempDirs.push(dir);
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const scriptPath = join(dir, "guard.sh");
  writeFileSync(scriptPath, body);

  const stubs: [string, string][] = [
    ["curl", curlStub(responses, emptyFirstAttempt, failTransport)],
    ["sleep", SLEEP_STUB],
  ];
  for (const [name, contents] of stubs) {
    const stubPath = join(binDir, name);
    writeFileSync(stubPath, contents);
    chmodSync(stubPath, 0o755);
  }

  const result = spawnSync("bash", [scriptPath], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      REPO: FIXTURE_REPO,
      SHA: HEAD_SHA,
      TOKEN: "x",
      STUB_DIR: dir,
    },
    encoding: "utf8",
  });

  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the guard's absence check, executed against a stubbed GitHub API", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts the guard's single run: body so a fixture executes the real script", () => {
    // Arrange
    const source = loadCiEvidenceGuardSource(join(repoRoot, ".github/workflows")) ?? "";

    // Act
    const bodies = extractRunBodies(source);

    // Assert
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("set -euo pipefail");
  });

  it("passes and prints both run URLs when the commit's check runs hold CI and PR Checks while the run list lags", () => {
    // Arrange — the measured defect: the list holds one `dynamic` run, while
    // the check runs already name workflow runs 111 and 222.
    const run = runGuardScript([
      ...mergeablePullResponses(),
      {
        url: `/commits/${HEAD_SHA}/check-runs`,
        body: json({
          total_count: 2,
          check_runs: [
            { name: "ci", details_url: `${runUrl(111)}/job/1111` },
            { name: "validate-branch-name", details_url: `${runUrl(222)}/job/2222` },
          ],
        }),
      },
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 1,
          workflow_runs: [{ id: 999, name: "PR #1051", event: "dynamic" }],
        }),
      },
      { url: "/actions/runs/111", body: json(runObject("CI", 111)) },
      { url: "/actions/runs/222", body: json(runObject("PR Checks", 222)) },
    ]);

    // Assert
    expect(run.status, describeRun(run)).toBe(0);
    expect(run.stdout).toContain("/actions/runs/111");
    expect(run.stdout).toContain("/actions/runs/222");
  });

  it("fails with an ::error:: when neither source holds a pull_request run", () => {
    // Arrange — a conflict-suppressed head: check runs are CodeQL jobs only and
    // the run list holds `dynamic` runs only.
    const run = runGuardScript(conflictSuppressedResponses());

    // Assert
    expect(run.status, describeRun(run)).toBe(1);
    expect(run.stdout).toContain("::error::");
  });

  it("names both source counts when neither source holds a pull_request run", () => {
    // Arrange — same conflict-suppressed head; the fail log must say which
    // source held what, so a reader can tell the lag from a real absence.
    const run = runGuardScript(conflictSuppressedResponses());

    // Assert — the fresh source holds 2 check runs, the retained list 3 runs;
    // each count must appear on a line naming its own source.
    expect(
      lineNamesSourceCount(run.stdout, /check[- ]?runs?/i, 2),
      `the fail output must attribute the fresh source's count (2) to the check runs:\n${run.stdout}`
    ).toBe(true);
    expect(
      lineNamesSourceCount(run.stdout, /\blist\b|actions\/runs/i, 3),
      `the fail output must attribute the retained source's count (3) to the run list:\n${run.stdout}`
    ).toBe(true);
  });

  it("exits 0 without an absence check when the head has no open PR", () => {
    // Arrange — an ordinary branch push.
    const run = runGuardScript([
      { url: `/commits/${HEAD_SHA}/pulls`, body: json([]) },
      { url: "/pulls/1051", body: json({ message: "Not Found", status: "404" }) },
      {
        url: `/commits/${HEAD_SHA}/check-runs`,
        body: json({ total_count: 0, check_runs: [] }),
      },
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({ total_count: 0, workflow_runs: [] }),
      },
    ]);

    // Assert
    expect(run.status, describeRun(run)).toBe(0);
    expect(run.stdout).toContain("No open PR");
  });

  it("fails with the conflict annotation when the head PR conflicts with main", () => {
    // Arrange — step 2 must not be weakened by the source change.
    const run = runGuardScript([
      { url: `/commits/${HEAD_SHA}/pulls`, body: json([CONFLICTING_PR]) },
      { url: "/pulls/1051", body: json(CONFLICTING_PR) },
      {
        url: `/commits/${HEAD_SHA}/check-runs`,
        body: json({ total_count: 0, check_runs: [] }),
      },
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({ total_count: 0, workflow_runs: [] }),
      },
    ]);

    // Assert
    expect(run.status, describeRun(run)).toBe(1);
    expect(run.stdout).toContain("::error::");
    expect(run.stdout).toContain("conflicts with main");
  });

  it("passes and prints both run URLs from the retained run list when the commit's check runs are not yet listed", () => {
    // Arrange — the reverse registration race: the run list sees both
    // workflows while the check-runs endpoint is still empty.
    const run = runGuardScript([
      ...mergeablePullResponses(),
      {
        url: `/commits/${HEAD_SHA}/check-runs`,
        body: json({ total_count: 0, check_runs: [] }),
      },
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 2,
          workflow_runs: [runObject("CI", 333), runObject("PR Checks", 444)],
        }),
      },
      { url: "/actions/runs/333", body: json(runObject("CI", 333)) },
      { url: "/actions/runs/444", body: json(runObject("PR Checks", 444)) },
    ]);

    // Assert
    expect(run.status, describeRun(run)).toBe(0);
    expect(run.stdout).toContain("/actions/runs/333");
    expect(run.stdout).toContain("/actions/runs/444");
  });

  it.each<{ title: string; evidence: LookalikeEvidence }>([
    {
      title: "a push-triggered run named CI and PR Checks",
      evidence: { event: "push", headSha: HEAD_SHA },
    },
    {
      title: "a pull_request run of a different head_sha",
      evidence: { event: "pull_request", headSha: OTHER_HEAD_SHA },
    },
  ])("fails when the check runs resolve to $title", ({ evidence }) => {
    // Arrange — case B's head, but the two run objects the check runs'
    // `details_url`s resolve to now carry `CI` / `PR Checks`: only the by-id
    // match's `.head_sha` and `.event` predicates refuse them. The run list
    // holds no CI / PR Checks run, so the retained source cannot mask them.
    const run = runGuardScript(lookalikeEvidenceResponses(evidence));

    // Assert — a run of this workflow that is not this head's `pull_request`
    // run is not evidence, so the guard must fail exactly as case B does.
    expect(run.status, describeRun(run)).toBe(1);
    expect(run.stdout).toContain("::error::");
    expect(
      lineNamesSourceCount(run.stdout, /check[- ]?runs?/i, 2),
      `the fail output must attribute the fresh source's count (2):\n${run.stdout}`
    ).toBe(true);
    expect(
      lineNamesSourceCount(run.stdout, /\blist\b|actions\/runs/i, 3),
      `the fail output must attribute the retained source's count (3):\n${run.stdout}`
    ).toBe(true);
  });

  it("passes on the second poll when both sources are empty on the first", () => {
    // Arrange — the registration race the retained poll absorbs: nothing is
    // registered when the first pass asks, and both sources answer on the
    // second. A guard whose poll is a single attempt exits 1 here.
    const populated: StubResponse[] = [
      ...mergeablePullResponses(),
      {
        url: `/commits/${HEAD_SHA}/check-runs`,
        body: json({
          total_count: 2,
          check_runs: [
            { name: "ci", details_url: `${runUrl(555)}/job/5551` },
            { name: "validate-branch-name", details_url: `${runUrl(666)}/job/6661` },
          ],
        }),
      },
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 2,
          workflow_runs: [runObject("CI", 555), runObject("PR Checks", 666)],
        }),
      },
      { url: "/actions/runs/555", body: json(runObject("CI", 555)) },
      { url: "/actions/runs/666", body: json(runObject("PR Checks", 666)) },
    ];
    const run = runGuardScript(populated, [
      `/commits/${HEAD_SHA}/check-runs`,
      `/actions/runs?head_sha=${HEAD_SHA}`,
    ]);

    // Assert — the first pass answers `{"total_count":0}` from both sources, so
    // exit 0 is only reachable from the second attempt.
    expect(run.status, `the guard must poll a second time:\n${describeRun(run)}`).toBe(0);
    expect(run.stdout).toContain("/actions/runs/555");
    expect(run.stdout).toContain("/actions/runs/666");
  });

  it("warns that the fresh source is unreadable and still passes when the check-runs read is refused", () => {
    // Arrange — a permission regression on `commits/<sha>/check-runs`: the fresh
    // read answers 403 with a body that carries no `total_count`, so a read that
    // ignores the status fabricates an empty source. The run list still holds
    // both workflows at the head, so the guard must pass on that evidence *and*
    // say that the fresh source could not be read.
    const run = runGuardScript([
      ...mergeablePullResponses(),
      forbiddenCheckRunsResponse(),
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 2,
          workflow_runs: [runObject("CI", 333), runObject("PR Checks", 444)],
        }),
      },
    ]);

    // Assert — a refused read is not evidence of absence, so the verdict holds.
    expect(run.status, describeRun(run)).toBe(0);
    expect(
      lineReportsUnreadableCheckRuns(run.stdout, "::warning::"),
      `a refused fresh read must warn, on a line naming the source and the body's message:\n${describeRun(
        run
      )}`
    ).toBe(true);
    // And the pass is real: the retained run list supplied both workflows.
    expect(run.stdout).toContain("/actions/runs/333");
    expect(run.stdout).toContain("/actions/runs/444");
  });

  it("fails distinguishing an unreadable fresh source from an empty run list", () => {
    // Arrange — the same refused fresh read, and a run list that holds no `CI` /
    // `PR Checks` run. The guard must fail, and the log must keep the two facts
    // apart: the fresh source could not be read, and the list held no run.
    const run = runGuardScript([
      ...mergeablePullResponses(),
      forbiddenCheckRunsResponse(),
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 1,
          workflow_runs: [{ id: 999, name: "PR #1050", event: "dynamic" }],
        }),
      },
    ]);

    // Assert — the verdict is unchanged.
    expect(run.status, describeRun(run)).toBe(1);
    expect(run.stdout).toContain("::error::");
    // Fact 1 of 2: the fresh source could not be read, and the log says why.
    expect(
      lineReportsUnreadableCheckRuns(run.stdout),
      `the fail log must report the refused read, naming the source and the body's message:\n${describeRun(
        run
      )}`
    ).toBe(true);
    // The fabricated zero is the defect itself: it reads as evidence of absence,
    // so no line may claim the fresh source held zero runs — in either word order.
    expect(
      run.stdout,
      `the fail log must not present the refused read as "check-runs=0":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_CLAIM);
    expect(
      run.stdout,
      `the fail log must not present the refused read as "0 check runs":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_WORD_ORDER_CLAIM);
    // Fact 2 of 2: the retained list held no run, and its count is attributed.
    expect(
      lineNamesSourceCount(run.stdout, /\blist\b|actions\/runs/i, 1),
      `the fail log must attribute the retained list's count (1):\n${describeRun(run)}`
    ).toBe(true);
  });

  it("attributes the pass line's unreadable check-runs source as a non-count, never as zero", () => {
    // Arrange — case H's head: the fresh read is refused (403, no `total_count`)
    // while the retained run list holds both workflows at the head, so the
    // guard passes on that evidence.
    const run = runGuardScript([
      ...mergeablePullResponses(),
      forbiddenCheckRunsResponse(),
      {
        url: `/actions/runs?head_sha=${HEAD_SHA}`,
        body: json({
          total_count: 2,
          workflow_runs: [runObject("CI", 333), runObject("PR Checks", 444)],
        }),
      },
    ]);

    // Assert — the verdict and the warning are case H's.
    expect(run.status, describeRun(run)).toBe(0);
    expect(
      lineReportsUnreadableCheckRuns(run.stdout, "::warning::"),
      `the pass log must warn, naming the source and the body's message:\n${describeRun(run)}`
    ).toBe(true);
    expect(run.stdout).toContain("/actions/runs/333");
    expect(run.stdout).toContain("/actions/runs/444");
    // The pass line must attribute the source as unreadable — not as a count.
    expect(
      lineAttributesUnreadableCheckRuns(run.stdout),
      `the pass log must attribute the check-runs source with a non-numeric value:\n${describeRun(
        run
      )}`
    ).toBe(true);
    // The fabricated zero is the defect itself: `check-runs=0` beside a
    // `::warning::` reads as evidence of absence, in either word order.
    expect(
      run.stdout,
      `the pass log must not present the refused read as "check-runs=0":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_CLAIM);
    expect(
      run.stdout,
      `the pass log must not present the refused read as "0 check runs":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_WORD_ORDER_CLAIM);
  });

  it("warns once with a single 000 status and passes when the check-runs read fails at the transport layer", () => {
    // Arrange — the fresh read dies below HTTP: curl exits 7 with no body and a
    // `-w` status of `000` (measured on a dead endpoint), so the guard has no
    // body to parse and must not print the status twice. The retained run list
    // still holds both workflows at the head, so the verdict stays 0.
    const freshSourceUrl = `/commits/${HEAD_SHA}/check-runs`;
    const run = runGuardScript(
      [
        ...mergeablePullResponses(),
        { url: freshSourceUrl, body: "" },
        {
          url: `/actions/runs?head_sha=${HEAD_SHA}`,
          body: json({
            total_count: 2,
            workflow_runs: [runObject("CI", 333), runObject("PR Checks", 444)],
          }),
        },
      ],
      [],
      [freshSourceUrl]
    );

    // Assert — a transport failure is not evidence of absence.
    expect(run.status, describeRun(run)).toBe(0);
    // Exactly one warning reports the one unreadable source, and it names it.
    const warnings = run.stdout.split("\n").filter((line) => line.includes("::warning::"));
    expect(
      warnings,
      `exactly one warning must report the transport failure:\n${describeRun(run)}`
    ).toHaveLength(1);
    const [warning] = warnings;
    expect(
      warning ?? "",
      `the warning must name the check-runs source:\n${describeRun(run)}`
    ).toMatch(/check[- ]?runs/i);
    // The status is recorded exactly once: `HTTP 000`, never the doubled
    // `HTTP 000000` that `-w` plus a `|| printf '000'` fallback produced.
    expect(
      warning ?? "",
      `the warning must carry a single 000 status:\n${describeRun(run)}`
    ).toMatch(/HTTP 000\b/);
    expect(
      run.stdout,
      `the log must not print the status twice as "000000":\n${describeRun(run)}`
    ).not.toContain("000000");
    // And no zero-count claim anywhere: the read failed, it did not return zero.
    expect(
      run.stdout,
      `the pass log must not present the failed read as "check-runs=0":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_CLAIM);
    expect(
      run.stdout,
      `the pass log must not present the failed read as "0 check runs":\n${describeRun(run)}`
    ).not.toMatch(ZERO_CHECK_RUNS_WORD_ORDER_CLAIM);
  });
});

describe("the repository's real .github/workflows/ci_evidence_guard.yml", () => {
  const workflowsDir = join(repoRoot, ".github/workflows");
  const source = loadCiEvidenceGuardSource(workflowsDir);
  const report = inspectCiEvidenceGuard(CI_EVIDENCE_GUARD_WORKFLOW, source ?? "");

  it("ships the guard workflow at .github/workflows/ci_evidence_guard.yml", () => {
    // Assert
    expect(
      loadCiEvidenceGuardSource(workflowsDir),
      ".github/workflows/ci_evidence_guard.yml does not exist — the CI-evidence guard has not been written yet"
    ).not.toBeNull();
  });

  it("triggers on push with branches-ignore: [main], and is not pull_request / pull_request_target triggered", () => {
    // Assert
    expect(report.pushTrigger).toEqual({
      push: true,
      pullRequest: false,
      pullRequestTarget: false,
      branchesIgnore: ["main"],
    });
  });

  it("declares only the three read permissions and no write scope", () => {
    // Assert
    expect(report.permissions).toEqual({
      entries: [
        { key: "checks", value: "read" },
        { key: "contents", value: "read" },
        { key: "pull-requests", value: "read" },
      ],
      writeKeys: [],
      minimal: true,
    });
  });

  it("checks out no repository code (the job only reads the GitHub API)", () => {
    // Assert
    expect(report.checkoutUses).toEqual([]);
  });

  it("asserts the conflict through the commits→pulls endpoint, mergeable and an ::error:: annotation", () => {
    // Assert
    expect(report.conflictAssertion).toEqual({
      commitsPullsEndpoint: true,
      mergeable: true,
      errorAnnotation: true,
    });
  });

  it("asserts the absence of a CI and a PR Checks run for the pushed head_sha", () => {
    // Assert — invariant 5 is unchanged by the source extension.
    expect(report.absenceCheck.ciWorkflow).toBe(true);
    expect(report.absenceCheck.prChecksWorkflow).toBe(true);
    expect(report.absenceCheck.headSha).toBe(true);
  });

  it("reads the commit's check runs and the run object by id in the absence check", () => {
    // Assert — the fresh read is the fix for the measured lag, so the absence
    // check's report carries it and the roll-up holds.
    expect(report.absenceCheck.freshSource).toEqual({
      checkRunsEndpoint: true,
      runByIdRead: true,
    });
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("interpolates no ${{ … }} expression into a run body", () => {
    // Assert
    expect(report.runBodyInterpolations).toEqual([]);
  });

  it("interpolates no untrusted context into a run body", () => {
    // Assert
    expect(report.untrustedInterpolations).toEqual([]);
  });
});
