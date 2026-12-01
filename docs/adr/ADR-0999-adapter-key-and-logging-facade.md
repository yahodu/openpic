# ADR-0999 — An adapter key is a vendor value declared once, and the logging façade exports no vendor transport

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** kanban card `t_1c1ba6d1` (decision); branch `OP-142-task-vendor-vocabulary-adr`, worktree `/root/openpic/openpic-webapp/.worktrees/env-provider-decoupling`, off `origin/main` (the ADR-0998 squash)
- **Lane:** board-wide / process · **Consumes:** `0999` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). The four pool-mirror cells that read `0999` (`board-wide / process`, `OP-129 attendee identity lane`, `OP-136 jobs lane`, `unallocated (future lanes)`) advance to `1000`; no cell is lowered and no range is re-cut
- **Supersedes:** [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) §Decision **D5**'s two recorded live violations only: the `PaymentProviderKey` domain type and the `betterStackTransport` / `BetterStackTransportOptions` re-export. D1–D4, D6 and D7 stand, and so does D5's separate requirement that `MessageTransport` gain a `verifyWebhook` seam
- **Relates to:** [ADR-0001](ADR-0001-ports-and-adapters.md), `docs/CONVENTIONS.md` §6 and §7, [ADR-0380](ADR-0380-op105-payment-provider-port-red.md)/[ADR-0381](ADR-0381-op105-payment-provider-cashfree-adapter-green.md), [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md) §4, [ADR-0388](ADR-0388-op105-vendor-adapter-import-boundary-pin.md)/[ADR-0389](ADR-0389-op105-vendor-adapter-import-boundary-green.md), [ADR-0440](ADR-0440-op108-webhook-inbox-red.md)/[ADR-0441](ADR-0441-op108-webhook-inbox-green.md), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md)

## Context

[ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) §Decision **D5** requires vendor
vocabulary to stay out of domain types and out of public façade barrels. It recorded two live
violations and refused to fix them there, because both are stored or consumer-visible shapes and the
fix is a contract change. This record takes those two decisions. Every number below is measured on
2026-11-30 at `origin/main` `cd917fd0` plus `cf6e8053` (the OP-142 tip), not asserted from intent.

### The persisted payment provider key

- `PaymentProviderKey` has exactly three references, all in
  `apps/web/src/server/payments/payment-provider.ts`: line 29 (the definition), line 75
  (`ProviderRef.provider`) and line 116 (`NormalizedProviderEvent.provider`).
- The same union is re-declared as `z.enum(["cashfree", "memory"])` in
  `apps/web/src/server/billing/one-time-charge.ts:30` and in
  `apps/web/src/app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts:105`.
- The plan catalogue stamps `provider: "cashfree"` in
  `apps/web/src/server/plans/plans.values.ts:52`, and `apps/web/src/server/plans/plans.ts` validates
  the field as `z.string().min(1)` (line 69), so the catalogue's own type does not admit the key.
- The stored value is compared with the deployment selector:
  `apps/web/src/server/billing/webhook-projection.ts:759` (`config.payments.provider !== row.provider`)
  and the inbox route `apps/web/src/app/api/v1/webhooks/[provider]/route.ts:128`
  (`config.payments.provider !== providerKey`).
- Two unique indexes key on `provider`: `provider_webhook_events_provider_event_unique`
  (`{provider, providerEventId}`) and `provider_webhook_events_provider_payload_unique`
  (`{provider, payloadHash}`), in `apps/web/src/server/db/indexes.ts`.
