import { ESLint, Linter } from "eslint";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

/**
 * AC1 — the Novu SDK import boundary.
 *
 * `docs/CONVENTIONS.md` §7 / ADR-0001 keep the vendor behind the adapter port:
 * the Novu SDK may be imported **only** by the Novu adapter
 * (`apps/web/src/server/adapters/novu/**`) and the admin scripts that configure
 * Novu (`scripts/novu/**`). Everywhere else domain, service, route and job code
 * depends on the vendor-neutral `MessageTransport` port, so a provider swap is
 * one adapter file.
 *
 * `eslint.config.mjs` must therefore register a `no-restricted-imports` boundary
 * for the `@novu/*` packages and the bare `novu` package. This spec drives the
 * repository's **real** flat config: for each probed path it resolves the config
 * with `ESLint.calculateConfigForFile(path)` and then executes the resolved
 * `no-restricted-imports` rule over synthetic source. That keeps the check
 * behavioural — it runs the real rule with the per-path options the real config
 * produces — without requiring a synthetic file to exist in a TypeScript
 * project. (Under `parserOptions.projectService: true`, `lintText` on a
 * non-project path yields only a parsing error, and the type-aware rules cannot
 * run without parser services; resolving the config first and running just the
 * syntactic boundary rule sidesteps both, and no `eslint.config.mjs` source text
 * is snapshotted.)
 *
 * **Why the configs are resolved once, in `beforeAll`.** The first
 * `calculateConfigForFile` call loads the whole TypeScript/eslint config graph
 * (~1.1 s idle, measured 2026-11-30); every later call costs 14–38 ms. Resolved
 * inside the first case, that cold load shared the case's default 5 000 ms
 * budget, and a full `unit` run under load reddened it with
 * `Test timed out in 5000ms`. The warm-up owns its own ceiling, so the cases keep
 * Vitest's default budget and every assertion stays byte-identical.
 *
 * The spec is RED until the boundary exists — today the resolved options carry
 * no Novu pattern for any probed path, so a Novu import is not reported.
 */

const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));

/**
 * The paths whose resolved config the boundary is probed at: one file per zone
 * the rule distinguishes, plus the two zones it exempts.
 */
const PROBED_PATHS = [
  "apps/web/src/server/services/notification-sender.ts",
  "apps/web/src/app/api/v1/notifications/route.ts",
  "apps/web/src/server/domain/notification.ts",
  "apps/web/src/server/adapters/novu/novu-transport.ts",
  "scripts/novu/upsert-workflows.ts",
] as const;

/** The real flat config `ESLint` resolves for one probed path. */
type ResolvedFlatConfig = Awaited<ReturnType<ESLint["calculateConfigForFile"]>>;

/** Each probed path's resolved config, filled once by the warm-up below. */
const resolvedConfigs = new Map<string, ResolvedFlatConfig>();

beforeAll(async () => {
  const eslint = new ESLint({ cwd: repoRoot });

  for (const filePath of PROBED_PATHS) {
    resolvedConfigs.set(filePath, await eslint.calculateConfigForFile(`${repoRoot}${filePath}`));
  }
}, 60_000);

/**
 * Report the rule ids that flag `code` when linted as `filePath` under the
 * repository's real ESLint configuration, already resolved by the warm-up.
 *
 * @param filePath - Repo-relative path whose resolved config governs the lint.
 * @param code - Synthetic source to lint.
 * @returns The ids of the rules that reported a problem (parsing/other
 *   rule-less messages are excluded).
 * @throws If `filePath` is not one of {@link PROBED_PATHS}, so a new case cannot
 *   silently lint under no boundary at all.
 */
function reportedRuleIds(filePath: string, code: string): string[] {
  if (!resolvedConfigs.has(filePath)) {
    throw new Error(`${filePath} has no resolved ESLint config; add it to PROBED_PATHS`);
  }

  const config = resolvedConfigs.get(filePath);
  const boundary = config?.rules?.["no-restricted-imports"];

  const linter = new Linter({ configType: "flat" });
  const messages = linter.verify(
    code,
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: config?.languageOptions?.parser },
        rules: boundary === undefined ? {} : { "no-restricted-imports": boundary },
      },
    ],
    `${repoRoot}${filePath}`
  );

  return messages
    .map((message) => message.ruleId)
    .filter((ruleId): ruleId is string => ruleId !== null);
}

describe("Novu SDK import boundary (AC1)", () => {
  it("reports a scoped Novu SDK import from a server service module", () => {
    // Act
    const ruleIds = reportedRuleIds(
      "apps/web/src/server/services/notification-sender.ts",
      'import { Novu } from "@novu/node";\n'
    );

    // Assert
    expect(ruleIds).toContain("no-restricted-imports");
  });

  it("reports the bare novu package import from a route handler", () => {
    // Act
    const ruleIds = reportedRuleIds(
      "apps/web/src/app/api/v1/notifications/route.ts",
      'import Novu from "novu";\n'
    );

    // Assert
    expect(ruleIds).toContain("no-restricted-imports");
  });

  it("reports a scoped Novu SDK import from a domain module", () => {
    // Act
    const ruleIds = reportedRuleIds(
      "apps/web/src/server/domain/notification.ts",
      'import { Workflow } from "@novu/api";\n'
    );

    // Assert
    expect(ruleIds).toContain("no-restricted-imports");
  });

  it("does not report a Novu SDK import inside the Novu adapter", () => {
    // Act
    const ruleIds = reportedRuleIds(
      "apps/web/src/server/adapters/novu/novu-transport.ts",
      'import { Novu } from "@novu/node";\n'
    );

    // Assert
    expect(ruleIds).not.toContain("no-restricted-imports");
  });

  it("does not report a Novu SDK import inside the scripts/novu admin CLI", () => {
    // Act
    const ruleIds = reportedRuleIds(
      "scripts/novu/upsert-workflows.ts",
      'import { Novu } from "@novu/node";\n'
    );

    // Assert
    expect(ruleIds).not.toContain("no-restricted-imports");
  });
});
