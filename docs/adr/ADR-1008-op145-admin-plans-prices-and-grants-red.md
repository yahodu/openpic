# ADR-1008 — OP-145 admin plans, prices and entitlement grants (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-03
- Card: `t_bb4d6f90` (RED) → `t_9835b97c` (GREEN), lane `7-Admin`, epic `Admin Plans`
- Branch: `OP-145-task-admin-plans-prices-grants`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_bb4d6f90`
- Number: **pool draw `1008`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and `1007` is
  ADR-1007's). The four pool-mirror cells in `docs/adr/README.md` advance
  `1008` → `1009`.
- **Consumers:** `apps/web/src/test/unit/admin-plan-version.test.ts`,
  `apps/web/src/test/unit/admin-price-patch.test.ts`,
  `apps/web/src/test/integration/admin-plan-pricing.test.ts`,
  `apps/web/src/test/integration/admin-entitlement-grants.test.ts`,
  `apps/web/src/test/integration/admin-plan-modified-notification.test.ts`,
  `apps/web/src/server/admin/plan-version.ts`,
  `apps/web/src/server/admin/price-patch.ts`,
  `apps/web/src/app/api/v1/admin/plans/[planKey]/route.ts`,
  `apps/web/src/app/api/v1/admin/plans/[planKey]/prices/[priceKey]/route.ts`,
  `apps/web/src/app/api/v1/admin/tenants/[tenantId]/entitlement-grants/route.ts`,
  `apps/web/src/app/api/v1/admin/tenants/[tenantId]/entitlement-grants/[grantId]/route.ts`

## Context

Contract §9.3 is the pricing console: an admin lists plans, creates one,
patches it under `If-Match` with a `reason`, appends prices, retires them, and
grants a single tenant extra entitlement **as data**. Two sentences carry the
whole risk:

- **`PATCH /admin/plans/{key}`** "bumps `version` when `entitlements` change.
  Requires `reason`. Emits `admin.plan.modified` to other admins."
- **`PATCH /admin/plans/{key}/prices/{priceKey}`** "`active`, `validUntil` only.
  **Amounts are immutable** — a price change is a new `priceKey` →
  `422 price_amount_immutable`."

`version` is what a live subscription stores as `subscribedPlanVersion` (schema
§14.3, "the entitlement snapshot they bought — protects grandfathered
customers"), so the bump rule is a promise to every existing customer: too
eager and a description fix re-versions the catalogue; too lazy and current
customers silently lose or gain entitlement. `amountMinor` is what a historical
invoice points at, so editing it in place rewrites history.

OP-143 landed the admin machinery (§9.1: `admin` label, reason gate, audit
writer, `defineAdminMutation`), OP-144 landed the tenant/user console, and
OP-103/OP-104 landed the entitlement arithmetic and the advisory read. **No
module under `/admin/plans` or `/admin/tenants/{id}/entitlement-grants`
exists.** This record pins the RED half of that surface and creates no
production module.

## Decision

**D1 — one structural entitlement diff.** `@/server/admin/plan-version` exports
`entitlementsChanged(previous, next): boolean` over a plan's `entitlements` map.
Equality is **structural**, not serialized and not referential: key insertion
order is not a change, a spec's own property order is not a change, a rebuilt
object with equal content is not a change, and an absent optional `enabled` is
**not** equal to an explicit one (schema §14.1 requires the flag for a feature
entitlement, so absence is a stored fact). Any added or removed key, and any
changed `limit`/`resetPeriod`/`scope`/`enforcement`/`enabled`, is a change. A
`JSON.stringify` comparison is the rejected shape: the PATCH body's key order is
the client's, so it would re-version on a hand-written request.

**D2 — the price patch whitelist refuses; it never ignores.**
`@/server/admin/price-patch` exports `pricePatchUpdate(body)` answering
`{ok: true, update}` with only `active`/`validUntil`, or a refusal:
`price_amount_immutable` naming `amountMinor` whenever that field is present at
all, and `validation_failed` with every other offending path in ascending order.
`reason` is the admin mutation's own field (§9.1) and is accepted but never
echoed into the update. The immutability refusal outranks the generic one. A
`validUntil` that is not a `Date`/`null` is refused rather than persisted — the
route's body schema owns the ISO coercion, and a stored string would never
compare against `now` in `isGrantActive`. The rejected alternative is a
whitelist that copies the two known fields and drops the rest: it answers `200`
to a request that asked to change a price and changed nothing, which is worse
than a refusal because the operator believes it worked.

**D3 — the plan PATCH is guarded on `version` and bumps only on policy change.**
`If-Match` carries the plan's `version` as a strong ETag (`"2"`): missing →
`428 precondition_required` (`details.header: "If-Match"`), stale →
`412 etag_mismatch` (`details.currentETag`), and neither writes anything. A body
that carries `entitlements` **replaces** that map; an absent field is untouched,
so a copy edit cannot drop policy. The response carries the stored plan, whose
`version` is `+1` only when D1 says the policy moved. A `PATCH` of an unknown
key is `404 not_found` — never a create, which is what `POST /admin/plans`
exists for.

**D4 — the price PATCH never touches an amount and never bumps the plan.**
`active: false` retires a price and `validUntil` closes its window; both are
writable, neither changes `plans.version` (a price is not policy). An amount
change is `422 price_amount_immutable` with the stored price untouched. An
unknown `priceKey` is `404 not_found`.

**D5 — grants are additive rows; revoking is a window.**
`POST /admin/tenants/{tenantId}/entitlement-grants` inserts one
`entitlementGrants` row (`201` with `{id, entitlementKey, delta, overrideLimit,
validFrom, validUntil, source}`) and never mutates the plan — schema §14.2:
"grants are additive rows, never mutations of the plan, so a refunded top-up is
a negative delta and the audit trail stays intact". The row is **tenant-scoped
by the hex string** (schema §10.2; the repositories stamp a string), carries
`createdByUserId`, and is written inside the `defineAdminMutation` transaction
whose audit target is the tenant. `DELETE …/entitlement-grants/{grantId}`
answers `200 {id, validUntil}` and sets `validUntil = now`: the document
survives, its `_id` unchanged, and the shipped `isGrantActive`
(`validFrom <= now < validUntil`) drops it, so the tenant's own §3.5 read falls
back from `plan.limit + Σ delta` to `plan.limit`. An unknown grant id is `404
not_found`. The read half is not re-pinned: OP-104's `readEntitlementsView` is
the observable, and these cases assert through it.

**D6 — there is no plan deletion path.**
`DELETE /admin/plans/{key}` answers `422 plan_deletion_forbidden` with
`details.activeSubscriptionCount`, and the document is left exactly as it was.
The count is of **live holders**: `cancelled` rows are history, not holders, so
the fixture seeds two live rows and one cancelled row and expects `2`.
Retirement is `active: false` (grandfathering: active-for-existing,
hidden-for-new) — the endpoint that refuses is deliberate, because a missing
`DELETE` export would answer `405` and tell an operator "wrong method" instead
of "never".

**D7 — `admin.plan.modified` reaches the other admins, never the actor.**
§9.1/§4.10: "notifies **other** admins — pricing changes must never be
invisible". The pin is the observable in-app feed (schema §19.4): after a plan
PATCH and one run of the shipped notification consumer, exactly one
`admin.plan.modified` row exists, for the non-acting admin, with a non-empty
title; the actor has none; and with the actor as the only admin there are none
at all, as there are none for a suspended admin. The delivery shape is
deliberately unpinned (rows written inside the mutation or a domain event the
fan-out drains), so the same spec holds under either minimal implementation; the
drain is unconditional and is a no-op for the direct-write shape. **Measured
constraint for the GREEN:** the catalogue derives an `in_app` template for every
enabled routing group, so `admin.plan.modified` already has copy; what the
shipped fan-out cannot do is carry a **platform-scope** event, because its
context and feed row are typed on a non-null `tenantId` and
`DomainEventInput.tenantId` is `min(1)`. An outbox delivery therefore files its
rows under a sentinel tenant (and the feed row's `tenantId` carries it), or the
mutation writes the feed rows itself.

**D8 — two Appendix A codes are not yet client-facing.**
`price_amount_immutable` and `plan_deletion_forbidden` are Appendix A `422`
rows but are absent from `API_ERROR_CODES` (they are in no shipped table), and
`apiErrorSchema` validates `code` as that closed enum. The specs run the shared
`expectContractResponse` over both refusals, so a response carrying either code
must also carry a code the client enum knows: the GREEN appends an
admin-plan codes table the way `ADMIN_ERROR_CODES` was appended in ADR-1006
§D1 — append-only, never a widening of `ERROR_CODES`.

## Assumptions recorded rather than guessed silently

- **`§9.3` vs `§0.15` on vendor refs is untested.** §9.3 says the **admin** plan
  list includes `prices[].externalRefs`; §0.15's never-return list forbids
  `externalRefs` for every profile, and `findForbiddenFields` flags the key even
  when the array is empty. That contradiction belongs to the admin-list story,
  not this card, so these specs seed prices **without** the key and never assert
  its presence or absence, and they do not run the never-return scan over a
  served plan body. Recorded as an open item for the card that owns
  `GET /admin/plans`.
- **The revoking answer is `200 {id, validUntil}`.** §9.3 fixes the effect, not
  the wire; `defineRoute` always serializes a body, so a bodyless `204` would be
  the odd shape.
- **An empty price patch is `422 validation_failed`.** A PATCH that carries only
  `reason` changes nothing, and a silent `200` would report a change that did
  not happen.
- **The plan PATCH response serves the stored plan**, and its `version` is the
  field the case reads. §9.3 does not name the response body; the ETag contract
  makes the new version the only thing a client can act on.
- **`createdByUserId` is asserted as text** (`String(...)`), because §14.2 does
  not fix whether it is an `ObjectId` or a hex string; the tenant-scoped
  `tenantId` **is** asserted as the hex string, which §10.2 and the shipped
  repositories do fix.
- **Module names are this card's choice.** The card names two behaviours
  ("the entitlement diff detector", "the price patch whitelist") and no paths;
  `@/server/admin/plan-version` and `@/server/admin/price-patch` mirror the
  OP-144 precedent (`search-query`, `tenant-status`).

## Measurement (trunk base `df241398` plus these five specs; stubs deleted before handoff)

- **Signature pass** (six stubs at the intended paths: two modules with the real
  exported types whose functions throw, four routes answering a `500` with a
  §0.6 envelope): `npx tsc -p apps/web/tsconfig.json --noEmit` **exit 0**.
- **Signature red — unit:** `38 failed (38)` at the throw, i.e. every U1/U2 case
  reads its own assertion target rather than a harness error.
- **Signature red — integration:** `24 failed (24)`, every one at a status
  assertion (`expected 500 to be 428 / 412 / 200 / 401 / 403 / 404 / 422`), so
  no case is failing for an accidental reason.
- **Near-fix, pure modules** (the two deliberate bugs: `entitlementsChanged` by
  `JSON.stringify`, `pricePatchUpdate` as a silent copy): unit
  `18 failed | 20 passed (38)`. The 18 reds are exactly the pins with teeth —
  both key-order arms, all four `price_amount_immutable` arms, all seven
  unknown-field arms, the ascending-order arm, the string `validUntil` arm, the
  wrongly-typed `active` arm and both empty-body arms. The 20 passes are the
  writable-subset controls and the U1 changed-set arms, which a wrong-rule
  near-fix satisfies by construction; they have teeth only beside the reds.
- **Honest RED (delivered state, no production module):** unit
  `Cannot find package '@/server/admin/plan-version'` /
  `'@/server/admin/price-patch'` (`2 failed`, no tests collected); integration
  `Cannot find package '@/app/api/v1/admin/plans/[planKey]/route'` and the three
  sibling modules (`3 failed`); `tsc` reports exactly **seven** `TS2307`, one
  per missing module and no other type error.
- **Case count:** 62 cases — 38 unit (17 U1, 21 U2) and 24 integration
  (I1 5 = 3 label arms + 2 `If-Match` arms, I2 3, I3 4, the no-deletion arm 1,
  I4 8 = 6 grant arms + 2 label arms, I5 3). `eslint` 0 and
  `prettier --check` clean on all five specs.

## Consequences

- The GREEN owes two pure modules, four route modules and two new client-facing
  error codes; every shape it must satisfy is stated in the spec docblocks and
  restated here in D1–D8.
- The plan catalogue's admin list (`GET /admin/plans?includeInactive=true`) is
  **not** pinned by this card: it is the one place where §9.3 and §0.15
  disagree, and it needs a decision before it can be pinned honestly.
- `admin.plan.modified` is the first platform-scope (`tenantId`-less) ops
  notification this repository is asked to deliver. Whichever shape the GREEN
  takes — a feed row written in the mutation, or the fan-out with a template —
  the audience rule (other active admins, never the actor) is now pinned, so a
  later "simplification" that notifies every admin reds immediately.

## Sign-off (GREEN, card `t_9835b97c`)

The five spec files are byte-identical to the RED head (`59ce36dc`); the GREEN
adds two pure modules, two route modules (four handlers), two client-facing
codes and the registry/OpenAPI entries.

- **D1** — `@/server/admin/plan-version` compares the maps key-by-key and each
  spec field-by-field; `enabled` is compared as a value, so absent ≠ `false`.
  No `JSON.stringify`, no reference check.
- **D2** — `@/server/admin/price-patch` returns the writable subset or a
  refusal; `amountMinor` outranks everything, unknown/wrong-typed fields are
  named in ascending order, an empty subset is `validation_failed`. Strings
  reach the whitelist only when the body schema could not coerce them.
- **D3/D4** — The plan PATCH reads the plan, then evaluates `If-Match` against
  `strongETag(version)` (`428` when absent, `412` with `details.currentETag`
  when stale); the version moves only when `entitlementsChanged` says so, and
  an absent body field is never written. The price PATCH maps the whitelist
  onto `prices.$.active`/`prices.$.validUntil`, so no amount and no
  `plans.version` is touched.
- **D5** — The grant POST inserts one `entitlementGrants` row tenant-scoped by
  the `tenants` document's hex id, with `createdByUserId` as an `ObjectId`; the
  revoke sets `validUntil = now` (no `updatedAt`, which schema §14.2 does not
  declare) and answers `200 {id, validUntil}`.
- **D6** — The plan `DELETE` handler exists to refuse: `422
plan_deletion_forbidden` with `details.activeSubscriptionCount` counted over
  `activePlanKey` excluding `cancelled` rows.
- **D7** — The PATCH writes the `admin.plan.modified` in-app rows itself, in the
  mutation's transaction, for the ids the shipped
  `listPlatformAdminUserIds()` port resolves minus the actor. The rows carry
  `typeKey`, the catalogue row's own `severity` (a disabled type writes no
  row), a non-empty `title`/`body` and `tenantId: null` (the feed projection
  already tolerates a platform-scope row). The unconditional
  `runNotificationFanOut` drain in the spec is a no-op over this shape.
- **D8** — `ADMIN_PLAN_ERROR_CODES` is appended to the client enum and to
  `AppErrorCode`, with `ADMIN_PLAN_ERROR_TRANSPORT` supplying both `422`s; the
  base `ERROR_CATALOG` is untouched.
- **Additive union widenings, no behaviour change.** `AuditTargetKind` and
  `AdminMutationTarget.kind` gain `plan`.
- **Projection.** The admin plan/price responses serve the **stored** document
  (schema §14.1), lifecycle fields and `prices[].externalRefs` included, per the
  orchestrator's F1 decision (`t_c79c58eb`); the driver `_id` is stripped by
  `planSchema`/`priceSchema`. The public `GET /api/v1/plans` strip is untouched.
- **Registration and OpenAPI.** Four route entries (`auth: admin`, rate class
  `admin`, section `§9.3`) and the regenerated `docs/openapi.json`.
- **Not built by this card (no pin):** `GET /admin/plans`, `POST /admin/plans`
  and `POST /admin/plans/{key}/prices` have no spec in this pack, so they are
  left to the card that pins them; the plan list's §9.3/§0.15 question is now
  answered by the same F1 decision, so that pin can be written without a
  dispute.

Measured at the GREEN head: focused unit `38 passed (38)`; focused integration
`13 + 8 + 3` (`admin-plan-pricing`, `admin-entitlement-grants`,
`admin-plan-modified-notification`), 24 passed; full unit `231 passed (231)`
files, `4191 passed | 3 skipped`; typecheck, `eslint` and
`prettier --check` clean on the touched files.
