# ADR-1011 — OP-147 deliverability forensics, suppressions and resend (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-03
- Card: `t_cb18077f` (RED) → `t_1006f479` (GREEN), lane `7-Admin`, epic `Admin Notifications`
- Branch: `wt/t_cb18077f`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_cb18077f`
- Number: **pool draw `1011`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted, `1010` is
  ADR-1010's). The four pool-mirror cells in `docs/adr/README.md` advance
  `1011` → `1012`.
- **Consumers:** `apps/web/src/test/unit/admin-dispatch-summary-rates.test.ts`,
  `apps/web/src/test/unit/admin-dispatch-filter.test.ts`,
  `apps/web/src/test/unit/admin-contact-hash-prefix.test.ts`,
  `apps/web/src/test/integration/admin-notification-dispatches.test.ts`,
  `apps/web/src/test/integration/admin-dispatch-index-usage.test.ts`,
  `apps/web/src/test/integration/admin-notification-resend.test.ts`,
  `apps/web/src/test/integration/admin-notification-suppressions.test.ts`,
  `apps/web/src/test/factories/dispatch-row.ts`,
  `apps/web/src/server/db/indexes.test.ts` (the tenant-scope exception list, §D3a),
  `apps/web/src/server/admin/dispatch-forensics.ts`,
  `apps/web/src/app/api/v1/admin/notification-dispatches/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-dispatches/summary/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-suppressions/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-suppressions/[id]/route.ts`,
  `apps/web/src/app/api/v1/admin/notifications:resend/route.ts`

## Context

Contract §9.5 is the answer to the support question the whole dispatch ledger exists
for: _"why didn't my co-organizer get the invite?"_ — _"from MongoDB alone, without
opening a provider dashboard"_. Four sentences carry the risk:

- **`GET /admin/notification-dispatches`** — the ledger is _"the entire justification
  for persisting skips"_; `contactHashPrefix` is _"the first 6 chars of
  `contactHash` — enough to correlate, not enough to make the log a harvestable
  contact list"_; and `retainBody: false` types _"have no body stored here, ever"_.
- **`GET /admin/notification-dispatches/summary`** — _"sent/delivered/bounce/skip
  rates"_, per group and window.
- **`DELETE /admin/notification-suppressions/{id}`** — _"Deleting requires `reason`
  and is audited. Deleting a `hard_bounce` suppression is permitted but flagged in
  the response as `{ "warning": … }`."_
- **`POST /admin/notifications:resend`** — _"re-renders and re-dispatches. Creates a
  **new** dispatch row (the ledger is append-only) linked via `originalDispatchId`.
  Rate-limited 20 / hour / admin."_

OP-146 landed the admin notification catalogue, OP-143 the admin machinery (§9.1
`admin` label, reason gate, audit writer, `defineAdminMutation`), OP-137 the
first-party suppressions and the canonical `contactHash`. **No module under
`/admin/notification-dispatches`, `/admin/notification-suppressions` or
`/admin/notifications:resend` exists**, and the two indexes §9.5 names
(`{userId, queuedAt}` and `{typeKey, channel, queuedAt}`) are **not** in
`INDEX_SPECS` — the ledger currently carries only the tenant dedupe unique index,
its TTL and the deferred-release sweep. This record pins the RED half; it creates
no production module and changes no production file.

## Decision

**D1 — one pure module carries the arithmetic and the filter:
`server/admin/dispatch-forensics.ts`.** Three exports, each with its own consumer:

- `dispatchSummaryRates(counts)` → `{sent, delivered, bounce, skip}`. **The
  denominator is every row in the bucket** (queued and failed included) and every
  rate is rounded **half-up to four decimals**. A rate over sends only would always
  read `1.0` and answer nothing; a fixed precision is what makes two days
  comparable at all.
- `buildDispatchFilter(params)` → a Mongo filter keyed only on
  `DISPATCH_INDEXED_FIELDS` — exactly `userId`, `typeKey`, `channel`, `status`,
  `skipReason`, `eventId`, `queuedAt`. `userId`/`eventId` are parsed into
  `ObjectId`; `from`/`to` become an inclusive `queuedAt` range; `status` and
  `skipReason` are the closed §9.5 sets; a blank value and an unknown parameter are
  **ignored**, never carried into the filter.
- `contactHashPrefix(hash)` → six characters, taken **after** a leading `sha256:`
  scheme. A dispatch row stores the bare digest while a suppression row stores
  `"sha256:" + digest` (§19.6), so a prefix read off the raw column would be
  `"sha25"` on every suppression row — six characters naming the algorithm and
  nothing else.

**D2 — a malformed filter input is a `422`, not an empty answer.** A one-character
`userId` that quietly answers `[]` reads to a support operator as "no dispatch was
ever attempted". Every unusable value is `422 validation_failed` with
`details.fields: [<name>]`, the §0.6 envelope with the six-key failure contract.

**D3 — the two indexes are part of the contract, proved by the planner.** The suite
declares nothing itself: it calls the shipped `ensureIndexes` and then asks the
database with `explain("executionStats")` on the exact filter the route builds.
`dispatches_user_queued_at` (`{userId:1, queuedAt:-1}`) and
`dispatches_type_channel_queued_at` (`{typeKey:1, channel:1, queuedAt:-1}`) must
appear as an `IXSCAN`, with no `COLLSCAN` in the **winning** plan, and
`totalDocsExamined` must equal the number of matching rows (1 and 40 in a seeded
corpus of 2 001). Rejected plans are deliberately not walked: Mongo routinely lists
a `COLLSCAN` there that it never ran.

**D3a — the two indexes are documented tenant-scope exceptions, and the exception
list is owned by the TEST.** `dispatches` is a `TENANT_SCOPED_COLLECTIONS` member,
and `indexes.test.ts` U1 requires every compound index on such a collection to lead
with `tenantId` unless the name is in `DOCUMENTED_TENANT_SCOPE_EXCEPTIONS`. Neither
§19.5 shape can lead with `tenantId`: the admin read is **cross-tenant by
contract** (the support question names a user, and `userId` is a global identity),
and §19.5 mandates both key orders. A tenant-led alternative therefore cannot serve
the query the route must answer, and the second explain pin (`totalDocsExamined:
40` over 2 001 rows) would fail on one. So the RED side of this lane adds both
names to that list, with the rationale beside them; the GREEN declares the two
specs in `INDEX_SPECS`. This follows ADR-0781 ("adding a second exception is a
test-author change"): the lint's literal belongs to the test, so only the test can
grant an exemption. The underlying tension — §21's P3 "every tenant-scoped
compound index leads with `tenantId`" versus §19.5's two cross-tenant admin
indexes — is resolved in favour of §19.5 for these two names and recorded here.

**D4 — the list projects six characters and never the copy.** `contactHashPrefix`
and no `contactHash`; no `subject`/`body` on any row; `page` from the shared
`?limit=`/`?cursor=` codec (§0.8); newest-first on `queuedAt`. **Two** cases pin the
copy's absence, because they fail for different reasons: one seeds an OTP row
(`retainBody: false`) _with_ a stored body and a code, and one seeds a non-OTP row
that genuinely stores its copy plus a code-shaped string. The first pins rule 6; the
second pins the projection itself, which a route that only special-cased OTP rows
would fail.

**D5 — the summary response is `{from, to, groupBy, total, counts, rates,
buckets}`.** `from`/`to` echo the query; `buckets` are sorted by `key` ascending and
carry the same `counts`/`rates` shape as the whole window; `groupBy` defaults to
`typeKey`. With `groupBy=skipReason` only `status: "skipped"` rows form buckets,
while the other rows still count in `total`/`counts` — the rates are shares of every
attempt, so dropping them would silently change what the same field means.

**D6 — a resend is a new row holding the current copy.** The new document copies the
original's scope (`userId`, `tenantId`, `eventId`, `typeKey`, `channelGroup`,
`channel`) and its `contactHash`, carries the **current** template's rendered copy
and `templateVersion` (the suite seeds version 7 over a version-1 row),
`status: "sent"`, the memory outbox's `providerRef`, and — crucially —
`dedupeKey: null`. The ledger's unique index is `{tenantId, dedupeKey}`, so copying
the original's key would turn every resend into an `E11000`. The original is
asserted `toEqual` its own pre-image after the call, and carries no
`originalDispatchId`.

**D7 — OTP is not resendable, the cap is per admin, and the removal is a removal.**
An `auth.otp.*` dispatch answers `422 validation_failed` (Appendix A.8 carries no
resend-specific code, and this lane must not widen the contract surface) and writes
nothing. The 21st resend in an hour answers `429 rate_limited` with `Retry-After`
and writes nothing; a second admin is unaffected. `DELETE` removes the suppression
row (a row merely flagged would not stop the next send), answers the contract's exact
warning sentence for `hard_bounce`, and writes exactly one `auditLogs` row through
`defineAdminMutation` with `actor.kind: "admin"` and the operator's `reason`.

**D7a — the burst runs at an anchored instant.** Both 20/hour cases freeze `Date`
(`vi.useFakeTimers({ toFake: ["Date"] })` plus `vi.setSystemTime`) for the whole
burst and restore the real clock in `afterEach`. The limiter is a fixed window keyed
on `Date.now()`, so a real clock can roll the window between the 20th and the 21st
call: a correct limiter would then answer `200` and this pin would red for a reason
that has nothing to do with the contract. Freezing makes the 21st denial a fact of
the window, not a race.

**D8 — both mutations name their audit target with a new kind, and neither snapshot
carries the copy or the digest.** `AdminMutationTarget.kind` is a closed union with
no dispatch or suppression member, so this RED pins two additions the GREEN must
make: `notification_dispatch` (the resend's **new** row — the durable fact the call
created, matching the invitation precedent) and `notification_suppression` (the
removed row). The rows are pinned in full:

- resend → `admin.notification.resend`, target `{notification_dispatch, <new id>}`,
  `actor {kind: "admin", id}`, the operator's `reason`, `before: {}` (an append-only
  call changes no existing document) and an `after` naming only ledger facts
  (`typeKey`, `channel`, `status`, `originalDispatchId`).
- delete → `admin.notification_suppression.deleted`, target
  `{notification_suppression, id}`, the operator's `reason`, a `before` carrying the
  removed row's own facts (`channel`, `reason`, `scope`) and `after: {}`.

Neither snapshot may carry the rendered `subject`/`body` (an OTP body in
`auditLogs` would outlive the dispatch's own 180-day TTL and reach a reader §0.15
protects), and the digest never appears: the shared redactor replaces a
`contactHash` value. Both cases assert the raw 64-hex digest and the rendered copy
are absent from the serialized row.

**D9 — every surface also pins the missing second factor, and the summary pins its
own refusals and its empty window.** The two 2FA arms the §9.1 `admin` label owes
(`403 admin_2fa_required`, an admin account with `twoFactor: false`) are pinned per
surface — list, summary, suppression list, suppression delete and resend — because
OP-144/145/146 each pin theirs and §9.1 allows no exception. The summary route also
refuses its own inputs (`groupBy` outside `typeKey|channel|skipReason`, a malformed
`from`) with `422 validation_failed` naming the field, and answers a window with no
rows with `total: 0`, all-zero `counts`/`rates` and `buckets: []` — an admin who
sees an empty object cannot tell "no dispatches" from "the query broke".

## Measured RED

Measured at head `a81061ef` (`origin/main`, release 1.99.0) after review round 1. Stubs
at the six module paths (one pure module, five route modules) give
`npx tsc -p apps/web/tsconfig.json --noEmit` **exit 0**, and assertion-level
failures only:

- unit `17 failed, 3 passed (20)`. The three passes are the by-construction
  boundary arms of a degenerate stub — a zero-count window answers zeros, a blank
  query answers an empty filter, a `null` hash answers `null` — and every
  arithmetic and parsing arm reds at `expected +0 to be 0.1`,
  `expected {} to deeply equal { userId: ObjectId(...), typeKey: 'collab.invite.sent' }`
  or `expected null to be 'a3f9e1'`.
- `indexes.test.ts` `2 failed, 17 passed (19)` — the two §9.5 names are documented
  tenant-scope exceptions the registry does not declare yet: `documented exception
