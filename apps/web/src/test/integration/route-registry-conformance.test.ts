import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ROUTE_REGISTRY,
  checkRouteRegistry,
  routeTemplateFromFile,
} from "@/server/http/route-registry";
import type { HttpMethod, RouteSourceFile } from "@/server/http/route-registry";

/**
 * I1 — the real `app/api/v1` tree against the real registry (OP-142 §1,
 * ADR-1005).
 *
 * U1 proves the checker's rules over fixtures; this file is the gate: it
 * enumerates every `route.ts` under `apps/web/src/app/api/v1` with a recursive
 * read, parses the handlers each file exports, and asserts the checker answers
 * **no** violation. A route that ships without a registry entry, a registry
 * entry whose file is gone, a handler added without its method, or a field left
 * empty is a CI failure here.
 *
 * It also cross-checks the registry against the prose it cites: every
 * registration's `section` must exist as a heading in `docs/API Contract.md`,
 * and every route the contract §0.9 marks **REQUIRED** for `Idempotency-Key`
 * must declare `idempotency: "required"`. Those two turn "we wrote a section
 * reference" into "the section exists", and "we set a flag" into "the contract
 * agrees".
 */

/** The repository root, resolved from this file so it follows the worktree it runs in. */
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The Next.js app directory the route files live under. */
const appDirectory = join(repoRoot, "apps", "web", "src", "app");

/** The contract document the registry's section references and flags are checked against. */
const contractPath = join(repoRoot, "docs", "API Contract.md");

/** The handlers a `route.ts` may export (Next.js App Router route handlers). */
const HANDLER_EXPORT =
  /^export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm;

/** Every collection segment of a request path, normalised so parameter names do not matter. */
const PARAM_SEGMENT = /:[^/]+/g;

/** A heading number in the contract (`## 1.2 Current user` -> `1.2`). */
const CONTRACT_HEADING = /^## (\d+(?:\.\d+)*)\s/gm;

/** One contract-required `Idempotency-Key` line (`POST /tenants/{t}/billing/checkout`). */
const CONTRACT_IDEMPOTENT_ROUTE = /^(GET|POST|PUT|PATCH|DELETE) (\/\S+)$/gm;

/**
 * Read every `route.ts` under the app directory into a completeness-check input.
 *
 * Only a file whose basename is **exactly** `route.ts` is a route module. A
 * suffix match would also collect `_lib/*-route.ts` helpers
 * (`internal/cron/_lib/run-cron-route.ts`, `run-billing-cron-route.ts`), which
 * have no pipeline surface; the checker would then demand a registration for
 * each and a GREEN could satisfy it with a phantom entry.
 *
 * @returns One entry per route file, with the handlers it exports.
 */
function readRouteFiles(): RouteSourceFile[] {
  const files: RouteSourceFile[] = [];

  for (const entry of readdirSync(appDirectory, { recursive: true, encoding: "utf8" })) {
    if (basename(entry) !== "route.ts") {
      continue;
    }
    const absolute = join(appDirectory, entry);
    const methods = [...readFileSync(absolute, "utf8").matchAll(HANDLER_EXPORT)].map(
      (match): HttpMethod => match[1] as HttpMethod
    );
    files.push({
      file: `apps/web/src/app/${entry.split("\\").join("/")}`,
      methods: [...new Set(methods)].sort(),
    });
  }

  return files;
}

/** Every route file under `/api/v1`, which is the surface the registry owns. */
const routeFiles = readRouteFiles().filter((route) =>
  routeTemplateFromFile(route.file).startsWith("/api/v1/")
);

/** The contract text, read once. */
const contract = readFileSync(contractPath, "utf8");

/** The contract's own section numbers (`1.2`, `0.15`, …). */
const contractSections = new Set([...contract.matchAll(CONTRACT_HEADING)].map((match) => match[1]));

/** Normalise a path so `:tenantId` and `{t}` compare equal. */
function normalised(path: string): string {
  return path.replace(PARAM_SEGMENT, "/:p");
}

/** The routes the contract marks `Idempotency-Key: REQUIRED` on, normalised. */
function contractIdempotentRoutes(): string[] {
  const section = contract.slice(
    contract.indexOf("## 0.9 Idempotency"),
    contract.indexOf("## 0.10 Concurrency")
  );
  return [...section.matchAll(CONTRACT_IDEMPOTENT_ROUTE)].map((match) =>
    normalised(`/api/v1${match[2]?.split("{").join(":").split("}").join("") ?? ""}`)
  );
}

describe("the route registry against app/api/v1", () => {
  it("registers every route file with the fields its pipeline declares", () => {
    // A non-vacuous counter: an empty glob would otherwise make "no violations" a lie.
    expect(routeFiles.length).toBeGreaterThanOrEqual(134);

    expect(checkRouteRegistry({ routes: routeFiles, registrations: ROUTE_REGISTRY })).toEqual([]);
  });

  it("carries exactly one registration per route file", () => {
    expect(ROUTE_REGISTRY.map((registration) => registration.route).sort()).toEqual(
      routeFiles.map((route) => routeTemplateFromFile(route.file)).sort()
    );
  });

  it("enumerates only files named exactly route.ts, never a *-route.ts helper", () => {
    const entries = readdirSync(appDirectory, { recursive: true, encoding: "utf8" });
    const exactRouteModules = entries
      .filter((entry) => basename(entry) === "route.ts")
      .map((entry) => entry.split("\\").join("/"))
      .sort();

    // The tree also holds `_lib/*-route.ts` helpers, so a suffix match returns
    // more entries than the route modules and would let a GREEN register the
    // helpers to satisfy the case above.
    expect(
      readRouteFiles()
        .map((route) => route.file.slice("apps/web/src/app/".length))
        .sort()
    ).toEqual(exactRouteModules);
  });

  it("cites only contract sections that exist as headings", () => {
    const cited = ROUTE_REGISTRY.filter((registration) => registration.section !== null);

    // Guard the guard: a registry of empty section references would pass vacuously.
    expect(cited.length).toBeGreaterThanOrEqual(100);

    const missing = cited
      .map((registration) => ({
        route: registration.route,
        number: (registration.section ?? "").replace("§", ""),
      }))
      .filter((entry) => !contractSections.has(entry.number));

    expect(missing).toEqual([]);
  });

  it("declares idempotency on every route the contract requires it for", () => {
    const required = contractIdempotentRoutes();
    const byPath = new Map(ROUTE_REGISTRY.map((entry) => [normalised(entry.route), entry]));

    // `/admin/invitations` belongs to a later lane; every other required route is implemented.
    const implemented = required
      .map((path) => ({ path, registration: byPath.get(path) }))
      .filter((entry) => entry.registration !== undefined);

    expect(required.length).toBeGreaterThanOrEqual(12);
    expect(implemented.length).toBeGreaterThanOrEqual(11);
    expect(
      implemented
        .filter((entry) => entry.registration?.idempotency !== "required")
        .map((entry) => [entry.registration?.route, entry.registration?.idempotency])
    ).toEqual([]);
  });

  it("marks exactly the test-support routes as test_only", () => {
    const testOnly = ROUTE_REGISTRY.filter((registration) => registration.auth === "test_only")
      .map((registration) => registration.route)
      .sort();
    const testSupport = routeFiles
      .map((route) => routeTemplateFromFile(route.file))
      .filter((template) => template.startsWith("/api/v1/test-support/"))
      .sort();

    expect(testSupport.length).toBeGreaterThanOrEqual(2);
    expect(testOnly).toEqual(testSupport);
  });
});
