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
 * expectContractResponse(response: Response, body: unknown): void
 * ```
 *
 * - The second argument is **required** and is the body the caller already
 *   asserts on. A synchronous helper cannot read a `Response` body, so the body
 *   can only be judged when it is handed in — a call that omits it would pass or
 *   fail for a reason no assertion names. For a status that forbids a body
 *   (`204`, `304`) the caller passes `undefined` explicitly.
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

/** How a case perturbs the default §0.12 header set. */
interface ResponseOptions {
  /** Headers to replace or add after the secured set is applied. */
  readonly override?: Readonly<Record<string, string>>;
  /**
   * Header names to remove after the secured set is applied.
   *
   * A header cannot be removed by an override value, so the fixture deletes it
   * explicitly: the "missing `cache-control`" case has to reach the helper with
   * no `cache-control` at all, not with the `no-store` the secured set supplies.
   */
  readonly omit?: readonly string[];
}

/**
 * Build a response that carries the §0.12 headers, like the pipeline's own
 * `jsonResponse` does.
 *
 * @param status - The status to answer with (a body is attached unless the
 *   status forbids one).
 * @param body - The JSON body, when the status allows one.
 * @param options - Headers to replace, add or remove after the secured set is applied.
 */
function securedResponse(status: number, body?: unknown, options: ResponseOptions = {}): Response {
  const omitted = new Set(options.omit ?? []);
  const headers: Record<string, string> = Object.fromEntries(
    Object.entries(SECURED_HEADERS).filter(([name]) => !omitted.has(name))
  );
  Object.assign(headers, options.override);
  const bodyForbidden = status === 204 || status === 304;
  return new Response(bodyForbidden || body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

describe("expectContractResponse", () => {
  it("accepts a clean 200 whose headers are the §0.12 set", () => {
    const body = { id: "a".repeat(24) };

    expect(() => {
      expectContractResponse(securedResponse(200, body), body);
    }).not.toThrow();
  });

  it("accepts a body-scan omission: headers alone are asserted for a 204", () => {
    expect(() => {
      expectContractResponse(securedResponse(204), undefined);
    }).not.toThrow();
  });

  it("rejects a response missing the no-store cache directive, naming the header", () => {
    const body = { ok: true };

    expect(() => {
      expectContractResponse(securedResponse(200, body, { omit: ["cache-control"] }), body);
    }).toThrow(/cache-control/);
  });

  it("rejects a response whose referrer policy drifted from the shipped value", () => {
    const body = { ok: true };

    expect(() => {
      expectContractResponse(
        securedResponse(200, body, {
          override: { "referrer-policy": "strict-origin-when-cross-origin" },
        }),
        body
      );
    }).toThrow(/referrer-policy/);
  });

  it("rejects a JSON body served without the JSON content type", () => {
    const body = { ok: true };

    expect(() => {
      expectContractResponse(
        securedResponse(200, body, { override: { "content-type": "application/json" } }),
        body
      );
    }).toThrow(/content-type/);
  });

  it("rejects a body carrying a never-return field, naming the field", () => {
    // `tokenHash` is in `ALWAYS_FORBIDDEN_KEYS`: §0.15 forbids it for every
    // audience, which is why the push-token endpoints store a hash and still
    // never return it.
    const body = { id: "dev-1", tokenHash: "a".repeat(64) };

    expect(() => {
      expectContractResponse(securedResponse(200, body), body);
    }).toThrow(/tokenHash/);
  });

  it("finds a never-return field nested inside a collection page", () => {
    const body = { data: [{ id: "a".repeat(24) }, { embedding: [0.1, 0.2] }] };

    expect(() => {
      expectContractResponse(securedResponse(200, body), body);
    }).toThrow(/data\.1\.embedding/);
  });

  it("accepts a 401 whose body is the §0.6 envelope", () => {
    expect(() => {
      expectContractResponse(securedResponse(401, ERROR_ENVELOPE), ERROR_ENVELOPE);
    }).not.toThrow();
  });

  it("rejects a 4xx body that is not the §0.6 error envelope", () => {
    const body = { message: "bad request" };

    expect(() => {
      expectContractResponse(securedResponse(400, body), body);
    }).toThrow(/error envelope/i);
  });

  it("rejects an error envelope that omits requestId", () => {
    const body = { error: { code: "not_found", message: "Not found.", retryable: false } };

    expect(() => {
      expectContractResponse(securedResponse(404, body), body);
    }).toThrow(/error envelope/i);
  });

  it("names the offending field path when a body carries one at the top level", () => {
    const body = { _id: "65f0000000000000000000aa" };

    expect(() => {
      expectContractResponse(securedResponse(200, body), body);
    }).toThrow(/_id/);
  });
});
