import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ROUTE_REGISTRY, routeTemplateFromFile } from "@/server/http/route-registry";

/**
 * The `/api/v1/admin/**` half of the route registry (OP-143 §1, contract §9.1).
 *
 * §9.1 has no exceptions to state: *"Namespace `/api/v1/admin/**`. Auth `admin`
 * … on every route, no exceptions"*, and §0.11 gives the namespace its own rate
 * class. The general conformance spec (OP-142) already proves every `route.ts` is
 * registered and every field is filled; what it cannot know is that this
 * **namespace** carries only one auth label and one rate class. That rule is the
 * gate for every later admin lane: a new admin route that forgets the label is
 * refused here rather than discovered in production.
 *
 * The spec is non-vacuous in both directions: the namespace must hold at least
 * one registration, and every `route.ts` under the admin tree must have exactly
 * one.
 */

/** The repository root, resolved from this file so it follows the worktree. */
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The admin subtree of the Next.js app directory. */
const adminDirectory = join(repoRoot, "apps", "web", "src", "app", "api", "v1", "admin");

/** The route template prefix every admin registration must carry. */
const ADMIN_PREFIX = "/api/v1/admin/";

/** The one contract part (§9.x) admin routes implement. */
const ADMIN_SECTION = /^§9\.\d+$/;

/** The handlers a `route.ts` may export. */
const HANDLER_EXPORT =
  /^export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm;

/** Every admin registration, in registry order. */
const adminRegistrations = ROUTE_REGISTRY.filter((registration) =>
  registration.route.startsWith(ADMIN_PREFIX)
);

/**
 * Every `route.ts` under the admin tree, as a pipeline template.
 *
 * @returns One template per route file; `[]` when the tree does not exist yet.
 */
function adminRouteTemplates(): string[] {
  const templates: string[] = [];

  if (!existsSync(adminDirectory)) {
    return templates;
  }

  for (const entry of readdirSync(adminDirectory, { recursive: true, encoding: "utf8" })) {
    if (basename(entry) !== "route.ts") {
      continue;
    }
    const file = `apps/web/src/app/api/v1/admin/${entry.split("\\").join("/")}`;
    templates.push(routeTemplateFromFile(file));
  }

  return templates;
}

/** The exported handlers of one admin `route.ts`, read from disk. */
function handlersOf(template: string): string[] {
  const relative = template.slice("/api/v1/admin/".length);
  const file = join(adminDirectory, relative, "route.ts");
  if (!existsSync(file)) {
    return [];
  }
  return [...readFileSync(file, "utf8").matchAll(HANDLER_EXPORT)].map((match) => match[1] ?? "");
}

describe("the admin namespace in the route registry (§9.1)", () => {
  it("registers at least one admin route, so the rule cannot pass vacuously", () => {
    expect(adminRegistrations.length).toBeGreaterThan(0);
  });

  it("has a registration for every admin route module on disk", () => {
    const registered = adminRegistrations.map((registration) => registration.route).sort();

    expect(registered).toEqual(adminRouteTemplates().sort());
  });

  it("declares the admin auth label, the admin rate class and a §9 section on every admin route", () => {
    const drift = adminRegistrations
      .filter(
        (registration) =>
          registration.auth !== "admin" ||
          registration.rateClass !== "admin" ||
          registration.section === null ||
          !ADMIN_SECTION.test(registration.section)
      )
      .map((registration) => ({
        route: registration.route,
        auth: registration.auth,
        rateClass: registration.rateClass,
        section: registration.section,
      }));

    expect(drift).toEqual([]);
  });

  it("registers the platform-admin invitation route as an idempotency-required POST", () => {
    const registration = adminRegistrations.find(
      (candidate) => candidate.route === "/api/v1/admin/invitations"
    );

    expect(registration).toBeDefined();
    expect(registration?.methods).toEqual(["POST"]);
    // §0.9 lists this route among the twelve that REQUIRE the key.
    expect(registration?.idempotency).toBe("required");
    expect(registration?.section).toBe("§9.2");
    expect(handlersOf("/api/v1/admin/invitations")).toEqual(["POST"]);
  });
});
