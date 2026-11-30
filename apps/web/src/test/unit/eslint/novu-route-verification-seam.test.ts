import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Unit / source contract — the Novu receipt inbox does not implement the
 * vendor's wire scheme (ADR-0998 D5, recorded here as ADR-1000).
 *
 * `POST /api/v1/webhooks/novu` shipped as the one route handler that verified
 * its own signature: `createHmac` + `timingSafeEqual` over Svix's
 * `webhook-id` / `webhook-timestamp` / `webhook-signature` scheme, keyed by a
 * direct `getNovuRuntimeConfig()` read. The payment inbox proves the seam is
 * avoidable — `PaymentProvider.verifyWebhook` owns the scheme and the route is
 * generic — so the notification port gains the same member and this route
 * depends on it.
 *
 * A behavioural suite can prove the route *accepts and refuses* through the
 * port (`webhook-novu-port-verification.test.ts`), but not that the route has
 * no private second copy of the algorithm: a route that consults the port and
 * then re-checks the HMAC itself passes every behavioural arm. This suite reads
 * the module's **syntax tree**, so the pin is on code rather than on prose: a
 * docblock may name `createHmac` while explaining the scheme, and an
 * identifier in the module may not.
 *
 * Pinned:
 *   - no identifier named `createHmac`, `timingSafeEqual`, `signingKey` or
 *     `signatureMatches` (the Svix algorithm's parts), and no identifier named
 *     `getNovuRuntimeConfig` (the vendor config accessor);
 *   - the route imports the port's route-facing accessor,
 *     `getNotificationTransport`, from `@/server/services/notification-transport`
 *     — the service seam `eslint.config.mjs` requires of route handlers.
 *
 * Out of scope: `createHash`/`hashClientIp` (the hashed-IP log field is not
 * vendor knowledge) and the `webhook-*` header names (the route must read them
 * to hand the headers to the port; owning their *meaning* is what moves).
 */

/** The repository root, from this spec's location under `apps/web/src/test`. */
const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));

/** The route under test, absolute. */
const ROUTE_PATH = `${repoRoot}apps/web/src/app/api/v1/webhooks/novu/route.ts`;

/** The route's source text. */
const ROUTE_SOURCE = readFileSync(ROUTE_PATH, "utf8");

/** The route parsed as TypeScript, so comments and prose mention nothing. */
const ROUTE_FILE = ts.createSourceFile(
  ROUTE_PATH,
  ROUTE_SOURCE,
  ts.ScriptTarget.ES2022,
  true,
  ts.ScriptKind.TS
);

/** Visit every node below `root`, depth first. */
function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root);
  root.forEachChild((child) => {
    walk(child, visit);
  });
}

/** Every identifier the module's code names (comments and strings excluded). */
const IDENTIFIERS = new Set<string>();

/** Every module specifier the module imports from. */
const MODULE_SPECIFIERS = new Set<string>();

walk(ROUTE_FILE, (node) => {
  if (ts.isIdentifier(node)) {
    IDENTIFIERS.add(node.text);
  }
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    MODULE_SPECIFIERS.add(node.moduleSpecifier.text);
  }
});

describe("the Novu webhook route depends on the MessageTransport port, not on the vendor scheme", () => {
  it("does not implement the Svix signature algorithm itself", () => {
    // Assert — one named object, so a failure names the leaked identifier.
    expect({
      createHmac: IDENTIFIERS.has("createHmac"),
      timingSafeEqual: IDENTIFIERS.has("timingSafeEqual"),
      signingKey: IDENTIFIERS.has("signingKey"),
      signatureMatches: IDENTIFIERS.has("signatureMatches"),
    }).toEqual({
      createHmac: false,
      timingSafeEqual: false,
      signingKey: false,
      signatureMatches: false,
    });
  });

  it("does not read the Novu signing secret from the vendor config accessor", () => {
    // Assert
    expect({ getNovuRuntimeConfig: IDENTIFIERS.has("getNovuRuntimeConfig") }).toEqual({
      getNovuRuntimeConfig: false,
    });
  });

  it("obtains the transport from the notification service, the port's route-facing accessor", () => {
    // Assert
    expect({ getNotificationTransport: IDENTIFIERS.has("getNotificationTransport") }).toEqual({
      getNotificationTransport: true,
    });
    expect([...MODULE_SPECIFIERS]).toContain("@/server/services/notification-transport");
  });
});
