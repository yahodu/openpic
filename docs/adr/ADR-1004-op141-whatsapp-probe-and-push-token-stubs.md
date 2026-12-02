# ADR-1004 — OP-141: two phased-stub surfaces behind per-request feature flags

- **Status:** Accepted · **Date:** 2026-12-02
- **Card:** RED `t_90739c55` (openpic-webapp-testcase-writer), the test half of OP-141; the GREEN is the pre-created child `t_c320a21b` (openpic-webapp-backend-coder) · **Branch:** `OP-141-feature-whatsapp-probe-push-tokens-red-v2` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_90739c55`
- **Lane:** OP-141 identity / phased channels (no reserved row) · **Consumes:** `1004` — a **pool draw**, because the OP-141 lane holds no reserved block and the `0300`–`0319` board-wide block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18, §11 item 19). The four `Next free` cells that read `1004` advance to `1005`; no cell is lowered and no range is re-cut
- **Spec sources:** `docs/API Contract.md` §1.1 (`POST /api/v1/me/whatsapp-capability:probe`), §1.2 (`GET|POST|DELETE /api/v1/me/push-tokens`), §1.1 again for the OTP-send row (`auth.otp.mobile.requested` is pinned to the `sms` channel, never the `mobile` group — "WhatsApp must never carry auth secrets"), Appendix G rows `G7`/`G8` (the phase gates); `docs/Notification and Database Design.md` §1.1 (the `mobile` group), §4.1 (the `authentication` matrix, where the OTP types are pinned to `sms`), §13.2 (`userProfiles.contactCapabilities`), §27 (bearer tokens hashed at rest)
- **Consumers:** `apps/web/src/server/config/feature-flags.test.ts` (new), `apps/web/src/server/me/push-tokens.test.ts` (new), `apps/web/src/test/integration/me-whatsapp-capability-and-push-tokens.test.ts` (new), and the GREEN's own modules: `apps/web/src/server/config/feature-flags.ts`, `apps/web/src/server/me/push-tokens.ts`, `apps/web/src/server/notifications/whatsapp-capability-probe.ts`, `apps/web/src/app/api/v1/me/whatsapp-capability:probe/route.ts`, `apps/web/src/app/api/v1/me/push-tokens/route.ts`, `apps/web/src/app/api/v1/me/push-tokens/[tokenId]/route.ts`, `apps/web/src/app/api/v1/me/push-tokens/_lib/push-tokens.ts`
- **Relates to:** [ADR-0085](ADR-0085-op93-channel-resolution-and-template-renderer-red.md) (the pure resolver whose `contactCapabilities.whatsappCapable` read this lane flips), [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) (the pool draw), [ADR-0302](ADR-0302-adr-number-guard-contract.md) (the guard family this record satisfies), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's own ledger row), [ADR-0942](ADR-0942-op140-notification-action-endpoint-red.md) (the RED-record shape this file follows)

## Context

Two endpoints are contract-documented but unimplemented, and both are explicitly
**phased**: `POST /me/whatsapp-capability:probe` is phase 2 (Appendix G row `G7`) and
the push-token trio is phase 3 (row `G8`). The contract also fixes what each one must
_not_ cost: §1.1 says flipping `whatsappCapable` "silently changes `mobile` group
resolution from `sms` to `whatsapp` for this user — **no preference row and no
notification type changes**", and §1.2 says the server stores **only** `tokenHash`
(`userProfiles.contactCapabilities.pushTokens`, schema §13.2).

The trunk supplies the read halves but not the write halves, so six questions had no
answer anywhere in the tree and a GREEN would have had to invent them:

1. **There is no feature-flag mechanism at all.** No module reads a `FEATURE_*`
   variable; the validated `getConfig()` shape is frozen by its own spec and cached
   at first call, so a gate read through it could not be flipped without a restart.
2. **The probe has no port.** The card names a `WhatsAppCapabilityProbe` port with a
   memory implementation now and a Meta/Novu-backed adapter later, and nothing in
   the tree describes the port's input, its answer, or how a spec drives it.
3. **`pushTokens` elements carry no `id`.** Schema §13.2 fixes the four stored keys
   (`tokenHash`, `platform`, `deviceId`, `lastSeenAt`), while the contract's `GET`
   projection adds `id` and `DELETE /{tokenId}` needs something to name.
4. **`POST` has no documented status.** The registration is an _upsert per
   `deviceId`_, which is neither a textbook `201` nor a plain `200`.
5. **A provider failure has no contract row.** Appendix A has no code for "the
   reachability provider could not be asked".
6. **"Zero other writes" was unmeasured.** Nothing pinned that the probe touches only
   the two capability fields, so a GREEN could have rewritten the whole profile — or
   fanned out a preference row — and every existing spec would still pass.

## Decision

**D1 — one tiny flag module, read per request, off unless exactly `"true"`.**
`apps/web/src/server/config/feature-flags.ts` exports
`featureEnabled(name: "whatsapp" | "push", env = process.env): boolean`; `whatsapp`
reads `FEATURE_WHATSAPP`, `push` reads `FEATURE_PUSH`, and each name reads **its own**
variable so enabling one phase never enables the other. A flag is on only for the
exact string `"true"`: absent, blank, `"false"`, `"1"`, `"TRUE"` and `" true"` are all
off, so a typo in a deployment value fails **closed** (the route answers `404`) rather
than half-enabling a channel whose provider does not exist. The gate is deliberately
**not** part of the validated `getConfig()` contract: that object is deep-frozen and
cached, and a test (or an incident rollback) has to be able to flip both sides of the
truth table without a process restart. The `env` bag is the whole lookup, so the unit
spec states both sides without touching the process environment.

**D2 — the probe writes exactly two fields, at exactly one instant.** A successful
`POST` answers `200 { whatsappCapable, checkedAt }` — those two keys and no others —
and writes only `contactCapabilities.whatsappCapable` and
`contactCapabilities.whatsappCheckedAt` on the caller's `userProfiles` row; the stored
timestamp is the same instant the response reports. Nothing else moves: no
`notificationPreferences` row, no `notificationTypes` row, no other profile field, no
push registration. `checkedAt` is an ISO-8601 UTC instant, because the resolver reads
`whatsappCheckedAt` as a staleness marker (§13.2) and the client renders it.

**D3 — a refused or failed probe writes nothing and says why.** The route carries the
`user:complete` label (contract §1.1), so an account whose `accountCompletedAt` is
`null` is refused `403 account_incomplete` by the shared guard before the probe runs. A
provider failure is `502 bad_gateway` — Appendix A's "an upstream service returned an
error", `retryable: true` — and leaves the profile untouched, because a stub that
answered `200` with a guess would persist a capability nobody measured.

**D4 — the port is one interface, one memory implementation, one control surface.**
`apps/web/src/server/notifications/whatsapp-capability-probe.ts` exports
`WhatsAppCapabilityProbe { probe(phoneNumber): Promise<{ capable: boolean }> }`, the
memory implementation, an in-process control surface
(`memoryWhatsAppProbe.setCapableFor(phone, capable)`, `.failNext(error)`, `.reset()`)
and the composition root `getWhatsAppCapabilityProbe()` the route calls. The memory
answer is keyed by the caller's `user.phoneNumber` **string as stored** (E.164,
unchanged) and an unregistered number answers `false`: a stub must not claim
reachability for a number nobody registered, and the per-number key is what proves the
route probes _this caller's_ phone rather than a constant. The real adapter replaces
the memory implementation behind the same port in a later phase; the route does not
change.

**D5 — the push registration is a pure reducer over the stored array.**
`apps/web/src/server/me/push-tokens.ts` exports `PushTokenRecord`
(`tokenHash`, `platform: "android" | "ios"`, `deviceId`, `lastSeenAt`),
`upsertPushToken(existing, incoming)` and `hashPushToken(token)`. The reducer never
mutates its input, replaces the element whose `deviceId` matches **in place** (so a
re-registering phone keeps its position and never jumps to the end), appends a new
device, and is idempotent for a replayed registration. `hashPushToken` is the one
place a raw FCM/APNs token becomes storage: a deterministic 64-character lowercase hex
digest, never the token. The spec pins shape and determinism, not the byte-for-byte
digest, so an HMAC-with-secret variant also passes.

**D6 — the wire shapes are fixed, the `id` derivation is not.** `GET` answers a bare
JSON array of `{ id, platform, deviceId, lastSeenAt }`; `POST` answers `200` with one
such element; `DELETE /{tokenId}` answers `204` with no body. `POST` is `200` because
the registration is an upsert keyed by `deviceId`, so a second call for the same phone
has no new resource to point at and one status keeps the client's retry idempotent.
`id` is an opaque, stable handle that is **not** the token: the specs assert only that
it is a non-empty string, differs between two devices, survives a re-read, works for
`DELETE`, and never equals or contains the raw token. A digest-derived handle and a
`deviceId`-derived handle both satisfy that, so the derivation stays the
implementation's to choose; adding a stored `_id` to the array element was rejected
because it would change schema §13.2, which this lane exists to avoid.

**D7 — the token never leaves the server, and the gate precedes every write.** A
registration body is `{ token, platform, deviceId }`; blank `token`, a `platform`
outside `android`/`ios` and a missing `deviceId` are `422 validation_failed` naming the
offending field in `details.fields[].path`, and validation runs **before** any write.
The raw token appears in no `userProfiles` document (a whole-collection scan), in no
response body, and in no log entry. With a flag off, every method of both surfaces
answers `404 not_found` and writes nothing — a stub whose provider does not exist must
be indistinguishable from a route that was never deployed, and it must not be a
`401`/`403` that would tell a prober the surface exists.

**Rejected alternatives.** `201` for the registration — the upsert has no stable
"created" edge. Returning the stored `tokenHash` as `id` — a digest of a credential is
still credential-adjacent, and §0.15 keeps hashed secrets server-side. A global
boolean probe stub — it cannot distinguish a route that probes from one that hardcodes
`true`, which is the defect I1 exists to catch. Reading the flags through
`getConfig()` — cached and frozen, so the two states could not both be measured. A
per-user registration cap — the contract fixes none, and a cap needs a decision about
whose registration is evicted.

## Evidence

Measured on this worktree, cut from `origin/main` `70bf7e1e`, three spec files and no
production change:

```text
probe   with near-fix stubs, unit          ->  19 failed | 5 passed (24)
probe   with near-fix stubs, integration   ->  30 failed | 4 passed (34)
RED     stubs removed, unit                ->  2 files failed, "no tests"
                                               Cannot find module './feature-flags'
                                               Cannot find module './push-tokens'
