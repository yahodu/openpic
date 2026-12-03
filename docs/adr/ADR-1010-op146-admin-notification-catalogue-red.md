# ADR-1010 — OP-146 admin notification catalogue, templates, preview and test-send (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-03
- Card: `t_0e648ab7` (RED) → `t_c68755dd` (GREEN), lane `7-Admin`, epic `Admin Notifications`
- Branch: `OP-146-task-admin-notification-catalogue-red`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_0e648ab7`
- Number: **pool draw `1010`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted, `1009` is
  ADR-1009's and `1008` is ADR-1008's). The four pool-mirror cells in
  `docs/adr/README.md` advance `1010` → `1011`.
- **Consumers:** `apps/web/src/test/unit/admin-notification-type-patch.test.ts`,
  `apps/web/src/test/unit/admin-template-variables.test.ts`,
  `apps/web/src/test/integration/admin-notification-types.test.ts`,
  `apps/web/src/test/integration/admin-notification-templates.test.ts`,
  `apps/web/src/test/integration/admin-transport-health.test.ts`,
  `apps/web/src/server/admin/notification-type-patch.ts`,
  `apps/web/src/server/admin/template-variables.ts`,
  `apps/web/src/server/http/catalog.ts`,
  `apps/web/src/app/api/v1/admin/notification-types/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-types/[typeKey]/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-types/[typeKey]/impact/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-templates/[templateId]/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-templates/[templateId]/preview/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-templates/[templateId]/test-send/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-templates/route.ts`,
  `apps/web/src/app/api/v1/admin/transport/health/route.ts`

## Context

Contract §9.4 is the admin surface over **the single source of truth for
routing** (notification design §8): list the 81 `notificationTypes` rows, edit a
row's routing under `If-Match`, read its impact, edit template copy, preview it,
test-send it, and read transport health. Four sentences carry the risk:

- **`PATCH /admin/notification-types/{typeKey}`** — "Editable:
  `channelGroups[].enabled`, `channelGroups[].optOutAllowed`, `severity`,
  `respectQuietHours`, `throttle`, `dedupe`, `enabled`. **Not editable:**
  `typeKey`, `category`, `audiences` (audience is a validation guard — changing
  it would let an attendee-only type route to a platform admin). Bumps `version`,
  sets `updatedByUserId`, requires `reason`."
- **`POST`/`PATCH` templates** — "`If-Match` required. Bumps `version`.
  `variables[]` is validated against the template body at save time → `422
