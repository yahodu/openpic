import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Mechanical guards for ADR-0999 **K3** and **K4** — the payment adapter key is
 * declared once, and the vendor literal never appears in a service, a
 * repository or a route handler.
 *
 * **Why this exists.** [ADR-0999](docs/adr/ADR-0999-adapter-key-and-logging-facade.md)
 * fixes that the persisted value is the *adapter key* `"cashfree" | "memory"`,
 * and that the key set is declared exactly once as `PAYMENT_ADAPTER_KEYS` in
 * `server/payments/payment-provider.ts`. The two zod enums that restated the
 * union (`providerRefSchema` in `server/billing/one-time-charge.ts` and the
 * upgrade route's copy) are derived from that tuple instead. `docs/CONVENTIONS.md`
 * §7 states the resulting rule: an adapter key is a provider identifier by
 * definition, like a currency code — it may appear in the port that defines it,
 * in the adapters and in catalogue data, and *never as a branch condition in a
 * service, a repository or a route handler*.
 *
 * **Scope boundary.** The vendor-literal scan reads only `.ts`/`.tsx` files
 * under three roots of `apps/web/src` — `server/billing`, `server/payments` and
 * `app/api` — and applies the explicit exclusions in
 * {@link VENDOR_LITERAL_EXCLUSIONS}, each carrying the reason K3/K4 keeps it out
 * of scope. Two further sites are outside the scanned roots by construction and
 * are named here so a reader does not have to reconstruct the decision:
 * `server/plans/plans.values.ts` (catalogue data, K4's documented exception)
 * and `server/config/env.ts` (the deployment selector, whose job is to name the
 * vendor). Neither is a service, a repository or a route.
 *
 * **The legacy-name scan.** K3 renames `PaymentProviderKey` to
 * `PaymentAdapterKey`; the old name must stop resolving in production source.
 * A compile-time absence assertion would need `@ts-expect-error`, which the
 * card forbids, so absence is pinned mechanically over the source tree instead.
 * The test tree is excluded: a spec may name the old type in prose, and a spec
 * that still imports it fails `tsc` with `TS2305` instead.
 *
 * The module lives in the test tree because it scans repository files; it is
 * not production code (the same idiom as `test/helpers/plan-name-scan.ts`).
 *
 * @see apps/web/src/test/unit/payment-adapter-key-declaration.test.ts
 * @see apps/web/src/test/unit/payment-adapter-vendor-literal.test.ts
 */

/** The one vendor value ADR-0999 K4 keeps out of service, repository and route code. */
export const VENDOR_ADAPTER_LITERAL = "cashfree";

/**
 * A *string literal*, not a prose mention: `"cashfree"` or `'cashfree'`.
 *
 * Backticks are deliberately not matched. `server/payments/get-payment-provider.ts`
 * names the adapter inside its docblocks (`` `cashfree` — the vendor adapter ``)
 * and prose is not a branch condition; only a quoted literal in executable code
 * is.
 */
export const VENDOR_LITERAL_PATTERN = /(["'])cashfree\1/;

/**
 * The trees K4 scans, relative to `apps/web/src`.
 *
 * They are exactly the K4 noun phrase: services and repositories
 * (`server/billing/**`, `server/payments/**`) and route handlers (`app/api/**`).
 */
export const VENDOR_LITERAL_SCAN_ROOTS = ["server/billing", "server/payments", "app/api"] as const;

/** One forbidden literal found in a source file. */
export interface SourceViolation {
  /** Path relative to the chosen base (POSIX separators), e.g. `server/billing/x.ts`. */
  readonly file: string;
  /** 1-based line number of the offending line. */
  readonly line: number;
  /** The trimmed offending line, for the failure message. */
  readonly text: string;
}

/**
 * Paths (relative to `apps/web/src`, POSIX separators) the vendor-literal scan
 * never reports, each with the reason ADR-0999 excludes it.
 */
export const VENDOR_LITERAL_EXCLUSIONS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  {
    pattern: /^server\/payments\/payment-provider\.ts$/,
    reason:
      "K3: the port is where the single key set is declared — PAYMENT_ADAPTER_KEYS is the one place the literal belongs",
  },
  {
    pattern: /^server\/adapters\//,
    reason:
      "K4: the vendor adapters may name the vendor; they live at server/adapters/**, a sibling of the scanned server/payments root",
  },
  {
    pattern: /\.test\.tsx?$/,
    reason:
      "a colocated spec is a test fixture, not a service, a repository or a route (e.g. server/billing/webhook-projection.test.ts)",
  },
];

/** The type name K3 replaces; it must stop resolving in production source. */
export const LEGACY_ADAPTER_KEY_TYPE_PATTERN = /\bPaymentProviderKey\b/;

/**
 * Test-tree paths are outside the legacy-name scan: a spec or a test helper may
 * name the old type in prose (this module does), and the rename is a
 * production-code contract — a spec that still *imports* the old name fails
 * `tsc` with `TS2305` instead, which is a stronger report than a scan hit.
 *
 * @param path - Path relative to the scan base, POSIX separators.
 * @returns `true` for any `…/test/**` or `…/__tests__/**` path and any
 *   `*.test.ts`/`*.test.tsx`.
 */
export const isTestTreePath = (path: string): boolean =>
  /(^|\/)(?:test|__tests__)\//.test(path) || /\.test\.tsx?$/.test(path);

/**
 * Every TypeScript source file under `directory`, recursively, sorted.
 *
 * `node_modules` and dot-directories (`.next`) are skipped: neither is source.
 *
 * @param directory - Absolute directory to walk.
 * @returns Absolute file paths, sorted lexicographically.
 * @throws If the directory does not exist (a missing tree is a defect, not a
 *   vacuous pass).
 */
export function listTypeScriptSources(directory: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }

    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTypeScriptSources(full));
      continue;
    }

    if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }

  return files.sort();
}

