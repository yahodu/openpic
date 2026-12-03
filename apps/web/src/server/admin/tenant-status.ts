import { appError } from "@/server/http/errors";

/**
 * The tenant status vocabulary and its legal transitions (OP-144 §3, contract
 * §9.2, schema §13.3, ADR-1007 §D2).
 *
 * `tenants.status` is the **abuse control** (`active | suspended | closed`) and
 * stays separate from `subscriptions.status`, the billing control: suspension
 * blocks the workspace, a downgrade only limits it. `closed` is terminal because
 * its billing and event history are already settled, so re-opening is a new
 * workspace rather than a PATCH.
 */

/** The three stored statuses, in contract order. */
export const TENANT_STATUSES = ["active", "suspended", "closed"] as const;

/** A member of {@link TENANT_STATUSES}. */
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/**
 * Narrow an unknown value to a stored tenant status.
 *
 * @param value - The candidate value.
 * @returns `true` only for the exact three stored strings.
 */
export function isTenantStatus(value: unknown): value is TenantStatus {
  return typeof value === "string" && (TENANT_STATUSES as readonly string[]).includes(value);
}

/**
 * Refuse a tenant status transition that the schema does not allow.
 *
 * `active ⇄ suspended` and `active|suspended → closed` are legal, and setting
 * the status a row already holds is a legal no-op. `closed` is terminal.
 *
 * @param from - The status the tenant holds now.
 * @param to - The status the admin requested.
 * @throws {AppError} `validation_failed` (`422`) when `from` is `closed` and `to`
 *   would re-open it.
 */
export function assertTenantStatusTransition(from: TenantStatus, to: TenantStatus): void {
  if (from === "closed" && to !== "closed") {
    throw appError("validation_failed", {
      details: {
        fields: [
          {
            path: "status",
            code: "terminal_status",
            message: "A closed workspace cannot be re-opened.",
          },
        ],
      },
    });
  }
}
