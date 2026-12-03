/**
 * The one admin search term (OP-144 §1/§4, contract §9.2 + §0.15, ADR-1007 §D1).
 *
 * `GET /admin/tenants?q=` and `GET /admin/users?q=` match a caller-supplied
 * string against stored names, slugs and addresses. The caller controls that
 * string, so every regex metacharacter is escaped before it becomes a `RegExp`:
 * an unescaped `.*` would match every row and `(a+)+$` would be a ReDoS surface
 * on the admin's own console.
 */

/** Every character that is special inside a `RegExp` source. */
const REGEXP_METACHARACTER = /[.*+?^${}()|[\]\\]/g;

/**
 * Build the contains-regex for an admin search term.
 *
 * @param query - The raw `q` value.
 * @returns `null` for a blank (trimmed-empty) term, so the route adds no filter
 *   at all; otherwise a case-insensitive, non-global regex matching the trimmed
 *   literal term anywhere in the candidate string.
 */
export function buildAdminSearchRegex(query: string): RegExp | null {
  const term = query.trim();
  if (term === "") {
    return null;
  }
  return new RegExp(term.replace(REGEXP_METACHARACTER, "\\$&"), "i");
}
