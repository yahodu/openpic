# ADR-1017 — OP-149 admin billing operations, credits, webhook replay and reconciliation (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-04
- Card: `t_284eba91` (RED) → `t_34562e14` (GREEN), lane `7-Admin`, epic
  `Admin Billing Ops`
- Branch: `OP-149-task-admin-billing-ops-red` (from `wt/t_284eba91`)
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_284eba91`
- Number: **pool draw `1017`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). At this base the
  four pool-mirror cells read `1016` (board-wide) and `1017` (OP-129, OP-136,
  unallocated); `1015`/`1016` are ADR-1015/ADR-1016's. They advance to `1018`;
  no cell is lowered, and the board-wide cell is raised past the consumed pair.
- **Consumers:** `apps/web/src/test/unit/admin-subscription-patch.test.ts`,
  `apps/web/src/test/unit/admin-billing-reconciliation.test.ts`,
  `apps/web/src/test/integration/admin-subscription-management.test.ts`,
  `apps/web/src/test/integration/admin-manual-subscription.test.ts`,
  `apps/web/src/test/integration/admin-webhook-inbox-replay.test.ts`,
  `apps/web/src/test/integration/admin-billing-reconciliation.test.ts`,
  `apps/web/src/test/factories/subscription-row.ts` — and the modules the GREEN
  owes: `apps/web/src/server/admin/subscription-patch.ts`,
  `apps/web/src/server/admin/billing-reconciliation.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/route.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/[subscriptionId]/route.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/[subscriptionId]/credit/route.ts`,
  `apps/web/src/app/api/v1/admin/webhook-events/route.ts`,
  `apps/web/src/app/api/v1/admin/webhook-events/[eventId]/replay/route.ts`,
  `apps/web/src/app/api/v1/admin/billing/reconciliation/route.ts`
- References: contract §9.7 (§9.1, §0.9, §0.12, §0.15, §10.1, §10.2),
  schema §14.3/§14.4/§18.4/§20.2, invariant C6
- Amends: none. Changes no production file.

## Context

Contract §9.7 is the operator's whole billing surface during an incident, and it
carries four sentences that are easy to implement in a way that silently costs
money:

- **`PATCH /admin/subscriptions/{id}`** is _"restricted to `status`,
  `activePlanKey`, `currentPeriodEnd`, `gracePeriodEndsAt`, `pendingDueMinor`,
  `scheduledChange` … **Any attempt to touch an event/media field → `422