- `PAYMENT_PROVIDER` admitted `memory`, `stripe` and `cashfree`
  (`apps/web/src/server/config/env.ts:152`). ADR-0998 D2 (PR
  [#997](https://github.com/yahodu/openpic-webapp/pull/997), squash
  `1d45e4b5`) has since removed `stripe` — it built no adapter — so that line
  now carries `{ key: "PAYMENT_PROVIDER", values: ["memory", "cashfree"] }`
  (`apps/web/src/server/config/env.ts:152`, `docs/Configuration.md:92`).
- [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md) §4 already fixes what the value means:
  it names the **registered adapter**, so an e2e ref says `memory` and a simulated event is never
  attributed to a vendor that was not called.

So one union of two vendor literals is declared three times: the type and the two zod enums. The
port's docblock still claims no vendor appears in the module.

### The logging façade

- `apps/web/src/server/logging/index.ts` exports `betterStackTransport` (line 34) and
  `BetterStackTransportOptions` (line 20). An ESLint `no-restricted-imports` boundary forbids
  `**/server/logging/**` and `@/server/logging/*` for `apps/web/src/app/**` (line 119) and
  `apps/web/src/server/**` (line 141), so the façade is the only import an outside caller has.
- Two specs import the vendor factory from that façade:
  `apps/web/src/server/logging/transports/better-stack.test.ts` (through `../index`) and
  `apps/web/src/test/integration/logging-better-stack.test.ts`.

A caller that imports `betterStackTransport` from the façade builds a second, unselected transport
and bypasses `LOG_TRANSPORTS`, which is the one seam [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md)
**D6** counts as the swap cost for log shipping.

## Decision

**K1 — the logging façade exports no vendor transport.** `@/server/logging` must not export
`betterStackTransport` or `BetterStackTransportOptions`. The adapter is constructible only from
`server/logging/transports/better-stack` and from the `LOG_TRANSPORTS` selection inside
`server/logging/index.ts`. `LOG_TRANSPORTS` is therefore the only seam an outside caller has, which
is the seam D6 counts as the swap cost. After the change the two specs above import the factory
from `server/logging/transports/better-stack` directly; a spec is not an outside caller.

**K2 — the persisted provider key stays a vendor value (option (a)).** The stored value stays the
adapter key `"cashfree" | "memory"`. Option (b), a neutral stored value, is rejected because it is
**wrong**, not only expensive: the field is the discriminator of two unique indexes, it is compared
with `PAYMENT_PROVIDER`, and it is the only record of which adapter owns an opaque ref id
(`cf_sub_0001` is not self-describing). A neutral value would let two live adapters collide on one
dedupe key and would destroy provenance. [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md) §4
already fixes this meaning for `memory`. No migration and no wire change.

**K3 — one declaration, named for what it is.** The type is renamed `PaymentProviderKey` →
`PaymentAdapterKey`, because the value names the registered adapter (D2), not a domain concept. The
key set is declared exactly once, as a runtime constant tuple `PAYMENT_ADAPTER_KEYS` in the port, and
the two zod enums derive from it instead of restating the vendor literals. Today a PSP swap edits
three declarations of one union, which is a fifth edit point and a defect under D6.

**K4 — the rule keeps a documented exception.** `docs/CONVENTIONS.md` §7 gains one sentence: an
adapter key is a provider identifier by definition, like a currency code. It may appear in the port
that defines it, in the adapters, and in catalogue data. It never appears as a branch condition in a
service, a repository or a route handler.

## Consequences

- No migration and no wire change: every stored value, request body and response is unchanged
  (K2). The two unique indexes keep their keys, and provenance of an opaque ref id survives.
- A PSP swap edits the adapter directory, the composition root, the `config/env.ts` accessor,
  `.env.example` plus `docs/Configuration.md`, and now **one** key declaration instead of three
  (K3). That is D6's four edit points, with one declaration rather than three.
- Item 1 (K1) removes one bypass of `LOG_TRANSPORTS`: after the change, no outside caller can build
  a vendor transport that the selector did not choose.
- Four cards carry the work, each cut from the trunk after this record lands, because each changes
  the test-facing contract: the K1 GREEN card `t_02947910` and its pin `t_bb6b230a`; the K2–K4 GREEN
  card `t_d00d7931` and its pin `t_0735bb68`.
- Until they land, the violations stay on the record (K2–K4 name the files and lines), so the audit
  trail is not lost and the rule is reviewable before the code moves.
- **The stored plan ref's `provider` stays a free non-empty string (2026-11-30).** A stored plan's
  `prices[].externalRefs[].provider` remains `z.string().min(1)` — `externalRefSchema` at
  `apps/web/src/server/plans/plans.ts:68`, the field at `:69`. It is **not** narrowed to
  `PAYMENT_ADAPTER_KEYS` (`apps/web/src/server/payments/payment-provider.ts:34`), and
  `externalRefSchema` must not be tightened without a new record. Every line number below is
  measured on `origin/main` `1ddfd4fc`.
  The reason is the read contract. `planSchema` (`plans.ts:102`) is the production **read** gate for
  stored plan documents and it **throws** — `.parse`, never `safeParse` — at six sites:
  `apps/web/src/app/api/v1/plans/route.ts:64` (`GET /plans`),
  `apps/web/src/server/services/subscriptions/catalogue.ts:32` (checkout and upgrade price
  resolution), `apps/web/src/server/services/entitlements/service.ts:172`,
  `apps/web/src/server/services/entitlements/view.ts:242`,
  `apps/web/src/server/billing/webhook-projection.ts:572` (inside `grantRestoresLimit`, which runs in
  the grant-restore transaction) and
  `apps/web/src/app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts:176`. Narrowing this read
  schema would turn a future adapter-key change into an outage until every stored plan document is
  reseeded or migrated — `GET /plans`, plan and price resolution, entitlement reads and a webhook
  grant restore would fail for every tenant holding such a document — and K2 already says no
  migration is needed (`:73`).
  The write-time guarantee comes from CI plus the single writer, not from the schema. The pin at
  `apps/web/src/server/plans/plans-catalogue-adapter-key.test.ts:105` asserts that every `SEED_PLANS`
  stamp is a declared key, and `seedPlans()` is the only production writer of `COLLECTIONS.plans`:
  `apps/web/src/server/plans/seed-plans.ts:211` parses through `planCatalogueSchema` and `:218`
  upserts, while every other non-test touch of that collection is a read (`catalogue.ts:31`,
  `entitlements/service.ts:169`, `entitlements/view.ts:240`, `webhook-projection.ts:569`,
  `plans/route.ts:59`, the upgrade route `:173`).
  The asymmetry with billing is deliberate, not drift. `providerRefSchema` is tight — it declares
  `z.enum(PAYMENT_ADAPTER_KEYS)` at `apps/web/src/server/billing/one-time-charge.ts:30-:31` —
  because its value is compared and matched:
  `apps/web/src/server/billing/webhook-projection.ts:781` matches it with
  `$elemMatch: { provider: ref.provider, kind: "subscription", id: ref.id, env: ref.env }`, and
  `apps/web/src/server/billing/jobs/billing-reconcile.ts:150`, `:176` and `:209` read
  `row.ref.provider`. A plan ref's `provider` is provenance that no code reads: `soldPrice()` picks
  the ref by `kind === "plan"` and returns `ref.id` only
  (`apps/web/src/server/services/subscriptions/catalogue.ts:54`, `:58`), and the served projection
  never carries `externalRefs` (`apps/web/src/server/plans/plan-projection.ts:99`, contract §0.15).
  The forward rule: if a second writer of plan documents ever appears, enforce membership in a
  catalogue or input schema, or in a write guard — **never** in `planSchema`, which is the read gate.

## Rejected alternatives

- **Option (b), a neutral stored provider value** (`"psp"`, `"primary"`). Rejected in K2: it is
  wrong, not merely expensive — it collides the two unique indexes across live adapters and it
  destroys the provenance of an opaque ref id. A migration is the smaller objection.
- **Option (c) alone, a documented exception with no rename.** Rejected: it leaves the three
  declarations of one union in place, and it leaves the port's docblock claiming no vendor appears
  in the module. The rule would be documented and still broken in three files.
- **An alias, `export type PaymentProviderKey = PaymentAdapterKey`.** Rejected: two names for one
  key drift, and the rename touches three references, so the alias buys nothing and costs a second
  name to keep in sync.
- **A mapping table in the adapter** (neutral key → vendor key). Rejected: it is a second source of
  truth for a value that never changes, so it adds a failure mode without removing one.

## Review — round 1 of the four K1–K4 cards

This section records the round-1 review of the two pin cards and the two GREEN cards that carried
K1–K4. It appends to the decision and retracts nothing. Every figure below is measured by the
reviewer on `origin/main` `9eaede0f` (PR #1008), the trunk this append was cut from.

### The review rounds

- **The K1 pair — pin `t_bb6b230a`, GREEN `t_02947910`, PR [#999](https://github.com/yahodu/openpic-webapp/pull/999),
  squash `31cff1a2`.** Round-1 artifact review of the pin at head `bb08ced4` and of the GREEN at
  head `0c3d9474`: verdict **approved with findings** on both, and no `changes_requested` on either
  card. The reviewed head and the squash carry the same bytes on all five of the PR's paths.
- **The K2–K4 pair — pin `t_0735bb68`, GREEN `t_d00d7931`, PR [#1003](https://github.com/yahodu/openpic-webapp/pull/1003),
  squash `b8038387`.** Round-1 artifact review of the pin at head `83a94dc9` and of the GREEN at
  head `530a179a`: verdict **approved with findings** on both, and no `changes_requested` on either
  card. The reviewed head and the squash carry the same bytes on all eight of the PR's paths.

All four cards moved `review_requested` → `completed` on the board; none carries a
`changes_requested` event.

### What §Decision looks like on the trunk

- **K3, one declaration.** `PAYMENT_ADAPTER_KEYS` is declared once, in the port:
  `apps/web/src/server/payments/payment-provider.ts:34` is
  `export const PAYMENT_ADAPTER_KEYS = ["cashfree", "memory"] as const;`, and the type derives from
  it at `:37` as `export type PaymentAdapterKey = (typeof PAYMENT_ADAPTER_KEYS)[number];`. The two
  zod enums consume the constant instead of restating the vendor literals:
  `apps/web/src/server/billing/one-time-charge.ts:31` and
  `apps/web/src/app/api/v1/tenants/[tenantId]/billing/upgrade/route.ts:109`, both
  `provider: z.enum(PAYMENT_ADAPTER_KEYS),`. The same grep also prints the two import statements
  (`one-time-charge.ts:6`, `upgrade/route.ts:16`), one docblock mention
  (`payment-provider.ts:10`) and four lines of the colocated catalogue pin
  `apps/web/src/server/plans/plans-catalogue-adapter-key.test.ts`. That pin sits outside `src/test/`
  and is a spec, not a production site. Three production files carry the symbol.
- **K3, the legacy name is gone from production.** `PaymentProviderKey` has seven matching lines at
  `9eaede0f`, all under `apps/web/src/test/**` and none in `packages`:
  `test/helpers/payment-adapter-vocabulary.ts:33`, `:111`
  (`export const LEGACY_ADAPTER_KEY_TYPE_PATTERN = /\bPaymentProviderKey\b/;`) and `:302`;
  `test/unit/payment-adapter-key-declaration.test.ts:26`, `:69` and `:77` (the last writes a
  synthetic source file whose text restates the old type); and
  `test/unit/payment-adapter-key-type.test.ts:8`. The seven hits are docblocks, one scanner pattern
  and one synthetic source string, so a reader who greps sees the test tree only.
- **K1, the façade exports no vendor transport.** In `apps/web/src/server/logging/index.ts`,
  `betterStackTransport` appears exactly twice: the module-internal import at `:5`
  (`import { betterStackTransport } from "./transports/better-stack";`) and the `resolveTransport`
  arm at `:148` (`return betterStackTransport({`). No `export` statement names the factory or its
  options type.
- **K1, the boundary now covers every non-logging source.** `eslint.config.mjs:104`–`:145` is a new
  directory-independent `no-restricted-imports` object (`files: ["apps/web/src/**", "scripts/**"]`
  at `:113`) that denies the logging internals by module; PR #1008 landed it. The two broad
  patterns that the ledger row cites as `eslint.config.mjs:119` and `:141` now read `:161` and
  `:183`. Before that landing, `middleware.ts`, `instrumentation.ts` and `scripts/**` sat outside
  the boundary. This section does not edit the row: `docs/adr/README.md` stays as merged and the
  current lines are recorded here.

### §Context is a pre-change snapshot

`## Context` above describes the tree as it stood when the decision was taken, not the landed tree:
the three `payment-provider.ts` references at lines 29, 75 and 116, and the restated
`z.enum(["cashfree", "memory"])` sites at `one-time-charge.ts:30` and `upgrade/route.ts:105`. K3
removed all five. The record's own numbers are the historical evidence for the decision, not a live
inventory. **Nothing in `## Context` or `## Decision` is retracted.**

### Follow-ups routed by the reviews

Each card closes a measured residual of a landing above, and none reopens K1–K4. They are cited by
card id and PR only, because none of them mints an ADR number.

- `t_9197547f` — PR #1007: the vendor-literal scan's backtick gap and its comment false positive.
- `t_f8b59ea0` — PR #1005: the façade pin's star-export and aliased-type gap.
- `t_9cac6fad` — PR #1006: characterizes the plan catalogue's stamped `provider` as a declared
  adapter key.
- `t_ee23c794` — PR #1008: the logging import boundary now covers every non-logging source.
- `t_7283b22d` — PR #1014, squash `b4720fe4`: pins the façade's one-hop re-export path and names
  the classifier's fail-closed arm. The three boundaries the pin chose, and the residual its review
  routed, are recorded under "The one-hop pin, as landed" below.
- `t_a577de8e` and `t_6de6839d` — PR #1009 was open when this section was written: the scan's
  comment stripper is literal-blind, so a `/*` inside a string literal or a regex character class
  can hide a restated adapter key; `t_6de6839d` is its GREEN.

One recorded non-defect, so a future reader does not "fix" it: the scan's documented
`//`-immediately-after-`:` heuristic still treats a real comment written as `provider:// text` as
code, while removing the heuristic would reintroduce the `https://` false positive. Prettier makes
the shape unreachable in this repository. It is recorded and not routed.

### Status at the time of writing

At `9eaede0f`, four of the routed follow-ups have landed: `t_9cac6fad` (PR #1006, `641d8fd2`),
`t_f8b59ea0` (PR #1005, `f403779f`), `t_9197547f` (PR #1007, `43e4dba1`) and `t_ee23c794`
(PR #1008, `9eaede0f`). Two of the routed cards were still open at that trunk: `t_7283b22d` was
queued with no PR and has since landed as PR #1014, squash `b4720fe4` (see above), and the
scan-hardening pair (`t_a577de8e`, `t_6de6839d`) had not landed: PR #1009 was open and its GREEN was
queued.

PR #1003 was squash-merged with two accepted deviations from its card: the `PaymentProviderKey`
grep cannot print nothing, because the legacy name survives as test-tree prose and a scanner
pattern, and the vendor-literal grep is wider than the card's file list because it also covers the
colocated specs and the port docblock that the card itself asked for.

The five specs that pin K1–K4 read `5 passed (5)` files and `32 passed (32)` tests at `9eaede0f`.

### The one-hop pin, as landed

`t_7283b22d` landed as PR [#1014](https://github.com/yahodu/openpic-webapp/pull/1014), squash
`b4720fe4`, under the title `test(logging): OP-142 pin the facade against a one-hop re-export`. The
PR changed one path, `apps/web/src/server/logging/facade-exports.test.ts`, at `+183/−21`: tests
only, no production code, no `eslint.config.mjs`, and no ADR number, so the ledger and this
directory are unchanged. Every figure in this subsection is measured by the reviewer on
`origin/main` `3d931b78`.

- **The focused spec reads `6 passed (6)` at `b4720fe4`.** The six cases are the five original K1
  pins plus "cannot reach the vendor factory through a one-hop re-exported module". On the trunk
  above the same spec reads `7 passed (7)`, because a follow-up card has since added a case: six is
  the count this landing carries, not today's.
- **The whole `unit` project reads `212 passed (212)` files and `3706 passed | 3 skipped (3709)`;**
  `tsc -p apps/web/tsconfig.json --noEmit` exits 0, and `eslint` on the spec reads 0 errors and one
  `security/detect-non-literal-fs-filename` warning at both `8409c3bd` and `b4720fe4` — a delta of 0.

**1. K1 gains a sixth direction, scoped to one hop.** No module the façade re-exports with
`export … from "./…"` may contain `betterStackTransport`. The five original pins read only the
`index.ts` text, so a sibling bridge — `export { buildVendorTransport } from "./probe-bridge"` over a
module that re-exports the vendor factory — passed all five, measured before this landing with
`"buildVendorTransport" in logging === true`. The case collects every relative re-export specifier
of the façade, resolves `./x` to `<dir>/x.ts` and then `<dir>/x/index.ts`, asserts that every
specifier resolved, and asserts that no resolved source carries the factory name. It carries an
in-case control: the same predicate over the synthetic bridge must report exactly one offending
source, so a resolver that reads nothing cannot pass silently. A real one-hop bridge reds the case
with `expected [ './probe-bridge' ] to deeply equal []` while the other five K1 pins stay green.

**2. The type-only half stays out of scope, on the record.** A bridge that re-aliases
`BetterStackTransportOptions` cannot build a transport, so it is not pinned. `types.ts:114` declares
that interface rather than re-exporting it, and the façade's own `types.ts` declares the name, so
the factory name is the only determinate content rule for a re-exported module.

**3. The fail-closed classifier now names its arm.** `wideningExportStatementsOf` became
`wideningReportOf`, returning `{ starReExports, unrecognisedForms }`, and the case was renamed
"cannot widen its barrel through a star re-export or an unrecognised export form". The two arms are
reported apart because one shared list sent a reader hunting a star export that was not there.
Fail-closed behaviour is deliberately unchanged: an export form outside the alternation still fails
the case — `export async function probeWidened(): Promise<void> {}` reports `starReExports: []` and
`unrecognisedForms: [ 'export async function probeWidened(): Promise<void> {}' ]`.

**The residual its review routed.** The round-1 review of PR #1014 measured one hole of the same
class: a one-hop module that re-exports the vendor **module** by path
(`export * as vendor from "./transports/better-stack"` over
`export { vendor } from "./probe-bridge"`) still hands `vendor.betterStackTransport` to a caller
while the spec stays `6 passed (6)`. It is routed to card `t_e84d1217` (TEST), which landed as PR
[#1015](https://github.com/yahodu/openpic-webapp/pull/1015), squash `1ddfd4fc`: that landing adds
the seventh case.

### The extended one-hop pin, as landed

The aliased and extensioned arms that the earlier landing listed as residual holes landed as PR
[#1017](https://github.com/yahodu/openpic-webapp/pull/1017), squash `3d931b78`, head `e617e5c7`,
under the title `test(logging): OP-142 pin the facade against alias and .js one-hop re-exports`. The
PR changed one path, `apps/web/src/server/logging/facade-exports.test.ts`, at `+149/−18`: tests only,
no production code, no `eslint.config.mjs`, and no ADR number. The figures below are the reviewer's
own re-measure at `origin/main` `2f54b0ec`; the spec blob is byte-identical at `3d931b78` and at that
trunk, so each count holds at both.

- **One shared resolver, two new readings.** `oneHopCandidatePathsOf` at `1ddfd4fc` became
  `exportTargetPathsOf(dir, specifier)`, and both levels resolve through it — the barrel's own
  re-exports, and the nested specifiers inside each one-hop module. The alias reading uses a
  one-entry table that mirrors `apps/web/tsconfig.json` `paths` (`{ "@/*": ["./src/*"] }`)
  positionally, with the `src` root derived from the spec's own location, so the tsconfig is never
  read. The extension reading strips one trailing `.js`/`.ts`/`.tsx` suffix before the candidate
  shapes are appended, because `moduleResolution: "Bundler"` maps `./x.js` to `x.ts`.
- **A bare package specifier resolves to nothing, by design.** `pino` and `@scope/pkg` get no
  reading: neither can name a file inside the logging directory without an alias, and a package
  entry would need `node_modules`. The file docblock gives that reason, so a later reader does not
  "fix" the silence.
- **All three arms bite.** Each probe adds one `probe-bridge.ts` beside the façade and one re-export
  line to `index.ts`. The unmodified tree reads `7 passed (7)`; after each probe the façade returns
  to its `b5069a60` content and `git status --porcelain` prints nothing. Each probe reads
  `1 failed | 6 passed (7)` and names the offending specifier:
  - nested alias — barrel `export { vendor } from "./probe-bridge"` over
    `export * as vendor from "@/server/logging/transports/better-stack"` —
    `AssertionError: expected [ './probe-bridge' ] to deeply equal []`;
  - nested extension — the same barrel line over
    `export * as vendor from "./transports/better-stack.js"` —
    `expected [ './probe-bridge' ] to deeply equal []`;
  - barrel-level alias — barrel `export { vendor } from "@/server/logging/probe-bridge"` over the
    relative nested specifier — `expected [ '@/server/logging/probe-bridge' ] to deeply equal []`.
- **The pin is load-bearing under mutation.** On the pre-change resolver — relative specifiers only,
  no extension strip — the direction-7 case reads `1 failed | 6 passed (7)`. A one-trait mutation
  keeps that shape and reds a positive control: no alias arm, no extension strip, or an alias target
  one directory up, each `1 failed | 6 passed (7)`. A resolver that returns no candidate path reads
  `2 failed | 5 passed (7)`, because the "must report exactly one offending source" control of
  directions 6 and 7 both red.
- **No existing pin lost force.** At `3d931b78` the spec still holds seven `it(` cases, with no
  rename and no addition. Six of the seven bodies are byte-identical to `1ddfd4fc`; direction 7 is
  the only changed body, 2550 → 5477 characters.
- **Two residual holes, on the record, with a card.** Both are pin-coverage gaps in TEST card
  `t_4eba3111`, not accepted behaviour.
  - An **import-shaped** one-hop bridge carries no `export … from` statement of its own: it imports
    the vendor module (`import * as vendorModule from "./transports/better-stack"`) and re-exports
    the binding (`export { vendorModule as vendor }`) behind the barrel's
    `export { vendor } from "./probe-bridge"`, so the nested scan has nothing to read. Measured
    `7 passed (7)`, while `transports/better-stack.ts:61` declares
    `export function betterStackTransport`, so `logging.vendor.betterStackTransport` is a function.
  - A **two-hop** chain — barrel → bridge → `transports/probe-mid` → `./better-stack` — also
    measures `7 passed (7)`. The docblock already limits directions 6 and 7 to one hop, so this hole
    follows from the pin's definition. It is recorded here so that "all three arms bite" is not read
    as "every path is closed".
- **The gates at the measurement trunk.** At `2f54b0ec` the focused spec reads `7 passed (7)`, the
  `adr` guard filter reads `10 passed (10)` files and `396 passed (396)`, and the whole `unit`
  project reads `212 passed (212)` files with `3706 passed | 3 skipped (3709)`; `prettier --check`
  is clean on this record.
- **The verdict.** `approved with findings`. Every requirement of the review card passed; the two
  holes are pin-coverage gaps for `t_4eba3111`, which was in flight at this writing and moves the
  focused count when it lands.

### The import-shaped bridge pin, as landed

The import-shaped gap the extended pin left open was closed by TEST card `t_4eba3111`, which landed
as PR [#1021](https://github.com/yahodu/openpic-webapp/pull/1021), squash `b493febc`, head `48dce794`,
under the title `test(logging): OP-142 pin the import-shaped one-hop bridge`. Every figure below is the
reviewer's own re-measure at `origin/main` `38a1499b`, where the spec blob reads `sha256 ebc2cf7c…`.

- **The landing.** PR [#1021](https://github.com/yahodu/openpic-webapp/pull/1021), squash `b493febc`, head `48dce794`: one path, `apps/web/src/server/logging/facade-exports.test.ts`, at `+229/−56` (measured with `gh pr view 1021 --json files` and confirmed by `git show --stat b493febc`), tests only, no production code, no `eslint.config.mjs`, and no ADR number.
- **The pin now reports per case.** The spec reads `22 passed (22)` across 18 `it(` cases at `38a1499b`, up from `7 passed (7)` across seven at `3d931b78`. The direction-7 arms and their controls, which were assertions inside one case, are now eight cases of their own, and direction 8 adds three, so a broken arm is named by its own `it(` — the finding that motivated the split.
- **Direction 8 pins the import-shaped bridge.** A one-hop module that runs `import * as vendorModule from "./transports/better-stack"` and then `export { vendorModule as vendor }` names no factory and no export specifier, so directions 6 and 7 both read it as clean while the barrel carries `vendor.betterStackTransport`. The new rule is the resolved path of an imported module, reported as the bridge's own specifier, for every import clause; a type-only or side-effect import of the vendor module is reported too, fail closed as direction 7 does for `export type`.
- **Hole (a) closed, measured.** The import-shaped probe — `probe-bridge.ts` holding that import pair, plus `export { vendor } from "./probe-bridge"` in `index.ts` — reads `1 failed | 21 passed (22)` at `38a1499b`, with `AssertionError: expected [ './probe-bridge' ] to deeply equal []`. The same probe read `7 passed (7)` at `3d931b78`. The probe leaves nothing behind: `index.ts` returns to `sha256 b5069a60…`, `git status --porcelain` prints nothing, and the spec reads `22 passed (22)` again.
- **Hole (b) is documented scope, not a debt.** The two-hop probe — the barrel over `./probe-bridge`, which re-exports `./transports/probe-mid`, which re-exports `./transports/better-stack` — still reads `22 passed (22)`. The spec's own docblock (`apps/web/src/server/logging/facade-exports.test.ts`, the paragraph on the one-hop bound) records the residual and the reason: an unbounded walk over re-exports can cycle, and a bounded two-hop walk is a wider contract than ADR-0999 K1 asks for, so widening it needs an explicit depth bound and its own card. This is the documented scope of directions 6, 7 and 8, not a hole still owed.
- **The gates at the measurement trunk.** At `38a1499b` the focused spec reads `22 passed (22)`, the `adr` guard filter reads `10 passed (10)` files and `396 passed (396)`, and `prettier --check` is clean on this record.
- **The verdict.** `approved with findings`.

### The dynamic-import bridge pin and the read-scope correction, as landed

The residual direction 8 left open — a one-hop module that _loads_ the vendor module with an
`import(…)` expression — was closed by TEST card `t_845adf90`, which landed as PR
[#1024](https://github.com/yahodu/openpic-webapp/pull/1024), squash `43a7a82a`, head `c08b24b0`,
under the title `test(logging): OP-142 pin the dynamic-import one-hop bridge and correct the
read-scope claim`. Every figure below is a re-measure at that squash, the trunk this record lands
on.

- **The landing.** PR [#1024](https://github.com/yahodu/openpic-webapp/pull/1024): one path,
  `apps/web/src/server/logging/facade-exports.test.ts`, at `+193/−8` (`git show --stat c08b24b0`),
  tests only, no production code, no `eslint.config.mjs`, and no ADR number. Every removed line is a
  ` *` docblock line, so no case body changed: 19 `it(`/`it.each` blocks at `38a1499b` and 25 at
  `43a7a82a`, the six added blocks carrying ten cases.
- **Direction 9 pins the expression form.** `dynamicImportSpecifiersOf` reads
  `/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g` over `withoutComments(source)`, and
  `vendorModuleDynamicImportSpecifiersOf` / `vendorModuleDynamicImportBridgesOf` resolve each
  specifier through the same `exportTargetPathsOf` that directions 7 and 8 use — so the relative,
  alias and extensioned arms and the nested-directory reading are shared, not re-implemented. A
  module is reported by its own specifier, never by its text, and a static `import` statement is not
  reported twice: direction 8 owns it.
- **The spec moved `22 → 32` cases.** Ten new cases in six new blocks: one on the real barrel
  (`expect(specifiers.length).toBeGreaterThan(0)` plus the bridge scan), the basic bridge, the five
  `it.each` shape rows (alias, `.js`, `.ts`, `.tsx`, call inside a function body), the nested
  directory, the near-miss silence (a sibling, an aliased `types`, a `better-stack-options` prefix
  sibling, `pino`, `@scope/pkg`) and the separation from direction 8.
- **The hole, measured on both sides.** At `b493febc`, and again at `38a1499b`, a one-hop module
  holding `export const vendor = await import("./transports/better-stack")` plus the barrel line
  `export { vendor } from "./probe-bridge"` left the spec at `22 passed (22)` while
  `typeof logging.vendor.betterStackTransport === "function"` and
  `"betterStackTransport" in logging === false`. At `43a7a82a` the same probe reds
  `1 failed | 31 passed (32)`, the assertion naming `[ './probe-bridge' ]` against `[]`; re-run
  while this record was written, with the probe removed afterwards and the spec back at
  `32 passed (32)`.
- **The pin is load-bearing under mutation.** Short-circuiting
  `vendorModuleDynamicImportBridgesOf` to `[]` reads `7 failed | 25 passed (32)` and names exactly
  the basic bridge case, the five `it.each` rows and the nested-directory case. Removing the
  `MODULE_EXTENSION` strip reds five: the three extensioned rows plus the direction-7 and
  direction-8 `.js` rows, because the strip is shared.
- **The read-scope claim was false, and is corrected.** Two docblock sentences said the spec "reads
  exactly one file, the barrel it scans". An instrumented `readUtf8` logs five files at
  `38a1499b` and at `43a7a82a`: `index.ts`, `transports/composite.ts`, `transports/memory.ts`,
  `transports/stdout-json.ts`, `types.ts` — the barrel plus the one-hop modules it re-exports. Both
  sentences are gone (grep `exactly one file` over the spec prints nothing) and the docblock now
  reads "the files this spec reads are the barrel and the one-hop modules it re-exports, never the
  tsconfig". The read count is a property of the barrel's re-export list, so it grows when the
  barrel gains a one-hop module.
- **Three residuals of direction 9, measured at `43a7a82a`, recorded and not asserted.** Each probe
  adds one `probe-bridge.ts` beside the façade plus `export { vendor } from "./probe-bridge"` in
  `index.ts`; the tree is restored after each (`git status --porcelain` prints nothing).
  - A **no-substitution template literal**, ``await import(`./transports/better-stack`)``, is
    statically resolvable ESM rather than a computed specifier, and reads `32 passed (32)`: a live
    bridge with directions 1–9 green.
  - The **two-argument / import-attributes form**,
    `import("./transports/better-stack", { with: { type: "json" } })`, also reads `32 passed (32)`.
  - A **string literal that only mentions the path**,
    `export const note = 'see import("./transports/better-stack") for details';`, is _reported_:
    `1 failed | 31 passed (32)` with `expected [ './probe-bridge' ] to deeply equal []`. That is
    fail-closed — the same posture direction 7 takes for `export type` — so the reader is a regular
    expression, not a parser, and its silence is not proof that no load exists. The spec's docblock
    does not state the string-literal-only restriction (`grep -nE 'template|computed|string literal'`
    over the spec prints nothing), although the implementer's handoff metadata claimed it did; the
    scope is recorded here and the gap is closed by TEST card `t_be1d3245`.
  - A **computed** specifier (``import(`./${name}`)``) stays out of scope by construction: the
    resolved path is absent from the text.
- **One-hop scope unchanged.** The two-hop chain still restores the factory at
  `vendor.vendor.betterStackTransport` with no direction reporting it, and the type-only _name_
  bridge at the barrel stays direction 4/5 territory. Direction 9 widens what counts as a load, not
  how far the walk goes.
- **The gates at the measurement trunk.** At `43a7a82a` the focused spec reads `32 passed (32)`, the
  whole `unit` project reads `212 passed (212)` files with `3731 passed | 3 skipped (3734)`,
  `tsc -p apps/web/tsconfig.json --noEmit` exits 0, `eslint` reports one pre-existing
  `security/detect-non-literal-fs-filename` warning with delta 0, `readFileSync(` has one call site
  in the spec, and `prettier --check` is clean on this record.
- **The verdict.** `approved with findings`. Both findings are direction-9 coverage gaps — the
  docblock scope sentence and the string-mention characterization — routed to TEST card
  `t_be1d3245`; nothing in the landing is accepted behaviour.

### The direction-9 argument scope and its follow-up, as landed

The residual direction 9's read scope left open — what the reader reads and what it stays silent on —
was recorded and pinned by TEST card `t_be1d3245`, which landed as PR
[#1026](https://github.com/yahodu/openpic-webapp/pull/1026), squash `797af6bf`, head `a05ae31e`,
under the title `test(logging): OP-142 record the direction-9 argument scope and pin the template /
attribute shapes`. Every figure below is a re-measure by the reviewer, at the squash named beside it.

- **The landing.** PR [#1026](https://github.com/yahodu/openpic-webapp/pull/1026): one path,
  `apps/web/src/server/logging/facade-exports.test.ts`, at `+106/−5` (`git show --stat 797af6bf`),
  tests only, no production code, no `eslint.config.mjs`, and no ADR number, so the ledger and this
  directory are unchanged. All five removed lines are docblock text; 0 assertion lines changed. The
  squash sits on `43a7a82a`, the trunk it was reviewed against, and is an ancestor of `origin/main`.
  The spec blob is `f0022376…` at the reviewed head `a05ae31e` and at the squash, so the merged bytes
  are the reviewed bytes.
- **The contract docblock records the argument scope.** Direction 9's bullet states the three
  spellings that squash read — a plain string literal as the only argument, a no-substitution template
  literal, and a plain string literal followed by a second (import-attributes) argument — and the two
  shapes it stays silent on, with the reason: a template with a substitution is computed at run time,
  and an escape-sequence template is a source spelling rather than a path. A second paragraph records
  the string-mention **false positive** as measured and kept fail-closed, with a mention inside a
  comment as the true negative, because every text reader here drops comments first. The stale "reds
  seven named cases" prose in the direction-9 anchor case became count-free, so it cannot rot again.
- **The reader was widened behind one lookahead.** `DYNAMIC_IMPORT_SPECIFIER` gained a single-quoted
  and a backtick alternative beside the double-quoted one, the backtick class excluding a `$`, a
  backslash and a
  newline, every alternative is followed by `\s*(?=[,)])`, and `match[1] ?? match[2] ?? match[3]`
  picks the branch. `exportTargetPathsOf` and the reporting shape are untouched, so the relative,
  alias, extensioned and nested-directory resolution stays shared with directions 7 and 8.
- **The spec moved 32 → 38 cases.** 25 → 30 declarations: four new `it(` cases — the no-substitution
  template bridge, the string-plus-import-attributes bridge, the string mention, the comment true
  negative — plus one two-row `it.each` (a substituted template's whole specifier, and its head only).
  0 titles removed. What the squash did not read was the template followed by an import-attributes
  second argument, which is where F1 below lands.
- **The gates at `797af6bf`, all re-measured for this record.** The focused spec reads
  `38 passed (38)`; the whole `unit` project reads `212 passed (212)` files with
  `3737 passed | 3 skipped (3740)`; `tsc -p apps/web/tsconfig.json --noEmit` exits 0; Prettier is
  clean on this record; `eslint` reads one pre-existing
  `security/detect-non-literal-fs-filename` warning at the single `readFileSync` call site, a delta of
  0; all 15 PR checks on #1026 read `SUCCESS`.
- **The verdict.** `approved with findings`. Two routed, two recorded:
  - **F1 (Low) — the docblock undercounted the read set.** It said "Exactly three argument spellings
    are read … Every other argument stays unread on purpose", while a no-substitution template
    followed by an import-attributes second argument **is** read. Measured at `797af6bf` through the
    file's own helpers, ``import(`./transports/better-stack`, { with: {} })`` gives
    `raw=["./transports/better-stack"]` and `bridged=["./probe-bridge"]` — the same defect class Item A
    of the card existed to remove, moved one spelling over.
  - **F2 (Low) — two docblock assertions carried no case.** The escape-sequence template was measured
    silent but uncased, and removing the `(?=[,)])` lookahead left `38 passed (38)` — re-run for this
    record at `797af6bf` — so the lookahead's own rule was unenforced.
  - **F3 (Info, pre-existing) — `loader.import("./x")` is reported**, because `\bimport` matches a
    method named `import` as readily as the operator. The same fail-closed class as the string
    mention, and it predates this landing, so it is recorded and not routed.
  - **F4 (Info) — ``import(`./x$`)`` stays silent**, because the backtick class excludes every `$`, not
    only `${`. Pathological, recorded, not routed.
  - F1 and F2 went to TEST card `t_1c65d119`, cited by card id while it was in flight so a renumbering
    PR could not be misquoted. It has since landed, as the next bullet records.
- **The routed residual closed.** `t_1c65d119` landed as PR
  [#1027](https://github.com/yahodu/openpic-webapp/pull/1027), squash `b6bf89a3`, head `f2d1170`, one
  path at `+72/−20`, the spec blob `3005abf8…` on both the reviewed head and the squash, and its own
  verdict `approved with findings`, all Info and no cards. Both docblocks now state the rule instead of
  an enumeration — a first argument that is a literal path, followed by the `,` or `)` that ends it,
  with or without a second argument — and list the true unread set: substituted templates,
  escape-sequence templates, computed concatenations, and any specifier that is not a literal. Three
  characterization pins were added: the template plus import-attributes read, the escape-sequence
  template silent, and the computed concatenation silent.
- **All three pins are load-bearing, measured at `b6bf89a3`.** The focused spec reads
  `41 passed (41)` across 33 declarations, up from 38 across 30. Removing `(?=[,)])` reds exactly
  "reads no specifier from a computed concatenation after a string literal"
  (`1 failed | 40 passed (41)`); widening the backtick class to admit a `$` and a backslash reds the
  plus the two substituted-template rows (`3 failed | 38 passed (41)`); reverting the reader to
  `43a7a82a` reds the two widened positives plus the template-plus-attributes case
  (`3 failed | 38 passed (41)`). Each probe was restored byte-identically: `git status --porcelain`
  prints nothing and the spec hash returns to `3005abf8…`.
- **The gates at `b6bf89a3`, the trunk this record lands on.** The focused spec reads
  `41 passed (41)`; the whole `unit` project reads `212 passed (212)` files with
  `3740 passed | 3 skipped (3743)`; the ADR-number guard reads `29 passed (29)`; `tsc` exits 0 and
  `prettier --check` is clean on this record. For PR #1026 the §9.2 release re-verifies:
  `refs/prhead/1026` = `a05ae31e`, the lane branch is absent locally and remotely, and
  `git worktree prune --dry-run` prints nothing.

**Nothing above is retracted by this append.** `## Context`, `## Decision` and `## Consequences` stand
as written, and no earlier subsection of this §Review changes state: the record documents what followed
the PR #1024 landing, not a correction of it. `docs/adr/README.md` is byte-identical, because a
§Review append consumes no ADR number.

## Record correction — 2026-12-01 (docs only)

Appended on card `t_cabb48ad` (follow-up of `t_ce4c36a7`), which found this
drift in its review of PR
[#1035](https://github.com/yahodu/openpic-webapp/pull/1035) — the PR that
corrected ADR-0108's `ses` half of the same rename. ADR-0998 D2 (PR
[#997](https://github.com/yahodu/openpic-webapp/pull/997), squash `1d45e4b5`)
removed `stripe` from `PAYMENT_PROVIDER` — it built no adapter — so §The
persisted payment provider key's present-tense "`PAYMENT_PROVIDER` admits
`memory`, `stripe` and `cashfree`" was false at the line it cites. The bullet is
stamped as the admission then, and the line's current content is restated there.
Nothing else in this record is changed, its measured heads and history stand as
written, no ADR number is consumed and the `docs/adr/README.md` row is
byte-identical.

Re-measured on `origin/main` `21c39abd` at the branch cut, never copied from the
card. `apps/web/src/server/config/env.ts:152` now carries
`{ key: "PAYMENT_PROVIDER", values: ["memory", "cashfree"] }` inside
`PROVIDER_SPECS` (`:148`-`:154`), and `docs/Configuration.md:92` lists `memory`
/ `cashfree`. The ten `adr-*` guards and `prettier --check` are green on this
correction's head, and no file under `apps/web/src/**` is touched, so this is
documentation only.
