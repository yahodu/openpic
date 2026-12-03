import { appError } from "@/server/http/errors";

/**
 * The one `reason` rule every destructive or financially material admin
 * mutation shares (OP-143, contract §9.1, ADR-1006 §D1).
 *
 * §9.1 requires a `reason` in the body of such a mutation; every unusable value
 * — absent, `null`, blank, whitespace-only, over-long, or not a string — is the
 * same `422 reason_required`, so a client branches on one code and never on a
 * message. The function is pure: no clock, no database, no environment.
 */

/** The longest reason the audit row accepts (§9.1: 1–500 characters). */
export const ADMIN_REASON_MAX_LENGTH = 500;

/**
 * Validate an admin mutation's `reason`.
 *
 * @param value - The value the request body carried under `reason`.
 * @returns The reason, trimmed — the exact form the audit row stores.
 * @throws {AppError} `reason_required` (`422`) for every unusable value.
 */
export function validateAdminReason(value: unknown): string {
  if (typeof value !== "string") {
    throw appError("reason_required");
  }

  const reason = value.trim();
  if (reason.length === 0 || reason.length > ADMIN_REASON_MAX_LENGTH) {
    throw appError("reason_required");
  }

  return reason;
}
