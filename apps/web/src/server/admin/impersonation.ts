import { appError } from "@/server/http/errors";

/**
 * Impersonation facts and the one predicate over them (OP-143, contract §0.3 +
 * §9.1, ADR-1006 §D4).
 *
 * Better Auth's admin plugin mints an impersonation session that carries
 * `impersonatedBy` (the acting admin's user id) and otherwise looks exactly like
 * the impersonated user's own session. Every surface that must behave
 * differently under impersonation — the billing-mutation block, the audit
 * `actor.kind`, the admin UI banner — reads this one answer.
 */

/** The session facts the detector reads. */
export interface ImpersonationSessionFacts {
  /** The acting admin's user id, as Better Auth stores it on the session. */
  readonly impersonatedBy?: string | null;
}

/**
 * Whether a session is an impersonation session.
 *
 * Deliberately narrow: only a non-empty string `impersonatedBy` counts, so a
 * half-written or cleared field is never read as "an admin is acting as this
 * user".
 *
 * @param session - The session record, or nothing.
 * @returns `true` for an impersonation session, `false` for every other shape.
 */
export function isImpersonationSession(
  session: ImpersonationSessionFacts | null | undefined
): boolean {
  return typeof session?.impersonatedBy === "string" && session.impersonatedBy.length > 0;
}

/**
 * Refuse a billing mutation made through an impersonation session (§9.1).
 *
 * Support may read as the user, never spend as them.
 *
 * @param ctx - The request context the user auth stage published.
 * @throws {AppError} `forbidden` (`403`) when the session is impersonated.
 */
export function assertNotImpersonating(ctx: ImpersonationSessionFacts): void {
  if (isImpersonationSession(ctx)) {
    throw appError("forbidden", { details: { reason: "impersonation_billing_blocked" } });
  }
}
