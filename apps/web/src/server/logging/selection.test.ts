import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEnv, type EnvInput } from "../../test/factories/env";

/**
 * Contract under test — transport selection from the environment.
 *
 * `createLoggerFromEnv()` builds the process logger from `getConfig()`:
 *   - `LOG_TRANSPORTS` is a comma list of transport names (`stdout`,
 *     `betterstack`) resolved to adapters — switching destinations is an env
 *     change, never a code change;
 *   - `LOG_LEVEL` becomes the level policy;
 *   - an unknown transport name fails fast with an error naming the value;
 *   - `LOG_TRANSPORTS=betterstack` with `BETTERSTACK_SOURCE_TOKEN` set builds the
 *     adapter and ships one Logtail batch to the ingest endpoint with the bearer
 *     token (ADR-0999 K1: selection stays the only way in).
 */

type LoggingModule = typeof import("./index");

const ORIGINAL_ENV = process.env;

/** Better Stack ingest endpoint the selected adapter posts to, intercepted by MSW. */
const INGEST_URL = "https://in.logs.betterstack.com";

/**
 * Network boundary for the selected-transport case.
 *
 * `betterStackTransport` resolves `globalThis.fetch` at flush time, so the
 * request the selector builds is observable only at the network boundary. The
 * integration harness owns its own server; this file runs in the `unit` project
 * and therefore carries its own.
 */
const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterAll(() => {
  server.close();
});

/** Import a fresh copy of the logging module under a replaced environment. */
async function loadLogging(env: EnvInput): Promise<LoggingModule> {
  vi.resetModules();

  const clean = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );

  process.env = { ...clean } as unknown as NodeJS.ProcessEnv;

  return import("./index");
}

/** Collect everything written to stdout while `run` executes. */
function captureStdout(run: () => void): string {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    run();
    return write.mock.calls.map((call) => String(call[0])).join("");
  } finally {
    write.mockRestore();
  }
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
  server.resetHandlers();
  vi.restoreAllMocks();
});

describe("createLoggerFromEnv — transport selection", () => {
  it("writes a JSON line to stdout when LOG_TRANSPORTS=stdout", async () => {
    const { createLoggerFromEnv } = await loadLogging(
      makeEnv({ LOG_TRANSPORTS: "stdout", LOG_LEVEL: "info" })
    );

    let output = "";
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      createLoggerFromEnv().info("hello from env", { event: "e", requestId: "r" });
      output = write.mock.calls.map((call) => String(call[0])).join("");
    } finally {
      write.mockRestore();
    }

    expect(output).toContain("hello from env");

    const line = output.split("\n").find((candidate) => candidate.includes("hello from env"));
    expect(JSON.parse(line ?? "{}")).toMatchObject({ level: "info", msg: "hello from env" });
  });

  it("honours LOG_LEVEL from the environment", async () => {
    const { createLoggerFromEnv } = await loadLogging(
      makeEnv({ LOG_TRANSPORTS: "stdout", LOG_LEVEL: "error" })
    );

    const output = captureStdout(() => {
      createLoggerFromEnv().info("should be dropped", { event: "e", requestId: "r" });
    });

    expect(output).not.toContain("should be dropped");
  });

  it("throws a configuration error naming an unknown transport", async () => {
    const { createLoggerFromEnv } = await loadLogging(makeEnv({ LOG_TRANSPORTS: "bogus" }));

    expect(() => createLoggerFromEnv()).toThrow(/bogus/);
  });

  it("fails fast naming BETTERSTACK_SOURCE_TOKEN when betterstack is selected without it", async () => {
    const { createLoggerFromEnv } = await loadLogging(makeEnv({ LOG_TRANSPORTS: "betterstack" }));

    expect(() => createLoggerFromEnv()).toThrow(/BETTERSTACK_SOURCE_TOKEN/);
  });

  it("POSTs one Logtail batch with the bearer token when LOG_TRANSPORTS=betterstack", async () => {
    const requests: { authorization: string | null; body: unknown }[] = [];

    server.use(
      http.post(INGEST_URL, async ({ request }) => {
        requests.push({
          authorization: request.headers.get("authorization"),
          body: await request.json(),
        });
        return new HttpResponse(null, { status: 202 });
      })
    );

    const { createLoggerFromEnv } = await loadLogging(
      makeEnv({
        LOG_TRANSPORTS: "betterstack",
        LOG_LEVEL: "info",
        BETTERSTACK_SOURCE_TOKEN: "env-source-token",
      })
    );

    const logger = createLoggerFromEnv();
    logger.info("selected by env", { event: "log.selected", requestId: "req-env" });
    await logger.flush();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.authorization).toBe("Bearer env-source-token");
    expect(requests[0]?.body).toEqual([
      expect.objectContaining({
        dt: expect.any(String),
        level: "info",
        message: "selected by env",
      }),
    ]);
  });
});
