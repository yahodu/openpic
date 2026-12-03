import { describe, expect, it } from "vitest";

import { contactHashPrefix } from "@/server/admin/dispatch-forensics";

/**
 * I2 (unit half) — `contactHashPrefix` is six characters and never the digest
 * (OP-147 §1, contract §9.5).
 *
 * §9.5: *"`contactHashPrefix` is the first 6 chars of `contactHash` — enough to
 * correlate `did we ever reach this address?`, not enough to make the log a
 * harvestable contact list."* The two places that project it store the digest in
 * **different shapes**: a dispatch row keeps the bare 64-hex digest (the
 * fan-out's `contactHashOf`), while a suppression row keeps
 * `"sha256:" + digest` (§19.6, and the unsubscribe route writes that form). A
 * prefix taken from the raw column would therefore render `"sha25"` on every
 * suppression row — six characters that identify the hash *algorithm* and
 * nothing else — so the projection strips the scheme first.
 */

/** A 64-character digest whose first six characters are `a3f9e1`. */
const DIGEST = `a3f9e1${"0123456789abcdef".repeat(3)}0123456789ab`;

describe("the contactHashPrefix projection (§9.5)", () => {
  it("keeps the first six characters of a dispatch row's bare digest", () => {
    expect(contactHashPrefix(DIGEST)).toBe("a3f9e1");
  });

  it("skips the sha256: scheme a suppression row stores", () => {
    expect(contactHashPrefix(`sha256:${DIGEST}`)).toBe("a3f9e1");
  });

  it("answers null when the row carries no digest at all", () => {
    expect(contactHashPrefix(null)).toBeNull();
  });
});
