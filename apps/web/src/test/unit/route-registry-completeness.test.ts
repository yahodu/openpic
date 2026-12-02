import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { describe, expect, it } from "vitest";

import {
  AUTH_LABELS,
  IDEMPOTENCY_MODES,
  RATE_CLASSES,
  checkRouteRegistry,
  routeTemplateFromFile,
} from "@/server/http/route-registry";
import type { HttpMethod, RouteRegistration, RouteSourceFile } from "@/server/http/route-registry";

/**
 * U1 — the route-registry completeness checker, over fixture route sets
 * (OP-142 §1, ADR-1005).
 *
 * The gateway this file pins is the **pure** half of the contract-conformance
 * suite: `checkRouteRegistry` compares the route files a glob found with the
 * entries the registry declares, and answers one violation per drift. The
 * integration half (`route-registry-conformance.test.ts`, I1) runs the same
 * checker over the real `app/api/v1` tree; this file runs it over fixtures, so
 * each rule reds on its own cause instead of being buried in a 134-route diff.
 *
 * Why a registry at all: no gate proved a route declares *who* may call it,
 * *how* it is rate limited, whether it is idempotent, and which contract
 * section it implements. A route could ship with none of those and every
 * existing suite stayed green.
 *
 * ## The contract this file pins (RED and GREEN must not diverge)
 *
 * ```ts
 * type AuthLabel = "optional" | "user" | "admin" | "internal" | "webhook" | "attendee" | "test_only";
 * type IdempotencyMode = "required" | "optional" | "none";
 * type RateClass = <the contract §0.11 class names> | "none";
 *
 * interface RouteRegistration {
 *   readonly route: string;                 // pipeline template, ":param" style
 *   readonly methods: readonly HttpMethod[];
 *   readonly auth: AuthLabel;
 *   readonly rateClass: RateClass;
 *   readonly idempotency: IdempotencyMode;
 *   readonly section: string | null;        // "§1.2"; null only on a test_only route
 *   readonly body?: z.ZodType | undefined;  // present only when the route reads a body
 *   readonly response: z.ZodType;
 * }
 *
 * interface RouteSourceFile {
 *   readonly file: string;                  // repo-relative path to the route.ts
 *   readonly methods: readonly HttpMethod[];
 * }
 *
 * interface RegistryViolation {
 *   readonly code: RegistryViolationCode;
 *   readonly route: string;                 // the template, or the file when it has none
 *   readonly detail: string;                // names the route and the field/value
 * }
 *
 * routeTemplateFromFile(file: string): string
 * checkRouteRegistry(input: {
 *   routes: readonly RouteSourceFile[];
 *   registrations: readonly RouteRegistration[];
 * }): readonly RegistryViolation[]
 * ```
 */

/** The response schema every fixture registration declares (shape is irrelevant). */
const responseSchema = z.object({ ok: z.boolean() });

/** A request schema for the fixtures that legitimately read a body. */
const requestSchema = z.object({ name: z.string() });

/**
 * A repository-relative `route.ts` path and the handlers it exports.
 *
 * @param file - The path the completeness check receives.
 * @param methods - The handlers the file exports.
 */
function makeRouteFile(file: string, methods: readonly HttpMethod[] = ["GET"]): RouteSourceFile {
  return { file, methods };
}

/** The complete, valid registration the fixture sets start from. */
function baseRegistration(): RouteRegistration {
  return {
    route: "/api/v1/fixtures/widgets",
    methods: ["GET"],
    auth: "user",
    rateClass: "read.normal",
    idempotency: "none",
    section: "§1.2",
    response: responseSchema,
  };
}

/**
 * Build one fixture registration.
 *
 * A fixture factory, not production code: the cast lets a case express an
 * invalid registration (`auth: "root"`, a missing field) that the real type
 * forbids, which is exactly what the checker must reject.
 *
 * @param overrides - Fields to replace on {@link baseRegistration}.
 * @returns A registration the checker will judge.
 */
function makeRegistration(overrides: Record<string, unknown> = {}): RouteRegistration {
  const draft = { ...baseRegistration() };
  return Object.assign(draft, overrides);
}

/**
 * Break one field of a valid registration without a cast at the call site.
 *
 * @param field - The field to remove, so the registration arrives incomplete.
 * @returns A registration missing `field`.
 */
function makeRegistrationWithout(field: keyof RouteRegistration): RouteRegistration {
  const draft: Record<string, unknown> = { ...baseRegistration() };
  Reflect.deleteProperty(draft, field);
  return Object.assign({} as RouteRegistration, draft);
}

