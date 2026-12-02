import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import {
  E2E_LOG_DUMP_PATH,
  expectNoSecretsInE2eLogs,
  expectSecured,
  readE2eLogs,
  sessionCookieValues,
} from "./log-hygiene";
import { signInWithEmail } from "./contract-journey";

const CLIENT_IP = clientIpFor("contract-log-hygiene.spec.ts");

/**
 * E3 — log hygiene over the deployed HTTP surface (OP-142 §8, ADR-1005).
 *
 * §0.15's redaction policy is a security control, and until now it was only
 * measured inside a vitest process that installs its own memory transport. The
 * deployed server is the configuration that actually handles production-shaped
 * traffic: a real `next start`, the real middleware, the real Better Auth hook
 * chain. This spec reads what **that** process logged through the e2e-only dump
 * endpoint and asserts nothing sensitive is in it — the backstop for §0.15 and
 * the redaction policy.
 *
 * Determinism: the canaries are values this run minted (a UUID-stamped address
 * and the session cookie the server issued), never a short numeric code, so a
 * substring match cannot fire by accident.
 */

test.describe("contract conformance: log hygiene", () => {
  test("E3: a real sign-in leaves no credential or contact in the log transport", async ({
    request,
  }) => {
    const stamp = randomUUID();
    const email = `e2e-op142-logs-${stamp}@example.com`;

    // Act — one real sign-in, which is the flow most likely to log a contact.
    await signInWithEmail(request, email, CLIENT_IP);

    // Assert 1 — the transport is live and the dump is a pipeline response.
    const entries = await readE2eLogs(request);
    expect(entries.length, "the e2e server must have logged the sign-in").toBeGreaterThan(0);
    const dump = await request.get(E2E_LOG_DUMP_PATH);
    expectSecured(dump, `GET ${E2E_LOG_DUMP_PATH}`);

    // Assert 2 — no secret shape survived redaction (email, Bearer, opat_, E.164).
    await expectNoSecretsInE2eLogs(request);

    // Assert 3 — the raw session credential the server itself issued is absent.
    const serialized = JSON.stringify(entries);
    const cookieValues = await sessionCookieValues(request);
    expect(cookieValues.length).toBeGreaterThan(0);
    for (const value of cookieValues) {
      expect(value.length).toBeGreaterThan(20);
      expect(serialized, "the raw Better Auth session cookie leaked into the logs").not.toContain(
        value
      );
    }

    // Assert 4 — the account's own address is absent, named explicitly so a
    // failure says which value leaked and not just which pattern matched.
    expect(serialized).not.toContain(email);
  });
});
