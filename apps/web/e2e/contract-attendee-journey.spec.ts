import { createHash, randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import {
  completeAccount,
  createPublishedEvent,
  signInWithEmail,
  JPEG_BYTES,
} from "./contract-journey";
import { CSRF_HEADERS, expectNoSecretsInE2eLogs, expectSecured } from "./log-hygiene";
import { E2E_BASE_URL } from "./ports";

const CLIENT_IP = clientIpFor("contract-attendee-journey.spec.ts");

/**
 * E2 — the attendee journey, end to end over the deployed HTTP surface
 * (OP-142 §7, ADR-1005).
 *
 * The public surface is the one with the least margin for error: it runs without
 * an account, it handles biometric consent and a selfie, and it ends by handing
 * an anonymous session over to a real account. This spec walks the whole path in
 * one cookie jar so the `op_att` session never has to be reconstructed:
 *
 *   organizer publishes an event → the attendee scans the slug → creates an
 *   anonymous session → grants biometric consent → takes a liveness challenge →
 *   presigns, PUTs the bytes and submits the selfie (`202`) → the matcher
 *   fixture seeds her matches → she browses the gallery, polls her status and
 *   marks the gallery seen → she signs in from the **same** jar, the session is
 *   claimed → `GET /me/events` lists the event → **the log transport carries no
 *   secret**.
 *
 * The fine-grained pins live in `liveness-selfie`, `attendee-gallery` and
 * `attendee-claim`; this spec owns the composition, which is what a regression
 * breaks first.
 */

/** How many matches the matcher fixture seeds. */
const SEEDED_MATCHES = 3;

/** The attendee's own poll body (§6.4), reduced to what this journey reads. */
interface ParticipationBody {
  readonly profileId: string;
  readonly status: string;
  readonly matchCount: number;
  readonly newMatchCount: number;
  readonly pollIntervalMs: number;
}

/** The gallery body (§6.5), reduced to what this journey reads. */
interface GalleryBody {
  readonly data: readonly { readonly matchId: string; readonly isNew: boolean }[];
  readonly summary: { readonly matchCount: number; readonly newMatchCount: number };
}

test.describe("contract conformance: the attendee journey", () => {
  test("E2: scan, consent, selfie, gallery, claim — then the logs carry no secret", async ({
    request,
    playwright,
  }) => {
    const stamp = randomUUID();
    const organizerEmail = `e2e-op142-host-${stamp}@example.com`;
    const attendeeEmail = `e2e-op142-guest-${stamp}@example.com`;
    const phone = `+91${String(100000000 + (parseInt(stamp.replace(/-/g, "").slice(0, 9), 16) % 900000000))}`;

    // 1. The organizer publishes the event the attendee will scan.
    await signInWithEmail(request, organizerEmail, CLIENT_IP);
    await completeAccount(request, phone, CLIENT_IP);
    const event = await createPublishedEvent(request, "E2E Contract Party", randomUUID());

    // 2. The attendee's own jar: no organizer cookies, one client address.
    const attendee = await playwright.request.newContext({ baseURL: E2E_BASE_URL });
    try {
      const landing = await attendee.get(`/api/v1/p/events/${event.slug}`, {
        headers: { "x-forwarded-for": CLIENT_IP },
      });
      expect(landing.status(), "GET /p/events/{slug}").toBe(200);
      // §0.12's Appendix E exception: the public landing is cacheable for 30 s.
      expectSecured(landing, "GET /p/events/{slug}", { cacheControl: "private, max-age=30" });
      const landingBody = (await landing.json()) as {
        readonly consent: { readonly policyVersion?: unknown };
        readonly selfie: { readonly livenessRequired?: unknown };
      };
      expect(landingBody.selfie.livenessRequired).toBe(true);
      const policyVersion = landingBody.consent.policyVersion;
      if (typeof policyVersion !== "string" || policyVersion === "") {
        throw new Error("expected the landing call to name the biometric consent policy version");
      }

      // 3. An anonymous session, then biometric consent.
      const session = await attendee.post("/api/v1/p/attendee-sessions", {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP },
        data: {},
      });
      expect(session.status(), "POST /p/attendee-sessions").toBe(201);
      expectSecured(session, "POST /p/attendee-sessions");

      const consent = await attendee.post(`/api/v1/p/events/${event.slug}/consent`, {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP },
        data: {
          purpose: "biometric_processing",
          policyVersion,
          granted: true,
          ageConfirmed: true,
        },
      });
      expect(consent.status(), "POST /p/events/{slug}/consent").toBe(201);
      expectSecured(consent, "POST /p/events/{slug}/consent");

      // 4. A liveness challenge, then the selfie: presign → PUT → submit (§6.3).
      const challengeResponse = await attendee.post(
        `/api/v1/p/events/${event.slug}/liveness/challenges`,
        { headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP }, data: {} }
      );
      expect(challengeResponse.status(), "POST …/liveness/challenges").toBe(201);
      expectSecured(challengeResponse, "POST …/liveness/challenges");
      const challenge = (await challengeResponse.json()) as {
        readonly challengeId?: unknown;
        readonly nonce?: unknown;
      };
      expect(typeof challenge.nonce).toBe("string");

      const hash = createHash("sha256").update(JPEG_BYTES).digest("hex");
      const presigned = await attendee.post(`/api/v1/p/events/${event.slug}/selfies/uploads`, {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP },
        data: { hash, size: JPEG_BYTES.byteLength, mimeType: "image/jpeg" },
      });
      expect(presigned.status(), "POST …/selfies/uploads").toBe(201);
      expectSecured(presigned, "POST …/selfies/uploads");
      const presign = (await presigned.json()) as {
        readonly url?: unknown;
        readonly headers?: Record<string, string>;
      };
      const put = await attendee.put(String(presign.url), {
        headers: presign.headers ?? {},
        data: JPEG_BYTES,
      });
      expect(put.status(), "PUT the selfie bytes to storage").toBe(200);

      const livenessEvidence = {
        nonce: challenge.nonce,
        frameHashes: [0, 1, 2].map((index) =>
          createHash("sha256")
            .update(`${String(challenge.nonce)}:${String(index)}`)
            .digest("hex")
        ),
      };
      const submitted = await attendee.post(`/api/v1/p/events/${event.slug}/selfies`, {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP, "idempotency-key": randomUUID() },
        data: { hash, challengeId: challenge.challengeId, livenessEvidence },
      });
      expect(submitted.status(), "POST …/selfies").toBe(202);
      expectSecured(submitted, "POST …/selfies");
      const submission = (await submitted.json()) as { readonly profileId?: unknown };
      expect(typeof submission.profileId).toBe("string");

      // 5. The matcher fixture stands in for the worker (the e2e process cannot
      //    reach the server's in-memory MongoDB), then the gallery is browsable.
      const firstPoll = await attendee.get(`/api/v1/p/events/${event.slug}/me`);
      expect(firstPoll.status(), "GET …/me").toBe(200);
      expectSecured(firstPoll, "GET …/me");
      const profile = (await firstPoll.json()) as ParticipationBody;
      expect(profile.profileId).toBe(submission.profileId);
      // The exact cadence is the server's own state machine (2 s while a selfie
      // is processing, 60 s once the gallery is settled; `liveness-selfie` and
      // `attendee-gallery` own those two pins). This journey owns the property
      // the client depends on: a positive, integral poll interval is always
      // served, so `expect.poll` has something to schedule on.
      expect(Number.isInteger(profile.pollIntervalMs)).toBe(true);
      expect(profile.pollIntervalMs).toBeGreaterThan(0);

      const seededResponse = await attendee.post("/api/v1/test-support/attendee-matches", {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP },
        data: { slug: event.slug, profileId: profile.profileId, count: SEEDED_MATCHES },
      });
      expect(seededResponse.status(), "POST /test-support/attendee-matches").toBe(201);
      // The `test-support` surface is registered `test_only` (§1): it is the
      // e2e's stand-in for a worker, not a contract route, so it is the one call
      // in this journey that carries no §0.12 guarantee.

      const gallery = await attendee.get(`/api/v1/p/events/${event.slug}/gallery`);
      expect(gallery.status(), "GET …/gallery").toBe(200);
      expectSecured(gallery, "GET …/gallery");
      const galleryBody = (await gallery.json()) as GalleryBody;
      expect(galleryBody.data).toHaveLength(SEEDED_MATCHES);
      expect(galleryBody.summary.matchCount).toBe(SEEDED_MATCHES);
      expect(galleryBody.data.every((tile) => tile.isNew)).toBe(true);

      const seen = await attendee.post(`/api/v1/p/events/${event.slug}/gallery:seen`, {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP },
        data: {},
      });
      expect(seen.status(), "POST …/gallery:seen").toBe(204);
      expectSecured(seen, "POST …/gallery:seen");

      const repolled = await attendee.get(`/api/v1/p/events/${event.slug}/me`);
      expect(repolled.status()).toBe(200);
      const settled = (await repolled.json()) as ParticipationBody;
      expect(settled.matchCount).toBe(SEEDED_MATCHES);
      expect(settled.newMatchCount).toBe(0);

      // 6. She signs in from the same jar: the sign-in hook claims the anonymous
      //    session, so the explicit claim is a `200` no-op (§6.7).
      await signInWithEmail(attendee, attendeeEmail, CLIENT_IP);

      const claim = await attendee.post("/api/v1/me/attendee-sessions:claim", {
        headers: { ...CSRF_HEADERS, "x-forwarded-for": CLIENT_IP, "idempotency-key": randomUUID() },
        data: {},
      });
      expect(claim.status(), "POST /me/attendee-sessions:claim").toBe(200);
      expectSecured(claim, "POST /me/attendee-sessions:claim");
      expect(((await claim.json()) as { claimed?: unknown }).claimed).toEqual([]);

      // 7. The account's own list carries the event she only ever attended anonymously.
      const mine = await attendee.get("/api/v1/me/events");
      expect(mine.status(), "GET /me/events").toBe(200);
      expectSecured(mine, "GET /me/events");
      const mineBody = (await mine.json()) as {
        readonly data: readonly {
          readonly eventId: string;
          readonly slug: string;
          readonly galleryUrl: string;
          readonly matchCount: number;
        }[];
      };
      expect(mineBody.data).toHaveLength(1);
      const [claimed] = mineBody.data;
      if (claimed === undefined) {
        throw new Error("expected the claimed event in the account's list");
      }
      expect(claimed.eventId).toBe(event.eventId);
      expect(claimed.slug).toBe(event.slug);
      expect(claimed.galleryUrl).toBe(`/e/${event.slug}/gallery`);
      expect(typeof claimed.matchCount).toBe("number");
    } finally {
      await attendee.dispose();
    }

    // 8. E3 — the whole journey above logged nothing secret.
    await expectNoSecretsInE2eLogs(request);
  });
});