/** Report `file` with POSIX separators, relative to `base`. */
const toPosixRelative = (base: string, file: string): string =>
  relative(base, file).split(sep).join("/");

/**
 * Every line of every TypeScript source under `directory` that matches
 * `pattern`.
 *
 * @param directory - Absolute directory to scan.
 * @param pattern - The line pattern to report.
 * @param base - Directory the reported paths are relative to.
 * @param exclude - Paths (relative to `base`) to skip, when given.
 * @returns Violations sorted by file path, then line number.
 */
export function scanSources(
  directory: string,
  pattern: RegExp,
  base: string,
  exclude?: (path: string) => boolean
): SourceViolation[] {
  const violations: SourceViolation[] = [];

  for (const file of listTypeScriptSources(directory)) {
    const path = toPosixRelative(base, file);
    if (exclude?.(path) === true) {
      continue;
    }

    readFileSync(file, "utf8")
      .split("\n")
      .forEach((text, index) => {
        if (pattern.test(text)) {
          violations.push({ file: path, line: index + 1, text: text.trim() });
        }
      });
  }

  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** What one vendor-literal scan reports. */
export interface VendorLiteralScan {
  /** The files read, relative to `apps/web/src`, sorted. */
  readonly scanned: readonly string[];
  /** The offending literals found, sorted by path then line. */
  readonly violations: readonly SourceViolation[];
}

/**
 * Scan the three K4 roots once, reporting both the files read and the literals
 * found.
 *
 * The `scanned` list is part of the result so a spec can prove the scan is not
 * vacuous — that it really covers every root — from the same walk, without a
 * second pass over the tree.
 *
 * @param webSrc - Absolute path of `apps/web/src`.
 * @returns The scanned paths and every offending `"cashfree"` literal outside
 *   the documented exclusions.
 */
export function scanVendorLiterals(webSrc: string): VendorLiteralScan {
  const scanned: string[] = [];
  const violations: SourceViolation[] = [];

  for (const root of VENDOR_LITERAL_SCAN_ROOTS) {
    for (const file of listTypeScriptSources(join(webSrc, root))) {
      const path = toPosixRelative(webSrc, file);
      if (VENDOR_LITERAL_EXCLUSIONS.some(({ pattern }) => pattern.test(path))) {
        continue;
      }

      scanned.push(path);
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((text, index) => {
          if (VENDOR_LITERAL_PATTERN.test(text)) {
            violations.push({ file: path, line: index + 1, text: text.trim() });
          }
        });
    }
  }

  return {
    scanned: scanned.sort(),
    violations: violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}

/**
 * Find the renamed-away `PaymentProviderKey` type name in production source.
 *
 * @param directory - Absolute directory to scan.
 * @param base - Directory the reported paths are relative to.
 * @returns Every occurrence outside the test tree, sorted by path then line.
 */
export function scanLegacyAdapterKeyType(directory: string, base: string): SourceViolation[] {
  return scanSources(directory, LEGACY_ADAPTER_KEY_TYPE_PATTERN, base, isTestTreePath);
}
