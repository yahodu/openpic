# ADR-1009 — the admin plan list returns prices[].externalRefs as {provider, env, kind, id}

- Status: Accepted (contract decision)
- Date: 2026-12-03
- Card: `t_c79c58eb` (decision) → `t_fa65007e` (this docs card)
- Branch: `OP-145-task-admin-plans-externalrefs-contract`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/OP-145-task-admin-plans-externalrefs-contract`
- Number: **pool draw `1009`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). The four
  pool-mirror cells in `docs/adr/README.md` advance `1008` → `1010`.
- Relates to: [ADR-0320](ADR-0320-op102-public-plans-endpoint-red.md) (the public
  catalogue projection), ADR-0001 and ADR-0014 (vendor confinement), ADR-0300
  (number allocation).

## Context

The contract carried three sentences that do not agree about one field, the
vendor reference embedded in a plan price.

1. **The admin surface includes it.** `docs/API Contract.md:2993` (§9.3) gives
   `GET /admin/plans?includeInactive=true` the purpose `Full plan docs incl.
prices[].externalRefs`.
2. **The never-return table names only its `meta`.** `docs/API Contract.md:395-412`
   (§0.15) bans `Provider API keys, webhook secrets, externalRefs[].meta` under
   the header `Never returned by any endpoint, to any caller, including admins`.
   The banned member of that row is `meta`, not the array.
3. **The public surface says never.** `docs/API Contract.md:980` (§3.1) states
   `plans.prices[].externalRefs is **never** exposed (§0.15)` — and §3.1 is the
   public `GET /api/v1/plans` endpoint, not the admin one.

The only absolute sentence was therefore §3.1's, and it belongs to the public
endpoint. The stored shape settles what the value is: the shipped
`externalRefSchema` (`apps/web/src/server/plans/plans.ts:68-73`, schema §14.1)
is exactly `{provider, env, kind, id}`, with no `meta` key. A stored plan-price
ref reads `{provider: "cashfree", env: "production", kind: "plan", id:
"STARTER_MONTHLY_V1"}` — the vendor's plan identifier plus the adapter key and
environment. Vendor credentials live in the platform secret store and never in
Mongo (schema §27, "Secrets never in Mongo"), so the ref carries no key
material and no payment capability.

Two shipped documents already state the admin read: `docs/API Contract.md:2993`
above, and
`docs/adr/ADR-0320-op102-public-plans-endpoint-red.md:92` — "the one surface
that legitimately reads full plan documents (including
`prices[].externalRefs`) is §9.3 `/admin/plans`". The public route's docblock
(`apps/web/src/app/api/v1/plans/route.ts:31-40`) is already correct under this
decision.

The schema is authority #1 (`docs/CONVENTIONS.md` §10) and defines the ref
shape without stating whether it may be served; the conflict is therefore
contract-level and is resolved here, at contract level.

## Decision

`GET /api/v1/admin/plans` returns `prices[].externalRefs`, admin-only, narrowed
to the schema §14.1 shape:

```
externalRefs: [{ provider, env, kind, id }]
```

Four rules:

1. **Included on the admin list only.** The one endpoint that serves the refs is
   `GET /admin/plans` (§9.3). There is no `GET /admin/plans/{key}` detail route,
   and no other endpoint gains the field.
2. **Schema shape only.** Each entry carries exactly `provider`, `env`, `kind`
   and `id`. No other key of the stored entry is projected.
3. **`meta` is never returned.** `externalRefs[].meta` stays banned for every
   caller, admins included (§0.15).
4. **Public and tenant-facing catalogues are unchanged.** §3.1's public
   `GET /api/v1/plans`, the add-on catalogue and every tenant-facing response
   keep their current projection, with no `externalRefs`.

The Mongo `_id` is not returned either, and every other document's
`externalRefs` (uploads, subscriptions, provider events) stays out of every
response under the unchanged §0.15 rules.

## Consequences

- A future `GET /admin/plans` pin must assert that a price's `externalRefs`
  deep-equals `[{provider, env, kind, id}]` for a seeded ref, that no `meta` key
  appears anywhere in the response, that `_id` is absent, and that the public
  §3.1 response still carries no `externalRefs`.
- §3.1's served projection and the add-on catalogue are unchanged, so their pins
  stay as they are.
- No code change is required by this record. The shipped public route docblock
  already says the admin surface is where the refs are read, and the stored
  schema already validates exactly the four fields.
- The §0.15 table header now admits the one scoped exception in words, so the
  table no longer contradicts its own §9.3 row.

## Alternatives

- **A — exclude `prices[].externalRefs` from every response, admin included.**
  Rejected: §9.3 is the **only** plan-read surface (there is no `GET
/admin/plans/{key}` detail), so exclusion leaves the price→vendor mapping
  unreadable by anyone, including the admin whose job is to verify it. The
  ticket scope and [ADR-0320](ADR-0320-op102-public-plans-endpoint-red.md) both
  state the admin read.
- **C — defer the decision until the admin route is implemented.** Rejected: it
  is alternative A with an expiry — no cheaper, and it leaves a latent second
  answer in the tree until the route lands.

## Status of the tree after this record

`docs/API Contract.md` §0.15, §3.1 and §9.3 agree on one answer: included on the
admin list only, in the schema §14.1 shape, `meta` never returned. No
`apps/web/**` file is changed by this card.
