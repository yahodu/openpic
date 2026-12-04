# ADR-1014 — a stored `externalRefs[].meta` is stripped before the admin plan list's wire

- Status: Accepted (TEST; characterization pin)
- Date: 2026-12-04
- Card: `t_58501f42` (TEST pin, the Low finding F1 of the review of
  [ADR-1013](ADR-1013-op145-admin-plan-list-externalrefs-pin.md)), lane
  `7-Admin`, epic `Admin Plans`; the decision is
  [ADR-1009](ADR-1009-admin-plan-list-externalrefs-response-shape.md), the
  implementation is `t_8f88a07d` (PR [#1078](https://github.com/yahodu/openpic-webapp/pull/1078),
  squash `e4f6fc39`), and the pin this record strengthens is ADR-1013
  (`t_dd4426e5`, PR [#1079](https://github.com/yahodu/openpic-webapp/pull/1079),
  squash `a4e4b2f4`)
- Branch: `OP-145-task-admin-plan-list-stored-meta-pin`
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_58501f42`
- Number: **pool draw `1014`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). At this cut
  (2026-12-04T06:47:33Z) the four-source sweep of ADR-0300 §12 item 23 read:
  (a) every live worktree's `docs/adr/` → highest `1013`; (b)
  `git rev-list --objects --all -- docs/adr` → highest `1013` (the one `1012`
  hit is the pre-renumber blob of the `1013` record, renamed at `40c8c52a`);
  (c) the non-`done` cards' `Consumes` values → highest `1012`
  (`t_359daf5b`, OP-147 follow-up RED, no PR yet) with `1011` in flight on
  `t_1006f479`; (d) every open PR head → only
  [#1077](https://github.com/yahodu/openpic-webapp/pull/1077) at
  `96488974701a1ca6f9d9ed43148e46b5a86aeebf`, whose `docs/adr/` adds `1011`.
  `max(every number seen) + 1` is therefore `1014`. The four pool-mirror cells
  in `docs/adr/README.md` advance `1014` → `1015`; no cell is lowered.
- **Consumers:** `apps/web/src/test/integration/admin-plan-list.test.ts`
- Relates to: [ADR-1013](ADR-1013-op145-admin-plan-list-externalrefs-pin.md)
  (the pin this closes the gap in), [ADR-1009](ADR-1009-admin-plan-list-externalrefs-response-shape.md)
  (the decision), ADR-1008 (the neighbouring §9.3 RED pack), ADR-0300 (number
  allocation).

## Context

ADR-1013 pins the **wire** shape of `GET /api/v1/admin/plans`: a served ref's
sorted key set is exactly `["env", "id", "kind", "provider"]` and a recursive
sweep names any `_id`/`meta` path. Its mutation probe attaches a `meta` to the
served body, so those assertions bite when a banned key is already on the wire.

The shipped seed cannot express the other half. `seedPlans` parses its
catalogue through `planCatalogueSchema`, whose `externalRefSchema`
(`apps/web/src/server/plans/plans.ts:68-73`) declares exactly four keys and
therefore **strips** any fifth key on the way in. Every document in that suite
is stored without a `meta`, so the regression ADR-1013 itself names — "a future
widening of `externalRefSchema` would re-expose `meta`" — is invisible to it:
with `externalRefSchema` relaxed to `.passthrough()`, the shipped five cases
stay green.

Measured on the merged tree `a4e4b2f4` before this record: a case that stores a
ref carrying `meta` (inserted into the collection directly, since the seed path
parses) is satisfiable and green, and it is the _only_ case that reddens under
the `.passthrough()` mutation. The gap was therefore a missing fixture shape,
not a missing assertion.

## Decision

One added case in `apps/web/src/test/integration/admin-plan-list.test.ts` — the
five ADR-1013 cases stay byte-identical, and the file's `bannedKeyPaths` sweep
is reused rather than duplicated:

- **I6 — the stored extra is stripped.** A third active tier (`probe-meta`,
  `tierRank: 2`, price `probe-meta-inr`) is inserted into `plans` with
  `externalRefs[0]` equal to the schema's four values **plus**
  `meta: { linkedAt: "stored" }`, cast through `unknown` (the `plan` factory is
  a plain-object builder, so no parse rejects the extra key). The case then
  asserts, in order:
  1. an **anti-vacuity guard** reads the document back from the collection and
     requires the stored ref to carry `meta` — a strip that happened on the way
     _in_ would otherwise make every later assertion vacuous;
  2. the admin list answers `200` and serves the `probe-meta` tier with its
     `probe-meta-inr` price;
  3. `Object.keys(ref).sort()` deep-equals `["env", "id", "kind", "provider"]`;
  4. the ref deep-equals the four seeded values, so a stripped-but-altered ref
     also fails;
  5. `bannedKeyPaths(body)` is `[]` over the whole body, so the failure names
     the offending path for any `_id`/`meta` at any depth.

The inserted tier is deleted in the describe's `afterAll`, so it cannot leak
into the five shipped cases (in particular I2's whole-body sweep) — including on
a failing run, which is what keeps the mutation probe to exactly one red case.

## Evidence

- **Green on arrival** at `a4e4b2f4` — focused
  `pnpm exec vitest run --project integration apps/web/src/test/integration/admin-plan-list.test.ts`
  → `1 passed (1)`, **6 passed (6)**.
- **Mutation probe, direction 1** — `externalRefSchema`
  (`apps/web/src/server/plans/plans.ts:68-73`) relaxed to `.passthrough()`,
  focused run → **1 failed | 5 passed (6)**, the single failure being I6:

  ```
  AssertionError: a served externalRef must carry exactly the schema §14.1
  keys, even when the stored ref carries a `meta`: expected
  [ 'env', 'id', 'kind', 'meta', …(1) ] to deeply equal
  [ 'env', 'id', 'kind', 'provider' ]
  ```

  The five ADR-1013 cases stayed green in the same run — the finding restated
  as evidence.

- **Direction 2** — `git checkout -- apps/web/src/server/plans/plans.ts`
  restored the file; `sha256sum` is
  `b65032e8fbb2d04fedc24bc75b9398d494a9813e347d7d146d5a64fe5e0f1981` before and
  after, and the focused run is back to **6 passed (6)**.
- Gates on this branch: `tsc -p apps/web/tsconfig.json --noEmit` exit 0 (no
  errors), `eslint` exit 0 on the changed file, `prettier --check` clean, ADR
  guards green.

## Assumptions

- **A stored `meta` is reachable only outside the seed path** with today's
  schema, so the fixture writes the collection directly. That is the state a
  widened `externalRefSchema`, a migration or a hand fix would leave behind, and
  it is the state the strip layer has to survive.
- **The fixture's own storage is asserted, not assumed.** Without the
  read-back guard the case could pass on a response that never saw the extra
  key; the guard makes the pin self-verifying.
- **No new contract.** This record decides nothing about the response shape —
  ADR-1009 already did. It records the pin upgrade and its discrimination.

## Consequences

- A widening of `externalRefSchema` (or a handler that bypasses the response
  schema) now breaks I6 with the offending key name and, through the sweep, the
  offending path. Before this record no case failed.
- A future change that makes the seed path store extras, or that moves the
  strip layer, reddens I6 rather than silently hollowing it out.
- The suite no longer depends on the shipped seed alone for its discrimination:
  a green-run fixture (`probe-meta`) carries the key the ban is about.

## Alternatives

- **Seed the third tier through `seedPlans` and cast it.** Rejected: the seed
  parses, so the extra key never reaches the collection and the case would be
  green in both mutation directions — the very defect this card closes.
- **Amend ADR-1013 in place.** Rejected: `1013` is a committed record on the
  trunk whose five cases stay byte-identical, and a pool number is consumed
  once. The delta is a new decision about fixture fidelity, so it gets its own
  record.
- **Assert only the key set, without the read-back guard.** Rejected: the case
  would then be satisfiable by a response that never carried the extra key, and
  the pin could rot into a tautology without any test going red.
