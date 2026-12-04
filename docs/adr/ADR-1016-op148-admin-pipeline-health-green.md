# ADR-1016 — OP-148 pipeline health, requeue and face-model registry (GREEN)

- Status: Accepted (GREEN implementation)
- Date: 2026-12-04
- Card: `t_2359e2d7` (GREEN of RED `t_f7bf76a7` / ADR-1015), lane `7-Admin`, epic
  `Admin Pipeline`
- Branch: `OP-148-feature-admin-pipeline-health-red` (one squash carries the pins,
  ADR-1015, this record and the implementation; worktree
  `/root/openpic/openpic-webapp/.worktrees/t_f7bf76a7`)
- Number: **pool draw `1016`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and the three
  `Next free` cells that mirror the pool read `1016` at this base). They advance
  `1016` → `1017`.
- **Consumers:** the seven modules ADR-1015 named —
  `apps/web/src/server/admin/face-model-coverage.ts`,
  `apps/web/src/server/admin/worker-health.ts`,
  `apps/web/src/app/api/v1/admin/pipeline/health/route.ts`,
  `apps/web/src/app/api/v1/admin/pipeline/requeue/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/[modelKey]/route.ts`,
  `apps/web/src/app/api/v1/admin/face-models/[modelKey]/promote/route.ts` — plus
  `apps/web/src/server/admin/face-models.ts` (the registry's stored/wire shape),
  `apps/web/src/server/queue/work-queue.ts` (`stats(queueKey)`), the two queue
  adapters, `apps/web/src/server/queue/enqueue-work.ts` (`session`),
  `apps/web/src/server/http/route-registry.ts`, `packages/contracts/src/errors.ts`,
  `apps/web/src/server/http/catalog.ts`, `apps/web/src/server/audit/audit-log.ts`,
  `apps/web/src/server/admin/define-admin-mutation.ts` and `docs/openapi.json`.

## Context

ADR-1015 pinned the executable contract of contract §9.6 and named three
consequences the GREEN had to answer, each measured there rather than
discovered here:

1. `backfill_incomplete` is not in the `packages/contracts` catalogue, so the
   promotion's `409` would surface as `500` until an append-only code and
   transport row land.
2. `enqueueWork` wrote `processing.queueRef` **without** the caller's session,
   so the requeue would deadlock inside `defineAdminMutation`'s transaction on a
   row the same transaction had just written (measured as a 30 s hang).
3. Every registry and promotion response must strip `_id` (§0.15), and the
   settings read cache must be invalidated or the next heartbeat keeps the old
   `activeSpaceKey`.

The 33 pins are untouched: no test, mock, fixture or factory is in this diff.

## Decision

**D1 — the queue port answers its own backlog.** `WorkQueue` gains
`stats(queueKey): Promise<QueueStats>` returning `{ depth, oldestEnqueuedAt }`.
The memory adapter counts entries that are neither acked nor in flight (a
delayed `nack` is still backlog) and reports the earliest envelope
`enqueuedAt`; the Upstash adapter reads `LLEN` and `LINDEX key -1` (LPUSH head /
RPOP tail makes the last element the next to be claimed) and parses that
payload's envelope. The adapters stay clock-free — the route turns
`oldestEnqueuedAt` into `oldestAgeSeconds` — so the port has one clock, not two.

**D2 — `enqueueWork` takes the caller's transaction.** One optional `session`
carries the `processing.queueRef` write into `defineAdminMutation`'s
transaction, which removes the measured deadlock and keeps the requeue's reset
and pointer one atomic unit. Existing callers are unaffected (the option is
absent for them).

**D3 — the requeue is bounded by eligibility, not by "not done".** `scope:
"event"` selects only that event's `processing.status: "failed"` rows and its
`processing` rows whose `processing.leaseExpiresAt` already lapsed, takes at
most `limit`, resets each through the shipped `resetProcessingForReprocess` and
re-enqueues it on its own priority's queue. Writes go through `platformRepo`
with the row's own `tenantId` in the envelope, because a `stalled` requeue
spans tenants and `tenantRepo` would stamp one tenant onto every row.

**D4 — one dead-letter definition, shared by both surfaces.** §18.2's retries
are bounded, so a `failed` row with `attempts >= maxAttempts` can never run
again: that is `work.deadLettered` **and** the `dead_letter` scope's set.
`stalled` is the lapsed-lease `processing` set across events. Both are
implemented because §9.6's body names all three scopes; neither is pinned by
the pack (ADR-1015's out-of-scope list) and both are recorded as residuals.

**D5 — the append-only code.** `ADMIN_PIPELINE_ERROR_CODES =
["backfill_incomplete"]` is appended to `packages/contracts/src/errors.ts`
(`API_ERROR_CODES`, `AppErrorCode`) and transported from
`ADMIN_PIPELINE_ERROR_TRANSPORT` (`409`, non-retryable), so the refusal answers
the §0.6 envelope with `details { coveragePercent, required: 99.9 }`.

**D6 — promotion writes one field, then invalidates the read cache.** The
route sets `platformSettings.face.activeSpaceKey` and the audit stamps only
(a missing singleton is created from `PLATFORM_SETTINGS_DEFAULTS` with the
switch applied, so a fresh deployment cannot answer `200` while the switch
stayed unset), then calls `invalidatePlatformSettings()` so the next heartbeat
— the fleet's only configuration channel (§10.3.2) — answers the new space.

**D7 — a threshold is not an index, structurally.** The registry `PATCH` body
is a strict object admitting `thresholds`, `status` and `reason` only, so
`spaceKey`, `vectorPath`, `vectorIndexName`, `dimensions` and `similarity` are
not merely ignored but refused (`422 validation_failed`). Reads and writes both
project through `faceModelWireRow`, which is also what keeps `_id` off the wire.

**D8 — the registry is a declared surface.** The five routes are registered in
`ROUTE_REGISTRY` (`admin` label, `admin` rate class, `§9.6`) and
`docs/openapi.json` is regenerated, because the registry tree check and the
OpenAPI drift gate both fail on an undeclared route. Audit target kinds
`pipeline` and `face_model` are appended to the two unions.

## Evidence

Measured at the RED head `57f6d7d8` with this diff applied: focused `7 passed (7)`
for the two unit pins and `26 passed (26)` for the four integration suites. Full
unit `238` files / `4265 passed | 3 skipped`; full integration and the §9.1 merge
gate are recorded on PR #1082 and in the card's completion metadata. `tsc` exit
0, `eslint` 0 errors, `prettier --check` clean, and the ten `adr-*` guards plus
the route-registry tree check and the OpenAPI drift gate green.

## Consequences

- An operator can read queue depth/age through the port that owns the broker,
  so a second provider cannot silently blank the health read.
- A requeue can no longer duplicate work: the eligibility filter is the
  contract, and a broker refusal leaves the row `queued` with no `queueRef` for
  the sweep (§18.1), exactly as the user-facing reprocess does.
- The promotion's switch now survives the settings cache, so a swap is visible
  to the fleet on its next heartbeat rather than 30 s later (or never).

## Residuals (handed to the next RED cycle, not implemented)

- §5's pause toggle: `settings.pipeline.pauseRequested` is read and published by
  the shipped heartbeat, but no admin write surface exists — §9.10's
  `PATCH /admin/settings` is a separate card and no pin covers it.
- `POST /admin/face-models` (registry creation) and the `status` happy path's
  lifecycle stamps (`activatedAt`/`retiredAt`) are unpinned and absent.
- `leases.lastSweepAt` answers `null`: no sweep-run record is stored anywhere
  (commented in the route as a `shortcut`).
- `vectorSearch.status` answers `"unknown"` always: no Atlas Admin API client
  exists in this app, so there is nothing to ask for an index's status.
- `sla.p95ProcessingMs` (in §9.6's example) is not served: nothing stores a
  processing-duration percentile yet.
- `work` counts `eventImages` only; `selfies` rows carry the same `processing`
  sub-document and would need a second pair of counts.

## Alternatives

- **A second queue-stats module reading the outbox directly** — rejected: only
  an adapter knows its broker's shape, and the port already exists for exactly
  that reason.
- **Requoting `enqueueWork`'s body inside the route to avoid the deadlock** —
  rejected: it duplicates the §10.4 envelope construction the module owns and
  would let a caller smuggle a payload onto the broker.
- **Serving `status: "unknown"` by omitting the block** — rejected: §9.6's body
  carries it, and the test pins its four keys.
