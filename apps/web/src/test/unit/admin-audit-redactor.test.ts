import { createHash } from "node:crypto";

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

/**
 * A deterministic, non-secret stand-in for a credential or contact value.
 *
 * Derived at runtime rather than written as a literal: a committed
 * secret-shaped string trips the repository's `secret-scan` gate for a value
 * that is only ever a fixture, and the redactor's rule is about the **key**,
 * so the value's text is irrelevant.
 *
 * @param label - The key the value stands in for.
 * @returns A stable `fixture-<16 hex>` string.
 */
const fakeSecret = (label: string): string =>
  `fixture-${createHash("sha256").update(label).digest("hex").slice(0, 16)}`;

/**
 * A credential-or-contact key and a representative value of that kind.
 *
 * The list pins the **bare** names ADR-1006 §D2 declares (`credential`, `phone`)
 * as well as their compounds and separator/case variants: a matcher that only
 * enumerated the compound forms would let a `credentials` / `phone` field land
 * in `auditLogs` — a §0.15 contact leak this pack must see.
 */
const SENSITIVE_KEYS: ReadonlyArray<readonly [string, unknown]> = [
  ["token", fakeSecret("token")],
  ["tokenHash", fakeSecret("tokenHash")],
  ["accessToken", fakeSecret("accessToken")],
  ["refreshToken", fakeSecret("refreshToken")],
  ["sessionToken", fakeSecret("sessionToken")],
  ["secret", fakeSecret("secret")],
  ["webhookSecret", fakeSecret("webhookSecret")],
  ["password", fakeSecret("password")],
  ["passwordHash", fakeSecret("passwordHash")],
  ["credential", fakeSecret("credential")],
  ["credentials", fakeSecret("credentials")],
  ["credentialId", fakeSecret("credentialId")],
  ["Credential-Id", fakeSecret("credentialId")],
  ["apiKey", fakeSecret("apiKey")],
  ["authorization", fakeSecret("authorization")],
  ["cookie", fakeSecret("cookie")],
  ["otp", fakeSecret("otp")],
  ["otpCode", fakeSecret("otpCode")],
  ["email", fakeSecret("email")],
  ["phone", "+919****3210"],
  ["phoneNumber", fakeSecret("phoneNumber")],
  ["phoneE164", "+919****3210"],
  ["PHONE", "+919****3210"],
  ["contact", fakeSecret("contact")],
  ["faceVector", fakeSecret("faceVector")],
  ["faceEmbedding", fakeSecret("faceEmbedding")],
  ["embedding", fakeSecret("embedding")],
  ["descriptor", fakeSecret("descriptor")],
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
      session: { id: "66f1c0ffee00000000000003", sessionToken: fakeSecret("sessionToken") },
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
        { id: "a", sessionToken: fakeSecret("sessionToken"), status: "active" },
        { id: "b", sessionToken: fakeSecret("sessionToken"), status: "revoked" },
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
      $set: { planKey: "pro_monthly", apiKey: fakeSecret("apiKey") },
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
        ["Access_Token", fakeSecret("accessToken")],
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
      token: fakeSecret("token"),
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

/**
 * Characterization pin — the matcher is a key **fragment** match, so a key that
 * merely contains a declared fragment is redacted whole.
 *
 * The direction is deliberate: `redactAuditSnapshot` trades an audit field for
 * the guarantee that no credential or contact value reaches `auditLogs`
 * (§0.15), and ADR-1006 §D2 makes only the operational survivor list (`id`,
 * `status`, `platformRole`, `planKey`, `eventKey`, `version`, `reason`) a
 * contract — the naivety of the matcher is not. The rows below therefore pass
 * against the shipped module on purpose: this is a **characterization pack, not
 * a RED**, and no GREEN sibling is owed.
 *
 * They exist so that a later **narrowing** of the rule (match whole tokens only)
 * is a visible, deliberate, test-first change — it must edit this block — rather
 * than a silent change in what an auditor can read. The fields a narrowing would
 * recover are the operational timestamps (`emailVerifiedAt`,
 * `phoneVerifiedAt`), the non-sensitive compounds (`phonebookLabel`,
 * `contactPreference`) and the nested verification flag (`emailVerified`).
 */
describe("U2: the fail-safe substring rule redacts look-alikes whole (characterization pin)", () => {
  /** Operational timestamps whose key contains the declared `email` / `phone`. */
  const LOOK_ALIKE_TIMESTAMPS: ReadonlyArray<readonly [string, string]> = [
    ["emailVerifiedAt", "2026-12-03T10:00:00Z"],
    ["phoneVerifiedAt", "2026-12-03T10:05:00Z"],
  ];

  /** Non-sensitive compounds whose key contains the declared `phone` / `contact`. */
  const LOOK_ALIKE_COMPOUNDS: ReadonlyArray<readonly [string, string]> = [
    ["phonebookLabel", "support"],
    ["contactPreference", "sms"],
  ];

  it.each(LOOK_ALIKE_TIMESTAMPS)(
    "redacts the operational timestamp %s because its key contains a declared fragment",
    (key, value) => {
      const redacted = redactAuditSnapshot({ [key]: value });

      expect(redacted).toEqual({ [key]: REDACTED_AUDIT_VALUE });
    }
  );

  it.each(LOOK_ALIKE_COMPOUNDS)(
    "redacts the non-sensitive compound %s because its key contains a declared fragment",
    (key, value) => {
      const redacted = redactAuditSnapshot({ [key]: value });

      expect(redacted).toEqual({ [key]: REDACTED_AUDIT_VALUE });
    }
  );

  it("redacts a nested verification flag and keeps its operational sibling", () => {
    const redacted = redactAuditSnapshot({
      user: { email: "buck@example.com", emailVerified: true, status: "active" },
    });

    expect(redacted).toEqual({
      user: {
        email: REDACTED_AUDIT_VALUE,
        emailVerified: REDACTED_AUDIT_VALUE,
        status: "active",
      },
    });
  });

  it("keeps a key that contains no declared fragment, even beside a look-alike", () => {
    const redacted = redactAuditSnapshot({
      emailVerifiedAt: "2026-12-03T10:00:00Z",
      verifiedAt: "2026-12-03T10:00:00Z",
      mailboxCount: 3,
      locale: "en-GB",
    });

    expect(redacted).toEqual({
      emailVerifiedAt: REDACTED_AUDIT_VALUE,
      verifiedAt: "2026-12-03T10:00:00Z",
      mailboxCount: 3,
      locale: "en-GB",
    });
  });
});
