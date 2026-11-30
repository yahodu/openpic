import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  VENDOR_LITERAL_EXCLUSIONS,
  VENDOR_LITERAL_SCAN_ROOTS,
  scanVendorLiterals,
  type VendorLiteralScan,
} from "../helpers/payment-adapter-vocabulary.js";

/**
 * Unit contract — ADR-0999 **K4**: the adapter key never appears as a branch
 * condition in a service, a repository or a route handler.
 *
 * `docs/CONVENTIONS.md` §7: an adapter key is a provider identifier by
 * definition, like a currency code — it may appear in the port that defines it,
 * in the adapters and in catalogue data, and never as a branch condition in a
 * service, a repository or a route handler.
 *
 * So the `"cashfree"` literal must not appear in
 * `apps/web/src/server/billing/**`, `apps/web/src/server/payments/**` (the port
 * excepted) or `apps/web/src/app/api/**`. Today it does not: the two zod enums
 * that restated the key union now derive it from `PAYMENT_ADAPTER_KEYS`.
 *
 * `server/plans/plans.values.ts` (catalogue data) and `server/config/env.ts`
 * (the deployment selector) are outside the three roots by construction: K4
 * allows the vendor there and neither file is a service, a repository or a
 * route. The exclusions that *are* inside the roots are listed, with their
 * reasons, in `VENDOR_LITERAL_EXCLUSIONS`.
 *
 * **A restatement is a *literal*, whatever quotes it wears.** The scan matches
 * `"cashfree"`, `'cashfree'` and `` `cashfree` `` alike: a restated key set that
 * only differs by two quote characters is still a restatement, and a pattern
 * that reads two of the three styles leaves the rule satisfiable by an edit that
 * changes nothing semantically.
 *
 * **Prose is not a branch condition.** A docblock that quotes the key — the
 * composition root's own docblocks name it in backticks, `payment-provider.ts`
 * quotes it in double quotes — is documentation, so the scan strips line and
 * block comments before it matches. A reported line still carries its own
 * source text, so the failure message shows the code that restated the key.
 *
 * The cases below therefore come in three groups: the real `apps/web/src` tree
 * (an empty result, guarded against vacuity), synthetic trees that pin one
 * quote style or one comment shape each, and the exclusion list itself.
 *
 * @see docs/adr/ADR-0999-adapter-key-and-logging-facade.md
 */

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const webSrc = join(repoRoot, "apps/web/src");

/**
 * One pass over the three roots, shared by the real-tree cases below — the scan
 * reads repository files, so it runs once per spec file rather than once per
 * case.
 */
const scan = scanVendorLiterals(webSrc);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A synthetic `apps/web/src`-shaped tree holding exactly the given files, so a
 * case pins one source shape instead of today's repository content.
 *
 * The three K4 roots are always created: an absent root is a defect in the scan
 * (it throws), and a fixture that forgets one would fail for the wrong reason.
 *
 * @param files - Source text by path relative to the returned root.
 * @returns Absolute path usable as the scan's `webSrc` argument.
 */
const makeScanTree = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), "vendor-literal-scan-"));
  tempDirs.push(root);

  for (const scanRoot of VENDOR_LITERAL_SCAN_ROOTS) {
    mkdirSync(join(root, scanRoot), { recursive: true });
  }

  for (const [path, source] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, source);
  }

  return root;
};

/** `path:line` for each violation, the shape a failure message reads best in. */
const reportedLines = (result: VendorLiteralScan): string[] =>
  result.violations.map(({ file, line }) => `${file}:${String(line)}`);

describe("the vendor adapter literal stays out of service, repository and route source", () => {
  it("appears in no file under server/billing, server/payments or app/api", () => {
    // Assert — an empty list here is the contract; each entry would be a
    // restatement of the key set that PAYMENT_ADAPTER_KEYS already owns.
    expect(reportedLines(scan)).toEqual([]);
  });

  it("scans the three K4 roots, so an empty result is not vacuous", () => {
    // Assert — the two files that carried the restated union are read by the
    // scan, so a clean result means the scan really covers every root.
    expect(scan.scanned).toContain("server/billing/one-time-charge.ts");
    expect(scan.scanned).toContain("app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts");
  });

  it("honours the documented exclusions", () => {
    // Assert — the port declares the key set (K3) and a colocated spec is a
    // fixture, so neither is reported. Both paths exist inside the scanned
    // roots: deleting either exclusion makes this case fail.
    expect(scan.scanned).not.toContain("server/payments/payment-provider.ts");
    expect(scan.scanned).not.toContain("server/billing/webhook-projection.test.ts");
  });
});

