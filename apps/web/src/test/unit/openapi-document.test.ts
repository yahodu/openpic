import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { describe, expect, it } from "vitest";

import { buildOpenApiDocument } from "@/server/http/openapi";
import type { RouteRegistration } from "@/server/http/route-registry";

/**
 * U2 — OpenAPI 3.1 generation (OP-142 §2, ADR-1005).
 *
 * `docs/API Contract.md` is the specification; nothing generated the machine
 * document, and nothing proved the two agree. This file pins the generator over
 * a **fixture** registry (three routes, one of them dynamic), so each rule reds
 * on its own cause; the real registry is generated and compared byte-for-byte
 * by the last case here, and the integration half (I1) proves the registry
 * itself is complete.
 *
 * The document is the backstop for §0.6 (one error envelope everywhere) and
 * §0.3 (the credential surfaces): a client that generates from it must get the
 * envelope and the security schemes without reading the prose.
 *
 * ## The contract this file pins (RED and GREEN must not diverge)
 *
 * ```ts
 * buildOpenApiDocument(registrations?: readonly RouteRegistration[]): unknown
 * ```
 *
 * Called with no argument it generates the document for `ROUTE_REGISTRY`; the
 * result is the JSON committed at `docs/openapi.json`.
 */

/** The response schema the fixture routes answer with. */
const healthSchema = z.object({ status: z.literal("ok"), uptimeMs: z.number().int() });

/** The fixture registry: one public read, one authenticated read with a path slot, one internal write. */
const FIXTURE_REGISTRY: readonly RouteRegistration[] = [
  {
    route: "/api/v1/health",
    methods: ["GET"],
    auth: "optional",
    rateClass: "read.normal",
    idempotency: "none",
    section: "§0.2",
    response: healthSchema,
  },
  {
    route: "/api/v1/me/push-tokens/:tokenId",
    methods: ["GET", "DELETE"],
    auth: "user",
    rateClass: "read.normal",
    idempotency: "none",
    section: "§1.2",
    response: z.object({ id: z.string() }),
  },
  {
    route: "/api/v1/internal/cron/sample",
    methods: ["POST"],
    auth: "internal",
    rateClass: "internal",
    idempotency: "none",
    section: "§10.2",
    response: z.object({ status: z.string() }),
  },
];

/** The document as the plain JSON object a client reads. */
function fixtureDocument(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(buildOpenApiDocument(FIXTURE_REGISTRY))) as Record<
    string,
    unknown
  >;
}

/** Narrow a value to a plain object, failing the caller when it is not one. */
function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object, received ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/** Read `a.b.c` out of the document, failing with the path when it is absent. */
function at(document: Record<string, unknown>, ...path: readonly string[]): unknown {
  let cursor: unknown = document;
  for (const key of path) {
    cursor = asObject(cursor, path.join("."))[key];
  }
  return cursor;
}

/** The methods an OpenAPI path item declares. */
const OPERATION_KEYS = ["get", "put", "post", "delete", "patch", "head", "options"] as const;

