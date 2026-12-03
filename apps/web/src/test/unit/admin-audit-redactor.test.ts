import { describe, expect, it } from "vitest";

import { REDACTED_AUDIT_VALUE, redactAuditSnapshot } from "@/server/admin/audit-redactor";

/**
 * U2 — the `before`/`after` redactor every admin audit row passes through
 * (OP-143, contract §9.1 + §0.15, schema §20.2).
 *
 * An audit row stores what an admin changed (`before`, `after`). The mutation
 * payloads it snapshots come from documents that also carry credentials and
 * personal data — session tokens, invitation token hashes, webhook secrets,
 * contact addresses, face vectors — so the row is written through this
 * redactor, and "the audit row never contains secrets" (§9.1) becomes a property
 * of one pure function rather than of forty route handlers remembering.
 *
 * The pinned rule:
 *
 *   - a **key** that names a credential, a contact or a biometric vector is
 *     replaced by {@link REDACTED_AUDIT_VALUE}, whatever its value's type — a
 *     vector array disappears whole rather than as a list of numbers;
 *   - the rule is recursive over nested documents and arrays of documents, and
 *     over update operators (`$set`, `$unset`), because a snapshot is often a
 *     driver-shaped patch rather than a flat document;
 *   - the operational fields an audit row is *read for* (`id`, `status`,
 *     `platformRole`, `planKey`, `eventKey`, `version`, `reason`) survive, so
 *     redaction cannot be satisfied by returning `{}`;
 *   - the function is pure: it never mutates the snapshot it is handed, so the
 *     caller's document is not silently damaged by being audited.
 */

/** A credential-or-contact key and a representative value of that kind. */
const SENSITIVE_KEYS: ReadonlyArray<readonly [string, unknown]> = [
  ["token", "eyJhbGciOiJIUzI1NiJ9.payload.signature"],
  ["tokenHash", "9f2c1e7a".repeat(8)],
  ["accessToken", "op_live_1f2e3d4c"],
  ["refreshToken", "op_refresh_9a8b7c6d"],
  ["sessionToken", "sess_5e4d3c2b"],
  ["secret", "s3cr3t-value"],
  ["webhookSecret", "whsec_0123456789abcdef"],
  ["password", "correct horse battery staple"],
  ["passwordHash", "$2b$12$abcdefghijklmnopqrstuv"],
  ["apiKey", "key-1234567890abcdef"],
  ["authorization", "Bearer eyJhbGciOiJIUzI1NiJ9"],
  ["cookie", "better-auth.session_token=abc.def"],
  ["otp", "123456"],
  ["otpCode", "654321"],
  ["email", "buck@example.com"],
  ["phoneNumber", "+919****3210"],
  ["phoneE164", "+919****3210"],
  ["contact", "buck@example.com"],
  ["faceVector", [0.12, -0.98, 0.44]],
  ["faceEmbedding", [0.12, -0.98, 0.44]],
  ["embedding", [0.12, -0.98, 0.44]],
  ["descriptor", [0.12, -0.98, 0.44]],
];

/** The operational keys an audit reader needs, with values that must survive. */
const SURVIVING_SNAPSHOT = {
  _id: "66f1c0ffee00000000000001",
  id: "66f1c0ffee00000000000002",
  status: "suspended",
  platformRole: "admin",
  planKey: "studio_monthly",
  eventKey: "admin.plan.modified",
  version: 3,
  reason: "chargeback abuse",
} as const;

describe("U2: the before/after audit redactor (§9.1, §0.15)", () => {
  it.each(SENSITIVE_KEYS)("replaces the %s key with the redaction marker", (key, value) => {
    const redacted = redactAuditSnapshot(Object.fromEntries([[key, value]]));

    expect(redacted).toEqual({ [key]: REDACTED_AUDIT_VALUE });
  });

  it("keeps the operational fields an audit row is read for", () => {
    expect(redactAuditSnapshot({ ...SURVIVING_SNAPSHOT })).toEqual({ ...SURVIVING_SNAPSHOT });
  });

  it("redacts a vector array wholesale rather than element by element", () => {
    const redacted = redactAuditSnapshot({
      face: { activeSpaceKey: "arcface_r100_512", faceVector: [0.1, 0.2, 0.3] },
    });

    expect(redacted).toEqual({
      face: { activeSpaceKey: "arcface_r100_512", faceVector: REDACTED_AUDIT_VALUE },
    });
  });

  it("recurses into a nested document and redacts only the sensitive leaves", () => {
    const redacted = redactAuditSnapshot({
      planKey: "studio_monthly",
      invitee: { kind: "email", email: "buck@example.com" },
      session: { id: "66f1c0ffee00000000000003", sessionToken: "sess_5e4d3c2b" },
    });

    expect(redacted).toEqual({
      planKey: "studio_monthly",
      invitee: { kind: "email", email: REDACTED_AUDIT_VALUE },
      session: { id: "66f1c0ffee00000000000003", sessionToken: REDACTED_AUDIT_VALUE },
    });
  });

  it("redacts every element of an array of documents without changing its length or order", () => {
    const redacted = redactAuditSnapshot({
      sessions: [
        { id: "a", sessionToken: "t1", status: "active" },
        { id: "b", sessionToken: "t2", status: "revoked" },
      ],
    });

    expect(redacted).toEqual({
      sessions: [
        { id: "a", sessionToken: REDACTED_AUDIT_VALUE, status: "active" },
        { id: "b", sessionToken: REDACTED_AUDIT_VALUE, status: "revoked" },
      ],
    });
  });

  it("preserves a list of safe scalars unchanged", () => {
    const redacted = redactAuditSnapshot({ channelsNotified: ["email", "sms", "in_app"] });

    expect(redacted).toEqual({ channelsNotified: ["email", "sms", "in_app"] });
  });

  it("redacts a sensitive key inside a driver update operator", () => {
    const redacted = redactAuditSnapshot({
      $set: { planKey: "pro_monthly", apiKey: "key-1234567890abcdef" },
      $unset: { webhookSecret: "" },
    });

    expect(redacted).toEqual({
      $set: { planKey: "pro_monthly", apiKey: REDACTED_AUDIT_VALUE },
      $unset: { webhookSecret: REDACTED_AUDIT_VALUE },
    });
  });

  it("matches a sensitive key whatever its casing or separator", () => {
    const redacted = redactAuditSnapshot(
      Object.fromEntries([
        ["Access_Token", "op_live_1f2e3d4c"],
        ["PHONE_NUMBER", "+919****3210"],
        ["Face-Vector", [0.5]],
      ])
    );

    expect(redacted).toEqual(
      Object.fromEntries([
        ["Access_Token", REDACTED_AUDIT_VALUE],
        ["PHONE_NUMBER", REDACTED_AUDIT_VALUE],
        ["Face-Vector", REDACTED_AUDIT_VALUE],
      ])
    );
  });

  it("does not mutate the snapshot it is given", () => {
    const snapshot = {
      planKey: "studio_monthly",
      token: "eyJhbGciOiJIUzI1NiJ9.payload.signature",
      nested: { email: "buck@example.com" },
    };
    const before = structuredClone(snapshot);

    redactAuditSnapshot(snapshot);

    expect(snapshot).toEqual(before);
  });

  it.each([
    ["an absent snapshot", undefined],
    ["a null snapshot", null],
  ])("answers an empty object for %s", (_label, value) => {
    expect(redactAuditSnapshot(value)).toEqual({});
  });
});