template_variable_mismatch` (this is what prevents an email that says
  \"Hi {{firstName}}\")."
- **`POST …/test-send`** — "`{ toUserId }`. Sends to an **admin's own** verified
  contact only → `422 test_send_self_only` otherwise. Writes a dispatch with
  `typeKey` suffixed `.test`."
- **`GET /admin/transport/health`** — "Adapter reachability + the CI drift
  assertion result (notification §8.3): exactly three pass-through workflows, one
  step each, channel matching the name."

Routing is stored **as data**, so an admin edit is a production change with no
deploy: an over-broad `audiences` row routes an attendee's alert to a platform
admin, an opt-outable `in_app` group offers to switch off the badge every other
guarantee assumes, and an opt-outable transactional type silently silences a
security notice. Copy is a promise the renderer keeps only if `variables[]` and
the placeholders agree — `renderTemplate` throws on an undeclared placeholder, so
a mismatch is a failed send, not a cosmetic defect.

OP-143 landed the admin machinery (§9.1 `admin` label, reason gate, audit
writer, `defineAdminMutation`), OP-144 the tenant/user console, OP-145 the
pricing console, and OP-92/OP-84/OP-93/OP-94 the transport, the catalogue seed,
the resolver and the fan-out. **No module under `/admin/notification-types`,
`/admin/notification-templates` or `/admin/transport` exists.** This record pins
the RED half; it creates no production module and changes no production file.

## Decision

**D1 — one routing-patch validator, which refuses rather than ignores.**
`@/server/admin/notification-type-patch` exports `notificationTypePatchUpdate(body)`
answering `{ok: true, patch}` with only the seven writable fields (a supplied
`channelGroups` is the complete replacement array), `{ok: false,
code: "forbidden_field", fields}` whenever `typeKey`, `category` or `audiences`
is present **at all** — even repeating the stored value, because the rule is
about the field and not a diff against storage — and `{ok: false, code:
"validation_failed", fields}` for any other key, a wrongly-typed field (nested
values are checked with the shipped `channelGroupSchema`, `throttleSchema`,
`dedupeSchema` and `notificationSeveritySchema`) or a body with no writable field
at all. `reason` is the admin mutation's own field and is accepted but never
echoed. `fields` is sorted ascending, and `forbidden_field` outranks
`validation_failed` so the operator reads the reason that blocks the request.
The rejected alternative is the silent copy: it answers `200` to a request that
asked to widen a type's audience and changed nothing, which is worse than a
refusal because the operator believes it worked.

**D2 — one invariant checker over the merged document.**
The same module exports `notificationTypeInvariantViolations(candidate)` over the
**merged** routing row, returning field paths in `channelGroups` order, at most
one entry per path: a group with `optOutAllowed: true` where the group is
`in_app` **or** the type is `transactional` → `channelGroups[<i>].optOutAllowed`,
and `auth.otp.mobile.requested`'s `mobile` group with `candidates` other than
exactly `["sms"]` → `channelGroups[<i>].candidates`. Everything else is lawful —
a non-transactional type may be opted out of by email, and every non-OTP mobile
type may prefer WhatsApp. The route maps a non-empty result to `422
validation_failed` with `details.fields`, the codebase's idiom for a body
refusal (`pricePatchUpdate`, `tenant-status`, `consents`).

**D3 — the template variable diff is data, not a boolean.**
`@/server/admin/template-variables` exports
`templateVariableDiff({subjectTemplate, bodyTemplate, variables})` →
`{missing, unused}`: Handlebars placeholders in both strings, tolerating inner
spaces (`{{ firstName }}`) and dotted paths (`{{user.name}}`), deduplicated and
sorted ascending. Appendix A.8 fixes the refusal's `details` as
`{missing: [], unused: []}`, so the route cannot answer from the shipped
`notificationTemplateSchema` refinement, which collapses both directions into one
message. Both directions are pinned because they fail differently: _missing_ is
the dead template the contract names, _unused_ is a declaration/copy drift that
makes the preview a lie.

**D4 — the routing PATCH is versioned, attributed and audited.**
`If-Match` carries the type's `version` as a strong ETag (`"1"`): missing →
`428 precondition_required` (`details.header: "If-Match"`), stale →
`412 etag_mismatch` (`details.currentETag`), and neither writes anything. A
successful PATCH bumps `version` by one, sets `updatedByUserId`, writes exactly
one `audit_logs` row inside the mutation's transaction (§9.1), and leaves
`typeKey`/`category`/`audiences`/`channelGroups` byte-identical. The response is
the stored document, so its `version` is the field a client can act on next.

**D5 — the impact read is measured from the dispatch ledger.**
`GET /admin/notification-types/{typeKey}/impact` answers `{typeKey,
windowDays: 30, channels: [{channel, dispatchCount, perDay}], overrideUserCount}`.
`dispatchCount` counts the type's `notificationDispatches` rows whose `queuedAt`
falls in `${now − 30d, now}`; `perDay` is `dispatchCount / 30` rounded half-up to
two decimals; `channels` is ordered by `channel` ascending and carries only
channels with at least one row; `overrideUserCount` counts
`notificationPreferences` rows carrying a `byType.<typeKey>` entry. An unknown
`typeKey` is `404 not_found` — never a silent zero, which would read as "this type
traffic is zero" when the truth is "this type does not exist".

**D6 — preview renders through the shipped renderer and sends nothing.**
`POST …/{id}/preview` with `{sampleData, locale}` answers `{subject, html, text}`
produced by `renderTemplate`, so the preview is HTML-escaped and falls back to
`en-IN` exactly as a send would; no `notificationDispatches` row exists
afterwards. Reusing the renderer is the point: a preview that re-implemented
substitution would drift from what the send does, which is the defect previews
exist to catch.

**D7 — a test send reaches the acting admin and nobody else.**
`POST …/{id}/test-send` with `{toUserId}` refuses any id but the acting admin's
with `422 test_send_self_only`, and for the acting admin writes one dispatch row
whose `typeKey` is `` `${template.typeKey}.test` ``, `status: "sent"`, `userId`
the admin, `contactHash` the digest of the admin's own destination and
`providerRef.messageId` the memory outbox's id (`memory-<n>`, the harness's
`MESSAGE_TRANSPORT=memory`). The response names the dispatch and never the
destination address: the ledger keeps a hash, and a test send that echoed the
address would leak it into every proxy log on the way back.

**D8 — transport health reports drift, it does not fail on it.**
`GET /admin/transport/health` answers `200 {adapter, reachable, drift: {ok,
problems}}`. `problems` is the OP-92 assertion's list verbatim, so a Novu
dashboard edit that adds a workflow or deactivates a step is visible to the
operator; the response stays `200` because failing the build is
`scripts/novu/assert-no-drift.ts`'s job, not a read route's. The workflow read
uses `getNovuRuntimeConfig()`, so the request carries `ApiKey <key>` — pinned by
capturing the header at MSW.

## Assumptions recorded rather than guessed silently

- **"Estimated recipients" is estimated from the dispatch ledger.** One row per
  recipient per channel is exactly what the fan-out writes, so the ledger is the
  only measurement that exists without inventing one. `skipped` rows are counted
  with the rest (a skip is still a decision the type made), and because that rule
  is arguable **no case seeds a skipped row** — it stays unpinned on purpose.
- **`perDay` rounds half-up to two decimals.** §9.4 fixes neither the divisor nor
  the precision; the `sms` arm (5 rows → `0.17`) pins the rule so it cannot drift.
- **`{id}` is the stored `notificationTemplates._id` as 24-hex.**
  `pathObjectId` already answers `404 not_found` for a malformed segment, so the
  route needs no second id vocabulary.
- **Preview `sampleData` must carry exactly the declared set.** `renderTemplate`
  rejects an undeclared **supplied** key as well as a missing one, so the pack
  supplies exactly the declared variables and leaves extra-key behaviour
  unpinned — a preview UI that sends a superset needs a decision the contract
  does not make.
- **`preview` and `test-send` bodies carry no `reason`.** §9.4 fixes their bodies
  as `{sampleData, locale}` and `{toUserId}`; only the PATCHes are §9.1
  mutations. A GREEN that wants a reason on the test send may declare it
  optional — the pins tolerate its absence but never require it.
- **`template_variable_mismatch` and `test_send_self_only` are Appendix A.8 rows
  that no shipped `API_ERROR_CODES` table carries**, and `apiErrorSchema`
  validates `code` as that closed enum. The refusal bodies run the shared
  `expectContractResponse`, so the GREEN must append a codes table the way
  `ADMIN_PLAN_ERROR_CODES` was appended in ADR-1008 §D8 (append-only; never a
  widening of `ERROR_CODES`). `forbidden_field` and `validation_failed` already
  exist.
- **Module names are this card's choice.** The card names two behaviours ("the
  invariant validator", "template variable diffing") and no paths;
  `@/server/admin/notification-type-patch` and `@/server/admin/template-variables`
  mirror the OP-144/OP-145 precedent (`search-query`, `tenant-status`,
  `plan-version`, `price-patch`).

## Measurement (trunk base `8d4d3c8f`; every stub deleted before handoff)

- **Signature pass** (nine stubs at the intended paths — two pure modules with
  the real exported types whose functions `throw`, seven routes answering `500`
  with a §0.6-shaped body): `npx tsc -p apps/web/tsconfig.json --noEmit`
  **exit 0**, so the suite is type-correct and every RED below is an assertion,
  not a compile error.
- **Signature red.** Unit `46 failed (46)` at the stub's throw. Integration
  `16 failed (16)` (`admin-notification-types`), `9 failed (9)`
  (`admin-notification-templates`) and `3 failed (3)`
  (`admin-transport-health`) — every one at a status assertion
  (`expected 500 to be 200 / 401 / 403 / 404 / 412 / 422 / 428`).
- **Near-fix, pure modules** (the classic wrong shapes: a _silent copy_ patch
  whitelist that drops what it does not recognise, an invariant checker that
  always answers `[]`, and a diff with no space tolerance, no dedupe and no
  sort): unit `26 failed | 20 passed (46)`. The 26 reds are exactly the pins with
  teeth — all six `forbidden_field` arms, all twelve `validation_failed` arms,
  the four invariant-violation arms, the spaced-placeholder arm, the dotted-name
  arms' dedupe sibling, the duplicate-declaration arm and the sort arm. The 20
  passes are the writable-subset controls, the four lawful/no-violation arms and
  the simple diff arms, which the wrong shapes satisfy by construction; they have
  teeth only beside the reds.
- **Honest RED (delivered state, no production module):** unit 2 files failed at
  `Cannot find package '@/server/admin/notification-type-patch'` /
  `'@/server/admin/template-variables'`; integration 3 files failed at
  `Cannot find package '@/app/api/v1/admin/…/route'`; `tsc` reports exactly
  **nine** `TS2307`, one per missing module and no other type error.
- **Case count:** 74 cases — 46 unit (33 U1, 13 U2) and 28 integration (I1/I2/I3
  and the catalogue read 16, I4/I5 and the preview 9, I6 3). `eslint` 0 errors /
  0 warnings and `prettier --check` clean on all five specs.

## Consequences

- The GREEN owes two pure modules, seven route modules, two client-facing error
  codes and seven route-registry entries. Every shape it must satisfy is stated in
  the spec docblocks and restated here in D1–D8.
- The admin catalogue list is the first surface that must serve **disabled**
  routing rows; the public `/api/v1/notification-types` deliberately hides them,
  so a "reuse the public projection" implementation reds immediately.
- `POST /admin/notification-templates` (create) and
  `GET /admin/notification-templates` (list) have **no case in the pack** and are
  therefore not pinned: §9.4's `If-Match` on a `POST` names no version to match,
  which is a decision for the card that owns creation. The type list, the template
  list and the create route may ship unpinned, or the GREEN may create a follow-up
  pin card.
- Drift is now a reported fact on an admin read; a later "fail the route on
  drift" simplification reds immediately, and that is deliberate — the CI script
  is the gate.

## Round-1 review follow-up pins (card `t_7de50688`)

The round-1 review of PR #1075 approved the pack and routed four coverage gaps
here. They are **additive**: no existing case, helper or factory was re-opened,
and no assertion was loosened. This section supersedes one Consequences bullet —
the one that recorded `POST`/`GET /admin/notification-templates` as unpinned.

**A — the admin label on the five unpinned handlers.** §9.1 says "Auth `admin`
(platform role **and** 2FA) on every route, no exceptions", and only the routing
`PATCH` carried guard arms. Ten new cases cover `GET
/admin/notification-types`, `GET /admin/notification-types/{typeKey}/impact`,
`GET /admin/transport/health`, `POST …/{templateId}/preview` and `POST
…/{templateId}/test-send`: each refuses an anonymous request with `401
authentication_required` and a signed-in non-admin with `403 forbidden`
(`details.requiredRole: "admin"`). `GET /admin/transport/health` is the reason
this is a security item and not a completeness one: it publishes the configured
adapter and the Novu drift problem list, so an unguarded read is a configuration
leak the suite could not see.

**B — the template collection.** Four cases: an unfiltered `GET` over the stored
rows, one case applying `typeKey`, `channel`, `locale` and all three together
(each filter needing a row it must exclude), a `POST` create answering `201` with
`Location`, the echoed row at `version: 1`, `active` defaulted `true` and exactly
one `audit_logs` row, and a create whose `variables` disagree with the copy
answering `422 template_variable_mismatch` with `details {missing, unused}` and
writing neither a row nor an audit row. §9.4's "no `_id`" rule needs no separate
assertion: the shared `expectContractResponse` scan reads the body and `_id` is
in the always-forbidden set.

**Decision — a `POST` on the collection carries no `If-Match`.** §9.4's "If-Match
required" sits on the row `POST`/`PATCH /admin/notification-templates/{id}`: a
versioned write against an existing row. A collection `POST` addresses no version,
so the create case sends no header and requires `201`; the next write — the
`PATCH` — is the versioned one and keeps its `428`/`412` arms. Read this as the
contract's reading of its own table, not as a waived requirement: a GREEN that
made creation conditional on a version would be refused by the create pin.

**C — the impact read counts `skipped` rows.** The assumption above said skips
are counted and nothing seeded one. One case now seeds one `skipped` row inside
the 30-day window and one 40 days old for a type the ledger otherwise never
carried: `dispatchCount` is `1` and `perDay` is `0.03`, so both halves of the rule
are pinned and the out-of-window row is provably excluded.

**D — `404` for the two template actions.** Four cases mirror the PATCH arm: a
well-formed 24-hex `{templateId}` with no row and a malformed segment, for
`preview` and for `test-send`, each answering `404 not_found` in the §0.6
envelope.

**E — one `If-Match` admits one writer.** Two PATCHes fired together with the
same `If-Match: "1"` must answer exactly one `200` and one `412
etag_mismatch`, and the stored `version` must be `2`: two `200`s would mean the
conditional update is not conditional and the version reached `3`. No lock and no
retry shim — the pin is the observable outcome, so a conditional
`findOneAndUpdate` on `version` satisfies it and a read-then-write does not.

**Measurement (working tree on top of `2a5e588a`; every stub deleted before
handoff).** The suite is type-correct against the intended signatures: ten
throw-only/`500` signature stubs (`tsc` exit 0) make integration `48 failed (48)`
— 28 inherited plus the 20 added here — and every failure is an `AssertionError`
at a status (`expected 500 to be 200 / 201 / 401 / 403 / 404 / 412 / 422 / 428`;
the concurrency arm reads `expected [500, 500] to deeply equal [200, 412]`), so
no new case fails in arrange code. The unit pins are unchanged at `46 failed
(46)`. In the delivered state — no production module — unit reports 2 files
failed at `Cannot find package`, integration 3 files failed the same way, and
`tsc` reports exactly **ten** `TS2307`, one per missing module. The count moved
from nine because the collection route is a module of its own and §9.4's
`GET`/`POST` cannot be pinned without importing it; every error is a missing
module and there is no other type error. `eslint` 0 errors / 0 warnings and
`prettier --check` clean on the three touched specs and this record.

## GREEN sign-off (card `t_c68755dd`)

Implemented on branch `OP-146-feature-admin-notification-catalogue`; the five pin
specs and this record's RED sections are unchanged from `cf74de0c`
(`git diff --stat 8d4d3c8f..HEAD -- apps/web/src/test` stays the five spec files).

**Landed.**

- `@/server/admin/notification-type-patch` — the refusing whitelist (§D1) and the
  merged-document invariant checker (§D2).
- `@/server/admin/template-variables` — the two-direction diff (§D3).
- `GET /admin/notification-types` serves every stored row (disabled included),
  projected through the schema so `_id` never leaves.
- `PATCH /admin/notification-types/{typeKey}` through `defineAdminMutation`: the
  `If-Match` precondition is read from the stored `version`, the merged document
  is invariant-checked, and the write is one conditional `findOneAndUpdate` on
  `{ typeKey, version }` — the loser of a race gets `412` because the retried
  snapshot no longer matches (§D4/round-1 §E).
- `GET …/impact` counts the ledger's rows in `${now − 30d, now}`, `skipped` rows
  included, `perDay` rounded half-up; an unknown key is `404` (§D5/round-1 §C).
- Templates: collection `GET` (filters, `_id` projected away) and `POST`
  (`201` + `Location`, `version: 1`, `active: true`, one audit row); `PATCH
{templateId}` is versioned and refused on a variables/copy mismatch (§D3);
  `preview` renders through the shipped `renderTemplate`; `test-send` refuses any
  destination but the acting admin, renders and sends through the configured
  transport, and records one `.test` dispatch with the contact as a digest
  (§D6/§D7).
- `GET /admin/transport/health` reads through `@/server/services/transport-health`
  and reports `{ adapter, reachable, drift }`; drift never fails the route (§D8).
- `ADMIN_NOTIFICATION_ERROR_CODES` (`template_variable_mismatch`,
  `test_send_self_only`) appended to `API_ERROR_CODES` with its own `422`
  transport table, never widening `ERROR_CODES`.
- The eight routes are registered in `route-registry.ts` and `docs/openapi.json`
  is regenerated.

**Decision — the template list serves stored rows.** The round-1 filter pin seeds
a row with `channel: "sms"` and requires it back from `?channel=sms`, while the
shipped `notificationTemplateSchema` names only the three routing groups. The list
therefore projects the stored documents (`{ _id: 0 }`) instead of schema-parsing
them; the create and the `PATCH` response are still schema-projected. A later card
that wants the template `channel` vocabulary tightened must re-pin that row first.

**Decision — the Novu import boundary.** `eslint.config.mjs` forbade _any_ module
outside `apps/web/src/server/adapters/novu/**` from importing the Novu read, which
makes the card's service seam impossible to write. The health service is granted
the same narrow exception the config already grants the transport composition
root (logging boundary kept, Novu pattern dropped for that one file). The route
still imports only `@/server/services/**`.

**Decision — audit coverage.** The two PATCHes (and the template create) go
through `defineAdminMutation` and write one `audit_logs` row inside the
transaction. `preview` writes nothing. `test-send` is not a §9.1 mutation (no
`reason`), so it writes the dispatch ledger row and the `admin.mutation` log line
but no audit row; a card that wants one must decide what its reason and
before/after snapshot are.

**Measurement.** focused unit `46 passed (46)`; focused integration
`admin-notification-types` `21 passed`, `admin-transport-health` `6 passed`,
`admin-notification-templates` `18 passed | 4 failed` (the dispute below). Full
`unit` project `4237 passed | 3 skipped`; full `integration` project `2035
passed | 4 failed` — exactly the four disputed arms, no other regression.
`tsc` exit 0; scoped `eslint` 0 errors (a whole-repo run exhausts this
container's 3.8 GB heap); `prettier --check .` clean.

## Dispute — four template arms count the _sign-in's_ OTP dispatch

`apps/web/src/test/integration/admin-notification-templates.test.ts` lines 353,
379, 402 and 427 assert the **total** contents of `notification_dispatches` after
the case's own admin sign-in:

- `:353`/`:379` — `expect(await dispatches()).toHaveLength(0)` after a preview;
- `:402` — the same after a refused test send;
- `:427` — `toHaveLength(1)` and `rows.at(0)` read as the `.test` row.

The harness's sign-in is the real email-OTP handshake, and the OTP send writes the
ledger row itself: measured in this worktree, one `signInPlatformAdmin` leaves
exactly one `notificationDispatches` row of type `auth.otp.email.requested`
(probe: `["auth.otp.email.requested"]`). The existing
`selfie-rejected-recipient.test.ts` names the same fact and clears the ledger after
its arrange (`consumeSetupTraffic`: "the sign-in flow sends its verification email
through the dispatch ledger, so `notificationDispatches` already holds rows before
the rejection exists").

So the four arms cannot pass for any implementation that does not special-case
test input, and the production code is correct without them: the preview writes no
row, the refused test send writes no row, and the accepted one writes exactly its
`.test` row (verified by filtering the ledger). Proposed correction, assertion
unchanged: add a `clearDispatches()` helper (`deleteMany({})`) and call it after
the last sign-in of each of the four cases — the `consumeSetupTraffic` precedent —
so `dispatches()` measures the request and nothing else. No spec, factory or
helper was edited by this delivery; the four arms are left red pending the fix.

**Landed (`t_35aa5a8b`).** The correction above was applied exactly as proposed:
`clearDispatches()` sits beside `dispatches()` in
`admin-notification-templates.test.ts` and is awaited after the last sign-in of
each of the four cases, so the ledger the case reads starts empty and holds only
what the request itself wrote. No assertion, threshold, expected value or factory
changed. The same commit removes one dead guard in the `If-Match` concurrency arm
(`responses[0]`/`responses[1]` compared to `undefined` — `Promise.all` over a
two-element tuple cannot yield undefined, so `no-unnecessary-condition` reddened
the branch lint); the destructure that replaces it is total and every assertion
around it is untouched. Measured in this worktree after the fix: the focused suite
is `22 passed (22)`, and the whole `integration` project is `187 files, 2039
passed` with no failures; `tsc --noEmit` exits 0. The defect was in the arrange,
not in the production code, which stays untouched.

## GREEN final measurement (gate head `fd8069cd`)

The dispute above is closed: no assertion, factory or fixture changed, and the
production code did not move for it. The table supersedes the "Measurement"
paragraph of the sign-off.

| Check                         | Result                                     |
| ----------------------------- | ------------------------------------------ |
| focused unit (2 specs)        | `46 passed (46)`                           |
| focused integration (3 specs) | `48 passed (48)`                           |
| full `unit` project           | `233 files, 4237 passed \| 3 skipped`      |
| full `integration` project    | `187 files, 2039 passed`                   |
| `pnpm typecheck`              | exit 0                                     |
| `prettier --check .`          | clean                                      |
| scoped `eslint`               | 0 errors, 6 pre-existing security warnings |

The five pinned spec files travel in this PR unchanged from the RED head
`cf74de0c` apart from the reviewed `clearDispatches()` arrange fix in
`admin-notification-templates.test.ts` (12 insertions, 5 deletions, no assertion
touched).