forbidden_field`.** This is invariant C6 expressed as a request validator."_
  C6 is the platform's promise that billing never deletes user content; this
  route is the one place a human could try.
- **`POST /admin/subscriptions`** is _"Manual/Enterprise subscription.
  `paymentMethodKind: "invoice"|"manual"`, no `externalRefs`."_ An Enterprise
  deal signed on paper must grant what the customer bought through the same
  entitlement read model everything else uses (`checkEntitlement`, schema
  §14.2), with no provider mandate behind it.
- **`POST /admin/webhook-events/{id}/replay`** _"re-projects a stored raw
  payload. **Idempotent by construction.**"_ The construction is the ledger's
  deterministic `idempotencyKey` plus the subscription's provider-event
  watermark (§14.4, §10.1 step 6) — a replay that wrote its own ledger row would
  double-charge the books on the operator's second click.
- **`GET /admin/billing/reconciliation?from=&to=`** _"our state vs. provider
  state; mismatches emit `admin.billing.manual_review`"_ — **one** escalation
  per divergent subscription, because that event is a `platform_ops` alert
  (§7.6): a phone, not a feed.

None of it exists yet: there is no `/admin/subscriptions`, `/admin/webhook-events`
or `/admin/billing/reconciliation` route, no strict subscription-patch validator,
and no reconciliation diff. `billing-reconcile.ts` reconciles only rows stuck > 1 h
and has no read surface. This record pins the RED half; it creates no production
module.

## Decision

**D1 — the strict patch validator is a pure module.** `server/admin/subscription-patch.ts`
exports `subscriptionPatchUpdate(body)`: `{ok: true, update}` with only the six
writable fields plus `reason` accepted-but-not-echoed; `{ok: false, code:
"forbidden_field", fields}` whenever a content/identity field is present **at
all** (24 fields in the U1 table, from `eventId`/`imageId`/`mediaAssetId` to
`faceVector`/`selfies` and the row's own identity keys `tenantId`/`_id`/`id`/
`externalRefs`/`subscribedPlanKey`/`subscribedPlanVersion`/`paymentMethodKind`/
`createdAt`); `{ok: false, code: "validation_failed", fields}` for an unknown key,
a wrong-typed writable field (a `status` outside the §14.3 enum, a non-integer
`pendingDueMinor`, an ISO string where a `Date` is required) or an empty body.
`forbidden_field` outranks `validation_failed` — the operator reads the C6 reason
first. Refusing rather than ignoring is the point: a `200` that changed nothing is
worse than a refusal.

**D2 — the reconciliation diff is a pure module, and only the status axis
pages.** `server/admin/billing-reconciliation.ts` exports
`reconciliationDiff(ours, provider)` → `{fields, needsManualReview}`. `fields` is
the sorted subset of `["mandateStatus","status"]` that diverges (`[]` = match);
`needsManualReview` is true exactly when `status` diverges. A mandate-only drift is
reported (the admin view is the only place it is visible) but does **not** raise
`admin.billing.manual_review`, mirroring the shipped `billing-reconcile` cron's
rule that a mandate-only drift "stays resolvable and silent". A `null` on one side
against a value on the other is a divergence, not a match.

**D3 — the read envelope is the shipped admin page.** `GET /admin/subscriptions`
and `GET /admin/webhook-events` answer `{data, page: {nextCursor, hasMore, limit}}`
(the `GET /admin/tenants` shape, §0.8), project `_id` away and serve a `id` string
instead; the inbox is the one read that serves the stored `rawPayload` verbatim
(schema §18.4). `?status=`, `?planKey=` and `?graceEndingBefore=` are the §9.7
dunning-cohort filters, compared against the stored fields.

**D4 — the manual create writes an entitlement-effective row.** `POST
/admin/subscriptions` → `201` with `status: "active"`, `activePlanKey` =
`subscribedPlanKey` = `planKey`, `subscribedPlanVersion` = the plan's `version`,
`currency` from the plan's active price, `externalRefs: []` and a
`statusHistory` entry `{from: null, to: "active", actor: "admin"}`. I2 pins the
consequence through `checkEntitlement` (allowed at the limit, `plan_limit` one
past it), not the insert. A second live row is `409 subscription_already_active`
naming the holder (schema §14.3's partial unique index is the authority);
`externalRefs` in the body is `422 forbidden_field`; an unknown/retired `planKey`
is `422 validation_failed`; an unknown `tenantId` is `404 not_found`.

**D5 — the credit is an append-only ledger row and nothing else.** `POST
/admin/subscriptions/{id}/credit {reason, amountMinor, kind?}` → `201` with one
`billing_transactions` row (`kind: "credit"` by default, `"adjustment"` when
asked; `status: "succeeded"` — a manual credit is money that already moved;
`currency` copied from the subscription; a deterministic `idempotencyKey`), and
the subscription row byte-identical afterwards. A float `amountMinor` is `422
validation_failed` and writes no row: money is integer minor units (§0.13).

**D6 — replay delegates to the shipped projection.** `POST
/admin/webhook-events/{id}/replay {reason}` → `200 {id, processResult}` calling
`projectProviderWebhookEvent`, never a second applier. I3 replays one applied row
three times and counts ledger rows: one `charge`/`succeeded` row, `rawPayloadRef`
pointing at the inbox row (§14.4 — a reference, not a copy). No `reason` is `422
reason_required` and projects nothing; an unknown or malformed id is `404`.

**D7 — reconciliation is a read that escalates once.** `GET
/admin/billing/reconciliation?from&to` → `200 {from, to, checked, skipped,
mismatches[{subscriptionId, tenantId, fields, ourStatus, providerStatus}],
unavailable[{subscriptionId, reason}]}`. The window applies to the stored
`updatedAt` (inclusive); rows with no `kind: "subscription"` provider ref are
counted in `skipped` and never handed to `fetchStatus`; a failed `fetchStatus` is
reported in `unavailable` with `reason: "provider_error"` and emits **nothing** —
a provider outage must not page the operator about every subscription at once.
One `admin.billing.manual_review` outbox row per status-divergent subscription,
`subjectRef {kind: "subscription", id}` and the row's own `tenantId`.

**D8 — the admin PATCH is audited and touches nothing else.** I6 seeds a tenant
with events, event images, media assets and face matches, snapshots the whole
database and requires the PATCH to change exactly `["audit_logs",
"subscriptions"]`. The audit row is §9.1's; a domain event on an operator edit
would be a contract change this card does not make, so `domain_events` is
deliberately outside the permitted set.

## Evidence (measured at the test head `b98a36474d2d975fe1e62b7ff5352f7d1f793854`, `.worktrees/t_284eba91`)

80 cases: 50 unit, 30 integration.

- **Honest RED.** `Cannot find package` on all six suites, and `tsc -p
apps/web/tsconfig.json --noEmit` reports exactly **9 `TS2307`** lines over the
  **8** intended modules (the subscriptions collection route is imported by two
  suites).
- **Type-correct RED.** With probe stubs at the eight paths, `tsc` exits `0`;
  focused unit fails `50 failed (50)` at the stub's own throw and the four
  integration suites fail `14 + 7 + 5 + 4` at status assertions (`expected 500 to
be 422`, `… to be 201`, `… to be 200`, `… to be 404`) — never a harness error.
- **Discriminating pins (near-fix probes, deleted).** A silent-copy
  `subscriptionPatchUpdate` (every key copied, no whitelist) answers `35 failed |
7 passed (42)` — the seven passes are the writable-field controls; an
  always-match `reconciliationDiff` answers `6 failed | 2 passed (8)` — the two
  passes are the match controls. The correct pure implementations answer
  `50 passed (50)`. One test defect was found and fixed by that pass: two U2
  cases claimed a status-only divergence while their fixtures also diverged the
  mandate axis.
- `eslint` 0 errors / 0 warnings on the seven delivered files; `prettier
--check` clean.

## Open items (recorded, not hidden)

- `Location` on the `201`s and the `Idempotency-Key` replay semantics (§0.9 is
  optional for these POSTs) are unpinned.
- The `?cursor=` continuation of both list reads is unpinned beyond the first
  page's envelope.
- Only `reason: "provider_error"` is pinned in `unavailable`; the contract does
  not enumerate that field.
- Reconciliation compares the §14.3 status pair only — plan, amount and period
  divergences are out of scope because `fetchStatus` answers only the pair.