/**
 * Project violations onto their `[code, route]` pairs.
 *
 * `detail` is free-form prose (it exists so a CI failure names the field), so
 * the fixtures assert the code and the route and never the wording.
 *
 * @param routes - The fixture route files.
 * @param registrations - The fixture registrations.
 */
function codesOf(
  routes: readonly RouteSourceFile[],
  registrations: readonly RouteRegistration[]
): [string, string][] {
  return checkRouteRegistry({ routes, registrations }).map((violation) => [
    violation.code,
    violation.route,
  ]);
}

describe("routeTemplateFromFile", () => {
  it.each([
    {
      name: "a static route",
      file: "apps/web/src/app/api/v1/health/route.ts",
      template: "/api/v1/health",
    },
    {
      name: "a dynamic segment",
      file: "apps/web/src/app/api/v1/me/push-tokens/[tokenId]/route.ts",
      template: "/api/v1/me/push-tokens/:tokenId",
    },
    {
      name: "two dynamic segments",
      file: "apps/web/src/app/api/v1/tenants/[tenantId]/events/[eventId]/route.ts",
      template: "/api/v1/tenants/:tenantId/events/:eventId",
    },
    {
      name: "a colon-action folder",
      file: "apps/web/src/app/api/v1/events/[eventId]/access-links:rotate/route.ts",
      template: "/api/v1/events/:eventId/access-links:rotate",
    },
    {
      name: "a test-support route",
      file: "apps/web/src/app/api/v1/test-support/otp/route.ts",
      template: "/api/v1/test-support/otp",
    },
  ])("turns $name into the pipeline's colon template", ({ file, template }) => {
    expect(routeTemplateFromFile(file)).toBe(template);
  });

  it.each([
    {
      name: "a cron helper module",
      file: "apps/web/src/app/api/v1/internal/cron/_lib/run-cron-route.ts",
    },
    {
      name: "a billing helper module",
      file: "apps/web/src/app/api/v1/internal/cron/_lib/run-billing-cron-route.ts",
    },
  ])("answers an empty template for $name, whose basename is not route.ts", ({ file }) => {
    // Only a file named exactly `route.ts` is a route module. `_lib/*-route.ts`
    // helpers end with the same four characters, so a suffix match would hand
    // the enumeration two entries that have no pipeline surface — and a GREEN
    // could then satisfy the real-tree conformance case with two phantom
    // registrations. The empty template keeps such a file out of the
    // `/api/v1` filter and out of the checker's inputs.
    expect(routeTemplateFromFile(file)).toBe("");
  });
});

