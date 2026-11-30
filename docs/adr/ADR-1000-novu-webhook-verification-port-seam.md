# ADR-1000 — the `MessageTransport` port owns inbound webhook verification

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** ADR-0998 D5 TEST `t_038a90fd` (openpic-webapp-testcase-writer) · **Branch:** `OP-142-task-novu-webhook-verify-port-seam` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_038a90fd`
- **Lane:** board-wide / process · **Consumes:** `1000` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). `0998` is the provider-decoupling audit this card implements, and `0999` is reserved by the decision card `t_1c1ba6d1`, so this record draws `1000` and the four pool-mirror cells that read `0999` advance to **`1001`** (§Numbering)
- **Spec sources:** `apps/web/src/server/notifications/message-transport.ts` (the port), `apps/web/src/app/api/v1/webhooks/novu/route.ts` (the inbox), `apps/web/src/server/adapters/novu/novu-transport.ts` and `apps/web/src/server/adapters/memory-message-transport.ts` (the two shipped adapters), `apps/web/src/server/adapters/message-transport-provider.ts` (the composition root)
- **Consumers:** `apps/web/src/test/unit/message-transport-webhook-verification.test.ts`, `apps/web/src/test/integration/webhook-novu-port-verification.test.ts`, `apps/web/src/test/unit/eslint/novu-route-verification-seam.test.ts`
- **Relates to:** [ADR-0001](ADR-0001-ports-and-adapters.md) (ports and adapters), [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) (D5, the asymmetry this record closes), [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md) / [ADR-0384](ADR-0384-op105-memory-payment-provider-green.md) (the memory payment adapter that mirrors a vendor scheme — the precedent the memory transport follows), [ADR-0875](ADR-0875-op137-delivery-receipts-red.md) (the Svix receipt path this record re-points at the port), [ADR-0302](ADR-0302-adr-number-guard-contract.md) (the guard conventions this record follows), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's own ledger row)

## Context

[ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) D5 states the rule: a
vendor wire scheme — its signature algorithm and header names — is adapter
knowledge, so an inbound webhook's verification belongs on the **port**. The
payment half already obeys it:

```ts
// server/payments/payment-provider.ts
verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean;
```

so `app/api/v1/webhooks/[provider]/route.ts` is one generic inbox: it reads the
raw body, builds the headers, asks the port, and knows neither the algorithm nor
the vendor's header names.

The notification half did not. `server/notifications/message-transport.ts`
declared one member, `send`, so
`app/api/v1/webhooks/novu/route.ts` implemented Svix itself: `createHmac` plus
`timingSafeEqual` over `<webhook-id>.<webhook-timestamp>.<rawBody>`, the
`webhook-*` headers, and a direct `getNovuRuntimeConfig()` read for the signing
secret. The `no-restricted-imports` boundary that keeps route handlers out of
`server/adapters/**` left the route no alternative, so a change of notification
vendor edits a **route handler** — the one cost the payment side proves is
avoidable.

The measured split at the cut (`origin/main` `5924da3a`): the route carried the
scheme in two private helpers (`signingKey`, `signatureMatches`), a blank-secret
guard and a ten-line HMAC comparison; the port carried no verification member at
all, and neither shipped adapter could answer a signature question.

## Decision

**D1 — the port gains the payment port's member, with the payment port's shape.**
`MessageTransport` declares:

```ts
verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean;
```

where `WebhookHeaders` is `Readonly<Record<string, string | undefined>>`. The
headers record admits `undefined` values because a route reads a missing header
as `undefined`, exactly as `webhooks/[provider]/route.ts` builds it; a bare
`Record<string, string>` would force the route to invent a second representation
of "absent".

**D2 — both shipped adapters implement it, and the scheme is shared, not
re-implemented twice.** The Novu adapter owns Svix; the in-memory adapter —
which is what `test` and `e2e` select — verifies the **same** scheme with the
**same** configured secret, as `memory-payment-provider.ts` mirrors the Cashfree
signature scheme ([ADR-0383](ADR-0383-op105-memory-payment-provider-red.md)).
Without that, every shipped receipt suite would stop verifying the moment the
route stopped doing it, and the memory adapter would be a wildcard in the only
environment that can run a webhook end to end.

**D3 — the member owns the replay window.** A delivery whose timestamp is outside
±300 s answers `false`, as both `PaymentProvider` implementations answer for
their own window. The route may keep its pre-check (it does, so the distinct
`stale_signature` body survives), but the port's answer is the authority.

**D4 — a blank or absent secret refuses every delivery.** HMAC-SHA256 under a
zero-length key is legal, so an unconfigured adapter that reads "no secret" as
"no required key" accepts a signature any caller can compute. Both adapters fail
closed: absent and blank behave identically.

**D5 — the composition root, not the adapter, reads the vendor config.**
`getMessageTransport()` is the only module that reads
`getNovuRuntimeConfig().webhookSecret`, and it passes the value into whichever
adapter it builds. The route therefore never reads the vendor config, and an
adapter never reads `process.env`.

**D6 — the route obtains the port from the service accessor.** The route imports
`getNotificationTransport` from `@/server/services/notification-transport` — the
documented route-facing seam in `eslint.config.mjs` — and hands it the raw body
plus the three headers. The header **names** stay in the route (it must read
them to build the record); their **meaning** moves.

## Pins

| File                                                                    | Project     | Cases | Pins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ----------- | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/test/unit/message-transport-webhook-verification.test.ts` | unit        |    26 | the port declares the member (compile-time conditional type plus a runtime `typeof`); both adapters accept a valid Svix delivery and a rotated header whose **second** `v1` entry matches; eight refusal arms per adapter (tampered body, stale timestamp, non-`v1` prefix, no headers, missing signature header, empty signature header, `undefined` signature header, another key); a blank secret refuses the empty-key signature; a transport built with no secret refuses everything; the composition root wires `NOVU_WEBHOOK_SECRET` into the memory adapter and fails closed when it is blank |
| `apps/web/src/test/integration/webhook-novu-port-verification.test.ts`  | integration |     3 | a **valid** Svix delivery is refused `401 invalid_signature` with no write when the port answers `false`; a delivery whose signature Svix would reject is accepted `200 received`, recorded once and scheduled when the port answers `true`; the port is handed the raw body byte for byte and the three headers                                                                                                                                                                                                                                                                                      |
| `apps/web/src/test/unit/eslint/novu-route-verification-seam.test.ts`    | unit        |     3 | the route's **syntax tree** names no `createHmac`, `timingSafeEqual`, `signingKey`, `signatureMatches` or `getNovuRuntimeConfig`, and imports `getNotificationTransport` from the service module                                                                                                                                                                                                                                                                                                                                                                                                      |

The source pin reads the TypeScript AST rather than the text, so a docblock may
explain Svix while the module cannot implement it. `createHash` (the hashed-IP
log field) is deliberately permitted — an IP digest is not vendor knowledge.

## Evidence

RED at the branch cut (`origin/main` `5924da3a`), all 32 cases failing for the
right reason:

```text
unit      message-transport-webhook-verification.test.ts   26 failed (26)
unit      novu-route-verification-seam.test.ts              3 failed (3)
integration webhook-novu-port-verification.test.ts          3 failed (3)
```

The unit failures name the missing contract rather than a bare `TypeError`
(`the MessageTransport port must declare verifyWebhook(rawBody, headers): boolean
(ADR-1000)`); the integration failures are assertion-level and bidirectional
(`expected 200 to be 401` for a valid signature the port refutes, `expected 401
to be 200` for an invalid one the port accepts, `expected "vi.fn()" to be called
1 times, but got 0 times` for the arguments arm). `tsc -p apps/web/tsconfig.json`
reports exactly the five intended missing-API errors and nothing else; ESLint
reports 0 errors on all three files (one
`security/detect-non-literal-fs-filename` warning, the class every tree-reading
spec in this repo already carries).

**The contract is satisfiable as written.** A throwaway near-fix (the member on
the port, a shared Svix verifier, `webhookSecret` on both adapters' options, the
composition root passing the configured secret, the route asking the port) made
all 32 cases pass, and left the five shipped suites green: the receipt path
`webhook-novu-receipts.test.ts` and both suppression-strength suites (32), the
contact digest (part of the same 32), `novu-transport.test.ts` and
`notification-fan-out.test.ts` (32), `message-transport-provider.test.ts` (3).
The probe was then deleted; `git status` shows the three spec files only.

**Each pin bites.** Three mutations of the probe red exactly their own arms and
nothing else:

| Mutation                            | Cases that red                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| accept any signature version prefix | the two `version prefix is not v1` arms                                                                |
| widen the replay window by 10^6     | the two `outside the ±300 s replay window` arms                                                        |
| treat a blank secret as a wildcard  | the two `secret is blank` arms, `built without a secret`, and the composition root's blank-secret case |

## Consequences

- **The GREEN must add a `verifyWebhook` to the port's hand-written test
  doubles.** Eight shipped specs assign an object literal to `MessageTransport`
  (`acceptingTransport()` in five digest-flush suites, `failing` in
  `notification-otp-delivery.test.ts`, `failingTransport` in
  `event-invitations.test.ts`). A required member makes those literals a
  type error; each needs one line. This is expected, and it is the only
  production-visible ripple outside the lane's four files.
- **The route keeps its timestamp pre-check.** The port answers `false` for a
  stale delivery too, but the pre-check is what preserves the `stale_signature`
  code the shipped contract publishes (ADR-0998's non-goal: do not change the
  `401` body). The two checks agree by construction.
- **`node:crypto` does not leave the route entirely.** `hashClientIp` keeps
  `createHash`; only the algorithm primitives go. The routing note's "delete the
  route's `node:crypto` use" is read as "delete the vendor scheme", because an
  IP digest is not vendor knowledge and the log-hygiene pin (I11) asserts its
  shape.
- **The four pool-mirror cells must end at `1001`.** The decision card
  `t_1c1ba6d1`'s record draws the pool number immediately below this one and
  advances the same four cells; whichever lands second must not rewind them
  below `1001`.
- **Not pinned here:** that the route passes **only** the three `webhook-*`
  headers (a superset would also verify), and that the adapter's option is
  optional rather than required. Both are deliberately left to the GREEN; the
  member's behaviour is what the tests fix.

## Out of scope

- `payments/**` — its shape is the model this record copies, not its subject.
- The Svix algorithm itself, the `401` body and the receipt projection: all
  three are re-pointed, none is changed.
- Moving the `webhook-*` header names out of the route: that needs the port to
  accept the whole header bag, which is a larger API than D5 asks for.
- A `no-restricted-syntax` lint rule that forbids `node:crypto` in route
  handlers: the source pin covers this route; a rule that covers every route is
  a separate boundary card.
