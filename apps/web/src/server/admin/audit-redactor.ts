/**
 * The `before`/`after` redactor every admin audit row passes through (OP-143,
 * contract §9.1 + §0.15, schema §20.2; ADR-1006 §D2).
 *
 * An audit row stores what an admin changed, and the documents it snapshots also
 * carry credentials, contact addresses and biometric vectors. The rule is
 * key-driven, so "the audit row never contains secrets" is a property of this one
 * pure function rather than of every route remembering.
 */

/** The marker that replaces a sensitive value. */
export const REDACTED_AUDIT_VALUE = "[redacted]";

/**
 * The key fragments that name a credential, a contact or a biometric vector.
 *
 * Matched against the key lowercased with every non-alphanumeric character
 * removed, so `Access_Token`, `PHONE_NUMBER` and `Face-Vector` all match.
 */
const SENSITIVE_KEY_FRAGMENTS = [
  "token",
  "secret",
  "password",
  "credential",
  "apikey",
  "authorization",
  "cookie",
  "otp",
  "email",
  "phone",
  "contact",
  "vector",
  "embedding",
  "descriptor",
] as const;

/** True when a key names a credential, a contact or a biometric vector. */
function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalised.includes(fragment));
}

/** Redact one value: a sensitive key's value whole, an object's keys recursively. */
function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((element) => redactValue(element));
  }
  if (typeof value === "object" && value !== null) {
    return redactRecord(value as Record<string, unknown>);
  }
  return value;
}

/** Redact one document's keys; never mutates the input. */
function redactRecord(snapshot: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot)) {
    redacted[key] = isSensitiveKey(key) ? REDACTED_AUDIT_VALUE : redactValue(value);
  }
  return redacted;
}

/**
 * Redact a mutation snapshot for an audit row.
 *
 * @param snapshot - The `before`/`after` document, or nothing.
 * @returns A fresh document with every sensitive value (and every value under a
 *   sensitive key, a vector array included) replaced by
 *   {@link REDACTED_AUDIT_VALUE}; `{}` for an absent snapshot.
 */
export function redactAuditSnapshot(snapshot: unknown): Record<string, unknown> {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
    return {};
  }
  return redactRecord(snapshot as Record<string, unknown>);
}