describe("buildOpenApiDocument", () => {
  it("declares OpenAPI 3.1 and an OpenPic info block", () => {
    const document = fixtureDocument();

    expect(document.openapi).toBe("3.1.0");
    expect(at(document, "info", "title")).toContain("OpenPic");
    expect(typeof at(document, "info", "version")).toBe("string");
  });

  it("serves every registered route as a path with its lowercased methods", () => {
    const paths = asObject(at(fixtureDocument(), "paths"), "paths");

    expect(Object.keys(paths).sort()).toEqual([
      "/api/v1/health",
      "/api/v1/internal/cron/sample",
      "/api/v1/me/push-tokens/{tokenId}",
    ]);
    const operations = asObject(paths["/api/v1/me/push-tokens/{tokenId}"], "path item");
    expect(OPERATION_KEYS.filter((key) => key in operations)).toEqual(["get", "delete"]);
  });

  it("converts a colon template into a path template and declares its parameters", () => {
    const operations = asObject(
      at(fixtureDocument(), "paths", "/api/v1/me/push-tokens/{tokenId}"),
      "path item"
    );
    const get = asObject(operations.get, "get operation");
    const parameters = get.parameters;

    expect(Array.isArray(parameters)).toBe(true);
    expect(parameters).toEqual([
      expect.objectContaining({
        in: "path",
        name: "tokenId",
        required: true,
        schema: expect.objectContaining({ type: "string" }),
      }),
    ]);
  });

  it("declares the §0.6 error envelope as ApiError", () => {
    const error = asObject(
      at(fixtureDocument(), "components", "schemas", "ApiError"),
      "components.schemas.ApiError"
    );
    const envelope = asObject(
      asObject(error.properties, "ApiError.properties").error,
      "error field"
    );

    expect(error.type).toBe("object");
    expect(error.required).toEqual(["error"]);
    expect(asObject(envelope.properties, "error.properties").code).toEqual(
      expect.objectContaining({ type: "string" })
    );
    expect(envelope.required).toEqual(
      expect.arrayContaining(["code", "message", "requestId", "retryable"])
    );
    // `details` is machine-readable context that may be absent on any code.
    expect(Object.keys(asObject(envelope.properties, "error.properties"))).toContain("details");
    expect(envelope.required).not.toContain("details");
  });

  it("declares one security scheme per credential surface", () => {
    const schemes = asObject(
      at(fixtureDocument(), "components", "securitySchemes"),
      "components.securitySchemes"
    );

    // §0.3: a Better Auth session cookie and an anonymous attendee cookie.
    expect(asObject(schemes.sessionCookie, "sessionCookie")).toEqual({
      type: "apiKey",
      in: "cookie",
      name: "better-auth.session_token",
    });
    expect(asObject(schemes.attendeeSession, "attendeeSession")).toEqual({
      type: "apiKey",
      in: "cookie",
      name: "op_att",
    });
    // §0.3 `internal`: `X-Signature: sha256=<hmac>`, or the cron bearer.
    expect(asObject(schemes.internalSignature, "internalSignature")).toEqual({
      type: "apiKey",
      in: "header",
      name: "X-Signature",
    });
    expect(asObject(schemes.cronSecret, "cronSecret")).toEqual({
      type: "http",
      scheme: "bearer",
    });
    // The webhook header name is per provider, so only its shape is fixed.
    const webhook = asObject(schemes.webhookSignature, "webhookSignature");
    expect(webhook.type).toBe("apiKey");
    expect(webhook.in).toBe("header");
    expect(typeof webhook.name).toBe("string");
  });

  it("attaches each operation's declared security scheme", () => {
    const paths = asObject(at(fixtureDocument(), "paths"), "paths");
    const health = asObject(asObject(paths["/api/v1/health"], "path item").get, "health get");
    const pushTokens = asObject(
      asObject(paths["/api/v1/me/push-tokens/{tokenId}"], "path item").get,
      "push-tokens get"
    );
    const cron = asObject(
      asObject(paths["/api/v1/internal/cron/sample"], "path item").post,
      "cron post"
    );

    // A public read carries no requirement at all (`security` absent or empty).
    expect(health.security ?? []).toEqual([]);
    expect(pushTokens.security).toEqual([{ sessionCookie: [] }]);
    // §0.3 lets an internal caller use either the HMAC or the cron bearer.
    expect(cron.security).toEqual([{ internalSignature: [] }, { cronSecret: [] }]);
  });

  it("gives every operation the ApiError 500 response", () => {
    const paths = asObject(at(fixtureDocument(), "paths"), "paths");
    const operations = Object.values(paths).flatMap((item) =>
      OPERATION_KEYS.filter((key) => key in asObject(item, "path item")).map((key) =>
        asObject(asObject(item, "path item")[key], key)
      )
    );

    expect(operations).toHaveLength(4);
    for (const operation of operations) {
      expect(asObject(asObject(operation.responses, "responses")["500"], "500").content).toEqual({
        "application/json": { schema: { $ref: "#/components/schemas/ApiError" } },
      });
    }
  });

  it("adds a 401 response only for routes that authenticate", () => {
    const paths = asObject(at(fixtureDocument(), "paths"), "paths");
    const healthResponses = asObject(
      asObject(asObject(paths["/api/v1/health"], "path item").get, "health get").responses,
      "health responses"
    );
    const pushTokenResponses = asObject(
      asObject(
        asObject(paths["/api/v1/me/push-tokens/{tokenId}"], "path item").get,
        "push-tokens get"
      ).responses,
      "push-tokens responses"
    );

    expect(Object.keys(healthResponses)).not.toContain("401");
    expect(Object.keys(pushTokenResponses)).toContain("401");
    expect(pushTokenResponses["401"]).toEqual(
      expect.objectContaining({
        content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
      })
    );
  });

  it("matches the committed docs/openapi.json", () => {
    const committed = fileURLToPath(new URL("../../../../../docs/openapi.json", import.meta.url));
    expect(
      existsSync(committed),
      "docs/openapi.json must be committed: it is the client-visible contract and this case is the drift gate"
    ).toBe(true);

    const onDisk: unknown = JSON.parse(readFileSync(committed, "utf8"));
    const generated: unknown = JSON.parse(JSON.stringify(buildOpenApiDocument()));

    expect(onDisk).toEqual(generated);
  });
});
