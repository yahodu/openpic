import { describe, expect, it } from "vitest";

import {
  assertTenantStatusTransition,
  isTenantStatus,
  TENANT_STATUSES,
  type TenantStatus,
} from "@/server/admin/tenant-status";

/**
 * U2 — the tenant status transition validator (OP-144 §3, contract §9.2,
 * schema §13.3, ADR-1007 §D2).
 *
 * `PATCH /admin/tenants/{tenantId}` sets `tenants.status`, which §9.2 and schema
 * §13.3 keep **separate from `subscriptions.status`**: suspension is an abuse
 * response that blocks the workspace, a downgrade is a billing state that
 * merely limits it. The three values are `active | suspended | closed`, and not
 * every move between them is meaningful:
 *
 *   - `active ⇄ suspended` is the abuse/reinstate pair, and either may be
 *     closed;
 *   - `closed` is **terminal** — a closed workspace is not re-opened through
 *     this route (its billing and event history are already settled), so
 *     `closed → active` and `closed → suspended` are refused;
 *   - setting the status it already holds is a legal no-op, so an idempotent
 *     admin PATCH is not an error.
 *
 * A refusal is `422 validation_failed` through the shared catalogue — the
 * requested target status is invalid for the current one, which is a request
 * refusal rather than a conflict on the resource. Route-level use of this
 * validator is pinned in `admin-tenant-management.test.ts`.
 *
 * Module under test: `apps/web/src/server/admin/tenant-status.ts` must export
 * `TENANT_STATUSES`, `TenantStatus`, `isTenantStatus(value: unknown): value is TenantStatus`
 * and `assertTenantStatusTransition(from: TenantStatus, to: TenantStatus): void`.
 */

/** The `AppError` facts a caller branches on. */
interface ErrorFacts {
  readonly code: string;
  readonly status: number;
}

/** Run one transition and return the refusal it threw, or fail loudly when it did not refuse. */
function refusalOf(from: TenantStatus, to: TenantStatus): ErrorFacts {
  try {
    assertTenantStatusTransition(from, to);
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && "status" in error) {
      const { code, status } = error as { readonly code: unknown; readonly status: unknown };
      return { code: String(code), status: Number(status) };
    }
    throw error;
  }
  throw new Error(`expected ${String(from)} → ${String(to)} to be refused`);
}

/** Every transition the admin route may apply. */
const ALLOWED_TRANSITIONS: ReadonlyArray<readonly [TenantStatus, TenantStatus]> = [
  ["active", "active"],
  ["active", "suspended"],
  ["suspended", "active"],
  ["active", "closed"],
  ["suspended", "closed"],
  ["suspended", "suspended"],
  ["closed", "closed"],
];

/** Every transition refused because a closed workspace is terminal. */
const REFUSED_TRANSITIONS: ReadonlyArray<readonly [TenantStatus, TenantStatus]> = [
  ["closed", "active"],
  ["closed", "suspended"],
];

describe("U2: the tenant status vocabulary (§13.3)", () => {
  it("U2: exposes exactly the three stored statuses in contract order", () => {
    expect([...TENANT_STATUSES]).toEqual(["active", "suspended", "closed"]);
  });

  it("U2: accepts only the three stored statuses", () => {
    const accepted: unknown[] = ["active", "suspended", "closed"].filter((value) =>
      isTenantStatus(value)
    );
    const rejected: unknown[] = [
      "deleted",
      "ACTIVE",
      " active",
      "active ",
      "",
      null,
      undefined,
      1,
      {},
      [],
    ].filter((value) => isTenantStatus(value));

    expect(accepted).toEqual(["active", "suspended", "closed"]);
    expect(rejected).toEqual([]);
  });
});

describe("U2: the legal tenant status transitions (§9.2)", () => {
  it.each(ALLOWED_TRANSITIONS)("U2: allows %s → %s", (from, to) => {
    expect(() => {
      assertTenantStatusTransition(from, to);
    }).not.toThrow();
  });

  it.each(REFUSED_TRANSITIONS)(
    "U2: refuses to reopen a closed workspace with %s → %s",
    (from, to) => {
      expect(refusalOf(from, to)).toEqual({ code: "validation_failed", status: 422 });
    }
  );
});
