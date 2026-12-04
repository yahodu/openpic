# ADR-1015 — OP-148 pipeline health, requeue and face-model registry (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-04
- Card: `t_f7bf76a7` (RED) → `t_2359e2d7` (GREEN), lane `7-Admin`, epic
  `Admin Pipeline`
- Branch: `OP-148-feature-admin-pipeline-health-red` (from `wt/t_f7bf76a7`)
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_f7bf76a7`
- Number: **pool draw `1015`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and the four
  pool-mirror cells read `1015` at this base). They advance `1015` → `1016`.
- **Consumers:** `apps/web/src/test/unit/admin-face-model-coverage.test.ts`,
  `apps/web/src/test/unit/admin-worker-health.test.ts`,
  `apps/web/src/test/integration/admin-pipeline-health.test.ts`,
  `apps/web/src/test/integration/admin-pipeline-requeue.test.ts`,
  `apps/web/src/test/integration/admin-face-model-registry.test.ts`,
  `apps/web/src/test/integration/admin-face-model-promotion.test.ts`,
  `apps/web/src/test/factories/face-model.ts` — and the modules the GREEN owes:
  `apps/web/src/server/admin/face-model-coverage.ts`,
  `apps/web/src/server/admin/worker-health.ts`,
  `apps/web/src/app/api/v1/admin/pipeline/health/route.ts`,
  `apps/web/src/app/api/v1/admin/pipeline/requeue/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/[modelKey]/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/[modelKey]/promote/route.ts`

## Context

Contract §9.6 is the operator's whole view of the pipeline, and it carries three
sentences that are easy to implement in a way that silently breaks the platform:

- **`GET /admin/pipeline/health`** must answer per-queue depth/age, one row per
  worker with a status, the work tally, the lease state, the SLA thresholds and
  the vector-search space. §10.3.2 supplies the only worker rule: _"Missing
  heartbeats for > 3 intervals surface in `/admin/pipeline/health`"_ — and the
  heartbeat runs every **30 s**.
- **`POST /admin/pipeline/requeue`** is `{ scope, eventId?, limit, reason }` →
  `202 { requeuedCount }`, and the story's acceptance criterion is negative:
  _"Requeue is bounded and audited."_ A retry that also re-enqueues a `queued`
  row, a row a worker still holds, or another event's rows multiplies the
  backlog instead of draining it.
- **`POST /admin/face-models/{modelKey}/promote`** flips
  `platformSettings.face.activeSpaceKey` — _"This single field is the entire
  production switch for a model swap"_ — and is guarded by backfill coverage
  `≥ 99.9 %`, refusing `409 backfill_incomplete` with `details.coveragePercent`.
  The worker learns the switch only through the heartbeat response (§10.3.2),
  so a promotion that does not invalidate the settings read cache swaps the
  dashboard and leaves the fleet embedding into the old space.

`faceModels` and `imageFaces` are documented (schema §17.2/§17.3) but neither is
in `COLLECTIONS`, no `/admin/pipeline/**` or `/admin/face-models/**` route
exists, `WorkQueue` has no `stats(queueKey)`, and `backfill_incomplete` is **not
in the `packages/contracts` error catalogue** even though Appendix A.9 names it.
This record pins the RED half; it creates no production module and changes no
production file.

## Decision

**D1 — two pure modules carry the arithmetic and the classification.**
`server/admin/face-model-coverage.ts` exports
`PROMOTION_COVERAGE_THRESHOLD_PERCENT` (`99.9`), `backfillCoveragePercent(covered, total)`
and `meetsPromotionCoverage(percent)`.
`server/admin/worker-health.ts` exports `HEARTBEAT_INTERVAL_SECONDS` (`30`),
`MISSED_INTERVALS_BEFORE_UNHEALTHY` (`3`) and
`classifyWorkerHealth(lastSeenAt, now): "healthy" | "unhealthy"`. Both are pure
— no clock, no database — so the two rules the platform hangs on are testable
without a request.

**D2 — coverage is reported to two decimals and the gate uses that number.**
`backfillCoveragePercent(499, 500)` is `99.8`, `(1 999, 2 000)` is `99.95`,
`(1, 3)` is `33.33`. The `409` reports the same two-decimal number the gate
compares, so an operator can never read `99.9` in the refusal and be told the
threshold was not met for a reason the payload hides. The comparison is
**inclusive**: exactly `99.9` promotes (§9.6's own `≥`). An **empty**
collection answers `100`: a platform with no faces has nothing left to backfill,
so it cannot be locked out of seeding its first space. The rounding choice and
the empty-collection answer are this card's decisions; §9.6 names the threshold
and the payload key only.

**D3 — liveness is strictly "more than three intervals".** A heartbeat exactly
90 s old is `healthy`; 90 001 ms is `unhealthy`. §10.3.2's `>` is deliberate:
one late scheduling tick must not paint a worker red. A last-seen instant
**in the future** (clock skew between the worker host and the API) is `healthy`
— a negative age has missed nothing.

**D4 — the health body is §9.6's six blocks, keyed by the port.** `queues` holds
one entry per **physical** queue key (`q:selfie` first, `q:image` second),
read through `WorkQueue.stats(queueKey)` — the GREEN card's own addition — and
carries `{queueKey, priority, depth, oldestAgeSeconds, provider}`. `workers`
maps each `workerHeartbeats` row to `{workerId, lastHeartbeatAt, status}`, the
instant being the stored `lastSeenAt` in ISO form. `work` counts
`processing.status` values on the work rows; this record pins `queued` and
`processing` only, because `failedLast24h` and `deadLettered` have no
contractual definition. `leases.expiredAwaitingSweep` counts `processing` rows
whose `leaseExpiresAt` has lapsed. `sla` echoes
`platformSettings.pipeline.backlogWarnDepth`/`backlogWarnAgeMinutes` and reports
`breached: false` for a two-row, seconds-old backlog. `vectorSearch` names the
active space, the active registry row's `vectorIndexName`, `exactSearch` from
settings and `status: "unknown"` when no Atlas handle exists.
**The `queueKey` spelling is this card's decision**: §9.6's example labels the
queues `selfie`/`image`, but `stats(queueKey)` speaks the port's `QueueKey`, and
a dashboard that renamed the key would have to translate at the boundary for no
gain.

**D5 — the requeue is event-scoped and bounded by eligibility, not by count.**
For `scope: "event"`, the eligible rows are this event's `processing.status ===
"failed"` rows **and** this event's `processing` rows whose lease already
lapsed; `limit` caps how many of those are taken. Each is reset exactly as the
shipped reprocess reset does (`status: "queued"`, `attempts: 0`,
`leaseExpiresAt: null`, `workerId: null`) and enqueued on `q:image` with an
`event_image` envelope naming the row. A `queued` row, a row whose lease is
still live, a `done` row and another event's rows must be **byte-identical
afterwards** — that is the assertion set, so an implementation that re-enqueues
"everything not done" reds. **Deduced in the probe and worth the GREEN's
attention:** `enqueueWork` writes `processing.queueRef` **without** the
caller's session, so calling it inside `withTransaction` on a row the
transaction just wrote blocks on that row's lock until the transaction times out
(measured as a 30 s hang, then an aborted-transaction error). The route must
enqueue outside the transaction or write the pointer with the session.

**D6 — promotion confirmation, refusal and cache invalidation.**
`confirmSpaceKey` must equal the target row's `spaceKey`; a mismatch is
`422 validation_failed` before any read of coverage. Below 99.9 % the answer is
`409 backfill_incomplete` with `details: { coveragePercent, required: 99.9 }`
and **nothing moves** — the switch keeps its old value and no audit row is
written. At or above the threshold the switch moves, one audit row is written,
and the **next heartbeat answers the new space**: the probe confirmed that a
promotion which skips `invalidatePlatformSettings()` leaves the 30 s read cache
serving the old key, which is decisive — §10.3.2 makes the heartbeat the fleet's
only way to learn the swap.

**D7 — a threshold patch is registry-local.** `PATCH /admin/face-models/{modelKey}`
addresses the row by its `modelKey`, takes `{thresholds?, status?, reason}` and
leaves `spaceKey`, `vectorPath`, `vectorIndexName`, `dimensions`, `similarity`
and the whole `platformSettings` singleton unchanged; the Atlas vector index's
fields are fixed at creation (§17.2), so any of those moving is the rebuild
§9.6 forbids. The patch sends the complete `thresholds` object, so it is silent
on whether a partial object merges — that choice is the GREEN's. No `If-Match`:
§9.6 does not version the registry the way §9.4 versions the notification
catalogue.

**D8 — the wire rules every admin route already owes.** All five routes carry
the `admin` label: an anonymous caller is `401 authentication_required`, a
signed-in non-admin `403 forbidden` with `details.requiredRole: "admin"`, and
each refusal leaves the state untouched. The three mutations require `reason`
through `defineAdminMutation` (`422 reason_required`) and write exactly one
`audit_logs` row when admitted, none when refused. `_id` is never served
(§0.15) — the probe reddened on exactly that (`expected [ '_id' ] to deeply
equal []`) before the throwaway DTO stripped it — and the list envelope is
`{ data: FaceModel[] }`, the convention every admin catalogue route uses.

**D9 — `backfill_incomplete` must enter the error catalogue.** Appendix A.9
names it (`409`, non-retryable, `details { coveragePercent, required: 99.9 }`)
but `packages/contracts/src/errors.ts` does not declare it, so
`appError("backfill_incomplete")` throws a `TypeError` and the refusal surfaces
as `500 internal_error` (measured in the probe before the code was appended
temporarily). The GREEN owes the append-only code table entry plus its
transport row, exactly as `last_admin`, `price_amount_immutable` and
`template_variable_mismatch` were added.

## Measured RED

At the base head `8f155a78` (worktree `t_f7bf76a7`, `pnpm install
--frozen-lockfile --offline` first), the honest RED is new-module resolution:

- unit: `Cannot find package '@/server/admin/face-model-coverage'` and
  `'@/server/admin/worker-health'` — 2 files, no cases run;
- integration: the four suites fail to load on the five missing route modules;
- `tsc -p apps/web/tsconfig.json --noEmit`: `TS2307` on exactly the seven
  imports, no other diagnostic.

Re-measured after the two delivery commits (`eb0f4353` the pack, `8a9d7775` the
gitleaks allowlist), so these numbers describe the head a reviewer reads:

- `vitest run --project unit` (full project): **236 files passed, 2 failed** —
  the two failures are exactly the new specs, `Tests 4258 passed | 3 skipped`,
  so the pack costs the existing unit suite nothing;
- `vitest run --project integration <the four files>`: **4 files failed, no
  tests run**, each with `Cannot find package '@/app/api/v1/admin/…'`;
- the PR's `ci` job prints `TS2307` for exactly the seven modules
  (`face-models/[modelKey]/promote/route`, `face-models/route`,
  `face-models/[modelKey]/route`, `pipeline/health/route`,
  `pipeline/requeue/route`, `@/server/admin/face-model-coverage`,
  `@/server/admin/worker-health`) and nothing else; `lint`, `secret-scan`,
  `audit`, `env-changes`, both `validate-*` and CodeQL pass. `unit_test` and
  `test_coverage` fail with the same missing modules — the RED-by-design shape
  of ADR-0306.

Throwaway near-fix modules at the seven intended paths (deleted afterwards, no
stub left in the tree) read `7 passed (7)` unit and `26 passed (26)` integration
across the four files, `tsc` exit 0 — so every one of the 33 cases is
satisfiable against a straightforward implementation of D1–D8. Two arms
reddened for real during that probe and are quoted because they are the ones a
plausible-but-wrong implementation hits: a registry DTO that served the stored
row verbatim was rejected by `expectContractResponse` (`the response body
carries a never-return field (§0.15): expected [ '_id' ] to deeply equal []`),
and a route body schema that declared `reason` itself answered
`validation_failed` where the wrapper owes `reason_required`. Afterwards
`git status --short` held only the seven new test files.

## Assumptions recorded

1. Two-decimal coverage, the inclusive gate and the empty-collection `100`
   (D2) — §9.6 decides the threshold only.
2. `queueKey` on the wire is the port's `QueueKey` (D4), not §9.6's display
   label.
3. `work.queued`/`work.processing` are `processing.status` counts over the work
   rows; the failed/dead-letter tallies are left to the GREEN.
4. A `confirmSpaceKey` mismatch is `422 validation_failed`; the contract says
   "must match" but names no code.
5. `PATCH` does not require `If-Match` (D7).
6. `backfill_incomplete` needs the catalogue entry (D9).

## Out of scope

- `scope: "dead_letter"` and `scope: "stalled"` — the contract gives no
  definition of a dead-letter set, and inventing one here would pin the wrong
  thing.
- The **pause toggle** (GREEN §5): the card's test list omits it, so it is
  unpinned; the GREEN may ship it or leave it, and a reviewer should not read
  its absence as a regression.
- `POST /admin/face-models` (create) and the `status` PATCH happy path; only the
  enum refusal and the threshold write are pinned.
- `work.failedLast24h`, `work.deadLettered`, `sla.p95ProcessingMs` and
  `vectorSearch.indexedFaceCount` values.
- e2e: the card's `e2e_api_playwright` list is empty and these are JSON routes
  with no server-component surface.

## Review round 1 corrections

The reviewer reproduced the RED at `0a50ca0f` and asked for three test-side
changes; no production module or contract decision moved, so D1–D9 stand
unchanged.

1. **The worker row is matched, not deep-equalled** (`admin-pipeline-health`,
   the I3 stale-heartbeat case). `toEqual` on `{workerId, lastHeartbeatAt,
status}` forbade the `inFlight` and `throughputPerMin` fields §9.6 itself
   serves (`docs/API Contract.md:3105-3106`) and the shipped heartbeat stores,
   so a contract-faithful route reddened. `toMatchObject` pins the three fields
   this card owns and lets the rest ride along; the docblock says so.
2. **Queue depth is baselined per queue key** (same file, the I3 depth case).
   The old case started from the whole in-memory outbox length and added 2,
   while `depth` is per queue key — the `q:selfie` arm even asserted `1` against
   an unfixed value. The case now reads the health body once before enqueueing
   and compares each key against its own baseline (`queueDepth(before, key) + n`),
   so a route is measured on what this case added, not on residue from other
   cases.
3. **The admitted threshold PATCH pins its audit row**
   (`admin-face-model-registry`). D8 and `defineAdminMutation` promise exactly
   one `audit_logs` row on an admitted mutation; requeue and promotion asserted
   it and the registry patch did not. The case now asserts
   `countDocuments({}) === 1` after the `platformSettings` byte comparison.

Re-measured after those edits: `tsc` still prints `TS2307` for exactly the seven
owed modules and no other diagnostic, the four integration files still fail to
load with no case run, and `prettier --check` is clean on the two edited specs.

## Consequences

The GREEN can build the five routes and the two pure modules from the six specs
alone; the fixtures (`makeFaceModel`, `makeShadowFaceModel`) state the §17.2 row
shape so the registry and the promotion read the same document. A refactor that
keeps the observable behaviour — a different rounding helper, a different DTO
module, a `stats` shape of its own — breaks none of the cases; a regression in
any of the guarded rules (the 99.9 boundary, the three-interval window, the
eligibility set, the cache invalidation, the `_id` strip) breaks exactly the
case that names it.
