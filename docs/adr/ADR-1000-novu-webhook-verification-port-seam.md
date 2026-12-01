# ADR-1000 — the `MessageTransport` port owns inbound webhook verification

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** ADR-0998 D5 TEST `t_038a90fd` (openpic-webapp-testcase-writer) · **Branch:** `OP-142-task-novu-webhook-verify-port-seam` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_038a90fd`
- **Lane:** board-wide / process · **Consumes:** `1000` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). `0998` is the provider-decoupling audit this card implements, `0999` belongs to the decision card `t_1c1ba6d1`, and `1000` was also drawn by `t_4bd8b1cc` (PR [#997](https://github.com/yahodu/openpic-webapp/pull/997), minted `06:15:00Z`, six minutes before this branch's `06:21:29Z`). The collision is resolved by the operator's cross-lane note — ADR-0300 §11 item 28, "a pool draw is not a lock" — which moves **#997** off `1000` (`t_afba4138`); the live board then reads `0999` on the trunk, **`1000` here**, `1001` on PR #1000 and `1002` on #997, so the four pool-mirror cells advance to **`1003`** (§Review round 1, F1)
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

| File                                                                    | Project     | Cases | Pins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------- | ----------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/test/unit/message-transport-webhook-verification.test.ts` | unit        |    30 | the port declares the member (compile-time conditional type plus a runtime `typeof`); both adapters accept a valid Svix delivery and a rotated header whose **second** `v1` entry matches; **nine** refusal arms per adapter (tampered body, stale timestamp, non-`v1` prefix, no headers, missing signature header, empty signature header, `undefined` signature header, another key, a timestamp that is not a number); a blank secret refuses the empty-key signature; a transport built with no secret refuses everything; the composition root wires `NOVU_WEBHOOK_SECRET` into the memory adapter and fails closed when it is blank; the **`novu` (production) selection** of the composition root verifies a delivery signed with `NOVU_WEBHOOK_SECRET` and fails closed when it is blank, so the secret cannot be wired into the memory adapter only |
| `apps/web/src/test/unit/novu-webhook-route-corners.test.ts`             | unit        |     3 | the two `POST /api/v1/webhooks/novu` refusals the seam moved, characterized on both sides of its squash (`4328bfe9^` / `4328bfe9`): under `MESSAGE_TRANSPORT=memory`, a blank `NOVU_WEBHOOK_SECRET` and a 3600 s-old timestamp answer `401 stale_signature`, because the route's timestamp pre-check runs ahead of the port; under `MESSAGE_TRANSPORT=novu`, a blank `NOVU_API_KEY` and a wrong signature answer `500 internal_error`, the composition root refusing to build the outbound transport first (the D5 constructibility cost); and the control — the same `novu` selection with an API key supplied — answers `401 invalid_signature`, so the `500` is the key, not the selector                                                                                                                                                                  |
| `apps/web/src/test/integration/webhook-novu-port-verification.test.ts`  | integration |     3 | a **valid** Svix delivery is refused `401 invalid_signature` with no write when the port answers `false`; a delivery whose signature Svix would reject is accepted `200 received`, recorded once and scheduled when the port answers `true`; the port is handed the raw body byte for byte and the three headers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/web/src/test/unit/eslint/novu-route-verification-seam.test.ts`    | unit        |     4 | the route's **syntax tree** names no `createHmac`, `timingSafeEqual`, `signingKey`, `signatureMatches`, `getNovuRuntimeConfig` or `NOVU_WEBHOOK_SECRET` as an identifier **and** spells none of them as a computed string-literal member (`nodeCrypto["createHmac"]`); its `node:crypto` import clause binds **only** `createHash` — no namespace binding, no default binding, no second primitive — and `node:crypto` is never reached by `import()`/`require()`; the route imports `getNotificationTransport` from the service module                                                                                                                                                                                                                                                                                                                       |

The source pin reads the TypeScript AST rather than the text, so a docblock may
explain Svix while the module cannot implement it. `createHash` (the hashed-IP
log field) is deliberately permitted — an IP digest is not vendor knowledge.
Because an identifier census alone is shape-limited (round 1 found that
`import * as nodeCrypto` plus `nodeCrypto["createHmac"]` passed all three
earlier cases), the pin also counts computed string-literal member names and
reads the `node:crypto` import clause itself: a second primitive cannot enter
the module without either a named import, a namespace/default binding or a
dynamic reach, and all three are refused.

## Evidence

RED at the branch cut (`origin/main` `5924da3a`), all 33 cases failing for the
right reason:

```text
unit      message-transport-webhook-verification.test.ts   26 failed (26)
unit      novu-route-verification-seam.test.ts              4 failed (4)
integration webhook-novu-port-verification.test.ts          3 failed (3)
```

The unit failures name the missing contract rather than a bare `TypeError`
(`the MessageTransport port must declare verifyWebhook(rawBody, headers): boolean
(ADR-1000)`); the integration failures are assertion-level and bidirectional
(`expected 200 to be 401` for a valid signature the port refutes, `expected 401
to be 200` for an invalid one the port accepts, `expected "vi.fn()" to be called
1 times, but got 0 times` for the arguments arm); the four source cases fail on
the measured identifiers (`createHmac: true`, `getNovuRuntimeConfig: true`), the
`node:crypto` import clause (`["createHash","createHmac","timingSafeEqual"]`)
and the absent service import. `tsc -p apps/web/tsconfig.json --noEmit` reports
exactly five errors, all in the unit spec and all intended: the conditional-type
pin (`TS2322`), the two option-object calls (`TS2554`/`TS2353`), the second
`TS2554` and the runtime `transport.verifyWebhook` read (`TS2339`). ESLint
reports 0 errors on all three files (one
`security/detect-non-literal-fs-filename` warning, the class every tree-reading
spec in this repo already carries).

**Follow-up at the same head (round-2 F-A):** the unit file gained two cases for
the production selector value then admitted (`ses`; ADR-0998 D2 has since
renamed it `novu`), so it carried **28** at that head and the lane **35**. At the
follow-up head both new cases red for the same missing member (`28 failed (28)`,
identical message), and §Consequences records the mutation that shows the pair is
load-bearing. The rest of the pin pack keeps its RED state: whole unit `32 failed
| 3619 passed | 3 skipped (3654)` with only the two pin files red, source `4
failed (4)`, integration `3 failed (3)`, `tsc -p apps/web/tsconfig.json --noEmit`
the same five intended errors (byte-identical in CI's `Typecheck` step), `adr-*`
guards `396 passed (396)`, and CI red only on `ci`/`unit_test`/`test_coverage`.
On the trunk the file carries **30** — PR
[#1029](https://github.com/yahodu/openpic-webapp/pull/1029) added a ninth refusal
arm — and a 3-case sibling (`novu-webhook-route-corners.test.ts`), so the lane
reads **40** (§Review, record correction).

**The contract is satisfiable as written.** A throwaway near-fix (the member on
the port, a shared Svix verifier with the replay window and the fail-closed blank
secret, `webhookSecret` on both adapters' options, the composition root passing
the configured secret, the route asking the port and keeping only its timestamp
pre-check) made all 33 cases pass and left the shipped suites green: `59 passed
(59)` across `webhook-novu-receipts`, `novu-transport`, `notification-fan-out`
and both receipt-suppression strengths. The probe was then deleted; `git status`
shows the three spec files and the ADR rename only.

**GREEN (this branch).** The seam is implemented in the figure ADR-0998 D5
describes: `MessageTransport` declares `verifyWebhook`, both shipped adapters
implement it through one shared verifier (`apps/web/src/server/adapters/svix-signature.ts`,
so the memory adapter and the Novu adapter cannot drift), and
`getMessageTransport()` is the single reader of `getNovuRuntimeConfig().webhookSecret`,
passing it into whichever adapter it builds. The route keeps only its
`missing_signature_headers` / `unparseable_timestamp` / `stale_timestamp`
pre-checks, hands the raw body plus the three `webhook-*` headers to
`getNotificationTransport().verifyWebhook`, and keeps `createHash` for
`hashClientIp`. Measured on the implementation: the three pin files are
`32 passed (32)` in the `unit` project (28 + 4) and `3 passed (3)` in
`integration`; the whole `unit` project is `3651 passed | 3 skipped (3654)` and
the whole `integration` project `1826 passed (1826)`; `tsc -p
apps/web/tsconfig.json --noEmit` exits 0; the 24 `TS2741` doubles over 14 spec
files each gained one `verifyWebhook: () => false` line; ESLint reports 0 errors
and prettier is clean.

**Each pin bites.** Five mutations of the probe red exactly their own arms and
nothing else:

| Mutation                                              | Cases that red                                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| accept any signature version prefix                   | 2 — the two `version prefix is not v1` arms                                                         |
| widen the replay window past the stale arm            | 2 — the two `outside the ±300 s replay window` arms                                                 |
| treat a blank secret as a wildcard                    | 4 — both adapters' blank secret, `built without a secret`, the composition root's blank-secret case |
| `import * as nodeCrypto` + `nodeCrypto["createHmac"]` | 2 — the algorithm case (`computedCreateHmac: true`) and the import-clause case (`namespaceImports`) |
| `await import("node:crypto")` inside the handler      | 1 — the import-clause case (`dynamicImports: 1`)                                                    |

## Consequences

- **The GREEN owes `verifyWebhook` to 24 hand-written transport doubles across
  14 shipped spec files.** Measured by adding the member to `MessageTransport`
  and running `tsc -p apps/web/tsconfig.json --noEmit` (probe reverted): with
  both adapters already implementing it, the remaining
  `TS2741 'verifyWebhook' is missing` errors are **24, over 14 files** —
  `notification-digest-flush-claim-lease` (4),
  `notification-digest-flush-overlap-single-send` (3),
  `notification-digest-flush-daily-cap` (2),
  `notification-digest-flush-daily-cap-redelivery` (2),
  `notification-digest-flush-non-retryable` (2),
  `notification-digest-flush-non-retryable-bound` (2),
  `notification-otp-delivery` (2), `notification-bounded-sweeps` (1),
  `notification-digest-flush-failure` (1),
  `notification-digest-flush-unrecorded-bound` (1),
  `notification-dispatch-retry` (1), `notification-dispatch-retry-cap` (1),
  `notification-redelivery-body-retention` (1), `event-invitations` (1).
  Most are typed as a local alias extending the port (`ScriptedTransport`,
  `AlwaysFailingTransport`, `DelayingTransport`, `CountingTransport`), so each
  needs one line. The two adapters account for the other two errors while
  unimplemented (26 `TS2741` in total). This is the only ripple outside the
  lane's five production files.
- **The ripple is discharged.** Those 24 doubles now carry
  `verifyWebhook: () => false`; no shipped suite drives the member through a
  double, so the constant is the honest answer for them.
- **The production branch of the composition root was unpinned, and the gap was
  measured.** `ses` was the selector value then admitted (ADR-0998 D2 has since
  renamed it **`novu`**), so the two cases that close the gap select `novu` —
  there is no `ses` branch to look for on the trunk. Every composition-root case
  in the unit file selected `MESSAGE_TRANSPORT=memory`; the Novu adapter was only
  ever built **directly** (`novuTransport({ baseUrl, apiKey, webhookSecret })`).
  With a near-fix in place, deleting `webhookSecret: novu.webhookSecret` from the
  `novuTransport({…})` call in `server/adapters/message-transport-provider.ts`
  left `26 passed (26)` while a probe under the then-admitted
  `MESSAGE_TRANSPORT=ses` answered `verifyWebhook = false` — every production
  receipt would answer `401 invalid_signature` with a green suite. That is
  exactly what D5 forbids: the composition root, not the adapter, reads the
  vendor config. Two cases now pin the branch (accept under the configured
  secret, refuse when it is blank). Load-bearing re-measured at that head: with
  the member implemented and the then-`ses` call passing `webhookSecret: ""`,
  the file read `1 failed | 27 passed (28)` with
  `AssertionError: expected false to be true` on the accept case only; honest
  wiring read `28 passed (28)`. On the
  trunk (`36612a70`) the same file reads `30 passed (30)`, the ninth refusal arm
  included.
- **The route keeps its timestamp pre-check.** The port answers `false` for a
  stale delivery too, but the pre-check is what preserves the `stale_signature`
  code the shipped contract publishes (ADR-0998's non-goal: do not change the
  `401` body). The two checks agree by construction.
- **`node:crypto` does not leave the route entirely.** `hashClientIp` keeps
  `createHash`; only the algorithm primitives go. The routing note's "delete the
  route's `node:crypto` use" is read as "delete the vendor scheme", because an
  IP digest is not vendor knowledge and the log-hygiene pin (I11) asserts its
  shape.
- **The four pool-mirror cells must end at `1003`.** Live holdings at
  `origin/main` `fb8351cb`: the trunk ends at `0999`, this record holds `1000`,
  PR #1000 holds `1001` and PR #997 holds `1002` (it moved off `1000` under
  `t_afba4138`). Whichever of the three pool records lands second keeps the
  **highest** cell value, so the final trunk value is `1003`, never a rewind.
- **The `webhook_secret_not_configured` warn reason narrows away, and that is
  recorded rather than pinned.** With verification behind the port, a per-request
  blank-secret reason would need the route to read the deployment's configuration
  again (or the port to answer more than a boolean, which D1 forbids). So the
  reason is dropped: an unconfigured adapter fails closed, the request is refused
  `401 invalid_signature`, and the warn carries the ordinary `signature_mismatch`
  reason. This is the payment inbox's shape — measured at
  `apps/web/src/app/api/v1/webhooks/[provider]/route.ts:146-162`, whose only
  reasons are `missing_signature_headers`, `unparseable_timestamp`,
  `stale_timestamp` and `signature_mismatch`, with no "unconfigured" arm. The
  fail-closed behaviour itself stays pinned at the adapter layer (both blank-secret
  arms plus the composition-root case). The `401` body is unchanged for a
  configured secret; under a blank secret the timestamp pre-check now answers
  first, so a stale delivery gets `stale_signature` where it used to get
  `invalid_signature` (§Review round 3 corrects the earlier reading that it did
  not change at all). (Round 1 F4: narrowing recorded instead of pinned because
  nothing the route can observe distinguishes "blank secret" from "bad
  signature".)
- **Not pinned here:** that the route passes **only** the three `webhook-*`
  headers (a superset would also verify), and that the adapter's option is
  optional rather than required. Both are deliberately left to the GREEN; the
  member's behaviour is what the tests fix.

## Review round 1

The round-1 review of PR [#998](https://github.com/yahodu/openpic-webapp/pull/998)
at head `dd1d6f3d` reproduced the pins independently (29 RED, `tsc` 5,
`adr-*` guards `396 passed (396)`), proved satisfiability with its own near-fix,
and required four changes. All four are closed here.

| Finding                                                                                                          | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1** (Critical) — `1000` was already held by open PR #997, minted `06:15:00Z`; measured `{"code":"duplicate"}` | **Ruled twice, then settled off-board.** The round-1 review first moved this lane to `1001`; the operator's cross-lane note (`t_afba4138`, ADR-0300 §11 item 28 "a pool draw is not a lock") then assigned the move to **#997** and kept `1000` here. The live board now reads trunk `0999`, **`1000` here**, `1001` on PR #1000, `1002` on #997 — all distinct — and the four cells read `1003`. Re-sweep `1000` immediately before any merge; a hit means do not merge. |
| **F2** (Medium) — ripple census wrong by 3× ("eight doubles")                                                    | Re-measured with the member on the port: **24 `TS2741` over 14 spec files** (26 including the two adapters while unimplemented). §Consequences and the GREEN card now carry the measured per-file list.                                                                                                                                                                                                                                                                   |
| **F3** (Low) — the identifier pin missed `import * as nodeCrypto` + `nodeCrypto["createHmac"]` (`3 passed (3)`)  | Closed: the source spec counts computed string-literal member names and reads the `node:crypto` import clause plus dynamic reaches. Measured: the namespace+bracket shape reds 2 arms, `await import("node:crypto")` reds 1, and the honest route still passes all 4.                                                                                                                                                                                                     |
| **F4** (Low) — `webhook_secret_not_configured` survives only if the route keeps a config pre-check               | Recorded as a **narrowing** in §Consequences, with the payment inbox measured as the symmetry model; the fail-closed refusal stays pinned at the adapter layer, and the `401` body is unchanged.                                                                                                                                                                                                                                                                          |
| **F5** (Low) — the pin PR was opened non-draft                                                                   | The reviewer converted #998 to a draft; this round keeps it a draft (a RED pin PR must not be mergeable).                                                                                                                                                                                                                                                                                                                                                                 |

Residual limits of the source pin, recorded rather than claimed closed: it
cannot see `process.getBuiltinModule("node:crypto")`, a member name assembled by
concatenation (`x["create" + "Hmac"]`), or an algorithm imported from a module
other than `node:crypto`. The behavioural integration arms are the second line
of defence: any private copy that runs before the port changes the accept/refuse
answer, and cases 1 and 2 of `webhook-novu-port-verification.test.ts` red.

## Review round 2

The round-2 (execution-lens) review of PR [#998](https://github.com/yahodu/openpic-webapp/pull/998)
at head `2fda61dc` re-measured the pins (33 RED for the right reasons, `tsc`
exactly 5, `adr-*` guards `396 passed (396)`) and approved with one Medium
finding: the `ses` branch of the composition root was unpinned (§Consequences;
`ses` was the value then admitted — it is `novu` today).
It is closed by the two cases and the corrected case count above; the PR stays a
draft.

## Review round 3 — the GREEN (approved with findings)

Round 3 is the first review of the **implementation** rather than of the pin
pack. It read PR [#1002](https://github.com/yahodu/openpic-webapp/pull/1002) at
head `d304d099` and verified the landing instead of assuming it: `d304d099^{tree}`
= `4328bfe9^{tree}` = `4fbe0019c4852ce60e0a171810582718940142c9`, so the bytes
reviewed are the bytes on `main`. The PR is `MERGED`, `mergedAt
2026-11-30T11:28:34Z` (squash `4328bfe9`); when this round ran, only
`6625c290 chore(release): 1.91.0 [skip ci]` sat above the squash. Verdict:
**approved with findings** — one Medium and three Low, routed as the two
follow-up cards below.

### The reviewer's own measurements

Every figure below was taken by the reviewer on the reviewed tree `d304d099`
(the lane worktree, detached at the head), never copied from the implementer's
handoff.

| Check                                       | Result                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| the two `unit` pin files                    | `32 passed (32)`                                                                       |
| the `integration` pin file                  | `3 passed (3)`                                                                         |
| the six shipped suites the GREEN card named | `64 passed (64)` over 6 files                                                          |
| whole `unit` project                        | 206 files: `3664 passed`, `3 skipped` (`3667` total)                                   |
| whole `integration` project                 | 168 files, `1826 passed (1826)`                                                        |
| `tsc -p apps/web/tsconfig.json --noEmit`    | exit 0                                                                                 |
| ESLint on the six shipped production files  | 0 errors                                                                               |
| `prettier --check "docs/adr/**/*.md"`       | clean                                                                                  |
| `adr-*` guards                              | `396 passed (396)`                                                                     |
| the transport-double ripple                 | 24 `verifyWebhook: () => false` lines over 14 spec files, `24 additions / 0 deletions` |

A repeat of the whole-`unit` run, started while another lane's project was also
running, reddened three cases across two files — slow whole-tree cases, a
`scanServerTree()` scan among them, which are load-sensitive. The immediate quiet
re-run (on the trunk, which had gained one file since the reviewed tree) reads
`207 passed (207)`, `3668 passed | 3 skipped (3671)`, exit 0. Load artefacts of
slow whole-tree cases, not defects of this landing; noted so a future red on
those files is not mistaken for one.

### Two corrections the record owed

**The `401` body does change in one corner.** §Consequences said "the published
`401` body does not change". Measured on a pair of probe worktrees at
`4328bfe9` and `4328bfe9^`, driving the real `route.POST`: a delivery that is
**stale** and arrives under a **blank** secret answered `401 invalid_signature`
before this landing and answers `401 stale_signature` after it, because the
route's timestamp pre-check now runs before the port's blank-secret refusal.
Both are the published refusal and both write nothing, so the contract's intent
holds; the sentence in §Consequences now states the corner instead of
overclaiming. The `401` body is unchanged for a configured secret.

**D5 costs one thing that was not recorded: the outbound adapter must be
constructible.** Verification now goes through `getNotificationTransport()`, so
the receipt route builds the **outbound** transport before the port can answer
anything. Measured on the same pair of probe worktrees, under the **then-admitted
`ses`** selector value (ADR-0998 D2 has since renamed it `novu`), with a **blank
`NOVU_API_KEY`** and an invalid signature: `401 invalid_signature` before,
**`500 internal_error`** after — the composition root throws
`ConfigError(["NOVU_API_KEY"])` while building the transport. This is the accepted
cost of D5, and it is acceptable: a deployment that cannot construct its
transport cannot send any notification either, so it is already broken in the
direction the operator notices first, and `docs/Configuration.md` lists
`NOVU_API_KEY` as the credential the **`novu`** selection requires (it listed the
`ses` selection when this round ran). **A deployment that enables delivery
receipts must set it.** The cost outlives the rename: `ses` is not an admitted
value (`getConfig()` accepts `memory` and `novu` for `MESSAGE_TRANSPORT`,
`apps/web/src/server/config/env.ts:153`), so a `ses` selection is refused by
config validation and the route answers `500` for the **selector**, not for the
missing key. The sibling
`apps/web/src/test/unit/novu-webhook-route-corners.test.ts` pins the key cost
under `novu`, with a supplied-key control.

### The two deviations from the GREEN card's file list

Both are sound, and neither widens the contract.

- **A sixth production file.** `apps/web/src/server/adapters/svix-signature.ts`
  is not on the card's list. One shared verifier is exactly what D2 asks for:
  two copies of an HMAC comparison are the drift D2 forbids, and the memory
  adapter has to verify what the Novu adapter verifies.
- **`verifyWebhook` is a function-typed property, not a method.** The card quoted
  the payment port's method signature; the port declares
  `verifyWebhook: (rawBody: string, headers: WebhookHeaders) => boolean`. The
  shipped `@typescript-eslint/unbound-method` guard reds the pin spec's
  `transport.verifyWebhook` read
  (`message-transport-webhook-verification.test.ts:199`) as soon as the member
  is a method, and the member reads no `this`. The callable contract the pin
  spec asserts is unchanged.

### Routed follow-ups

Board cards, cited by id only: neither is a PR or an ADR number, and neither had
landed when this sign-off was written.

- `t_5d40ba8c` — tests: pin the verifier's non-finite-timestamp arm (executed by
  no pin today), characterize the two route corners measured above, and fix the
  stale docblock in `notification-contact-digest.test.ts:120` that still says
  the receipt route reads the Svix secret.
- `t_da7414e8` — code: compute the Svix HMAC once per verification instead of
  once per `v1` entry (measured 6.1–9.2× slower for a rotating header with 32
  entries, at parity for one).

Recorded without a card, because neither is a defect: `REPLAY_WINDOW_MS =
300_000` now exists in both the route and the verifier (intentional per D3, and
nothing pins the two values equal); a fresh adapter is built per webhook `POST`
(`getNotificationTransport` is not memoized — the same shape the OTP and payment
paths already have).

### Record correction — 2026-12-01 (docs only)

This is the dated line §Review owes for the correction, appended on card
`t_d2e5dcae` (follow-up of `t_5d40ba8c`) after the pin PR
[#1029](https://github.com/yahodu/openpic-webapp/pull/1029) landed as the squash
`1b0f0474`. Two later landings had made **present-tense** statements above false;
this entry corrects them in place. No ADR number is consumed and the
`docs/adr/README.md` row for `1000` is unchanged.

- **The selector value.** ADR-0998 D2 (PR
  [#997](https://github.com/yahodu/openpic-webapp/pull/997), squash `1d45e4b5`)
  renamed the production selector value `ses` → `novu`. The pin table,
  §Consequences and the round-1 D5 paragraph now say `novu`, and every `ses`
  spelling that must stay in the past tense is stamped as the value then
  admitted. `ses` is not an admitted value: `getConfig()` accepts `memory` and
  `novu` for `MESSAGE_TRANSPORT` (`apps/web/src/server/config/env.ts:153`), and
  `docs/Configuration.md` lists `NOVU_API_KEY` against that pair.
- **The pin pack.** The unit file carries **30** cases, not 28, with **nine**
  refusal arms per adapter, not eight: PR #1029 added _the timestamp is not a
  number_. Its sibling
  `apps/web/src/test/unit/novu-webhook-route-corners.test.ts` (**3** cases)
  characterizes the two refusals the seam moved under the admitted `novu`
  selection, with a supplied-key control; it is now a row in the pin table. The
  lane reads **40** (30 + 3 + 3 + 4).

Re-measured on `origin/main` `36612a70` for this entry, never copied from the
card: `message-transport-webhook-verification.test.ts` `30 passed (30)`,
`novu-webhook-route-corners.test.ts` `3 passed (3)`,
`novu-route-verification-seam.test.ts` `4 passed (4)`, the integration
`webhook-novu-port-verification.test.ts` `3 passed (3)`, and the `adr-*` guards
`396 passed (396)` over 10 files; `prettier --check` on this file is clean. No
file under `apps/web/src/**` is touched — the pins are landed and green, so this
entry is documentation only.

## Out of scope

- `payments/**` — its shape is the model this record copies, not its subject.
- The Svix algorithm itself, the `401` body and the receipt projection: all
  three are re-pointed, none is changed.
- Moving the `webhook-*` header names out of the route: that needs the port to
  accept the whole header bag, which is a larger API than D5 asks for.
- A `no-restricted-syntax` lint rule that forbids `node:crypto` in route
  handlers: the source pin covers this route; a rule that covers every route is
  a separate boundary card.
