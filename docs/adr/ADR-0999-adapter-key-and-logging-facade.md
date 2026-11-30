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
- `PAYMENT_PROVIDER` admits `memory`, `stripe` and `cashfree`
  (`apps/web/src/server/config/env.ts:152`).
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
