import { describe, expect, it } from "vitest";

import { isImpersonationSession } from "@/server/admin/impersonation";

/**
 * U3 — the impersonation detector (OP-143, contract §0.3 + §9.1).
 *
 * Better Auth's admin plugin mints an impersonation session that carries
 * `impersonatedBy` (the acting admin's user id) and otherwise looks exactly like
 * the impersonated user's own session. Every surface that must behave
 * differently under impersonation — the billing-mutation block (§9.1), the
 * audit `actor.kind`, the admin UI banner — needs the same one-line answer, so
 * it is one pure predicate over the session record rather than a `find` repeated
 * per route.
 *
 * The predicate is deliberately narrow: a **non-empty string** `impersonatedBy`
 * is the only impersonated shape. A missing field, `null`, an empty string and a
 * session-less value are all the ordinary session, so a half-written or
 * cleared field cannot be read as "an admin is acting as this user".
 */

/** The session facts the detector is handed. */
type SessionFacts = { readonly impersonatedBy?: string | null } | null | undefined;

/** Call the predicate with a session of the given shape. */
function detect(session: SessionFacts): boolean {
  return isImpersonationSession(session);
}

describe("U3: the impersonation session detector (§0.3, §9.1)", () => {
  it("answers true when the session names the impersonating admin", () => {
    expect(detect({ impersonatedBy: "66f1c0ffee0000000000000a" })).toBe(true);
  });

  it("answers true for an impersonation session that also carries ordinary session fields", () => {
    const session = {
      impersonatedBy: "66f1c0ffee0000000000000a",
      twoFactorVerified: false,
      expiresAt: "2026-12-02T12:00:00.000Z",
    };

    expect(detect(session)).toBe(true);
  });

  it.each([
    ["a session without the field", {}],
    ["a null field", { impersonatedBy: null }],
    ["an empty-string field", { impersonatedBy: "" }],
    ["no session at all", undefined],
    ["a null session", null],
  ])("answers false for %s", (_label, session) => {
    expect(detect(session)).toBe(false);
  });
});