describe("a restated key set is reported whatever quote style it wears", () => {
  it("reports double-quoted literals", () => {
    // Arrange
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        'export const providerRefSchema = z.object({\n  provider: z.enum(["cashfree", "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(reportedLines(result)).toEqual(["server/billing/one-time-charge.ts:2"]);
  });

  it("reports single-quoted literals", () => {
    // Arrange
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        "export const providerRefSchema = z.object({\n  provider: z.enum(['cashfree', 'memory']),\n});\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(reportedLines(result)).toEqual(["server/billing/one-time-charge.ts:2"]);
  });

  it("reports a key set restated with backtick literals in a service", () => {
    // Arrange — the same restatement as above, two quote characters away from
    // the double-quoted one: still executable code, still a restated union.
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        "export const providerRefSchema = z.object({\n  provider: z.enum([`cashfree`, `memory`]),\n});\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(reportedLines(result)).toEqual(["server/billing/one-time-charge.ts:2"]);
  });

  it("reports a key set restated with backtick literals in a route handler", () => {
    // Arrange — the route root is scanned by the same walk, so the quote style
    // must not decide whether a route restatement is reported.
    const root = makeScanTree({
      "app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts":
        'export const body = z.object({ provider: z.enum([`cashfree`, "memory"]) });\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(reportedLines(result)).toEqual([
      "app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts:1",
    ]);
  });

  it("reports the offending line's own source text, not the comment-stripped text", () => {
    // Arrange — the trailing comment must neither hide the literal nor replace
    // the text the failure message shows.
    const source = 'export const provider = z.enum([`cashfree`, "memory"]); // restated union\n';
    const root = makeScanTree({ "server/billing/charge-outstanding.ts": source });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(result.violations).toEqual([
      { file: "server/billing/charge-outstanding.ts", line: 1, text: source.trim() },
    ]);
  });
});

