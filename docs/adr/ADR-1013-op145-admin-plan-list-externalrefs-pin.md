# ADR-1013 — the admin plan list's prices[].externalRefs is exactly {provider, env, kind, id}

- Status: Accepted (TEST; characterization pin)
- Date: 2026-12-04
- Card: `t_dd4426e5` (TEST pin), lane `7-Admin`, epic `Admin Plans`; the decision
  is [ADR-1009](ADR-1009-admin-plan-list-externalrefs-response-shape.md)
  (`t_c79c58eb` → `t_fa65007e`), the implementation is `t_8f88a07d` (PR #1078,
  squash `e4f6fc39`)
- Branch: `OP-145-task-admin-plans-list-pin`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/OP-145-task-admin-plans-list-pin`
- Number: **pool draw `1013`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). The card
  allocated `1010` on 2026-12-03, when the highest record in flight was `1008`;
  by this cut `1010` is **consumed** by
  [ADR-1010](ADR-1010-op146-admin-notification-catalogue-red.md) (OP-146, on the
  trunk at `586a16d9`), `1011` is held by open PR
  [#1077](https://github.com/yahodu/openpic-webapp/pull/1077) (OP-147) and
  `1012` is reserved by the non-done card `t_359daf5b` (OP-147 follow-up RED,
  which draws `1012` for its own record and has no PR yet). Both extra
  sources are part of a pool draw's four-source sweep (ADR-0300 §13 item 30);
  a number is consumed or reserved once and never reissued, so this record
  takes `1013`. The four pool-mirror cells in `docs/adr/README.md` advance
  `1012` → `1014`; no cell is lowered.
- **Consumers:** `apps/web/src/test/integration/admin-plan-list.test.ts`
- Relates to: [ADR-1009](ADR-1009-admin-plan-list-externalrefs-response-shape.md)
  (the decision), [ADR-1008](ADR-1008-op145-admin-plans-prices-and-grants-red.md)
  (the neighbouring §9.3 pack), ADR-0320 (the public projection), ADR-0300
  (number allocation).

## Context

ADR-1009 decided that `GET /api/v1/admin/plans` serves the one exception to the
never-return table: a plan price's `externalRefs`, narrowed to the schema §14.1
shape `{provider, env, kind, id}`, admin-only, with `externalRefs[].meta` never
returned and `_id` absent. The endpoint landed afterwards (`t_8f88a07d`) and
projects each stored plan document through `planSchema`
(`apps/web/src/server/plans/plans.ts`), whose `externalRefSchema` declares
exactly the four keys and whose response serialisation is the strip layer.

Nothing until now pinned that shape at the wire. A future widening of
`externalRefSchema` (or a handler that bypasses the response schema) would
re-expose `meta` — the one member §0.15 bans — and no shipped case would fail.
This record pins the landed behaviour so a regression in either direction is
loud, and so the public/administrative divergence is asserted for one seed.

## Decision

One new integration spec, `apps/web/src/test/integration/admin-plan-list.test.ts`,
driving the real route modules against in-memory Mongo with the shipped
`plan` factory (whose price seeds one `cashfree` / `production` / `plan` /
`STARTER_MONTHLY_V1` ref). Five cases:

- **I1 — the shape.** `GET /api/v1/admin/plans` as a signed-in platform admin
  answers `200` and serves the seeded `starter` plan whose
  `starter-monthly-inr` price carries `externalRefs`; `Object.keys(ref).sort()`
  deep-equals `["env", "id", "kind", "provider"]` and the ref deep-equals the
  seeded four values. No `meta`, no `_id`, no `linkedAt`, no fifth key.
- **I2 — the never-return half.** The parsed body is swept recursively for the
  keys `_id` and `meta` at every depth, and the failure names the offending
  path (`$.data[0].prices[0].externalRefs[0].meta`). Two anti-vacuity guards
  keep it from passing on a response that dropped the field: the list is
  non-empty and the raw text contains `externalRefs`. The raw-text
  `not.toContain('"_id"')` / `not.toContain('"meta"')` checks then catch a key
  stringified inside a value, where a key sweep cannot see it.
- **I3 — the control.** The public `GET /api/v1/plans`, same seed, anonymous,
  serves the `starter` plan and contains neither `externalRefs` nor the vendor
  name. The two surfaces are proven to diverge for one seed, not by two
  unrelated fixtures.
- **I4 — the guard.** No session cookie answers `401 authentication_required`,
  the code `adminAuthStage()` emits (contract Appendix A.1; see the correction
  below).
- **I5 — `includeInactive`.** The retired `legacy` tier is hidden by default
  and served with `?includeInactive=true`, both halves asserted so neither can
  pass vacuously.

The spec asserts the wire shape only. It names no internal projection module,
so the implementation stays free to place the mapping elsewhere.

### The I4 correction (a test defect, corrected here)

The first draft of I4 asserted `401 unauthenticated`. Against the merged route
it read `authentication_required` and failed. The route is right and the spec
was wrong:

1. **Appendix A.1** (`docs/API Contract.md`) has no `unauthenticated` row; the
   missing-credential code is `authentication_required` (401,
   `details: { loginUrl, inviteePreview? }`). `unauthenticated` appears nowhere
   as a code in the contract's appendix.
2. The shipped analogue already pins that word:
   `admin-tenant-management.test.ts:269` — an unauthenticated admin **list** →
   `401 authentication_required`; likewise `admin-transport-health.test.ts` and
   `admin-notification-types.test.ts`.
3. `evaluateAuth("admin")` returns `authentication_required` when the principal
   is null (`apps/web/src/server/auth/guards.ts:176-184`), so the spec was
   asking the route to diverge from the shared guard.

One word changed; the status arm is unchanged.

## Evidence

- **Green on arrival** (characterization pin) at trunk `586a16d9`, route merge
  `e4f6fc39`: focused
  `pnpm exec vitest run --project integration apps/web/src/test/integration/admin-plan-list.test.ts`
  → **1 file passed, 5 passed (5)**.
- **Mutation probe** — the response schema is the strip layer, so the probe
  reproduces the regression in the two places it would really happen, in the one
  production file: `adminPlanListSchema` relaxed from
  `z.object({ data: z.array(planSchema) })` to
  `z.object({ data: z.array(z.unknown()) })` and a `meta: { linkedAt: "probe" }`
  attached to the first served ref after parsing. Result: **2 failed | 3 passed
  (5)** — exactly the two pin cases, each with its own message, while I3, I4 and
  I5 stay green:

  ```
  FAIL I1  AssertionError: a served externalRef must carry exactly the schema
           §14.1 keys: expected [ 'env', 'id', 'kind', 'meta', …(1) ]
           to deeply equal [ 'env', 'id', 'kind', 'provider' ]
  FAIL I2  AssertionError: the admin plan list must never return a banned key;
           the offending paths are listed above: expected [ Array(1) ] to deeply equal []
           + "$.data[0].prices[0].externalRefs[0].meta"
  ```

  `apps/web/src/app/api/v1/admin/plans/route.ts` was restored with
  `git checkout --`; `sha256sum` is
  `00879ca911f94b72cef63748455f7a1c9e89d67450688193f06e5aa662bba336` before and
  after (`diff` reports the two checksum files identical).

- Gates on this branch: focused integration `5 passed (5)`; `pnpm exec tsc
--noEmit` exit 0; `eslint` 0 problems on the new file; `prettier --check`
  clean; `pnpm vitest run --project unit apps/web/src/test/unit/adr` green.

## Assumptions

- **Envelope `{ data }`** — the list convention every catalogue route in this
  repo uses (§3.1 `/plans`, §9.2 `/admin/users`).
- **`includeInactive` is a real filter** on this route: §9.3 writes the path as
  `GET /admin/plans?includeInactive=true` with "active **and** retired", which
  is only meaningful if the default is narrower.
- **`entitlements` are not pinned** (served verbatim, no `display`); that is the
  admin surface's stored policy and outside this pin's wall.

## Consequences

- A regression that widens a served ref (adds `meta`, leaks `_id`, drops the
  refs) breaks I1 and/or I2 with a message naming the key and its path.
- A future change to the public catalogue that starts serving `externalRefs`
  breaks I3.
- I4 records the namespace's 401 code as `authentication_required`, matching
  every other shipped admin read; a deliberate change of that code now needs a
  contract and an ADR, not a silent edit.
- Two coverage gaps reported by the GREEN stay open, deliberately out of this
  card's wall: the ascending-`tierRank` ordering and the signed-in non-admin
  `403 forbidden` arm. Both are implemented; neither is pinned.

## Alternatives

- **Reuse the card's original `1010` reservation.** Rejected: `1010` is a
  committed record (OP-146) on the trunk. Reissuing it would put two records on
  one number and break the ledger's one-number-per-decision invariant. The
  allocation is a reservation, not a property: once another lane lands the
  number, the next free number above the highest in-flight one is the draw.
- **Pin the projection module by name.** Rejected by the card and by the
  testing standard: the module layout is not part of the decision, and naming it
  would make the pin unsatisfiable for any legitimate refactor.
- **Keep `unauthenticated` in I4 and file a GREEN.** Rejected: the contract and
  every shipped admin route say `authentication_required`; changing the route
  would give one namespace two 401 codes for one condition.