RED     stubs removed, integration         ->  1 file failed, "no tests"
                                               Cannot find package
                                               '@/app/api/v1/me/push-tokens/[tokenId]/route'
tsc     -p apps/web/tsconfig.json --noEmit with the stubs  -> exit 0
```

The near-fix stubs were **deleted** before handoff (`git status --short` shows the
three spec files and nothing else); they existed only to prove the pins fail at
assertion level rather than at import level. Five unit cases and four integration
cases pass **by construction** under a plausible stub, and they are named here rather
than counted as red: the flag's `"true"` arm (a stub that returns `true`), the
reducer's first-insert, append and no-mutation arms (a stub that spreads), the
hash-determinism arm (a stub that pads), and the three "writes nothing" arms plus the
never-probed baseline (a stub that writes nothing and a resolver reading `null`). Each
one is paired with a case the stub fails, so none of them is the only measurement of
its behaviour.

The most valuable of the red arms, quoted from the probe run:

```text
I1 probe true  ->  expected 500 to be 200        (the route did not answer)
I1 resolver    ->  expected null to be true       (nothing was written to read back)
I2 hash        ->  expected undefined to be true  (no registration was stored)
I3 gate off    ->  expected 500 to be 404         (the gate was not consulted)
I1 provider    ->  expected 500 to be 502         (the failure had no status)
```

`eslint` reports 0 errors and 0 warnings on the three specs both with and without the
stubs; `prettier --check` is clean. The ADR guards (`vitest run --project unit
apps/web/src/test/unit/adr`) are green on the tree that carries this record.

## Consequences

- The GREEN `t_c320a21b` has an executable contract: three module paths, one route
  path per method, the exact response keys, the 404 gate, the 502 failure, and the two
  stored shapes. It writes production code only; every behaviour above is already
  pinned.
- **Operator documentation is the GREEN's to add.** `FEATURE_WHATSAPP` and
  `FEATURE_PUSH` are read outside the validated `getConfig()` schema, so
  `docs/Configuration.md` gains a row per flag (and `.env.example` a commented line)
  as part of that card. No existing guard forces it — `env-example.test.ts` derives
  its required key list from the schema, not from arbitrary `process.env` reads — so
  the omission would be invisible without saying it here.
- **The `mobile` flip is now measured end to end**: the probe's write, read back from
  Mongo, is the input to the real `resolveChannel`, and the OTP type stays on `sms`.
  A future change that routes WhatsApp from a _preference_ row, or that lets the
  capability leak into an auth type, breaks a pin instead of reaching a user.
- **Not covered on purpose:** re-probe staleness (how old `whatsappCheckedAt` may get
  before the client re-probes), a per-user registration cap, a `deviceId`-conflict
  policy, the real Meta/Novu adapter, and the `410`-style revocations no contract row
  describes for these two surfaces. The contract fixes no behaviour for any of them,
  and this lane ships stubs.
- **Reversal condition:** when the real adapter lands it replaces the memory
  implementation behind `WhatsAppCapabilityProbe`, and when push moves out of the
  stub phase the `FEATURE_PUSH` gate is deleted — the specs' only coupling to the
  gate is the `404` arm, which is the behaviour being retired.

## Numbering

The pool draw `1004`, at this cut (`origin/main` `70bf7e1e`): the trunk's `docs/adr`
ends at `ADR-1003` and the four pool-mirror `Next free` cells read `1004`; no
worktree, ref or open pull request holds `ADR-1004` (the repository had **no open
pull request** at the sweep). `1004` is therefore held by no live head, so this record
draws it under [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18
and the four cells advance to **`1005`**. Hot spot: the ledger in this directory (this
record's row and the four cells) — merge as a union keeping the highest value in every
cell. The number is re-checked against every open PR head immediately before the merge
(§9.1 G7).

## GREEN implementation choices

The GREEN (`t_c320a21b`) resolves the two points D6 and D7 left to the
implementation; neither changes a decision above.

- **`id` is the `deviceId`** (D6's device-derived option). It is stable across
  reads, distinct per device, works for `DELETE`, and carries nothing secret, so
  no stored field beyond §13.2 is added and no digest is exposed to the client.
- **The flag gate runs before auth** (D7). Each gated route's `auth` stage asks
  `featureEnabled` first and throws `404 not_found` without resolving a
  principal, so a caller with no session sees the same answer as a caller with
  one. The specs' `401` arms carry the flag on, so they still measure the guard.
- The probe writes the two capability keys in one `$set` on the caller's
  `userProfiles` row. The three push-token handlers share one route-private
  `_lib` read/projection/write, so the list, the upsert and the delete read the
  stored array identically. The operator-facing variables are documented in
  `docs/Configuration.md` and `.env.example`.
