import { z } from "zod";

import { apiErrorSchema } from "@openpic/contracts";

import { ROUTE_REGISTRY, type AuthLabel, type RouteRegistration } from "./route-registry";

/**
 * OpenAPI 3.1 generation from the route registry (OP-142 §2, ADR-1005 D2).
 *
 * `docs/API Contract.md` is the prose specification; this module derives the
 * machine document from {@link ROUTE_REGISTRY}, and `docs/openapi.json` is
 * committed. The unit spec regenerates the document and compares it to the
 * committed file, so a registry change that is not reflected in the document
 * fails CI — the only way the document can be trusted.
 *
 * What the document pins: its `paths` are the registry templates converted to
 * `{param}` stencils with declared path parameters, every operation carries the
 * §0.6 `ApiError` 500 response, and an authenticating operation additionally
 * carries `401`. `components.schemas.ApiError` is the §0.6 envelope and
 * `components.securitySchemes` names one scheme per §0.3 credential surface.
 */

/** The `$ref` every error response uses. */
const API_ERROR_REF = { $ref: "#/components/schemas/ApiError" } as const;

/** The document's API version (a contract version, not the app's build version). */
const API_VERSION = "1.0.0";

/**
 * The §0.3 credential surfaces, one scheme each.
 *
 * The webhook header name is per provider, so only the shape is fixed; the
 * scheme stays generic.
 */
const SECURITY_SCHEMES = {
  sessionCookie: { type: "apiKey", in: "cookie", name: "better-auth.session_token" },
  attendeeSession: { type: "apiKey", in: "cookie", name: "op_att" },
  internalSignature: { type: "apiKey", in: "header", name: "X-Signature" },
  cronSecret: { type: "http", scheme: "bearer" },
  webhookSignature: { type: "apiKey", in: "header", name: "X-Webhook-Signature" },
} as const;

/** The auth labels that mean "the caller must present a credential". */
const AUTHENTICATING_LABELS: ReadonlySet<AuthLabel> = new Set<AuthLabel>([
  "user",
  "admin",
  "attendee",
  "internal",
  "webhook",
]);

/**
 * The operation-level security requirements for an auth label.
 *
 * @param auth - The registration's auth label.
 * @returns One requirement per accepted credential surface; empty when the
 *   route needs none.
 */
function securityFor(auth: AuthLabel): Record<string, string[]>[] {
  switch (auth) {
    case "user":
    case "admin":
      return [{ sessionCookie: [] }];
    case "attendee":
      return [{ attendeeSession: [] }];
    // §0.3 lets an internal caller present either the HMAC or the cron bearer.
    case "internal":
      return [{ internalSignature: [] }, { cronSecret: [] }];
    case "webhook":
      return [{ webhookSignature: [] }];
    case "optional":
    case "test_only":
      return [];
  }
}

/**
 * Convert a pipeline template into an OpenAPI path and its path parameters.
 *
 * A path parameter is a whole segment that starts with `:`; a colon inside a
 * segment (`access-links:rotate`) is a Next.js action folder, not a parameter.
 *
 * @param route - The `:param` template.
 * @returns The `{param}` path and one parameter object per slot.
 */
function openApiPath(route: string): {
  readonly path: string;
  readonly parameters: readonly Record<string, unknown>[];
} {
  const segments = route.split("/").map((segment) => {
    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      return { rendered: `{${name}}`, name };
    }
    return { rendered: segment, name: null };
  });

  return {
    path: segments.map((segment) => segment.rendered).join("/"),
    parameters: segments
      .filter((segment): segment is { rendered: string; name: string } => segment.name !== null)
      .map((segment) => ({
        in: "path",
        name: segment.name,
        required: true,
        schema: { type: "string" as const },
      })),
  };
}

/**
 * Build one operation object.
 *
 * @param registration - The route it describes.
 * @param parameters - The path parameters to declare.
 * @returns The operation.
 */
function buildOperation(
  registration: RouteRegistration,
  parameters: readonly Record<string, unknown>[]
): Record<string, unknown> {
  const errorResponse = {
    description: "The §0.6 error envelope.",
    content: { "application/json": { schema: API_ERROR_REF } },
  };

  return {
    ...(parameters.length === 0 ? {} : { parameters }),
    security: securityFor(registration.auth),
    responses: {
      "500": errorResponse,
      ...(AUTHENTICATING_LABELS.has(registration.auth) ? { "401": errorResponse } : {}),
    },
  };
}

/**
 * Generate the OpenAPI 3.1 document for a registry.
 *
 * @param registrations - The registry to describe; defaults to
 *   {@link ROUTE_REGISTRY}, which is the document committed at
 *   `docs/openapi.json`.
 * @returns The document as a plain JSON-serialisable value.
 */
export function buildOpenApiDocument(
  registrations: readonly RouteRegistration[] = ROUTE_REGISTRY
): unknown {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const registration of registrations) {
    const { path, parameters } = openApiPath(registration.route);
    const pathItem = paths[path] ?? {};

    for (const method of registration.methods) {
      pathItem[method.toLowerCase()] = buildOperation(registration, parameters);
    }
    paths[path] = pathItem;
  }

  const apiError = z.toJSONSchema(apiErrorSchema) as Record<string, unknown>;
  // `$schema` is a JSON-Schema dialect marker at the root of a schema document;
  // inside an OpenAPI component it is noise, so it is dropped.
  delete apiError.$schema;

  return {
    openapi: "3.1.0",
    info: {
      title: "OpenPic API",
      version: API_VERSION,
      description: "The machine document generated from the route registry (docs/openapi.json).",
    },
    paths,
    components: {
      schemas: { ApiError: apiError },
      securitySchemes: SECURITY_SCHEMES,
    },
  };
}