describe("checkRouteRegistry", () => {
  it("reports no violation when every route file has one complete registration", () => {
    const routes = [
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts", ["GET", "POST"]),
    ];

    const violations = checkRouteRegistry({
      routes,
      registrations: [makeRegistration({ methods: ["POST", "GET"] })],
    });

    expect(violations).toEqual([]);
  });

  it("reports a route file that has no registration", () => {
    const routes = [
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts"),
      makeRouteFile("apps/web/src/app/api/v1/fixtures/gadgets/route.ts"),
    ];

    expect(codesOf(routes, [makeRegistration()])).toEqual([
      ["unregistered_route", "/api/v1/fixtures/gadgets"],
    ]);
  });

  it("reports a registration that has no route file", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];

    expect(
      codesOf(routes, [makeRegistration(), makeRegistration({ route: "/api/v1/fixtures/ghosts" })])
    ).toEqual([["orphan_registration", "/api/v1/fixtures/ghosts"]]);
  });

  it("ignores route files outside the /api/v1 surface", () => {
    const routes = [
      makeRouteFile("apps/web/src/app/api/auth/[...all]/route.ts", ["GET", "POST"]),
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts"),
    ];

    expect(codesOf(routes, [makeRegistration()])).toEqual([]);
  });

  it("ignores a file whose basename is not exactly route.ts", () => {
    // `_lib/run-cron-route.ts` is a helper, not a route module: it must not
    // become an `unregistered_route` violation, and it must not be registrable.
    const routes = [
      makeRouteFile("apps/web/src/app/api/v1/internal/cron/_lib/run-cron-route.ts"),
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts"),
    ];

    expect(codesOf(routes, [makeRegistration()])).toEqual([]);
  });

  it("reports each missing required field by name", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];
    const violations = checkRouteRegistry({
      routes,
      registrations: [makeRegistrationWithout("auth"), makeRegistrationWithout("idempotency")],
    });

    expect(violations.map((violation) => [violation.code, violation.route])).toEqual([
      ["missing_field", "/api/v1/fixtures/widgets"],
      ["missing_field", "/api/v1/fixtures/widgets"],
    ]);
    expect(violations.map((violation) => violation.detail)).toEqual([
      expect.stringContaining("auth"),
      expect.stringContaining("idempotency"),
    ]);
  });

  it("reports an auth label that is not in the declared set", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];
    const violations = checkRouteRegistry({
      routes,
      registrations: [makeRegistration({ auth: "root" })],
    });

    expect(violations.map((violation) => [violation.code, violation.route])).toEqual([
      ["invalid_field_value", "/api/v1/fixtures/widgets"],
    ]);
    expect(violations[0]?.detail).toContain("root");
  });

  it("reports a rate class that the contract does not define", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];
    const violations = checkRouteRegistry({
      routes,
      registrations: [makeRegistration({ rateClass: "read.fast" })],
    });

    expect(violations.map((violation) => [violation.code, violation.route])).toEqual([
      ["invalid_field_value", "/api/v1/fixtures/widgets"],
    ]);
    expect(violations[0]?.detail).toContain("read.fast");
  });

  it("reports methods that disagree with the file's exported handlers", () => {
    const routes = [
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts", ["GET", "PATCH"]),
    ];

    expect(codesOf(routes, [makeRegistration({ methods: ["GET"] })])).toEqual([
      ["method_mismatch", "/api/v1/fixtures/widgets"],
    ]);
  });

  it("reports a contract section reference that is not a §-prefixed number", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];

    expect(codesOf(routes, [makeRegistration({ section: "section 1.2" })])).toEqual([
      ["malformed_section", "/api/v1/fixtures/widgets"],
    ]);
  });

  it("rejects a contract section on a test-only route", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/test-support/otp/route.ts")];

    expect(
      codesOf(routes, [
        makeRegistration({
          route: "/api/v1/test-support/otp",
          auth: "test_only",
          rateClass: "none",
          section: "§1.2",
        }),
      ])
    ).toEqual([["malformed_section", "/api/v1/test-support/otp"]]);
  });

  it("reports a request body schema declared on a GET", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];

    expect(codesOf(routes, [makeRegistration({ body: requestSchema })])).toEqual([
      ["unexpected_request_schema", "/api/v1/fixtures/widgets"],
    ]);
  });

  it("reports two registrations for one route template", () => {
    const routes = [makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts")];

    expect(codesOf(routes, [makeRegistration(), makeRegistration({ auth: "admin" })])).toEqual([
      ["duplicate_registration", "/api/v1/fixtures/widgets"],
    ]);
  });

  it("names the offending route in every violation's detail", () => {
    const routes = [
      makeRouteFile("apps/web/src/app/api/v1/fixtures/gadgets/route.ts"),
      makeRouteFile("apps/web/src/app/api/v1/fixtures/widgets/route.ts"),
    ];
    const violations = checkRouteRegistry({
      routes,
      registrations: [makeRegistration({ rateClass: "read.fast" })],
    });

    expect(violations).toHaveLength(2);
    for (const violation of violations) {
      expect(violation.detail).toContain(violation.route);
    }
  });
});

describe("the declared vocabularies", () => {
  it("carries exactly the contract §0.11 rate classes plus the unscheduled marker", () => {
    const contract = fileURLToPath(new URL("../../../../../docs/API Contract.md", import.meta.url));
    const markdown = readFileSync(contract, "utf8");
    const section = markdown.slice(
      markdown.indexOf("## 0.11 Rate limiting"),
      markdown.indexOf("## 0.12 Headers")
    );

    // Every §0.11 table row opens with its class name in a backticked cell.
    const documented = new Set<string>();
    for (const line of section.split("\n")) {
      const match = /^\|\s*`([a-z][a-z.]*)`\s*\|/.exec(line);
      if (match?.[1] !== undefined) {
        documented.add(match[1]);
      }
    }

    expect(documented.size).toBe(16);
    expect([...RATE_CLASSES].sort()).toEqual([...documented, "none"].sort());
    expect(AUTH_LABELS).toEqual([
      "optional",
      "user",
      "admin",
      "internal",
      "webhook",
      "attendee",
      "test_only",
    ]);
    expect(IDEMPOTENCY_MODES).toEqual(["required", "optional", "none"]);
  });
});
