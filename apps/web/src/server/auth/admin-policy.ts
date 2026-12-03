import { APIError } from "better-auth/api";

import { adminAuditActor, writeAuditLog } from "@/server/audit/audit-log";
import { withTransaction } from "@/server/db/transaction";
import { getLogger } from "@/server/logging";
import { systemClock } from "@/server/runtime/clock";

import { bodyOf, type AuthHookContext } from "./internal";

/**
 * The platform policy wrapped around Better Auth's admin plugin (OP-143 §5/§6,
 * contract §9.1 + §9.2, ADR-1006 §D4).
 *
 * The plugin ships three verbs the platform must not keep as shipped:
 *
 *   - `set-role`, `create-user` and `update-user` can hand out the plugin role —
 *     and `create-user` mints an account outside the identity hooks — so §9.2's
 *     invitation flow would no longer be the only path to an admin. All three are
 *     refused here, for every caller, at the same surface a client would try.
 *   - `impersonate-user` is allowed (support needs it) but §9.1 makes it audited
 *     and time-boxed: the session lifetime is {@link IMPERSONATION_SESSION_SECONDS}
 *     and the start writes one `admin.impersonation.started` row naming the acting
 *     admin and the impersonated account.
 *
 * The billing-mutation block lives with the routes (`assertNotImpersonating`),
 * because it is a per-route decision rather than an auth-surface one.
 */

/** The lifetime of an impersonation session: §9.1's 30-minute ceiling. */
export const IMPERSONATION_SESSION_SECONDS = 30 * 60;

/** The plugin verbs that may grant the platform role or mint an account. */
const ROLE_GRANT_PATHS: ReadonlySet<string> = new Set([
  "/admin/set-role",
  "/admin/create-user",
  "/admin/update-user",
]);

/** The plugin verb that starts an impersonation session. */
const IMPERSONATE_PATH = "/admin/impersonate-user";

/** The auth action an impersonation start records (schema §20.2). */
const IMPERSONATION_STARTED_ACTION = "admin.impersonation.started";

/**
 * The `before`-hook refusal for the plugin's role-granting verbs.
 *
 * @param ctx - The hook context.
 * @throws {APIError} `403` for `set-role`, `create-user` and `update-user`.
 */
export function refusePluginRoleGrant(ctx: AuthHookContext): void {
  if (ROLE_GRANT_PATHS.has(ctx.path)) {
    throw APIError.from("FORBIDDEN", {
      message: "The platform role is granted only through the invitation flow.",
      code: "forbidden",
    });
  }
}

/** The `{ user, session }` body the plugin's impersonate verb answers with. */
interface ImpersonateResult {
  readonly user?: { readonly id?: unknown };
  readonly session?: { readonly expiresAt?: unknown };
}

/**
 * The `after`-hook audit of a successful impersonation start (§9.1).
 *
 * A start that failed wrote no session and therefore no row; a start whose
 * acting admin or target cannot be named is logged rather than guessed.
 *
 * @param ctx - The hook context.
 */
export async function auditImpersonationStart(ctx: AuthHookContext): Promise<void> {
  if (ctx.path !== IMPERSONATE_PATH) {
    return;
  }

  const returned = (ctx.context as { returned?: unknown }).returned as
    ImpersonateResult | null | undefined;
  const adminId = (ctx.context as { session?: { user?: { id?: unknown } } | null }).session?.user
    ?.id;
  const targetId = bodyOf(ctx).userId;

  if (typeof adminId !== "string" || typeof targetId !== "string") {
    getLogger().warn("impersonation start could not be audited", {
      event: "admin.impersonation.unaudited",
      impersonationStarted: returned !== null && returned !== undefined,
    });
    return;
  }

  await withTransaction(async (session) => {
    await writeAuditLog(
      session,
      {
        actor: adminAuditActor(ctx.headers ?? new Headers(), adminId),
        action: IMPERSONATION_STARTED_ACTION,
        target: { kind: "user", id: targetId },
        before: {},
        after: {},
      },
      systemClock.now()
    );
  });

  getLogger().info("admin impersonation started", {
    event: "admin.mutation",
    action: IMPERSONATION_STARTED_ACTION,
    targetKind: "user",
    targetId,
  });
}
