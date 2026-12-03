import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as createAdminInvitation } from "@/app/api/v1/admin/invitations/route";
import { COLLECTIONS } from "@/server/db/collections";

import { startTestApp, makeIdentity, type TestApp } from "../helpers/authed-app";
import {
  adminRequest,
  promoteToPlatformAdmin,
  signInPlatformAdmin,
} from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I1 — the `admin` auth label on a real admin route (OP-143, contract §0.3).
 *
 * §9.1 is unconditional: **every** route under `/api/v1/admin/**` is auth
 * `admin`, which §0.3 defines as three facts at once — a signed-in account, a
 * `userProfiles.platformRole` of `"admin"`, and an account whose **own session**
 * passed the second factor. The refusals are contract-shaped, not generic: a
 * caller who is not an admin is `403 forbidden` with `details.requiredRole`, and
 * an admin who has not completed 2FA is `403 admin_2fa_required` with
 * `details.setupUrl` (Appendix A.1).
 *
 * `POST /api/v1/admin/invitations` (§9.2) is the route this card owns, so it is
 * the target: the two refusals are proven against the same handler that answers
 * `201` for a compliant admin, which is what makes them refusals rather than a
 * missing route. Every refusal must also leave **nothing** behind — no
 * invitation row and no audit row — because a denied privileged mutation that
 * still writes is the failure this label exists to prevent.
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

/** The created invitation, as these cases read it. */
interface InvitationBody {
  readonly id?: string;
  readonly kind?: string;
  readonly status?: string;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op143-guard" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.invitations).deleteMany({});
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
});

/** A fresh client account, used as the invitee of the sample invitation. */
async function aClientAccount(prefix: string): Promise<string> {
  const client = await app.signIn(makeIdentity(prefix));
  return client.userId.toHexString();
}

/** The body of a `201`-shaped platform-admin invitation request. */
function invitationBody(inviteeUserId: string): Record<string, unknown> {
  return { kind: "platform_admin", invitee: { kind: "user", userId: inviteeUserId } };
}

/** The rows a denied privileged mutation must not have created. */
async function writtenRows(): Promise<{ invitations: number; auditRows: number }> {
  const [invitations, auditRows] = await Promise.all([
    app.db.collection(COLLECTIONS.invitations).countDocuments({}),
    app.db.collection(COLLECTIONS.auditLogs).countDocuments({}),
  ]);
  return { invitations, auditRows };
}

describe("I1: the admin auth label (§0.3, §9.1)", () => {
  it("I1: refuses an unauthenticated caller with 401 authentication_required", async () => {
    const invitee = await aClientAccount("op143-i1-anon");

    const response = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        body: invitationBody(invitee),
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(401);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("authentication_required");
    expect(await writtenRows()).toEqual({ invitations: 0, auditRows: 0 });
  });

  it("I1: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op143-i1-client"));

    const response = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: client.cookie,
        body: invitationBody(await aClientAccount("op143-i1-client-invitee")),
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(403);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("forbidden");
    expect(payload.error.details?.requiredRole).toBe("admin");
    expect(await writtenRows()).toEqual({ invitations: 0, auditRows: 0 });
  });

  it("I1: refuses an admin whose account is not 2FA-enrolled with 403 admin_2fa_required", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i1-no-enrolment", { twoFactor: false });

    const response = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: admin.cookie,
        body: invitationBody(await aClientAccount("op143-i1-no-enrolment-invitee")),
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(403);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("admin_2fa_required");
    expect(typeof payload.error.details?.setupUrl).toBe("string");
    expect(await writtenRows()).toEqual({ invitations: 0, auditRows: 0 });
  });

  it("I1: refuses an admin whose own session never passed the second factor", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i1-stale-session", { twoFactor: false });
    // The account enrols, but the session minted before enrolment keeps
    // `twoFactorVerified: false` (the shipped per-session fact).
    await promoteToPlatformAdmin(app, admin.userId, { twoFactor: true });

    const response = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: admin.cookie,
        body: invitationBody(await aClientAccount("op143-i1-stale-invitee")),
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as ErrorBody;
    expect(response.status).toBe(403);

    expectContractResponse(response, payload);
    expect(payload.error.code).toBe("admin_2fa_required");
    expect(await writtenRows()).toEqual({ invitations: 0, auditRows: 0 });
  });

  it("I1: allows an admin whose session passed the second factor", async () => {
    const admin = await signInPlatformAdmin(app, "op143-i1-allowed");

    const response = await createAdminInvitation(
      adminRequest("/api/v1/admin/invitations", {
        method: "POST",
        cookie: admin.cookie,
        body: invitationBody(await aClientAccount("op143-i1-allowed-invitee")),
        idempotencyKey: true,
      })
    );
    const payload = (await response.json()) as InvitationBody;
    expect(response.status).toBe(201);

    expectContractResponse(response, payload);
    expect(payload.kind).toBe("platform_admin");
    expect(payload.status).toBe("pending");
  });
});
