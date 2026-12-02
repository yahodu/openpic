import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CRON_REGISTRY } from "@/server/jobs/cron-registry";
import type { CronJobRegistration } from "@/server/jobs/cron-registry";

/**
 * I2 — the cron registry equals `vercel.json`'s `crons` list (OP-142 §5,
 * ADR-1005).
 *
 * Vercel is the only scheduler: a job whose `path`/`schedule` pair is missing
 * from `vercel.json` never runs in production, and a `vercel.json` entry whose
 * route file was deleted 404s forever — both silently, because nothing compared
 * the two lists. This file makes the comparison a gate in both directions.
 *
 * ## The contract this file pins (RED and GREEN must not diverge)
 *
 * ```ts
 * interface CronJobRegistration {
 *   readonly name: string;      // the `defineCronJob({ name })` the route runs
 *   readonly path: string;      // the scheduled route, "/api/v1/internal/cron/<name>"
 *   readonly schedule: string;  // the five-field cron expression
 * }
 * const CRON_REGISTRY: readonly CronJobRegistration[];
 * ```
 */

/** The repository root, resolved from this file so it follows the worktree it runs in. */
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The Vercel project configuration that owns the schedule. */
const vercelConfigPath = join(repoRoot, "apps", "web", "vercel.json");

/** The app directory the scheduled routes are served from. */
const appDirectory = join(repoRoot, "apps", "web", "src", "app");

/** A five-field cron expression (`* * * * *`, `30 20 * * *`). */
const FIVE_FIELD_CRON = /^(\S+ ){4}\S+$/;

/** One entry of `vercel.json`'s `crons` array. */
interface VercelCron {
  readonly path?: unknown;
  readonly schedule?: unknown;
}

/**
 * Read the `crons` list out of `vercel.json`.
 *
 * @returns The scheduled path and expression of every entry.
 */
function vercelCrons(): { path: string; schedule: string }[] {
  const raw = JSON.parse(readFileSync(vercelConfigPath, "utf8")) as { crons?: unknown };
  const crons = Array.isArray(raw.crons) ? (raw.crons as VercelCron[]) : [];

  return crons.map((cron) => ({
    path: text(cron.path),
    schedule: text(cron.schedule),
  }));
}

/**
 * Read a string field off untrusted JSON, without stringifying a non-string.
 *
 * @param value - The parsed value.
 * @returns The value when it is a string, else the empty string.
 */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Find the `route.ts` files an app-relative path resolves to.
 *
 * @returns Every route file under the app directory, as `api/.../route.ts` paths.
 */
function routeFiles(): string[] {
  return readdirSync(appDirectory, { recursive: true, encoding: "utf8" }).filter((entry) =>
    entry.endsWith("route.ts")
  );
}

/** A `CRON_REGISTRY` entry keyed for comparison. */
function key(entry: Pick<CronJobRegistration, "path" | "schedule">): string {
  return [entry.path, entry.schedule].join(" ");
}

describe("the cron registry against vercel.json", () => {
  it("equals vercel.json's crons list in both directions", () => {
    const scheduled = vercelCrons();

    // Guard the guard: two empty lists would satisfy an equality assertion.
    expect(scheduled.length).toBeGreaterThanOrEqual(19);

    expect(CRON_REGISTRY.map((entry) => key(entry)).sort()).toEqual(
      scheduled.map((entry) => key(entry)).sort()
    );
  });

  it("never schedules a path that has no route file", () => {
    const files = routeFiles();
    const missing = vercelCrons()
      .map((cron) => cron.path)
      .filter((path) => !files.includes(`${path.replace(/^\//, "")}/route.ts`));

    expect(vercelCrons().length).toBeGreaterThanOrEqual(19);
    expect(missing).toEqual([]);
  });

  it("keeps every scheduled path on the internal cron surface", () => {
    const offSurface = CRON_REGISTRY.map((entry) => entry.path).filter(
      (path) => !path.startsWith("/api/v1/internal/cron/")
    );

    expect(CRON_REGISTRY.length).toBeGreaterThanOrEqual(19);
    expect(offSurface).toEqual([]);
  });

  it("names every job after the last segment of its path", () => {
    const misnamed = CRON_REGISTRY.filter(
      (entry) => entry.path.split("/").filter(Boolean).at(-1) !== entry.name
    ).map((entry) => [entry.name, entry.path]);

    expect(CRON_REGISTRY.length).toBeGreaterThanOrEqual(19);
    expect(misnamed).toEqual([]);
  });

  it("uses a five-field cron expression for every schedule", () => {
    const malformed = CRON_REGISTRY.filter((entry) => !FIVE_FIELD_CRON.test(entry.schedule)).map(
      (entry) => [entry.name, entry.schedule]
    );

    expect(CRON_REGISTRY.length).toBeGreaterThanOrEqual(19);
    expect(malformed).toEqual([]);
  });

  it("keeps one registry entry per scheduled path, so a duplicate cannot double-run a job", () => {
    // A duplicate path in `vercel.json` reds the equality case above, and a
    // duplicate in the registry reds here: the registry is the deduplicated
    // truth both lists are compared through.
    const paths = CRON_REGISTRY.map((entry) => entry.path);

    expect(paths.length).toBeGreaterThanOrEqual(19);
    expect(paths.length).toBe(new Set(paths).size);
    expect(existsSync(vercelConfigPath)).toBe(true);
  });
});
