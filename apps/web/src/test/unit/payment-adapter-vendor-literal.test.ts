import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { scanVendorLiterals } from "../helpers/payment-adapter-vocabulary.js";

/**
 * Unit contract — ADR-0999 **K4**: the adapter key never appears as a branch
 * condition in a service, a repository or a route handler.
 *
 * `docs/CONVENTIONS.md` §7: an adapter key is a provider identifier by
 * definition, like a currency code — it may appear in the port that defines it,
 * in the adapters and in catalogue data, and never as a branch condition in a
 * service, a repository or a route handler.
 *
 * So the quoted literal `"cashfree"` must not appear in
 * `apps/web/src/server/billing/**`, `apps/web/src/server/payments/**` (the port
 * and the adapters excepted) or `apps/web/src/app/api/**`. Today it does, twice:
 * the two zod enums that restate the key union instead of deriving it from
 * `PAYMENT_ADAPTER_KEYS`.
 *
 * `server/plans/plans.values.ts` (catalogue data) and `server/config/env.ts`
 * (the deployment selector) are outside the three roots by construction: K4
 * allows the vendor there and neither file is a service, a repository or a
 * route. The exclusions that *are* inside the roots are listed, with their
 * reasons, in `VENDOR_LITERAL_EXCLUSIONS`.
 *
 * @see docs/adr/ADR-0999-adapter-key-and-logging-facade.md
 */

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const webSrc = join(repoRoot, "apps/web/src");

/**
 * One pass over the three roots, shared by the cases below — the scan reads
 * repository files, so it runs once per spec file rather than once per case.
 */
const scan = scanVendorLiterals(webSrc);

describe("the vendor adapter literal stays out of service, repository and route source", () => {
  it("appears in no file under server/billing, server/payments or app/api", () => {
    // Assert — an empty list here is the contract; each entry is a restatement
    // of the key set that PAYMENT_ADAPTER_KEYS already owns.
    expect(scan.violations.map(({ file, line }) => `${file}:${String(line)}`)).toEqual([]);
  });

  it("scans the three K4 roots, so an empty result is not vacuous", () => {
    // Assert — the two files that carry the restated union today are read by
    // the scan, so a clean result means they were cleaned, not skipped.
    expect(scan.scanned).toContain("server/billing/one-time-charge.ts");
    expect(scan.scanned).toContain("app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts");
  });

  it("honours the documented exclusions", () => {
    // Assert — the port declares the key set (K3), a colocated spec is a
    // fixture, and the adapters are where the vendor name belongs (K4).
    expect(scan.scanned).not.toContain("server/payments/payment-provider.ts");
    expect(scan.scanned).not.toContain("server/billing/webhook-projection.test.ts");
    expect(scan.scanned).not.toContain("server/adapters/cashfree/cashfree-provider.ts");
  });
});
