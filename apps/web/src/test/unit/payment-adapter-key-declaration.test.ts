import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PAYMENT_ADAPTER_KEYS } from "@/server/payments/payment-provider";

import { scanLegacyAdapterKeyType } from "../helpers/payment-adapter-vocabulary.js";

/**
 * Unit contract — ADR-0999 **K3**: one key set, declared once, in the payment
 * port.
 *
 * The persisted value stays the adapter key `"cashfree" | "memory"` (K2: no
 * migration, no wire change), but the set itself must exist in **one** place —
 * `PAYMENT_ADAPTER_KEYS`, a runtime constant tuple in
 * `apps/web/src/server/payments/payment-provider.ts`. Consumers pass that tuple
 * to `z.enum` instead of restating the vendor literals, which today happens in
 * two files (`server/billing/one-time-charge.ts` and the upgrade route).
 *
 * The port stays free of a `zod` import: it declares the key set, it does not
 * validate with it.
 *
 * The old type name `PaymentProviderKey` is renamed to `PaymentAdapterKey`
 * (K3 — the value names the *registered adapter*, ADR-0998 D2). Its absence is
 * pinned mechanically over the production source in `apps/web/src` and
 * `packages`, rather than by a compile-time assertion, because "this import
 * must not resolve" can only be expressed with `@ts-expect-error`, and the card
 * forbids that escape hatch. Test-tree files are outside the scan: a spec may
 * name the old type in prose, and one that still imports it fails `tsc` with
 * `TS2305`.
 *
 * @see docs/adr/ADR-0999-adapter-key-and-logging-facade.md
 */

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const webSrc = join(repoRoot, "apps/web/src");
const portPath = join(webSrc, "server/payments/payment-provider.ts");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PAYMENT_ADAPTER_KEYS — the single adapter-key declaration", () => {
  it("is the two registered adapter keys, in their declared order", () => {
    expect(PAYMENT_ADAPTER_KEYS).toEqual(["cashfree", "memory"]);
  });

  it("is a runtime tuple the consumers can hand to z.enum", () => {
    expect(Array.isArray(PAYMENT_ADAPTER_KEYS)).toBe(true);
    expect(PAYMENT_ADAPTER_KEYS).toHaveLength(2);
  });

  it("keeps the port free of a zod import", () => {
    // Arrange — the port is the one declaration site; it must not become a validator.
    const portSource = readFileSync(portPath, "utf8");

    // Assert
    expect(portSource).not.toMatch(/from\s+["']zod["']/);
  });
});

describe("the legacy PaymentProviderKey type name", () => {
  it("is reported by the scanner when it appears in a source file", () => {
    // Arrange — a synthetic tree, so the guard is a scanner and not a snapshot
    // of today's files.
    const dir = mkdtempSync(join(tmpdir(), "legacy-adapter-key-scan-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "payment-port.ts"),
      'export type PaymentProviderKey = "cashfree" | "memory";\n'
    );

    // Act
    const violations = scanLegacyAdapterKeyType(dir, dir);

    // Assert
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ file: "payment-port.ts", line: 1 });
  });

  it("no longer resolves in the production source of apps/web/src or packages", () => {
    // Act
    const legacy = [
      ...scanLegacyAdapterKeyType(webSrc, repoRoot),
      ...scanLegacyAdapterKeyType(join(repoRoot, "packages"), repoRoot),
    ];

    // Assert — one name for the key: PaymentAdapterKey.
    expect(legacy.map(({ file, line }) => `${file}:${String(line)}`)).toEqual([]);
  });
});
