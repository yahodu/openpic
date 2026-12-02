import { fileURLToPath } from "node:url";

import { ESLint, Linter } from "eslint";
import { describe, expect, it } from "vitest";

/**
 * §6 inventory pin — `process.env` is readable only in `src/server/config`
 * (OP-142 §6, ADR-1005; `docs/CONVENTIONS.md` §7).
 *
 * The import-boundary family is the fourth and last rule of the conformance
 * suite's §6 set, and it is the only one that had no behavioural pin: the three
 * siblings already drive the repository's real flat config —
 * `no-direct-collection-access.test.ts` (§6's "no `db.collection` outside
 * repos"), `no-direct-vendor-adapter-import.test.ts` (§6's "no vendor SDKs
 * outside adapters") and `dunning-content-import-boundary.test.ts` (§6's
 * dunning C6 rule). Nothing measured "no `process.env` outside config", so a
 * config object that accidentally dropped the restriction would have changed
 * behaviour with every suite green.
 *
 * Like its siblings this spec reads the **resolved** config for a path with
 * `ESLint.calculateConfigForFile` and feeds the resolved rule entry into a flat
 * `Linter`, so the assertion is behavioural: what the shipped configuration
 * reports for that path. No `eslint.config.mjs` text is snapshotted.
 *
 * Characterisation, stated in the handoff: the rule already ships, so this file
 * is green on arrival. Its value is discrimination — it reds if the restriction
 * is removed from the production tree, if config stops being the exemption, or
 * if the spec/test exemption widens to production sources.
 */

const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));

/** A production source outside `src/server/config` (no exemption applies). */
const SERVICE_FILE = "apps/web/src/server/http/respond.ts";

/** The single directory allowed to read the environment. */
const CONFIG_FILE = "apps/web/src/server/config/env.ts";

/** A spec file: the test-file config object turns the restriction off. */
const SPEC_FILE = "apps/web/src/test/unit/route-registry-completeness.test.ts";

/** A synthetic read of the environment, as a non-config source must not write it. */
const PROCESS_ENV_READ = "export const port = process.env.PORT;";

/**
 * The rule ids that flag `code` when linted as `filePath` under the repository's
 * real configuration.
 *
 * @param filePath - Repo-relative path whose resolved config governs the lint.
 * @param code - Synthetic source to lint.
 * @returns The ids of the rules that reported a problem, in report order.
 */
async function reportedRuleIds(filePath: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const config = await eslint.calculateConfigForFile(`${repoRoot}${filePath}`);
  const boundary = config?.rules?.["no-restricted-properties"];

  const linter = new Linter({ configType: "flat" });
  const messages = linter.verify(
    code,
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: config?.languageOptions?.parser },
        rules: boundary === undefined ? {} : { "no-restricted-properties": boundary },
      },
    ],
    `${repoRoot}${filePath}`
  );

  return messages
    .map((message) => message.ruleId)
    .filter((ruleId): ruleId is string => ruleId !== null);
}

describe("the process.env boundary (§6)", () => {
  it("reports process.env in a production source outside the config directory", async () => {
    const ruleIds = await reportedRuleIds(SERVICE_FILE, PROCESS_ENV_READ);

    expect(ruleIds).toContain("no-restricted-properties");
  });

  it("names the config directory as the only place an environment read belongs", async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const config = await eslint.calculateConfigForFile(`${repoRoot}${SERVICE_FILE}`);
    const entry = config?.rules?.["no-restricted-properties"];
    const options = Array.isArray(entry) ? entry.slice(1) : [];

    expect(options).toEqual([expect.objectContaining({ object: "process", property: "env" })]);
    expect(JSON.stringify(options)).toContain("src/server/config");
  });

  it("permits process.env in the config directory", async () => {
    const ruleIds = await reportedRuleIds(CONFIG_FILE, PROCESS_ENV_READ);

    expect(ruleIds).not.toContain("no-restricted-properties");
  });

  it("permits process.env in a spec file", async () => {
    const ruleIds = await reportedRuleIds(SPEC_FILE, PROCESS_ENV_READ);

    expect(ruleIds).not.toContain("no-restricted-properties");
  });
});
