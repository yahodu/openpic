# ADR-1005 — OP-142: contract conformance, OpenAPI generation and the security regression suite

- **Status:** Accepted (RED pin) · **Date:** 2026-12-02
- **Card:** RED `t_c150da56` (openpic-webapp-testcase-writer); the GREEN it unblocks is `t_66feed4c` · **Branch:** `OP-142-task-contract-conformance-suite` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_c150da56`
- **Lane:** board-wide / process (quality gates) · **Consumes:** `1005` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18) and `1004` is [ADR-1004](ADR-1004-op141-whatsapp-probe-and-push-token-stubs.md)'s. The four `Next free` cells that read `1005` advance to `1006`; no cell is lowered and no range is re-cut
- **Spec sources:** `docs/API Contract.md` §0.3 (credential surfaces), §0.6 (error envelope), §0.9 (idempotency), §0.11 (rate classes), §0.12 (response headers), §0.15 (never-return policy), §1–§10 (the route surface), §10.2 (cron jobs); `apps/web/src/server/http/respond.ts` (`SECURITY_HEADERS`); `packages/contracts/src/security/neverReturn.ts` (`findForbiddenFields`); `packages/contracts/src/errors.ts` (`apiErrorSchema`); `apps/web/vercel.json` (`crons`)
- **Consumers:** `apps/web/src/test/unit/route-registry-completeness.test.ts`, `apps/web/src/test/unit/openapi-document.test.ts`, `apps/web/src/test/unit/contract-response-guard.test.ts`, `apps/web/src/test/unit/eslint/process-env-boundary.test.ts`, `apps/web/src/test/integration/route-registry-conformance.test.ts`, `apps/web/src/test/integration/cron-registry-conformance.test.ts`, `apps/web/src/test/helpers/secret-patterns.ts`, `apps/web/e2e/log-hygiene.ts`, `apps/web/e2e/contract-journey.ts`, `apps/web/e2e/contract-organizer-journey.spec.ts`, `apps/web/e2e/contract-attendee-journey.spec.ts`, `apps/web/e2e/contract-log-hygiene.spec.ts`
- **Relates to:** [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's ledger row), [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) (the pool draw), [ADR-1004](ADR-1004-op141-whatsapp-probe-and-push-token-stubs.md) (the lane's preceding pin; its push-token routes are the live `tokenHash` never-return case this suite scans for), [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md) (the memory provider whose `signWebhook` the organizer journey signs with)

## Context

Every route under `apps/web/src/app/api/v1` implements a section of
`docs/API Contract.md`, and until this lane **nothing proved it**. Four gaps, each
measured on the branch base `d20dd4f6`:

1. **No registry.** Nothing recorded, per route, _who_ may call it, its rate
   class, whether it needs an `Idempotency-Key`, which contract section it
   implements, or its request/response schema. A new route could ship naked and
   every suite stayed green: `apps/web/src/test/integration` holds 171 files and
   not one enumerates the route tree.
2. **No machine document.** `docs/API Contract.md` is prose. Nothing generated an
   OpenAPI document and nothing compared one to the prose, so a client could not
   be generated from the contract and no drift was detectable.
3. **No cron equality.** `apps/web/vercel.json` holds 19 `crons` entries and is
   the only scheduler. A job whose path is missing from it never runs in
   production; an entry whose route file was deleted 404s forever. Both are
   silent. Nothing compared the two lists.
4. **No journey and no deployed-log gate.** The e2e suite pins each surface on
   its own (`billing-checkout`, `webhook-inbox`, `uploads-single-put`,
   `collaboration-invitations`, `liveness-selfie`, `attendee-gallery`,
   `attendee-claim`), but no spec walks the **composition** an organizer or an
   attendee actually walks — which is what a regression breaks first. And §0.15's
   redaction policy was only ever measured inside a vitest process that installs
   its own memory transport, never in the deployed `next start` that handles
   production-shaped traffic.

## Decision

**D1 — a single route registry, and a pure checker that judges it.**
`@/server/http/route-registry` exports the vocabularies (`AUTH_LABELS`,
`RATE_CLASSES`, `IDEMPOTENCY_MODES`), the `RouteRegistration` /
`RouteSourceFile` / `RegistryViolation` types, `routeTemplateFromFile(file)`
(`apps/web/src/app/api/v1/me/push-tokens/[tokenId]/route.ts` →
`/api/v1/me/push-tokens/:tokenId`), the pure `checkRouteRegistry({routes,
registrations})` and the real `ROUTE_REGISTRY`. The checker answers one
violation per drift with a stable `code` (`unregistered_route`,
`orphan_registration`, `missing_field`, `invalid_field_value`, `method_mismatch`,
`malformed_section`, `unexpected_request_schema`, `duplicate_registration`) and a
`detail` that **names the route** — a CI failure must say which route and which
field, not just "registry invalid". Route files outside `/api/v1` are ignored: the
tenant and auth surfaces belong to other lanes' contracts. A file whose basename
is not exactly `route.ts` has no template: `routeTemplateFromFile` answers `""`,
so a `_lib/*-route.ts` helper neither enters the `/api/v1` filter nor becomes an
`unregistered_route` violation — a suffix match would demand a registry entry for
two helpers that have no pipeline surface.

**D2 — the OpenAPI document is generated from the registry, and the committed
file is the drift gate.** `@/server/http/openapi` exports
`buildOpenApiDocument(registrations = ROUTE_REGISTRY)`, which answers an OpenAPI
**3.1.0** document whose `paths` are the colon templates converted to `{param}`
stencils with declared path parameters, whose every operation carries the `500`
`ApiError` reference, whose authenticating operations additionally carry `401`,
and whose `components.schemas.ApiError` is the §0.6 envelope (`error` required;
`code`, `message`, `requestId`, `retryable` required inside it; `details`
optional). `components.securitySchemes` names one scheme per §0.3 credential
surface: `sessionCookie` (cookie `better-auth.session_token`), `attendeeSession`
(cookie `op_att`), `internalSignature` (header `X-Signature`), `cronSecret`
(HTTP bearer) and `webhookSignature` (header, provider-specific name). A
registration's `auth` decides its operation `security`: `optional` and `test_only`
carry none, `user`/`attendee`/`admin` carry their cookie, `internal` carries both
internal schemes, `webhook` carries the signature. `docs/openapi.json` is
committed and the last case regenerates it; a drift fails CI, which is the only
way the document can be trusted.

**D3 — the registry's `section` is verified against the contract, and the
contract's `Idempotency-Key` rows are verified against the registry.** Two
directions, because each alone is vacuous: every non-null `section` must exist as
a `## N.N` heading in `docs/API Contract.md`, and every route §0.9 marks
`Idempotency-Key: REQUIRED` must declare `idempotency: "required"`. The one
contract-required route a later lane owns (`POST /admin/invitations`) is
filtered by _implementation_, not by an allowlist: a required route with no
registration is not judged here (the completeness case already reds if a file
exists without a registration), and both counters are asserted non-vacuous
(`≥ 100` cited sections, `≥ 12` required routes, `≥ 11` implemented).

**D4 — the cron registry equals `vercel.json`, in both directions.**
`@/server/jobs/cron-registry` exports `CRON_REGISTRY:
readonly {name, path, schedule}[]`. Equality is on the `path schedule` pairs, so a
typo in either list reds; the comparison asserts `≥ 19` scheduled entries first,
because two empty lists would otherwise satisfy an equality assertion. The
registry additionally has no duplicate path and every path names the last segment
as the job `name`, so a scheduled route cannot silently diverge from its
`defineCronJob({ name })`.

**D5 — two Playwright journeys over the memory providers, and the §0.12 headers
asserted as the journey walks.** `contract-organizer-journey.spec.ts` (E1) runs
sign-up → phone verification → workspace provisioning → checkout (`201`,
`incomplete`) → signed activation webhook → subscription `active` → create and
publish an event → presign/PUT/complete an upload → invite a co-organizer →
invitee signs up and accepts → the invitee reads the event. `contract-attendee-journey.spec.ts`
(E2) runs organizer publishes → attendee scans the slug → anonymous session →
biometric consent → liveness challenge → presign/PUT/submit selfie (`202`) →
seeded matches → gallery → `gallery:seen` → poll settled → sign-in from the same
jar → claim (`200`, empty list) → `GET /me/events` lists the event. Every
`/api/v1` response in both journeys is checked with `expectSecured`, which
asserts the §0.12 header set (each route group's Appendix E `cache-control`
exception named at the call site) and a `req_<ULID>` correlation id, so **§4's
"a sample of every route group" is a property of the journeys** (the `tenants`,
`billing`, `events`, `uploads`, `invitations`, `me`, `p`, `attendee` and
`webhooks` groups, plus the `test_only` `test-support` fixture, which is the one
surface excluded because §1 gives it no contract guarantee) rather than a
separate suite a lane can forget to run. The exact cadence of the attendee poll
is **not** re-pinned here:
`liveness-selfie` and `attendee-gallery` own `2000` and `60000`; the journey
pins the property a client depends on (an integral, positive interval).

**D6 — log hygiene needs a deployed-server read, so the e2e environment gets a
dump endpoint.** `GET /api/v1/__test__/logs` answers `200 { entries: LogEntry[] }`
only when `APP_ENV` is `test`/`e2e` and `404` everywhere else, mirroring the
existing OTP read-back route (the `__test__` segment is a private folder in Next,
so the public path is a rewrite onto `test-support/logs`). The mirror is on
**reachability**, not on the response shape: the OTP route answers with a bare
`Response.json` and so carries no §0.12 headers, while the dump goes through the
response pipeline (`jsonResponse`) like every `/api/v1` handler, which is why
E3 can and does assert `expectSecured` on it. That difference is deliberate — a
route that bypassed the pipeline would also bypass the `x-request-id` and the
`no-store` directive the log dump must have. E3
(`contract-log-hygiene.spec.ts`) signs in, reads the dump, asserts the response's
own §0.12 headers, asserts the **entries are non-empty** (an endpoint that always
answered `[]` would otherwise satisfy "no secret in the logs" without measuring
anything), asserts no secret shape survived, and asserts the raw session cookie
the server itself issued and the account's own address are absent — named
explicitly, so a failure says which value leaked and not only which pattern
matched. The pattern list moved to `apps/web/src/test/helpers/secret-patterns.ts`
so the vitest helper (`expectNoSecretsInLogs`) and the Playwright helper scan for
exactly the same shapes.

**D7 — one never-return guard, and the §6 lint inventory completed.**
`@/test/helpers/contract-response` exports `expectContractResponse(response,
body)`, which asserts the §0.12 headers (the JSON content type only when the
status allows a body), runs `findForbiddenFields(body)` for a success body, and
requires the `apiErrorSchema` envelope for `status >= 400`. The body is a
**required** second argument, because the helper is synchronous and cannot read a
`Response` body; a call that omitted it could only be satisfied by an
implementation that guessed, and the same response object would then have to pass
one case and fail the next. A body-less status (`204`, `304`) is spelled
`undefined`. It is a test utility,
so the GREEN writes it; `contract-response-guard.test.ts` pins its discrimination
over hand-built responses, including the live case (`tokenHash` is in
`ALWAYS_FORBIDDEN_KEYS`, which is why the push-token endpoints store a hash and
never return it). §6's fourth boundary — "no `process.env` outside
`src/server/config`" — had no behavioural pin while its three siblings did
(`no-direct-collection-access`, `no-direct-vendor-adapter-import`, the dunning C6
rule), so `process-env-boundary.test.ts` resolves the real flat config for a
production source, the config directory and a spec, and asserts the rule reports
exactly where it should.

**D8 — the registry is read, not restated.** No spec copies the route list: I1
enumerates files whose basename is **exactly** `route.ts` with a recursive read
and parses the exported handler names from each file, so a route added or a
handler exported without its method reds without a test edit, and a non-vacuous
counter (`≥ 134` files) makes an empty enumeration a failure rather than a green.
The enumeration is pinned against a re-derived exact-basename set, because the
tree also holds two `internal/cron/_lib/*-route.ts` helpers that a suffix match
would collect — a GREEN could then satisfy the completeness case by registering
helpers that have no pipeline surface.

## Evidence

Measured on this branch, cut from `origin/main` `d20dd4f6`; test files only, no
production change.

```text
probe (four minimal stubs, deleted before the commit)
  unit (4 files)          34 failed | 9 passed (43)
  integration (2 files)    8 failed | 3 passed (11)   e.g. "expected 0 to be >= 134",
                                                      "expected [] to deeply equal […(19)]"
  tsc -p apps/web/tsconfig.json --noEmit      exit 0  (the specs are type-correct)
RED (stubs removed)
  unit focused (3 files)   3 files, "no tests": Cannot find package
                           '@/server/http/route-registry', '@/server/http/openapi',
                           '@/test/helpers/contract-response'
  whole unit               3 failed | 221 passed (224) files; 3991 passed | 3 skipped
  adr guards               12 files / 477 passed
```

The e2e RED was measured against a real `next build` (standalone server) with
the four stubs present, `TMPDIR=/root/tmp-mongo npx playwright test -c
apps/web/playwright.config.ts --project api -g "contract conformance"`:

```text
E1 organizer journey   1 failed
E2 attendee journey    1 failed
E3 log hygiene         1 failed
  Error: /api/v1/__test__/logs must serve the captured log entries in APP_ENV=e2e
  Expected: 200   Received: 404
```

That is the only red in the e2e layer, and it is the right one: both journeys
walk their **whole** product path — sign-up, phone, workspace, checkout, webhook,
subscription, event, upload, invite, accept for E1; landing, session, consent,
liveness, selfie, gallery, `gallery:seen`, poll, claim, `/me/events` for E2 — and
fail only when they reach the §8 dump endpoint the GREEN has to add. Two header
findings from that run shaped D5 and are worth recording: the public landing
legitimately answers `cache-control: private, max-age=30` (a §0.12 Appendix E
exception), and the `test_only` `test-support` fixture carries no §0.12 headers at
all, so the gate names the exception per call and excludes the fixture.

The 9 unit and 3 integration passes under the probe are **by construction** and
named here rather than claimed as red: the no-op guard stub satisfies the five
"accepts a clean response" arms; the empty registry satisfies "carries exactly one
registration per route file" and "has no duplicate path"; and the two cron cases
that read `vercel.json` alone ("never schedules a path that has no route file",
"the config file exists") are true of the repository and not of the registry.
Every other case reds on its own cause at assertion level, not at import.

## Review round 1 — fixes applied to this pin

The reviewer reproduced the whole RED independently (same counts, `tsc` clean
apart from the three missing modules, `prettier`/`eslint` clean, E1–E3 red only at
the dump) and found five defects in the pin itself. All five are fixed in this
round, test-only:

- **U3 could not be satisfied.** With the documented optional second argument,
  six cases were unsatisfiable: five handed `expectContractResponse` a response
  only, so line 82 (`{ id }`, must not throw) and line 122 (`{ tokenHash }`, must
  throw) passed identical arguments, and a synchronous `void` helper cannot read a
  `Response` body. Measured by the reviewer with a per-contract helper:
  `6 failed | 5 passed (11)`. The body is now a **required** argument (D7) and
  every case passes it; a `204` passes `undefined`.
- **The "missing `cache-control`" fixture still carried it.** `securedResponse`
  spread `SECURED_HEADERS` first, so an override map cannot delete a key. The
  fixture now takes an `omit` list and deletes after the merge.
- **I1 over-collected two helpers.** The enumeration matched the `route.ts`
  suffix, which also returns `internal/cron/_lib/run-cron-route.ts` and
  `run-billing-cron-route.ts` (137 matches, 135 route files), and nothing pinned
  the exclusion — a GREEN could have registered both. U1 now pins
  `routeTemplateFromFile` answering `""` for a non-`route.ts` basename, the
  checker ignores such an input, and I1 re-derives the exact-basename set.
- **I2's last case title claimed a duplicate check it did not make.** Re-titled to
  what it asserts — one registry entry per scheduled path — and given the
  non-vacuous `≥ 19` counter.
- **Branch name.** This record and its ledger row named the dispatcher's
  `wt/t_c150da56`; the PR head is `OP-142-task-contract-conformance-suite`.

E3's `expectSecured` on a route that mirrors the OTP read-back is deliberate and
recorded in D6: the precedent is reachability, not response shape.

## GREEN implementation (t_66feed4c)

The GREEN implements D1–D8 with these files:

- `apps/web/src/server/http/route-registry.ts` — the vocabularies, the types,
  `routeTemplateFromFile`, `checkRouteRegistry` and `ROUTE_REGISTRY` (135
  registrations, one per `route.ts`, data table plus a one-line `entry()`
  helper).
- `apps/web/src/server/http/openapi.ts` and the committed `docs/openapi.json` —
  the document generated from the registry; `ApiError` comes from
  `z.toJSONSchema(apiErrorSchema)` (zod 4's own generator, so no new
  dependency), with the root `$schema` marker dropped.
- `apps/web/src/server/jobs/cron-registry.ts` — the 19 `vercel.json` pairs.
- `apps/web/src/test/helpers/contract-response.ts` — `expectContractResponse`.
- `apps/web/src/server/logging/process-capture.ts`,
  `apps/web/src/app/api/v1/test-support/logs/route.ts` and the rewrite in
  `next.config.ts` — the §8 dump; `createLoggerFromEnv` attaches the capture only
  when `isTestSurfaceEnabled(config.app.env)` (the predicate moved to
  `config/env.ts`, which `auth/test-route.ts` now delegates to, so `logging`
  keeps importing the config layer and the façade stays the only logging module
  a non-logging source may import).

Registry decisions the tests do not pin, recorded so they are not silent:

- **One entry per route module, one `rateClass` per entry.** A module that
  serves `GET` and `POST` (e.g. `/me/push-tokens`) declares the class of the
  write stage; the type has one field, so the read/write split of §0.11 is
  coarsened rather than modelled.
- **`/api/v1/me/data-requests` records `write.normal`.** The route's own limiter
  keys `compliance.dsr`, which is §8.1's 5/day principal allowance and **not** a
  §0.11 table row; `RATE_CLASSES` is pinned to exactly that table (plus `none`),
  so the registry records the documented class for a POST and the stricter
  limiter stays the route's.
- **Sections are the route module's own first citation** that resolves to a
  `## N.N` heading. Nine modules needed a different section because their first
  citation was a level-3 heading, an absent one, or another surface: `health`/`health/ready` → §0.2 (operational probes, no contract
  section), `internal/worker/*` and `internal/media/derivative-complete` → §10.3,
  `internal/domain-events` → §7.7, `uploads/config` → §5.1,
  `p/events/{slug}/selfies` → §6.3, event members → §4.3.
- **`response` and `body` are `z.unknown()` placeholders.** The success body is
  typed where it is produced (`defineRoute.response`); the registry proves the
  field exists and the document publishes the shared error surface (D2). Per-route
  JSON schemas are a follow-up.
- **A duplicate is reported only between otherwise-complete registrations.** The
  U1 missing-field fixture declares two incomplete entries for one route and
  expects exactly the two `missing_field` violations, so an incomplete entry reds
  on its own cause and does not also red as a duplicate.

Evidence measured in the GREEN worktree (`t_c150da56`, branch
`OP-142-task-contract-conformance-suite`):

```text
unit               224 files / 4033 passed, 3 skipped
focused integration  2 files / 12 passed
tsc -p (root, contracts, apps/web)  exit 0
eslint (changed files)              0 errors (4 security warnings)
prettier --check                    clean
e2e --project api -g "contract conformance"
  E1 organizer journey              passed
  E2 attendee journey               passed
  E3 log hygiene                    passed
```

## Open items and out of scope

- **Per-file adoption of the guard is not swept.** §3's ideal — "every
  integration test file imports `expectContractResponse`" — is not pinned: 77 of
  the 171 integration specs import a route module and 3 scan a body with
  `findForbiddenFields`, so a per-file import gate would demand ~150 call-site
  edits inside one GREEN and would fail every untouched spec for a reason that is
  not its own. The guard's discrimination is pinned (D7) and the journeys use
  `expectSecured`; the sweep is recorded here as the follow-up that makes the
  guard global.
- **Two contract values are not asserted as the prose words them.** §0.12's
  prose differs from the shipped `referrer-policy` and
  `strict-transport-security` values; `expectSecured` pins the **shipped** values
  (`respond.ts`, already pinned by `http-pipeline.test.ts`), because a gate that
  contradicts another pin cannot be satisfied. The divergence stays an open
  documentation item, not a silent choice.
- **Routes outside `/api/v1`** (Better Auth's `/api/auth/**`, `/api/v1/echo` is
  inside) are outside the registry: their contract is the auth library's.
- **Not tested:** OpenAPI client generation (no generator in the repo), the
  registry's rate-class _enforcement_ (the limiter is a separate seam), and a
  `vercel.json` entry whose schedule the platform rejects.
