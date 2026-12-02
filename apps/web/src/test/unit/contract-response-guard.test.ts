import { describe, expect, it } from "vitest";

import { expectContractResponse } from "@/test/helpers/contract-response";

/**
 * U3 — the shared `expectContractResponse` never-return guard, over synthetic
 * responses (OP-142 §3, ADR-1005).
 *
 * The gate this file pins is the reason the contract-conformance suite exists:
 * every `/api/v1` response must carry the §0.12 security headers, an error must
 * be the §0.6 envelope and **no** response may carry a never-return field
 * (§0.15 — `packages/contracts/src/security/neverReturn.ts`). `findForbiddenFields`
 * already knows the field set; what nothing owned was applying it to a response
 * *and* its headers with one call, so a spec could assert a body and forget the
 * headers, or assert a status and never scan at all.
 *
 * This file pins the helper's own behaviour on hand-built `Response` objects, so
 * each rule reds on its own cause. The helper is a **test utility**
 * (`apps/web/src/test/helpers/`), not production code: the GREEN writes it, and
 * the integration suites that adopt it get the headers and the scan for free.
 *
 * ## The contract this file pins (RED and GREEN must not diverge)
 *
 * ```ts
 * expectContractResponse(response: Response, body?: unknown): void
 * ```
 *
 * - It throws (a failed `expect`) when the response is missing a §0.12 header,
 *   naming the header in the message.
 * - It throws when `body` carries any `findForbiddenFields(body)` path, naming
 *   the offending field path in the message.
 * - When `status >= 400` and `body` is given, it throws unless `body` parses as
 *   the §0.6 `apiErrorSchema` envelope.
 * - When the status forbids a body (`204`, `304`), it asserts the headers only.
 */

/** The §0.12 header set every JSON response carries (`src/server/http/respond.ts`). */
const SECURED_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
};

/** The §0.6 error envelope the pipeline answers with. */
const ERROR_ENVELOPE = {
  error: {
    code: "not_found",
    message: "Not found.",
    requestId: "req_0123456789abcdef",
    retryable: false,
  },
} as const;

/**
 * Build a response that carries the §0.12 headers, like the pipeline's own
 * `jsonResponse` does.
 *
 * @param status - The status to answer with (a body is attached unless the
 *   status forbids one).
 * @param body - The JSON body, when the status allows one.
 * @param overrides - Headers to replace or add after the secured set is applied.
 */
function securedResponse(
  status: number,
  body?: unknown,
  overrides: Readonly<Record<string, string>> = {}
): Response {
  const headers: Record<string, string> = { ...SECURED_HEADERS, ...overrides };
  const bodyForbidden = status === 204 || status === 304;
  return new Response(bodyForbidden || body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

describe("expectContractResponse", () => {
  it("accepts a clean 200 whose headers are the §0.12 set", () => {
    expect(() => {
      expectContractResponse(securedResponse(200, { id: "a".repeat(24) }));
    }).not.toThrow();
  });

  it("accepts a body-scan omission: headers alone are asserted for a 204", () => {
    expect(() => {
      expectContractResponse(securedResponse(204));
    }).not.toThrow();
  });

  it("rejects a response missing the no-store cache directive, naming the header", () => {
    const headers: Record<string, string> = { ...SECURED_HEADERS };
    delete headers["cache-control"];

    expect(() => {
      expectContractResponse(securedResponse(200, { ok: true }, headers));
    }).toThrow(/cache-control/);
  });

  it("rejects a response whose referrer policy drifted from the shipped value", () => {
    expect(() => {
      expectContractResponse(
        securedResponse(200, { ok: true }, { "referrer-policy": "strict-origin-when-cross-origin" })
      );
    }).toThrow(/referrer-policy/);
  });

  it("rejects a JSON body served without the JSON content type", () => {
    expect(() => {
      expectContractResponse(
        securedResponse(200, { ok: true }, { "content-type": "application/json" })
      );
    }).toThrow(/content-type/);
  });

  it("rejects a body carrying a never-return field, naming the field", () => {
    expect(() => {
      // `tokenHash` is in `ALWAYS_FORBIDDEN_KEYS`: §0.15 forbids it for every
      // audience, which is why the push-token endpoints store a hash and still
      // never return it.
      expectContractResponse(securedResponse(200, { id: "dev-1", tokenHash: "a".repeat(64) }));
    }).toThrow(/tokenHash/);
  });

  it("finds a never-return field nested inside a collection page", () => {
    expect(() => {
      expectContractResponse(
        securedResponse(200, { data: [{ id: "a".repeat(24) }, { embedding: [0.1, 0.2] }] })
      );
    }).toThrow(/data\.1\.embedding/);
  });

  it("accepts a 401 whose body is the §0.6 envelope", () => {
    expect(() => {
      expectContractResponse(securedResponse(401, ERROR_ENVELOPE));
    }).not.toThrow();
  });

  it("rejects a 4xx body that is not the §0.6 error envelope", () => {
    expect(() => {
      expectContractResponse(securedResponse(400, { message: "bad request" }));
    }).toThrow(/error envelope/i);
  });

  it("rejects an error envelope that omits requestId", () => {
    expect(() => {
      expectContractResponse(
        securedResponse(404, {
          error: { code: "not_found", message: "Not found.", retryable: false },
        })
      );
    }).toThrow(/error envelope/i);
  });

  it("names the offending field path when a body carries one at the top level", () => {
    expect(() => {
      expectContractResponse(securedResponse(200, { _id: "65f0000000000000000000aa" }));
    }).toThrow(/_id/);
  });
});