describe("a mention of the key in a comment is not a branch condition", () => {
  it("does not report a double-quoted mention inside a block comment", () => {
    // Arrange — the `"cashfree"` shape a docblock quotes in prose.
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        '/**\n * A provider reference as stored on a document (§11.1) — the "cashfree" shape.\n */\nexport const providerRefSchema = z.object({ provider: z.enum(PAYMENT_ADAPTER_KEYS) });\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — the file is read, so an empty result is not a skipped file.
    expect(result.scanned).toEqual(["server/billing/one-time-charge.ts"]);
    expect(reportedLines(result)).toEqual([]);
  });

  it("does not report a backtick mention inside a block comment", () => {
    // Arrange — the composition root's own docblocks name the adapter in
    // backticks, so widening the pattern must not report them.
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        "/**\n * The `cashfree` adapter answers only when its runtime config is wired.\n */\nexport const providerRefSchema = z.object({ provider: z.enum(PAYMENT_ADAPTER_KEYS) });\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(result.scanned).toEqual(["server/billing/one-time-charge.ts"]);
    expect(reportedLines(result)).toEqual([]);
  });

  it("does not report a quoted mention inside a line comment", () => {
    // Arrange
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        "// The \"cashfree\" shape is the vendor's, never the domain's.\nexport const providerRefSchema = z.object({ provider: z.enum(PAYMENT_ADAPTER_KEYS) });\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(result.scanned).toEqual(["server/billing/one-time-charge.ts"]);
    expect(reportedLines(result)).toEqual([]);
  });

  it("still reports the restatement on a code line below a docblock mention", () => {
    // Arrange — stripping a comment must not blanket the whole file, and the
    // reported line number must stay the file's own line numbering.
    const root = makeScanTree({
      "server/billing/one-time-charge.ts":
        '/**\n * A provider reference as stored on a document (§11.1) — the "cashfree" shape.\n */\nexport const providerRefSchema = z.object({\n  provider: z.enum(["cashfree", "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(reportedLines(result)).toEqual(["server/billing/one-time-charge.ts:5"]);
  });
});

/**
 * A literal whose own text contains a comment opener is still code: `"/*"` in a
 * string, `/[/*]/` in a regex character class. A stripper that reads that `/` as
 * a block-comment opener blanks the rest of the file, so a restatement below it
 * goes unreported — and K3 ("the key set is declared exactly once") becomes
 * satisfiable again by an unrelated line elsewhere in the same file.
 */
describe("a comment opener inside a literal hides nothing below it", () => {
  it("reports a later restatement when a string literal contains a block-comment opener", () => {
    // Arrange — line 1 is a string whose text is a block-comment opener; the
    // restated key set is on line 3.
    const root = makeScanTree({
      "server/billing/probe-adapter-shapes.ts":
        'const PROBE_GLOB = "/*";\nexport const probeRefsSchema = z.object({\n  provider: z.enum([`cashfree`, "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — the literal must not open a phantom comment, so line 3 is still
    // read and reported with the file's own line number.
    expect(reportedLines(result)).toEqual(["server/billing/probe-adapter-shapes.ts:3"]);
  });

  it("reports a later restatement when a regex character class contains a block-comment opener", () => {
    // Arrange — `/[/` immediately followed by `*` is the same character pair
    // inside a regex character class, which is a literal too.
    const root = makeScanTree({
      "server/billing/probe-adapter-shapes.ts":
        'const PROBE_RE = /[/*]/;\nexport const probeRefsSchema = z.object({\n  provider: z.enum([`cashfree`, "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — a regex literal must not open a phantom comment either.
    expect(reportedLines(result)).toEqual(["server/billing/probe-adapter-shapes.ts:3"]);
  });
});

/**
 * A shortcut that calls `/*` literal whenever the character before it is `"`, `'`
 * or `[` satisfies both cases above and stays blind to the third quote style —
 * the template literal. A template's text may also span lines, so a stripper
 * that ends a template at the first newline blanks the rest of the file just the
 * same. Each case below therefore restates the key set *below* a template or
 * single-quoted literal that holds a block-comment opener and asserts the line
 * number of that restatement.
 */
describe("a comment opener inside a template or single-quoted literal hides nothing below it", () => {
  it("reports a later restatement when a single-line template literal contains a block-comment opener", () => {
    // Arrange — line 1 is a template literal whose text is a block-comment
    // opener; the restated key set is on line 3.
    const root = makeScanTree({
      "server/billing/probe-adapter-shapes.ts":
        'const PROBE_TPL = `/*`;\nexport const probeRefsSchema = z.object({\n  provider: z.enum([`cashfree`, "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — a template literal is a literal, not a comment opener.
    expect(reportedLines(result)).toEqual(["server/billing/probe-adapter-shapes.ts:3"]);
  });

  it("reports a later restatement when a template literal spans lines and contains one", () => {
    // Arrange — the template opens on line 1, carries `/*` on line 2 and closes
    // on line 3; the restated key set is on line 5, so a stripper that ends the
    // template at the first newline blanks lines 2–6 alike.
    const root = makeScanTree({
      "server/billing/probe-adapter-shapes.ts":
        'const PROBE_TPL = `\n/*\n`;\nexport const probeRefsSchema = z.object({\n  provider: z.enum([`cashfree`, "memory"]),\n});\n',
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — the template's newlines are literal text, not its terminator.
    expect(reportedLines(result)).toEqual(["server/billing/probe-adapter-shapes.ts:5"]);
  });

  it("reports a later restatement when a single-quoted string contains one", () => {
    // Arrange — line 1 is a single-quoted string whose text is a
    // block-comment opener; the restated key set is on line 3.
    const root = makeScanTree({
      "server/billing/probe-adapter-shapes.ts":
        "const PROBE_SQ = '/*';\nexport const probeRefsSchema = z.object({\n  provider: z.enum([`cashfree`, \"memory\"]),\n});\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert — the third quote style must not open a phantom comment either.
    expect(reportedLines(result)).toEqual(["server/billing/probe-adapter-shapes.ts:3"]);
  });
});

describe("VENDOR_LITERAL_EXCLUSIONS — only paths the scan really walks", () => {
  it("excludes the port that declares the key set", () => {
    // Arrange — without the exclusion this file is scanned and reported, so the
    // case fails if the exclusion is deleted.
    const root = makeScanTree({
      "server/payments/payment-provider.ts":
        'export const PAYMENT_ADAPTER_KEYS = ["cashfree", "memory"] as const;\n',
      "server/billing/charge-outstanding.ts": "export const charge = 1;\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(result.scanned).toEqual(["server/billing/charge-outstanding.ts"]);
    expect(reportedLines(result)).toEqual([]);
  });

  it("excludes a colocated spec, which is a fixture and not a service", () => {
    // Arrange — `server/billing/webhook-projection.test.ts` really carries
    // `provider: "cashfree"`; without the exclusion that literal is reported.
    const root = makeScanTree({
      "server/billing/webhook-projection.test.ts": 'const ref = { provider: "cashfree" };\n',
      "server/billing/webhook-projection.ts": "export const ref = 1;\n",
    });

    // Act
    const result = scanVendorLiterals(root);

    // Assert
    expect(result.scanned).toEqual(["server/billing/webhook-projection.ts"]);
    expect(reportedLines(result)).toEqual([]);
  });

  it("declares no exclusion for a tree the scan never walks", () => {
    // Arrange — `server/adapters/**` is a *sibling* of the scanned roots, so it
    // is out of scope by construction. An exclusion for it can never match and
    // would hide the fact that the adapters are simply never read.
    const siblingAdapterPath = "server/adapters/cashfree/cashfree-provider.ts";

    // Assert
    expect(
      VENDOR_LITERAL_SCAN_ROOTS.some((root) => siblingAdapterPath.startsWith(`${root}/`))
    ).toBe(false);
    expect(
      VENDOR_LITERAL_EXCLUSIONS.filter(({ pattern }) => pattern.test(siblingAdapterPath))
    ).toEqual([]);
  });
});
