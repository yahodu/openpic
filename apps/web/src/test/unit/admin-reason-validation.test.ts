import { describe, expect, it } from "vitest";

import { ADMIN_REASON_MAX_LENGTH, validateAdminReason } from "@/server/admin/reason";

/**
 * U1 — the `reason` gate on an admin mutation (OP-143, contract §9.1).
 *
 * §9.1 requires a `reason` string in the body of **every destructive or
 * financially material** admin mutation, and the failure is
 * `422 reason_required` (Appendix A.2). The rule lives in one pure function so
 * the mutation wrapper, the future admin routes and the audit row all agree on
 * what a usable reason is, instead of each route growing its own length check.
 *
 * The decision pinned here is the whole rule the wrapper may rely on:
 *
 *   - a usable reason is a **string**, trimmed, of 1 to 500 characters;
 *   - anything else — absent, `null`, blank, whitespace-only, too long, or not a
 *     string at all — is the same `422 reason_required`, so a client branches on
 *     one code and never on a message;
 *   - the function is pure: it reads no clock, no database and no environment,
 *     and it never writes.
 *
 * The trim is deliberate: `"  ban this user  "` is the reason `"ban this user"`,
 * so the stored row cannot be whitespace-padded into a different value than the
 * one the admin saw.
 */

/** The `AppError` facts a caller branches on (code and transport status). */
interface ErrorFacts {
  readonly code: string;
  readonly status: number;
}

/**
 * Run `fn` and return the facts of the error it threw.
 *
 * @param fn - The call expected to refuse its input.
 * @returns The thrown error's `code` and `status`.
 * @throws An assertion error when `fn` does not throw at all.
 */
function thrownBy(fn: () => unknown): ErrorFacts {
  try {
    fn();
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && "status" in error) {
      const { code, status } = error as { readonly code: unknown; readonly status: unknown };
      return { code: String(code), status: Number(status) };
    }
    throw new Error(`expected a typed application error, received ${String(error)}`);
  }
  throw new Error("expected the call to refuse its input, but it returned");
}

/** The single refusal every unusable reason produces (§9.1, Appendix A.2). */
const REASON_REQUIRED: ErrorFacts = { code: "reason_required", status: 422 };

describe("U1: the admin mutation reason gate (§9.1)", () => {
  it("answers the trimmed reason for a usable value", () => {
    expect(validateAdminReason("  ban this user for spam  ")).toBe("ban this user for spam");
  });

  it("publishes a 500-character maximum", () => {
    expect(ADMIN_REASON_MAX_LENGTH).toBe(500);
  });

  it("accepts a reason of exactly the 500-character maximum", () => {
    const reason = "a".repeat(500);

    expect(validateAdminReason(reason)).toBe(reason);
  });

  it("refuses a reason of 501 characters as reason_required", () => {
    expect(thrownBy(() => validateAdminReason("a".repeat(501)))).toEqual(REASON_REQUIRED);
  });

  it.each([
    ["an absent reason", undefined],
    ["a null reason", null],
    ["an empty reason", ""],
    ["a whitespace-only reason", "   \n\t "],
    ["a numeric reason", 7],
    ["an object reason", { reason: "spam" }],
    ["an array reason", ["spam"]],
    ["a boolean reason", true],
  ])("refuses %s as reason_required", (_label, value) => {
    expect(thrownBy(() => validateAdminReason(value))).toEqual(REASON_REQUIRED);
  });

  it("refuses a reason whose only content is whitespace at the maximum length", () => {
    expect(thrownBy(() => validateAdminReason(" ".repeat(ADMIN_REASON_MAX_LENGTH)))).toEqual(
      REASON_REQUIRED
    );
  });
});
