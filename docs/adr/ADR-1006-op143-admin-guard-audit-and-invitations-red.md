# ADR-1006 — OP-143 admin guard, audit writer and platform-admin invitations (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-02
- Card: `t_8542e3bc` (RED) → `t_47d44d28` (GREEN), lane `7-Admin`, epic `Admin Foundations`
- Branch: `OP-143-task-admin-guard-audit-invitations-v2`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_8542e3bc`
- Number: **pool draw `1006`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; `1005` is ADR-1005's). The four pool-mirror cells in
  `docs/adr/README.md` advance `1006` → `1007`.

## Context

Contract §9.1 is unconditional: every `/api/v1/admin/**` route is auth `admin`
(platform role **and** a 2FA-verified session), every destructive or financially
material admin mutation carries a `reason` and writes one `auditLogs` row
`actor{kind:"admin", id, ipHash, uaHash}, action, target, before, after, reason`,
impersonation is audited, bounded to 30 minutes and forbidden for billing
mutations, and `admin.invite.sent` is the only path to the platform role.

None of that existed: there is no route under `app/api/v1/admin`, no audit
writer for an `admin` actor, and Better Auth's admin plugin answered
`200` to a **platform admin** calling `POST /api/auth/admin/set-role` (measured
in a probe), which hands out a plugin role and bypasses the invitation flow.

This record pins the RED half only. It creates no production module; the five
spec-expected modules and the three routes are named here as the contract the
GREEN owes.

## Decision

**D1 — one reason gate.** `@/server/admin/reason` exports
`validateAdminReason(value: unknown): string` and
`ADMIN_REASON_MAX_LENGTH = 500`. A usable reason is a string, trimmed, 1–500
characters; **every** unusable value — absent, `null`, blank, whitespace-only,
too long, not a string — is the same `422 reason_required` (Appendix A.2), so a
client branches on one code. The trimmed value is what the audit row stores.
`reason_required` is not in `@openpic/contracts`' catalogue today; the GREEN
appends it (catalogue is append-only, Appendix A.2 already lists it).

**D2 — one redactor, key-driven.** `@/server/admin/audit-redactor` exports
`redactAuditSnapshot(snapshot: unknown): Record<string, unknown>` and
`REDACTED_AUDIT_VALUE = "[redacted]"`. A key that names a credential
(`token`, `secret`, `password`, `credential`, `apiKey`, `authorization`,
`cookie`, `otp`), a contact (`email`, `phone`, `contact`) or a biometric vector
(`vector`, `embedding`, `descriptor`) is replaced **whole** — a vector array
disappears as one marker, not as numbers — matched case-insensitively and
ignoring separators (`Access_Token`, `PHONE_NUMBER`, `Face-Vector`). The rule is
recursive over nested documents, arrays of documents and update operators
(`$set`/`$unset`); operational fields (`id`, `status`, `platformRole`,
`planKey`, `eventKey`, `version`, `reason`) survive, so redaction cannot be
satisfied by returning `{}`; the input is never mutated; an absent snapshot is
`{}`.

**D3 — one wrapper.** `@/server/admin/define-admin-mutation` exports
`defineAdminMutation(declaration): RouteHandler` with
`{route, section, action, reason: "required"|"optional", body?, response,
target({body}), mutate({session, body, reason})}`. The wrapper owns the
`admin` auth label, the reason gate (before any write), one `withTransaction`
that runs `mutate` and then writes the audit row from the redacted
`before`/`after` the mutation returned, and the two operator lines: `warn
admin.denied` on a refusal and `info admin.mutation` with `action`,
`targetKind`, `targetId` on success. An optional reason is passed through and
stored only when supplied. `mutate` receives the transaction `session` and
writes through it; its return value is `{body, before?, after?}`.

**D4 — impersonation is detected, not inferred.** `@/server/admin/impersonation`
exports `isImpersonationSession(session): boolean` — true only for a non-empty
string `impersonatedBy` (Better Auth 1.7.7's admin-plugin session field), false
for absent/`null`/`""`/no session. The billing block and the audit `actor.kind`
read that one predicate.

**D5 — the last admin is a service, not a route.** `@/server/admin/last-admin`
exports `assertLastAdminTransition(db, {targetUserId, change: "demote"|"ban"})`,
which refuses with `409 last_admin` when the target is the **only active** admin.
"Active" excludes a banned account and a suspended profile. `last_admin` is a new
Appendix A code the GREEN appends; a moved invariant is worth one code. The ban
route and the demote path belong to OP-144, which must call this guard (noted on
that card).

**D6 — the platform-admin invitation target is the invitation.** The audit row
for `POST /admin/invitations` names `target: {kind: "invitation", id}`, not the
invitee: an invite may precede the account (§13.6), so the invitation id is the
only target that always exists. §20.2's prose union gains `"invitation"`.

**D7 — acceptance is the role grant; 2FA stays separate.** A `platform_admin`
invitation is accepted through the existing
`POST /api/v1/me/invitations/{invitationId}/accept` and flips
`userProfiles.platformRole` to `admin`; the new admin is still refused every
admin route with `403 admin_2fa_required` until 2FA is enrolled. Accepted
invitations are tenantless (`tenantId: null`, `eventId: null`, `role: "admin"`)
and idempotent on replay (`alreadyResolved: true`).

**D8 — the e2e-only seams, and why.** `POST /api/v1/test-support/platform-role`
and `GET /api/v1/test-support/audit-logs` are needed because (a) nothing in
production may grant the first platform role — the invitation flow needs an admin
to start — and (b) `GET /admin/audit-logs` is OP-151's route, so this card cannot
read an audit row over HTTP without stealing it. Both are `test_only`
(`auth: "test_only"`, `rateClass: "none"`, `idempotency: "none"`, `section:
null`) and answer `404` unless `isTestSurfaceEnabled` (the `test-support/logs` and
`__test__/otp` precedent), which `admin-test-support-production.spec.ts` pins in
both directions. The production reader stays OP-151's.

## Red evidence

45 integration cases across seven files, 52 unit cases across three files, 2
Playwright files. Measurement (a) was taken at `01ba5ea4` (`git cat-file -t` →
commit), the branch's first base; measurement (b) was re-taken after the rebase
onto `2c6ab358` (the current base) and its numbers are unchanged:

**(a) probes with minimal stubs at the intended paths**, so the failures sit at
assertion level (`tsc --noEmit` exit 0 with the stubs):

- integration **36 failed | 9 passed (45)**;
- unit redactor **29 failed | 3 passed (32)**, reason **11 failed | 2 passed
  (13)**, impersonation detector **2 failed | 5 passed (7)** — 42 failed | 10
  passed (52);
- the load-bearing pins are genuinely red against today's behaviour:
  `expected 3599999 to be less than or equal to 1800000` (impersonation is
  time-boxed at 60 min today), `expected 200 to be 403` twice (a platform admin
  still gets `200` from `/api/auth/admin/set-role`), `expected 422 to be 403`
  (an impersonated session reaches checkout validation instead of being
  blocked), `expected null to deeply equal {code:"last_admin", status:409}` ×4,
  and the registry holds **0** admin registrations (`expected 0 to be greater
than 0`, `expected [] to deeply equal ["/api/v1/admin/invitations"]`).

**(b) the shipped state, stubs deleted** (`git status` shows only test files,
the ADR, `docs/adr/README.md` and `playwright.config.ts`): the three unit files
answer `Cannot find package '@/server/admin/…'` (`no tests`), and integration
answers **7 files failed (7), 5 failed | 5 passed (10)** — five of the seven
files stop at their own import (`Cannot find package
'@/app/api/v1/admin/invitations/route'`, `'@/server/admin/define-admin-mutation'`,
`'@/server/admin/last-admin'`), while the two that import nothing new run and red
on behaviour: `I5: audits the impersonation start` (no row today),
`expected 3599999 to be less than or equal to 1800000`,
`expected 422 to be 403`, and the registry's two non-vacuous arms. The 5 passes
that remain are the same controls as in (a). `tsc --noEmit` reports **12**
diagnostics, all in the new specs and all caused by the absent modules: 8 ×
`TS2307 Cannot find module '@/…'` and 4 × `TS7031` on the `target`/`mutate`
callback parameters the missing generic module would type. Every other file is
clean.

The by-construction passes are named, not hidden. In the probe run the 9
integration passes are: the throwing-mutation arm of I3 (a `500` stub writes
nothing), the three I5 controls that must pass (a real owner reaches checkout
with `422`, an impersonated session can still read, BA's own `403` for a client
calling impersonate), the two permissive arms of the last-admin guard, BA's own
`403` for a client calling `set-role`, the "same admin's plugin privilege still
works" control, and `admin-route-conformance`'s third case (an empty registry has
no drifting entry — vacuous only because the namespace is empty, which is why
the first case's `expected 0 to be greater than 0` is the arm that reds).

## Consequences

- The GREEN owns: `admin/reason`, `admin/audit-redactor`,
  `admin/define-admin-mutation`, `admin/impersonation`, `admin/last-admin`,
  `POST /admin/invitations`, the `platform_admin` branch of the invitation
  decision, the `set-role`/`create-user` refusal hook, the impersonation audit
  hook plus the 1800 s duration, the billing-mutation impersonation block, the
  two test-only routes and their registry entries, and three catalogue additions
  (`reason_required`, `last_admin`, audit actions `admin.invitation.sent` /
  `admin.impersonation.started`).
- **There is already one audit writer and the GREEN must not add a second.**
  `@/server/audit/audit-log` exports `writeAuditLog(session, entry, at?)` and
  `auditExpireAt`, and it already stamps `at`/`expireAt` at 400 days and joins
  the caller's transaction. What it lacks is this lane's vocabulary: its
  `AuditActor` union has no `kind: "admin"`, its `AuditLogAction` union has none
  of the three admin actions, and `target.kind` allows only `user` |
  `subscription` — while these pins need `invitation`, a member D6 adds to
  §20.2's union. The GREEN
  widens those three unions (and makes the row's `tenantId` optional, since a
  platform-level row has none: the specs read `tenantId ?? null` and accept an
  absent key) instead of writing a second insert. The I4 pin
  `expireAt - at === 400 * 86_400_000` is exactly `auditExpireAt`'s contract.
- **Open items, recorded not hidden:** the `admin.invite.sent` notification
  fan-out (invitee plus every other admin, §9.1 transparency) is _not_ pinned —
  it belongs to the notification matrix/OP-146; the rate-limit _enforcement_ of
  the `admin` class (300/min) is not exercised (the registry declaration is
  pinned instead); the production `404` of the two test-only routes is pinned
  only through `admin-test-support-production.spec.ts`, not repeated for the
  other existing seams.
- Cross-lane notes left on OP-144 (call `assertLastAdminTransition`, do not
  re-implement it) and OP-151 (the e2e audit reader is test-only; the §9.9 route
  stays theirs).
