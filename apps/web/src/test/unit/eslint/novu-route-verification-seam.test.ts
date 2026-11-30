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
 *     `getNovuRuntimeConfig` or `NOVU_WEBHOOK_SECRET` (the vendor config);
 *   - no **computed member access** that spells one of those names as a string
 *     literal (`nodeCrypto["createHmac"]`), so a namespace import cannot hide
 *     the algorithm behind bracket syntax;
 *   - the module's `node:crypto` import names **only** `createHash` — no
 *     namespace binding, no default binding, no second primitive — and
 *     `node:crypto` is never reached dynamically (`await import(...)`,
 *     `require(...)`);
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

/** The only module specifier whose import clause this suite inspects closely. */
const NODE_CRYPTO = "node:crypto";

/** Visit every node below `root`, depth first. */
function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root);
  root.forEachChild((child) => {
    walk(child, visit);
  });
}

/** A string literal's text, for a literal or a substitution-free template. */
function staticText(node: ts.Node | undefined): string | null {
  if (node === undefined) {
    return null;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/** Every identifier the module's code names (comments and strings excluded). */
const IDENTIFIERS = new Set<string>();

/** Every member name the module spells as a computed string literal (`x["name"]`). */
const COMPUTED_MEMBER_NAMES = new Set<string>();

/** Every module specifier the module imports from (static imports only). */
const MODULE_SPECIFIERS = new Set<string>();

/** The names the module's `node:crypto` import clause binds (`{ name as alias }`). */
const NODE_CRYPTO_NAMED_IMPORTS = new Set<string>();

/** Every `import * as ns from "node:crypto"` binding. */
const NODE_CRYPTO_NAMESPACE_IMPORTS: string[] = [];

/** Every `import ns from "node:crypto"` default binding. */
const NODE_CRYPTO_DEFAULT_IMPORTS: string[] = [];

/** How many times the module reaches `node:crypto` outside a static import. */
let NODE_CRYPTO_DYNAMIC_IMPORTS = 0;

walk(ROUTE_FILE, (node) => {
  if (ts.isIdentifier(node)) {
    IDENTIFIERS.add(node.text);
  }

  if (ts.isElementAccessExpression(node)) {
    const name = staticText(node.argumentExpression);
    if (name !== null) {
      COMPUTED_MEMBER_NAMES.add(name);
    }
  }

  if (ts.isImportDeclaration(node)) {
    const specifier = staticText(node.moduleSpecifier);
    if (specifier !== null) {
      MODULE_SPECIFIERS.add(specifier);
    }
    if (specifier === NODE_CRYPTO && node.importClause !== undefined) {
      if (node.importClause.name !== undefined) {
        NODE_CRYPTO_DEFAULT_IMPORTS.push(node.importClause.name.text);
      }
      const bindings = node.importClause.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) {
          NODE_CRYPTO_NAMESPACE_IMPORTS.push(bindings.name.text);
        } else {
          for (const element of bindings.elements) {
            NODE_CRYPTO_NAMED_IMPORTS.add((element.propertyName ?? element.name).text);
          }
        }
      }
    }
  }

  if (ts.isCallExpression(node)) {
    // `import("node:crypto")` and `require("node:crypto")` both reach the
    // module without a static import clause, so the clause pin cannot see them.
    const callee = node.expression;
    const isReach =
      callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === "require");
    if (isReach && staticText(node.arguments[0]) === NODE_CRYPTO) {
      NODE_CRYPTO_DYNAMIC_IMPORTS += 1;
    }
  }
});

describe("the Novu webhook route depends on the MessageTransport port, not on the vendor scheme", () => {
  it("does not implement the Svix signature algorithm itself, not even behind a computed member", () => {
    // Assert — one named object, so a failure names the leaked identifier (or
    // the leaked string literal) exactly.
    expect({
      createHmac: IDENTIFIERS.has("createHmac"),
      timingSafeEqual: IDENTIFIERS.has("timingSafeEqual"),
      signingKey: IDENTIFIERS.has("signingKey"),
      signatureMatches: IDENTIFIERS.has("signatureMatches"),
      computedCreateHmac: COMPUTED_MEMBER_NAMES.has("createHmac"),
      computedTimingSafeEqual: COMPUTED_MEMBER_NAMES.has("timingSafeEqual"),
      computedSigningKey: COMPUTED_MEMBER_NAMES.has("signingKey"),
      computedSignatureMatches: COMPUTED_MEMBER_NAMES.has("signatureMatches"),
    }).toEqual({
      createHmac: false,
      timingSafeEqual: false,
      signingKey: false,
      signatureMatches: false,
      computedCreateHmac: false,
      computedTimingSafeEqual: false,
      computedSigningKey: false,
      computedSignatureMatches: false,
    });
  });

  it("does not read the Novu signing secret from the vendor config or the environment", () => {
    // Assert
    expect({
      getNovuRuntimeConfig: IDENTIFIERS.has("getNovuRuntimeConfig"),
      novuWebhookSecret: IDENTIFIERS.has("NOVU_WEBHOOK_SECRET"),
      computedGetNovuRuntimeConfig: COMPUTED_MEMBER_NAMES.has("getNovuRuntimeConfig"),
      computedNovuWebhookSecret: COMPUTED_MEMBER_NAMES.has("NOVU_WEBHOOK_SECRET"),
    }).toEqual({
      getNovuRuntimeConfig: false,
      novuWebhookSecret: false,
      computedGetNovuRuntimeConfig: false,
      computedNovuWebhookSecret: false,
    });
  });

  it("imports nothing from node:crypto but the IP-digest primitive, statically", () => {
    // Assert — a namespace binding is what lets `nodeCrypto["createHmac"]`
    // reach the algorithm without naming an identifier; a dynamic import is
    // what lets it reach the module without an import clause at all.
    expect({
      namedImports: [...NODE_CRYPTO_NAMED_IMPORTS].sort(),
      namespaceImports: NODE_CRYPTO_NAMESPACE_IMPORTS,
      defaultImports: NODE_CRYPTO_DEFAULT_IMPORTS,
      dynamicImports: NODE_CRYPTO_DYNAMIC_IMPORTS,
    }).toEqual({
      namedImports: ["createHash"],
      namespaceImports: [],
      defaultImports: [],
      dynamicImports: 0,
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
