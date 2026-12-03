# ADR-1007 — OP-144 admin tenant and user management (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-03
- Card: `t_33cb8330` (RED) → `t_454b7868` (GREEN), lane `7-Admin`, epic `Admin Tenants & Users`
- Branch: `OP-144-task-admin-tenant-user-management`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_33cb8330`
- Number: **pool draw `1007`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and `1006` is
  ADR-1006's). The four pool-mirror cells in `docs/adr/README.md` advance
  `1007` → `1008`.
- **Consumers:** `apps/web/src/test/unit/admin-search-query.test.ts`,
  `apps/web/src/test/unit/admin-tenant-status.test.ts`,
  `apps/web/src/test/integration/admin-tenant-management.test.ts`,
  `apps/web/src/test/integration/admin-user-management.test.ts`,
  `apps/web/src/test/integration/admin-user-guards.test.ts`,
  `apps/web/src/app/api/v1/admin/tenants/route.ts`,
  `apps/web/src/app/api/v1/admin/tenants/[tenantId]/route.ts`,
  `apps/web/src/app/api/v1/admin/users/route.ts`,
  `apps/web/src/app/api/v1/admin/users/[userId]/route.ts`,
  `apps/web/src/app/api/v1/admin/users/[userId]/ban/route.ts`,
  `apps/web/src/app/api/v1/admin/users/[userId]/unban/route.ts`,
  `apps/web/src/server/admin/search-query.ts`,
  `apps/web/src/server/admin/tenant-status.ts`,
  `apps/web/src/server/admin/path-param.ts`,
  `apps/web/src/server/admin/tenant-dto.ts`,
  `apps/web/src/server/admin/user-dto.ts`,
  `apps/web/src/server/admin/define-admin-mutation.ts`,
  `apps/web/src/server/admin/last-admin.ts`

## Context

Contract §9.2 is the support console: a platform admin searches tenants and
users across the platform, suspends an abusive workspace, reads a user's
unmasked contact (and that read is audited), bans and unbans an account, and
changes roles — while §9.1's three invariants hold: every `/api/v1/admin/**`
route is auth `admin`, every destructive mutation carries a `reason` and writes
one `auditLogs` row in the mutation's own transaction, and the platform can
never lose its last active admin.

OP-143 landed the machinery (§9.1): the reason gate, the audit writer, the
`defineAdminMutation` wrapper and `assertLastAdminTransition`. **No route under
`/admin/tenants` or `/admin/users` exists** — the namespace holds only
`POST /admin/invitations`. This record pins the RED half of the surface that
consumes that machinery, and only that: no production module is created here.

The one behaviour the parent lane could not pin is recorded as **I8** and comes
from the OP-143 review: a guard that reads the active-admin count and then lets
the caller write is a read-then-write pair, so two concurrent demotions of the
two remaining admins leave **zero** admins.

## Decision

**D1 — one escaped search term.** `@/server/admin/search-query` exports
`buildAdminSearchRegex(query: string): RegExp | null`: `null` for a blank
(trimmed-empty) query so the route adds no filter at all, otherwise a
case-insensitive, **global-free** and **unescaped-away** `RegExp` matching the
trimmed literal term anywhere in the candidate string (contains semantics —
support searches a fragment of a name or an address, not a prefix). The
escaping is what stops `q=.*` from being a wildcard over every row and
`q=(a+)+$` from being a ReDoS surface on an admin's own console. The two list
routes apply that one regex to disjoint field pairs: tenants `name` + `slug`
(D3), users `displayName` + the stored `email` (D5). A metacharacter is
literal, so `q=.s` finds the row whose stored text carries ".S" and `q=.*`
finds nothing.

**D2 — the tenant status transition validator.** `@/server/admin/tenant-status`
exports `TENANT_STATUSES`, `TenantStatus`, `isTenantStatus(unknown)` and
`assertTenantStatusTransition(from, to)`. `active ⇄ suspended` and
`active|suspended → closed` are legal; the status a row already holds is a legal
no-op; **`closed` is terminal** (`closed → active` and `closed → suspended` are
refused `422 validation_failed`). Schema §13.3 keeps `tenants.status` apart from
`subscriptions.status`; closing is the state whose billing and event history are
already settled, so re-opening is a new workspace, not a PATCH. The refusal is
`validation_failed` because the requested target status is unusable for the
current one — no new Appendix A code is minted.

**D3 — `GET /api/v1/admin/tenants`.** Cross-tenant list, `admin` label, cursor
page (`{data, page}`) of `{id, slug, name, status, activePlanKey,
subscriptionStatus, counters}`. `activePlanKey`/`subscriptionStatus` come from
the tenant's subscription and are `null` when it has none (schema §13.2: null is
normal). Filters `q` (D1) over `name` and `slug`, `status`, `planKey`; a malformed cursor
is the shared `400 invalid_cursor`.

**D4 — `GET`/`PATCH /api/v1/admin/tenants/{tenantId}`.** The detail is
`{tenant, subscription, grants, transactions, audit}` — §9.2's "subscription,
grants, recent transactions, recent audit rows", read in parallel. The PATCH
takes `{status?, name?, billingContactUserId?, reason}` and answers `200` with
`{tenant}`; it **requires `reason`** (§9.2) and writes exactly one
`admin.tenant.status_changed` row inside the mutation's transaction, with the
before/after status, when the status changes. Suspension writes
`tenants.status: "suspended"` and touches **no** `subscriptions` field — the
card's acceptance criterion — so the shipped tenancy write path then refuses the
owner's next write `423 tenant_suspended`. The audit target is
`{kind: "tenant", id}`: §9.2's tenant control is not a user, a subscription or
an invitation, so `AuditTargetKind` (and `AdminMutationTarget.kind`) gain
`"tenant"` — an additive union widening, no behaviour change.

**D5 — `GET /api/v1/admin/users`.** Search page of `{id, displayName, email,
phone, platformRole, status, banned}`. The **list masks** the contact
(`maskEmail`, §0.13) and matches `q` (D1) against the **stored** `displayName`
or `email` server-side, so an address search never matches only its mask; the
unmasked contact exists only behind the audited detail read (D6). Filters `q`,
`platformRole`, `status`.

**D6 — `GET /api/v1/admin/users/{userId}` is audited.** It returns `{user,
tenants, events, dataRequests, dispatches}` — §9.2's five blocks — with the
contact **unmasked** (support necessity) and writes one `auditLogs` row per
view, `action: "user.contact.viewed"`, `actor{kind:"admin"}`, `target{kind:
"user", id}`, and **no contact anywhere in the row**: an audit trail that copies
the disclosure is a second contact list. The row is written for every view, not
once per admin or once per user.

**D7 — ban and unban persist the ban and keep the session.** `POST
/admin/users/{userId}/ban` `{reason, expiresAt?}` and `.../unban` `{reason?}`
answer `200`, write `admin.user.banned` / `admin.user.unbanned` rows, and set
`user.banned / banReason / banExpires` so the shipped `evaluateAuth` answers
`423 account_banned` on the account's **next** request — on the session it
already holds. That rules out delegating to Better Auth's
`auth.api.banUser`: in the pinned `better-auth@1.7.7` it calls
`deleteUserSessions` (so the next request is `401`, indistinguishable from a
signed-out browser) and refuses a self-target with `400`
(`dist/plugins/admin/routes.mjs:533-540`). The route therefore writes the four
ban fields through the repository handle, exactly as `assertLastAdminTransition`
already reads that collection. `GET /me` is ban-exempt (§0.3), so the pinned
"next request" is `PATCH /me`.

**D8 — self-change `422`, last-admin `409`, and the demotion is immediate.**
`PATCH /admin/users/{userId}` `{displayName?, status?, platformRole?, reason}`
refuses a `platformRole` change **targeting the caller** with `422
validation_failed` (the request cannot be honoured, so it is a validation
refusal, not an authorization one) — before the last-admin guard, which is
unreachable for the actor's own account anyway; a role change on another account
writes `admin.user.role_changed` with before/after `platformRole`. The last-admin
rule is OP-143's `assertLastAdminTransition`: banning the only active admin (who
is necessarily the caller) is `409 last_admin` and bans nobody. A completed
demotion takes effect on the **next** request: the demoted account's session
still reads `GET /me` `200` but every admin route answers `403 forbidden` with
`details.requiredRole: "admin"`.

**D9 — I8 needs serialisation, not a transaction.** The guard is a read
followed by the caller's write, and MongoDB's snapshot isolation does not turn
that pair into a serial history: two transactions may each read "2 active
admins" and each write a different profile, committing both (write skew; a
re-read _inside_ the transaction still sees the other transaction's uncommitted
profile as an admin). A correct fix must therefore serialise the count check
with the write — a process-wide mutex around guard + write, or a compare-and-set
on one shared document — so the second transition reads the first one's commit.
The pin holds both requests at the guard's last read and then requires
`[200, 409]` and at least one active admin afterwards.

## Red evidence

Measured at the parent head `51e40903` (the OP-143 merge this branch starts
from) with throwaway stubs at the eight intended paths
(`tenants/route.ts`, `tenants/[tenantId]/route.ts`, `users/route.ts`,
`users/[userId]/route.ts`, `users/[userId]/ban/route.ts`,
`users/[userId]/unban/route.ts`, `server/admin/search-query.ts`,
`server/admin/tenant-status.ts`), deleted before handoff:

- `npx tsc -p apps/web/tsconfig.json --noEmit` → **exit 0, 0 diagnostics**, so
  the specs are type-correct against the intended contract.
- Near-fix pure stubs (ungescaped `new RegExp(trimmed, "i")`; a validator with
  no terminal rule): unit `12 failed | 24 passed (36)` — the ten escaping arms
  (`expected '.*' to match …`) and both `closed → …` refusals
  (`Error: expected closed → active to be refused`) failed; blank, contains,
  trim and vocabulary arms passed by construction.
- Route stubs answering `501`: `admin-tenant-management` `17 failed` (`expected
501 to be 401|403|200|400`), `admin-user-management` + `admin-user-guards`
  `28 failed` (`expected 501 to be …`; I8 read `expected [ 501, 501 ] to deeply
equal [ 200, 409 ]`). The harness boots, signs in and seeds every fixture —
  the failures are the assertions.
- **I8 satisfiability probe** (throwaway integration spec, deleted): with the
  same barrier as the kept pin — the hold intercepted the app's driver
  (`arrivals = 2`); the naive guard-then-write shape committed **both**
  demotions and left `activeAdmins = 0`; a serialised shape answered exactly one
  success plus one `last_admin` and left `activeAdmins = 1`. `3 passed (3)`.
- Final head, stubs deleted: unit `Test Files 2 failed (2)` / `no tests` —
  `Cannot find package '@/server/admin/search-query'` and
  `'@/server/admin/tenant-status'`; integration `Test Files 3 failed (3)` —
  `Cannot find package '@/app/api/v1/admin/tenants/route'` and
  `'@/app/api/v1/admin/users/route'`. That is the honest RED for a module that
  does not exist.
- `eslint` on the five files: 0 problems. `prettier --check`: clean.

### Round 2 — review rework of the escape arms

Round 1 asked `q=.s` to return `[]`, which contradicts D1: the escaped
`/\.s/i` matches a seeded `"Dot.Star …"` row, and on the user side the arm also
contradicted `q=asha` in the same file (the seeded emails carry no "asha", so
that arm needs `displayName` search). The arms now assert the **literal match**
(`q=.s` returns the `Dot.Star` row; `q=.*` stays `[]`), D1/D3/D5 name the
searched fields (`tenants.name` + `tenants.slug`; `displayName` + stored
`email`), the tenant name arm's slug no longer contains its term, the U1 identity
assertion is gone (a memoised builder is legal), I4 asserts the signed session
value and the label sweep no longer borrows the `I7:` prefix. Re-measured:

- **Satisfiability probe** (throwaway `node` script over the pinned field pairs):
  `q=.*` → `[]`; `q=.s` → `["Dot.Star Studio"]` / `["Dot.Star Admin"]`;
  `q=sTaR` → the seeded name; slug-only `q=sTaR` → `[]` on the arm's seeds;
  `q=asha` → `["Asha Rao"]`; unescaped `.*` → all four tenants. The shipped user
  member arm holds a **single** row, where escaped and unescaped `.s` agree; on
  the user side it is the neighbouring `q=.*` → `[]` assertion that carries the
  escaping half. A prefix-only user search → `[]` for `q=.s`.
- Near-fix unit stubs (unescaped builder, no terminal rule): `12 failed | 24
passed (36)` — the escaping arms, the reworked independent-build arm and both
  `closed → …` refusals.
- 501 route stubs: `45 failed (45)` integration — every arm, the three reworked
  ones included, at `expected 501 to be 200|401|…`.
- Stubs deleted: `tsc` reports exactly the 14 intended `TS2307`; focused suites
  fail only with `Cannot find package` (2 unit, 3 integration files); full unit
  `2 failed | 227 passed (229)`.

On PR #1066 the gate agrees: `lint`, `audit`, `audit-dev`, `secret-scan`,
`env-changes`, both `validate-*`, the CI-evidence guard and CodeQL pass, while
`ci` / `unit_test` / `test_coverage` fail on exactly these five files and only
with `Cannot find package` (`unit_test`: `2 failed | 227 passed` files;
`test_coverage`: `5 failed | 405 passed`; 14 `Cannot find package` lines naming
the two modules and the two route trees, nothing else).

81 cases in total: 36 unit (U1, U2) and 45 integration (I1–I8 + the label
sweep). No test file edits any production file.

## Consequences

- The GREEN owes eight route modules plus the two pure modules, and three
  additive production edits the pins require: `AuditTargetKind` /
  `AdminMutationTarget.kind` gain `"tenant"`; `defineAdminMutation`'s
  `AdminMutationInput` must expose the request (or the path parameter) so a
  route under `/{id}/…` can name its target — the wrapper's `mutate` receives
  only `{session, body, reason, actor}` today; and every mutation body schema
  must declare `reason` **optional** so §9.1's gate (not Zod) answers
  `422 reason_required`.
- `defineAdminMutation` remains the shape for the three mutations; the GET
  routes need the same `admin` label. The pins do not name a helper, but the
  `admin.denied` warn line and the 2FA rule must not be re-implemented per route.
- Route registration is owed in `@/server/http/route-registry` (auth `admin`,
  rate class `admin`, `section: "§9.2"`); `admin-route-conformance.test.ts`
  enforces it without a new case.
- Rejected alternative: delegating ban/unban to `auth.api.banUser`. It deletes
  the target's sessions (`401` instead of `423`), refuses self-ban (`400`
  instead of `409 last_admin`), and needs a Better Auth plugin role the platform
  role does not carry — all three measured in the pinned library source.
- Rejected alternative: a "re-read the count after the write, inside the
  transaction" guard. Under snapshot isolation both transactions read the other
  as still an admin and both commit; only serialisation (a mutex or a CAS on one
  shared document) satisfies I8.
- Rejected alternative: pinning the I8 race with a bare `Promise.all` and no
  barrier. It is green whenever the two handlers happen not to overlap, which is
  a false pass for the exact defect the arm exists to catch.
- Open, deliberately not pinned: the response shape of a ban/unban (status and
  stored effect are pinned, the body is the GREEN's), the `status` field of
  `PATCH /admin/users/{id}` (`suspended` vs a ban), and whether the list's
  `phone` is masked with the same rule as `email` (only the absence of the
  unmasked digits is pinned).
- The shared ledger `docs/adr/README.md` is the hotspot: this row, the
  `1007 → 1008` cell bump and the lane note merge as a union with whatever
  sibling lane lands first.

## Sign-off (GREEN, card `t_454b7868`)

The pins are satisfied by eight route modules plus the two pure modules; the
five spec files are byte-identical to the RED head (`fba20fad`), apart from the
one reviewed `String()` interpolation fix in `admin-tenant-status.test.ts`
(card `t_f3385d56`, `6fd60845`), which changes no assertion.

- **The label is one stage.** `adminAuthStage` is exported from
  `define-admin-mutation` and reused by every read route, so the `admin` label,
  the 2FA gate and the `admin.denied` warn line are never re-implemented per
  route.
- **Two additive wrapper facts the `/{id}` routes need.** `AdminMutationInput`
  carries the inbound `request` (the pipeline maps the template but does not
  surface the match), and `AdminMutationOutcome.action` lets one PATCH write the
  finer verb — `admin.tenant.status_changed` vs `admin.tenant.updated`,
  `admin.user.role_changed` vs `admin.user.updated`.
- **Serialisation spans the commit, so it cannot live inside `mutate`.**
  `serialise: true` wraps the whole `withTransaction` (guard read, write and
  commit) in `withAdminRosterLock` — one process-wide promise queue in
  `last-admin.ts`. A lock acquired inside `mutate` would release before the
  commit and still permit the write skew D9 describes.
- **Ban and unban write through `platformRepo`.** As D7 measured, Better Auth's
  `banUser` cannot satisfy the pin: it deletes the target's sessions and refuses
  a self-target.
- **The audited detail read writes its own row.** `GET /admin/users/{id}` inserts
  one `user.contact.viewed` row per view inside a `withTransaction`, with empty
  `before`/`after` snapshots, so the contact is disclosed but never stored.
- **Union widenings, no behaviour change.** `AuditTargetKind` and
  `AdminMutationTarget.kind` gain `tenant`; `AuditLogAction` gains
  `user.contact.viewed`.
- **Data access.** The admin reads go through `platformRepo` (the sanctioned
  unscoped door) from modules under `server/admin/`; the tenant-scoped
  repository is untouched, and projections live in `server/admin/*-dto.ts` so no
  route builds a filter of its own for the two list projections.
- **Registration and OpenAPI.** Eight route entries (`auth: admin`, rate class
  `admin`, section `§9.2`) and the regenerated `docs/openapi.json`.

Measured at the GREEN head: focused unit `36 passed (36)`; focused integration
`17 + 14 + 14` (`admin-tenant-management`, `admin-user-management`,
`admin-user-guards`), I8 included; full unit `229 passed (229)` files,
`4139 passed | 3 skipped`.
