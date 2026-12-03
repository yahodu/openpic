import { describe, expect, it } from "vitest";

import { buildAdminSearchRegex } from "@/server/admin/search-query";

/**
 * U1 — the admin search term is escaped before it becomes a query regex
 * (OP-144 §1/§4, contract §9.2 + §0.15, ADR-1007 §D1).
 *
 * `GET /admin/tenants?q=` and `GET /admin/users?q=` take a caller-supplied
 * string and match it against stored names, slugs, emails and phones. Because
 * the caller controls that string, every regex metacharacter must be escaped
 * before it is composed into a `RegExp` — otherwise `.*`, `[a-z]` or `^`
 * injected into `q` matches rows the caller never searched for (and an
 * attacker-shaped `(a+)+$` turns every admin search into a ReDoS surface).
 *
 * The contract this pins is one function:
 *
 *   - `buildAdminSearchRegex("")` / `"   "` → `null`, so a blank search adds
 *     **no filter** instead of matching every row by construction;
 *   - otherwise a `RegExp` matching the **trimmed, literal** term anywhere in
 *     the candidate string (contains semantics — support searches a fragment of
 *     a name or an address, not a prefix), case-insensitively, and never
 *     stateful (`i` only, no `g`).
 *
 * The route-level half of this rule (that the two list endpoints actually use
 * it) is pinned in `admin-tenant-management.test.ts` / `admin-user-management.test.ts`.
 *
 * Module under test: `apps/web/src/server/admin/search-query.ts` must export
 * `buildAdminSearchRegex(query: string): RegExp | null`.
 */

/** A term that must build a regex; fails loudly instead of silently skipping a case. */
function requireRegex(term: string): RegExp {
  const regex = buildAdminSearchRegex(term);
  if (regex === null) {
    throw new Error(`expected buildAdminSearchRegex(${JSON.stringify(term)}) to build a regex`);
  }
  return regex;
}

/** A blank search: the route must add no filter at all. */
const BLANK_TERMS: readonly string[] = ["", " ", "   ", "\t", "\n", "  \t\n "];

/** Terms whose metacharacters must match as literal text, with a positive control each. */
const METACHARACTER_TERMS: ReadonlyArray<readonly [string, string, string]> = [
  ["a dot-star wildcard", ".*", "invoice .* draft"],
  ["a character class", "[a-z]+", "plan [a-z]+ tier"],
  ["an anchor", "^acme", "the ^acme note"],
  ["an alternation", "a|b", "label a|b here"],
  ["a group", "(acme)", "acme (acme) ltd"],
  ["an optional quantifier", "acme?", "acme? maybe"],
  ["a dollar anchor", "acme$", "acme$ trailing"],
  ["a backslash", "a\\d", "path a\\d end"],
  ["a repetition bomb", "(a+)+$", "x (a+)+$ y"],
];

describe("U1: the admin search term is escaped before it becomes a regex (§9.2)", () => {
  it.each(BLANK_TERMS)("U1: treats %j as a blank search and builds no regex", (term) => {
    expect(buildAdminSearchRegex(term)).toBeNull();
  });

  it("U1: matches a fragment anywhere in the candidate, ignoring case", () => {
    const regex = requireRegex("acme");

    expect(regex.test("Acme Studios")).toBe(true);
    expect(regex.test("The ACME Studio")).toBe(true);
    expect(regex.test("studio.acme.example")).toBe(true);
    expect(regex.test("Globex")).toBe(false);
  });

  it("U1: trims the surrounding whitespace so it is not required literally", () => {
    const regex = requireRegex("  acme  ");

    expect(regex.test("Acme Studios")).toBe(true);
    expect(regex.test("Acme  Studios")).toBe(true);
  });

  it.each(METACHARACTER_TERMS)(
    "U1: matches %s in the term as literal text",
    (_label, term, candidate) => {
      expect(requireRegex(term).test(candidate)).toBe(true);
    }
  );

  it.each(["acme", "evil", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])(
    "U1: does not match the bare word %j when the term is a dot-star wildcard",
    (candidate) => {
      expect(requireRegex(".*").test(candidate)).toBe(false);
    }
  );

  it("U1: does not anchor when the term starts with a caret", () => {
    const regex = requireRegex("^acme");

    expect(regex.test("acme")).toBe(false);
    expect(regex.test("x^acme")).toBe(true);
  });

  it("U1: does not treat an alternation as a choice", () => {
    const regex = requireRegex("a|b");

    expect(regex.test("a")).toBe(false);
    expect(regex.test("b")).toBe(false);
    expect(regex.test("a|b")).toBe(true);
  });

  it("U1: passes unicode and emoji through unchanged", () => {
    expect(requireRegex("café").test("CAFÉ ROASTERS")).toBe(true);
    expect(requireRegex("🙂").test("photo 🙂 set")).toBe(true);
  });

  it("U1: builds a case-insensitive, non-global regex so a reused filter cannot drift", () => {
    const regex = requireRegex("acme");

    expect(regex.flags).toContain("i");
    expect(regex.flags).not.toContain("g");
    // A `g` regex carries `lastIndex` between calls, so the second `.test` on
    // the same input would flip to `false`. Two calls must agree.
    expect(regex.test("acme")).toBe(true);
    expect(regex.test("acme")).toBe(true);
  });

  it("U1: escapes the term in every independent build", () => {
    // No identity assertion here: a memoised implementation is legal, so long
    // as every build still carries the escaped term.
    const first = requireRegex("a.c");
    const second = requireRegex("a.c");

    expect(first.test("a.c")).toBe(true);
    expect(second.test("abc")).toBe(false);
    expect(second.test("a.c")).toBe(true);
  });
});
