import { randomUUID } from "node:crypto";

import type { ObjectId } from "mongodb";

import { APP_ORIGIN, makeIdentity, type TestApp, type TestIdentity } from "./authed-app";

/**
 * Platform-admin caller fixtures for the OP-143 specs (contract §0.3, §9.1).
 *
 * The `admin` auth label is three facts joined: a signed-in Better Auth session,
 * `userProfiles.platformRole === "admin"`, and a **2FA-enrolled account whose
 * own session passed the second factor**. Nothing in the running app can grant
 * the platform role to an existing account on purpose — the invitation flow
 * (§9.2) is the only path — so a spec that needs an admin has to arrange the
 * role the way the database would hold it after acceptance.
 *
 * These helpers do exactly that and nothing else: a real email-OTP sign-in first
 * (so the identity hooks write the `userProfiles` row and the session cookie is
 * genuine), then the two stored facts an accepted invitation plus a completed
 * 2FA enrolment would have left behind. `twoFactor: false` keeps the account an
 * admin **without** a second factor, which is the `admin_2fa_required` arm.
 */

/** A signed-in caller whose profile role the spec has set. */
export interface AdminCaller {
  /** The `Cookie:` header value to replay on a route request. */
  readonly cookie: string;
  /** The Better Auth user id. */
  readonly userId: ObjectId;
  /** The contacts and client IP the sign-in used. */
  readonly identity: TestIdentity;
}

/** Which stored facts {@link promoteToPlatformAdmin} should leave behind. */
export interface PlatformAdminOptions {
  /**
   * Whether the account is 2FA-enrolled and *this* session passed the second
   * factor. Defaults to `true`.
   */
  readonly twoFactor?: boolean;
}

/**
 * Make an already signed-in caller a platform admin.
 *
 * @param app - The booted test application.
 * @param userId - The caller's Better Auth user id.
 * @param options - Whether the account should also be 2FA-verified.
 * @throws An error when the caller has no `userProfiles` row, so a fixture that
 *   silently granted nothing fails loudly instead of as a mysterious `403`.
 */
export async function promoteToPlatformAdmin(
  app: TestApp,
  userId: ObjectId,
  options: PlatformAdminOptions = {}
): Promise<void> {
  const profile = await app.db
    .collection("userProfiles")
    .updateOne({ userId }, { $set: { platformRole: "admin", status: "active" } });
  if (profile.matchedCount === 0) {
    throw new Error(`no userProfiles row for ${userId.toHexString()}: sign the caller in first`);
  }

  if (options.twoFactor !== false) {
    await app.db
      .collection("user")
      .updateOne({ _id: userId }, { $set: { twoFactorEnabled: true } });
  }
}

/**
 * Mark the caller's live sessions as having passed the second factor.
 *
 * The per-session fact is what the `admin` label reads *in addition to* the
 * account flag (§0.3's second clause): a session minted before 2FA was enrolled keeps
 * `twoFactorVerified: false` and must still deny.
 *
 * @param app - The booted test application.
 * @param userId - The caller's Better Auth user id.
 * @returns The number of session rows updated.
 */
export async function markSessionsTwoFactorVerified(
  app: TestApp,
  userId: ObjectId
): Promise<number> {
  const result = await app.db
    .collection("session")
    .updateMany({ userId }, { $set: { twoFactorVerified: true } });
  return result.modifiedCount;
}

/**
 * Sign in a fresh identity and make it a platform admin.
 *
 * @param app - The booted test application.
 * @param prefix - A suite-local prefix for the identity's contacts.
 * @param options - Whether the admin's session passed the second factor.
 * @returns The caller to replay on admin routes.
 */
export async function signInPlatformAdmin(
  app: TestApp,
  prefix: string,
  options: PlatformAdminOptions = {}
): Promise<AdminCaller> {
  const signedIn = await app.signIn(makeIdentity(prefix));
  const caller: AdminCaller = {
    cookie: signedIn.cookie,
    userId: signedIn.userId,
    identity: signedIn.identity,
  };
  await promoteToPlatformAdmin(app, caller.userId, options);
  if (options.twoFactor !== false) {
    await markSessionsTwoFactorVerified(app, caller.userId);
  }
  return caller;
}

/** What a spec wants its request to carry. */
export interface AdminRequestInit {
  /** The HTTP method. */
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** The caller's session cookie, or `undefined` for an anonymous request. */
  readonly cookie?: string | undefined;
  /** The JSON body; serialised and given a `content-type` when present. */
  readonly body?: unknown;
  /**
   * The `Idempotency-Key` value; a fresh UUIDv4 when `true`, the given string
   * when a spec replays one, and no header at all when omitted.
   */
  readonly idempotencyKey?: string | true;
  /** Extra headers. */
  readonly headers?: Record<string, string>;
}

/**
 * Build a request to an admin route at the app origin.
 *
 * The `X-Requested-With` header the middleware demands is **not** set: these
 * specs invoke the route handler directly, and CSRF is enforced by the
 * middleware, not by the pipeline (see the `authed-app` notes). The header is
 * set deliberately by the e2e spec, which goes through the real server.
 *
 * @param path - The request path, including any query string.
 * @param init - Method, credential, body and idempotency key.
 * @returns The request to hand to a route handler.
 */
export function adminRequest(path: string, init: AdminRequestInit): Request {
  const headers: Record<string, string> = { accept: "application/json", ...init.headers };
  if (init.cookie !== undefined) {
    headers.cookie = init.cookie;
  }
  if (init.idempotencyKey !== undefined) {
    headers["idempotency-key"] = init.idempotencyKey === true ? randomUUID() : init.idempotencyKey;
  }

  const hasBody = init.body !== undefined;
  if (hasBody) {
    headers["content-type"] = "application/json";
  }

  return new Request(new URL(path, APP_ORIGIN), {
    method: init.method,
    headers,
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
  });
}