'dispatches_user_queued_at' is not declared in INDEX_SPECS` and `expected [
'event_images_event_asset_unique' ] to deeply equal [ …(3) ]`. Declaring the two
  specs in `INDEX_SPECS` is exactly what closes them.
- integration `49 failed (49)` across the four files (22 + 12 + 13 + 2),
  every one at a status or plan assertion:
  `expected 501 to be 200/401/403/404/422`, `resend 1 of the allowed 20: expected
501 to be 200`, `expected [] to include 'dispatches_user_queued_at'`.

The honest RED (stubs deleted) is `Cannot find package '@/…'` on the seven suites
plus `TS2307` on the nine route/module imports. The stubs were deleted and
`git status --short` holds the eight specs, the factory and this record.

## Assumptions and open questions (for the GREEN and the reviewer)

1. **The resend happy path is pinned against a variable-free template.** The shipped
   copy interpolates `{{actionUrl}}`, which a dispatch row does not store, so
   re-rendering link-bearing copy needs a payload source this lane does not have.
   Where that value would come from — the event, a re-minted token, or a refusal
   instead of a re-render — is an **open product question**, not a test detail.
2. **A new 422 code was deliberately not invented.** The OTP refusal reuses
   `validation_failed`; Appendix A.8 would spell a dedicated code only after a
   contract edit, which this lane does not make.
3. **`DELETE` is a hard removal.** The schema's `expiresAt` would also stop a send,
   but the warning sentence tells the operator that mail may now be delivered, which
   is only true of a row that is gone.
4. **MSW carries nothing here.** No external HTTP is involved (the transport is the
   memory adapter), so the "MSW" half of the card's test list has no handler to
   write; the integration project is Mongo-backed as usual.
5. **The `notifications:resend` folder name was verified against Next 15.5.29.**
   `getNamedRouteRegex("/api/v1/admin/notifications:resend")` escapes the colon and
   matches only the literal path, so the folder is a static segment and not a
   dynamic parameter.
6. **Summary cases exist beyond the card's six bullets** (`groupBy=channel`,
   `groupBy=skipReason`, the zeroed window, the `groupBy` refusal and the malformed
   `from` refusal), because a shipped route with no pin would otherwise be unowned.
   They pin the same response and refusal shapes, not a new contract.
7. **The audit snapshot shapes are a pinned design choice, not a contract
   sentence.** §9.1 requires one audit row carrying a `reason`; it does not dictate
   `before`/`after`. This lane pins an empty `before` and a ledger-facts `after` for
   a resend, and the removed row's facts with an empty `after` for a delete. A
   full-row snapshot would be defensible too, but it would copy the rendered body
   into `auditLogs`, where it outlives the dispatch's own TTL — so the narrower
   shape is the one pinned (§0.15, §D8).
8. **The factory defaults now mirror `dispatchBase`.** `status: "queued"`,
   `attempts: 0`, a fresh `tenantId`, `expireAt = queuedAt + 180 days`, and
   `originalDispatchId`/`digestBucketId` absent unless a case overrides them — the
   fields the fan-out writes only on a redelivery or a digest-flush failure. No case
   asserts a default; every case that cares states its override.

## Out of scope

- The admin UI (later cards of this epic) — this lane is the HTTP surface only.
- Suppression creation (provider receipts and the unsubscribe route own it; OP-137).
- Redelivery of a `failed` dispatch (OP-96's retry sweep owns it).
