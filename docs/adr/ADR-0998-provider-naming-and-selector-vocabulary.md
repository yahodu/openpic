# ADR-0998 — Provider adapters are decoupled; a selector value must name the adapter it builds

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** owner review request (no kanban card), delivered on branch `OP-142-task-env-provider-decoupling`, worktree `/root/openpic/openpic-webapp/.worktrees/env-provider-decoupling`, off `origin/main` `cd917fd0`
- **Lane:** board-wide / process · **Consumes:** `0998` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). The four pool-mirror cells that read `0998` (`board-wide / process`, `OP-129 attendee identity lane`, `OP-136 jobs lane`, `unallocated (future lanes)`) advance to `0999`; no cell is lowered and no range is re-cut
- **Relates to:** [ADR-0001](ADR-0001-ports-and-adapters.md) (the port/adapter rule this record applies), `docs/CONVENTIONS.md` §6 (backing services sit behind ports and adapters selected by env) and §7 (no vendor names in domain vocabulary), [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md)/[ADR-0384](ADR-0384-op105-memory-payment-provider-green.md)/[ADR-0388](ADR-0388-op105-vendor-adapter-import-boundary-pin.md)/[ADR-0389](ADR-0389-op105-vendor-adapter-import-boundary-green.md) (the payment port and its lint boundary), [ADR-0421](ADR-0421-op107-checkout-green.md) (payment runtime wiring), [ADR-0540](ADR-0540-op114-branding-upload-red.md) (object-storage port), [ADR-0721](ADR-0721-op124-single-put-complete-link-only-green.md) (queue runtime wiring), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's own ledger row)

## Context

The owner asked two questions about the environment contract:

1. Are the third-party providers, tools and packages **actually decoupled**, so a
   different provider is a small change?
2. Vendor names appear in the **environment variable** names. Does switching
   provider therefore force new variables plus code changes? Is naming variables
   after the vendor the industry standard, and is a better convention available?

Both questions are about the same seam, so this record answers them together and
fixes the vocabulary rule they exposed. The audit below is measured on
`origin/main` `cd917fd0`, not asserted from the intent of the documents.

### The env contract as it stands

`.env.example` declares **48 keys**. Sorted by prefix:

| Prefix group                 | Keys | What the prefix names                    |
| ---------------------------- | ---: | ---------------------------------------- |
| vendor-prefixed              |   23 | a third-party account or product         |
| technology-prefixed          |    5 | a protocol/wire technology (`MONGODB_*`) |
| capability-named (no vendor) |   20 | the deployment's own contract            |

The 23 vendor-prefixed keys are `ATLAS_SEARCH_ENABLED`; `BETTER_AUTH_SECRET`;
`BETTERSTACK_SOURCE_TOKEN`, `BETTERSTACK_INGEST_HOST`; `CASHFREE_CLIENT_ID`,
`CASHFREE_CLIENT_SECRET`, `CASHFREE_API_VERSION`, `CASHFREE_WEBHOOK_SECRET`,
`CASHFREE_LIVE_PLAN_ID`; `NOVU_API_KEY`, `NOVU_BASE_URL`, `NOVU_WEBHOOK_SECRET`,
`NOVU_TIMEOUT_MS`; `R2_ENDPOINT`, `R2_REGION`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_ORIGINALS`, `R2_BUCKET_THUMBNAILS`,
`R2_BUCKET_EXPORTS`, `R2_BUCKET_BRANDING`; `UPSTASH_REDIS_REST_URL`,
`UPSTASH_REDIS_REST_TOKEN`. Three **selector values** are also vendor names:
`PAYMENT_PROVIDER=cashfree|stripe`, `MESSAGE_TRANSPORT=ses`,
`LOG_TRANSPORTS=betterstack`.

### The adapter seam as it stands

Five capability selectors, and each has a composition root that is the only place
the vendor is chosen:

| Capability     | Selector              | Composition root                                | Adapter directory                                       |
| -------------- | --------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| rate limiting  | `RATE_LIMIT_PROVIDER` | `server/rate-limit/factory.ts`                  | `server/rate-limit/adapters/`                           |
| object storage | `STORAGE_PROVIDER`    | `server/storage/get-object-storage.ts`          | `server/adapters/r2/`, `…/memory-object-storage.ts`     |
| work queue     | `QUEUE_PROVIDER`      | `server/queue/get-work-queue.ts`                | `server/adapters/upstash-queue.ts`, `…/memory-queue.ts` |
| payments       | `PAYMENT_PROVIDER`    | `server/payments/get-payment-provider.ts`       | `server/adapters/cashfree/`                             |
| notifications  | `MESSAGE_TRANSPORT`   | `server/adapters/message-transport-provider.ts` | `server/adapters/novu/`                                 |

The seam is enforced, not merely described:

- `no-restricted-properties` makes `process.env` readable **only** in
  `src/server/config/**` (plus the exempt `instrumentation.ts` and config files),
  so every vendor credential is read in exactly one module.
- `no-direct-vendor-adapter-import` (a local ESLint rule) confines the Cashfree
  adapter to `server/adapters/cashfree/**` and the one composition root.
- `no-restricted-imports` confines the Novu SDK specifiers the same way, and
  forbids route handlers from importing any adapter at all.
- **Zero vendor SDKs are installed** for payments, notifications, rate limiting,
  queueing or log shipping: those adapters speak HTTP. The dependency tree holds
  exactly one vendor SDK, `@aws-sdk/client-s3` (+ `s3-request-presigner`), and it
  is imported by exactly one file, `server/adapters/r2/r2-object-storage.ts`.

So the answer to question 1 is **yes for every capability whose selector exists**,
and the cost of a swap is bounded and enumerable: one adapter directory, one
composition root, one accessor in `config/env.ts`, and the operator-facing pair
`.env.example` / `docs/Configuration.md`. No service, repository or domain module
names the vendor, and the only route handler that does is the notification inbox
(third qualification below).

Three qualifications are measured, not inferred:

- **Auth is contained, not swappable.** `better-auth` is imported by 8 files,
  all inside `server/auth/**`, and 58 modules consume the `@/server/auth` seam —
  but that seam is `AuthLike { handler(request) }`, an HTTP passthrough. There is
  no vendor-neutral session/identity port behind it, so replacing the auth
  library means rewriting `server/auth/**` (including its plugin paths, cookie
  names and identity-lifecycle hooks), not swapping an adapter. That is a
  deliberate cost, recorded here rather than changed.
- **The selector vocabulary lies in three values, and two more names mislead.**
  A selector value does not always name the adapter that is actually built, and
  the documentation did not always name the credentials that are actually
  demanded:

  | Selector              | Admitted value | Adapter actually built                  | Credentials actually required       | `Configuration.md` said                                              |
  | --------------------- | -------------- | --------------------------------------- | ----------------------------------- | -------------------------------------------------------------------- |
  | `MESSAGE_TRANSPORT`   | `ses`          | Novu                                    | `NOVU_API_KEY`                      | **`—`** (wrong)                                                      |
  | `QUEUE_PROVIDER`      | `mongo`        | Upstash REST queue                      | `UPSTASH_REDIS_REST_URL`, `…_TOKEN` | the `UPSTASH_*` pair (value name wrong)                              |
  | `PAYMENT_PROVIDER`    | `stripe`       | none — fails at use                     | `—`                                 | "refuses at **boot**" (wrong)                                        |
  | `RATE_LIMIT_PROVIDER` | `redis`        | Upstash REST limiter                    | `UPSTASH_*` pair                    | correct, but protocol-named value with vendor-named keys             |
  | `STORAGE_PROVIDER`    | `s3`           | `@aws-sdk/client-s3` against any S3 API | `R2_*` × 8                          | "R2 or any S3 API" — the keys are misnamed for every non-R2 S3 store |

  Measured with a throwaway probe against the real modules (deleted before
  delivery; `git status --short` empty):

  ```text
  getConfig() PASSED with PAYMENT_PROVIDER=stripe in APP_ENV=production
    -> payments.provider="stripe"            (so the process BOOTS; only the first
                                              payment call refuses)
  QUEUE_PROVIDER=mongo, UPSTASH_* set      -> BUILT an adapter (the Upstash one)
  QUEUE_PROVIDER=mongo, UPSTASH_* unset    -> ConfigError: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
  MESSAGE_TRANSPORT=ses                    -> ConfigError: NOVU_API_KEY
  ```

- **The payment webhook verifies behind its port; the notification webhook does
  not.** `PaymentProvider` carries `verifyWebhook(rawBody, headers): boolean`
  (`server/payments/payment-provider.ts:226`), so
  `POST /api/v1/webhooks/[provider]` is one generic inbox and the vendor's
  signature scheme never leaves the adapter. `MessageTransport` carries only
  `send()` (`server/notifications/message-transport.ts:58`), so
  `POST /api/v1/webhooks/novu` implements **Svix** verification itself —
  `createHmac`/`timingSafeEqual`, the `webhook-id` / `webhook-timestamp` /
  `webhook-signature: v1,<base64>` headers, and a direct call to
  `getNovuRuntimeConfig()`. The ESLint boundary that keeps route handlers away
  from adapters guarantees the route has no alternative. A change of notification
  vendor therefore edits a route handler, which the payment side proves is
  avoidable.

## Decision

**D1 — A vendor prefix on a credential is correct and stays.** Industry practice
(Vercel, Stripe, Twilio, Resend, AWS: `STRIPE_SECRET_KEY`, `TWILIO_AUTH_TOKEN`,
`RESEND_API_KEY`, `AWS_ACCESS_KEY_ID`) names a **secret** after the account that
issued it, because the secret is not portable and must never be silently reused
by a different vendor. A vendor-prefixed secret makes a provider switch an
explicit, auditable config change (the old secret cannot be picked up by
accident), which is a safety property, not a coupling defect. Renaming
`CASHFREE_CLIENT_SECRET` to a capability name such as
`PAYMENT_CLIENT_SECRET` would weaken it.

**D2 — A selector value names the adapter that is built.** The value of a
`*_PROVIDER` / `MESSAGE_TRANSPORT` switch is read by a composition root that
constructs one concrete adapter. The value must therefore be that adapter's name.
`ses` building Novu, `mongo` building Upstash and `stripe` building nothing are
defects of vocabulary, not style: they make the deployment read as one thing and
behave as another. Correcting them is a **contract change** (tests, template and
documentation all name the value), so it is routed, never performed unilaterally.

**D3 — A knob the deployment controls takes the capability name.** A property
that any vendor of the capability could satisfy — an endpoint, a region, a
timeout, a bucket _location_, a signing secret this app mints — belongs to the
capability (`STORAGE_*`, `MESSAGE_TRANSPORT_*`, `MEDIA_*`), not to today's vendor.
A property only the vendor defines keeps the vendor name. `R2_ENDPOINT`,
`R2_REGION`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` fail this test under
`STORAGE_PROVIDER=s3`, which is documented as "R2 **or any S3 API**";
`NOVU_TIMEOUT_MS` and `BETTERSTACK_INGEST_HOST` fail it for the same reason.

**D4 — One credential pair may not serve two capabilities.** `UPSTASH_REDIS_REST_URL`
/ `…_TOKEN` are read by both the rate limiter and the queue. A deployment that
rate-limits against one Redis and queues against another cannot be expressed, and
neither capability can move to a different backend without disturbing the other.
Each capability's credentials are its own.

**D5 — Vendor vocabulary stays out of domain types, route handlers and public
façade barrels.** `docs/CONVENTIONS.md` §7 already forbids it in domain
vocabulary. Two violations are live and are recorded, not fixed here because both
are stored/consumer-visible shapes: the `PaymentProviderKey = "cashfree" |
"memory"` domain type in `server/payments/payment-provider.ts`, and the re-export
of the vendor-specific `betterStackTransport` / `BetterStackTransportOptions`
from the `server/logging/index.ts` façade, which lets a caller bypass the
`LOG_TRANSPORTS` selection. A vendor wire scheme — its signature algorithm and
header names — is adapter knowledge, so an inbound webhook's verification belongs
on the port (`PaymentProvider.verifyWebhook` is the model); `MessageTransport`
must gain the same seam before the notification vendor can be called swappable at
all.

**D6 — The swap cost is exactly four edit points, and this is the contract.**
Swapping one provider touches (a) its adapter directory, (b) its composition root,
(c) its accessor in `config/env.ts` — the only module allowed to read
`process.env` — and (d) the operator pair `.env.example` + `docs/Configuration.md`.
No other file may need to change; a PR that must change a fifth is a defect in
this seam and is reviewed as one.

**D7 — Documentation states the shipped behaviour, even when that behaviour is
wrong.** Where the code and `docs/Configuration.md` disagreed (§Context, third
bullet), the document is corrected to the measured behaviour and the misbehaviour
is routed as a card. A document that describes the code we wish we had is worse
than no document.

## Consequences

- The environment contract keeps its vendor-prefixed credentials (D1). No rename
  is proposed for `CASHFREE_*`, `NOVU_API_KEY`, `NOVU_WEBHOOK_SECRET`,
  `BETTER_AUTH_SECRET`, `BETTERSTACK_SOURCE_TOKEN` or any `R2_BUCKET_*`: each is
  a value issued by that account.
- Four renames follow from D2–D4 and are **not** performed here, because each
  changes the test-facing contract. They are routed as cards:
  1. `MESSAGE_TRANSPORT` admits `novu` (not `ses`);
  2. `QUEUE_PROVIDER` admits `upstash` (not `mongo`) and names the `UPSTASH_*`
     pair as its prerequisite;
  3. `PAYMENT_PROVIDER` stops admitting `stripe` until a Stripe adapter exists,
     or finds it at boot rather than at first use;
  4. `RATE_LIMIT_REDIS_*` and `QUEUE_REDIS_*` replace the shared `UPSTASH_*`
     pair, and `STORAGE_*` replaces `R2_*` for the four S3-protocol properties.
- Until those cards land, `.env.example` and `docs/Configuration.md` state the
  measured truth (D7), so an operator can configure a deployment correctly from
  the documents today.
- `getObjectStorage()` builds a fresh `@aws-sdk/client-s3` `S3Client` (its own
  connection pool) on **every** call for `STORAGE_PROVIDER=s3`, because only the
  memory adapter is memoized. In production that is a new client per request.
  This record fixes it: the adapter is built once per process, matching the
  memory adapter's memoization and `getConfig()`'s own "read the environment
  once" contract. Observable behaviour is unchanged — the same selection still
  yields an adapter with the same semantics — and the integration suite covers
  it (`uploads-*`, `branding-upload`, `selfie-*`).
- The notification webhook's Svix verification is routed as a card: the
  `MessageTransport` port gains a `verifyWebhook(rawBody, headers)` seam shaped
  like `PaymentProvider`'s, the route stops importing `getNovuRuntimeConfig()`,
  and `ses`/`novu` swapping becomes an adapter change on the inbound leg too.

## Rejected alternatives

- **Rename every credential to its capability** (`PAYMENT_CLIENT_SECRET`,
  `STORAGE_ACCESS_KEY_ID`). Rejected: a secret is not portable (D1) and a shared
  capability name invites reusing one vendor's secret for another.
- **Prefix credentials with the capability** (`PAYMENT_CASHFREE_CLIENT_ID`).
  Rejected as the default: it doubles the length, and it is ambiguous exactly
  where this codebase already has two capabilities on one vendor (the
  `UPSTASH_*` pair). The capability is already carried by the selector, and D4
  removes the one real collision.
- **A single cross-vendor variable** (`STORAGE_ENDPOINT` reused by R2, S3 and
  MinIO). Rejected: it is correct for the four protocol properties and D3 adopts
  it there, but it must not reach a credential — a stale value from the previous
  vendor would then keep working silently.
- **Drop the `memory` adapters to remove the selector entirely.** Rejected: the
  in-process doubles are what let the suites boot with no vendor account, and
  `getConfig()` already refuses `memory` in production.
- **Refactor the four fail-closed credential accessors into one helper.**
  Rejected: `getStorageRuntimeConfig()` stores **trimmed** values while
  `getPaymentsRuntimeConfig()` stores raw values and only _checks_ trimmed, so a
  shared helper would have to carry both semantics behind a flag — trading a
  duplicated 8-line key list for a subtler hazard. D6 already gives the property
  that matters: one module to edit.

## Decision addendum — D3 and D4 accepted, landed (2026-12-01)

The owner accepted **D3 in full** and accepted **D4's split with the names
re-scoped** (decision comment of record: card `t_346d640c`, comment 2347). The
rename shipped on `main`; this section records the decision and the shipped
behaviour, and it changes no other clause. D1, D2, D5, D6 and D7 stand, and
`docs/adr/README.md` keeps this record's one row, number `0998`, status
`Accepted` — the addendum draws no number.

### 1. D3 — accepted in full

| Retired name              | Shipped name                   |
| ------------------------- | ------------------------------ |
| `R2_ENDPOINT`             | `STORAGE_ENDPOINT`             |
| `R2_REGION`               | `STORAGE_REGION`               |
| `R2_ACCESS_KEY_ID`        | `STORAGE_ACCESS_KEY_ID`        |
| `R2_SECRET_ACCESS_KEY`    | `STORAGE_SECRET_ACCESS_KEY`    |
| `NOVU_TIMEOUT_MS`         | `MESSAGE_TRANSPORT_TIMEOUT_MS` |
| `BETTERSTACK_INGEST_HOST` | `LOG_INGEST_HOST`              |

The four S3 rows are **S3-protocol properties**, and the selector that admits
them, `STORAGE_PROVIDER=s3`, is documented as "R2 **or any S3 API**": an endpoint,
a region and an access-key pair are the same three properties against R2, AWS S3
or MinIO, so the vendor name is false for every operator who is not on R2. The
timeout and the ingest host are **knobs the deployment owns** — the timeout is
this application's own request deadline, and any NDJSON endpoint satisfies the
ingest host — so they name the capability for the same reason.

Two names keep the vendor prefix: `R2_BUCKET_ORIGINALS` / `_THUMBNAILS` /
`_EXPORTS` / `_BRANDING`, because a bucket is a resource the vendor account owns
and the prefix states which account holds it (D1); and `ATLAS_SEARCH_ENABLED`,
because Atlas search is a capability only Atlas provides.

### 2. The D1 boundary — why this is not a contradiction of D1

D1's vendor prefix applies to a credential whose **issuing account the deployment
manifest names**. `CASHFREE_*`, `NOVU_API_KEY`, `BETTER_AUTH_SECRET` and
`BETTERSTACK_SOURCE_TOKEN` each name the account in the same manifest, so D1 is
unchanged for all four. The S3 access-key pair is the exception that proves the
rule: **no env key names the S3 account** — `STORAGE_ENDPOINT` names a service,
not an account, and the same pair carries an R2 key, an AWS key or a MinIO key
depending on that endpoint. A name that asserts an issuer the manifest never
states is the safety hole D1 exists to close (a stale R2 secret silently used
against another store), so the pair takes the capability name.

One reconciliation belongs here, because §Rejected alternatives cites the shipped
name: its bullet **"Rename every credential to its capability"
(`PAYMENT_CLIENT_SECRET`, `STORAGE_ACCESS_KEY_ID`)** keeps its principle — a
credential the manifest attributes to a named account is not portable and must
not take a capability name — but its `STORAGE_ACCESS_KEY_ID` illustration no
longer holds, because no env key names the S3 account. The rejection stays as
written; this paragraph annotates it, and only the illustration is retired.

### 3. D4 — accepted, names re-scoped

The **split is the decision**: one credential pair may not serve two capabilities.
The names D4 proposed, `RATE_LIMIT_REDIS_*` and `QUEUE_REDIS_*`, are superseded
by the shipped four names:

| Retired shared name        | Shipped name (rate limiter)     | Shipped name (queue)       |
| -------------------------- | ------------------------------- | -------------------------- |
| `UPSTASH_REDIS_REST_URL`   | `RATE_LIMIT_UPSTASH_REST_URL`   | `QUEUE_UPSTASH_REST_URL`   |
| `UPSTASH_REDIS_REST_TOKEN` | `RATE_LIMIT_UPSTASH_REST_TOKEN` | `QUEUE_UPSTASH_REST_TOKEN` |

Two measured reasons drive the re-scope. First, the token is **issued by the
Upstash account**, so a capability-named credential is exactly the shape D1 and
§Rejected alternatives reject. Second, both adapters send an
`authorization: Bearer <token>` header over **HTTPS to an Upstash REST endpoint**
(`rate-limit/adapters/upstash.ts:85`, `adapters/upstash-queue.ts:103`), so
`_REDIS_URL` would name a protocol this application does not speak.

This addendum therefore **supersedes the `RATE_LIMIT_REDIS_*` / `QUEUE_REDIS_*`
phrasing of §Consequences' fourth bullet**, by addendum and not by edit: the
bullet is left as written, as an accepted record is never rewritten. The
`RATE_LIMIT_PROVIDER` selector keeps its `redis` value — a protocol-named
selector value is what §Context already accepts — and the credentials beside it
now name the account that issued them.

### 4. Migration story — none

There is **no compatibility shim**: no old-name read, no fallback, no deprecation
alias, one release. Two reasons. A shim keeps the vendor name alive, which is the
defect the rename removes. And a shim for the D4 pair is **semantically
impossible**: one old pair cannot be mapped onto two capability-scoped pairs
without re-creating the coupling D4 removes.

The migration instruction is the old→new table in `docs/Configuration.md`, and the
fail-closed `ConfigError` names the missing **new** keys. The code **pins** the
absence — a test, not a promise: with only the retired names set and the new name
blank, `getStorageRuntimeConfig()` refuses and names the `STORAGE_*` keys
(`env-variable-names.test.ts:402`), and a retired name written anywhere into
`.env.example` reds the template sweep.

### 5. Scope correction — D6 bounds a swap, not a rename

D6's "four edit points" is the bound for an **adapter swap**. A **variable
rename** touches every literal carrier of the name: `env.ts`, `.env.example`,
`docs/Configuration.md`, the config specs, `rate-limit/factory.ts`'s
`ConfigError` key names, the e2e production launcher and the integration
fixtures. A rename scoped from D6 ships half-done; scope the next one from this
paragraph.

### 6. Landed evidence

- **Pins (RED):** card `t_46b8b207`, spec head `fff721ae`, branch
  `OP-142-task-env-variable-capability-names`, draft PR
  [#1033](https://github.com/yahodu/openpic-webapp/pull/1033).
- **Rename (GREEN):** PR [#1033](https://github.com/yahodu/openpic-webapp/pull/1033)
  merged as squash `e2c9f3dc` (2026-12-01T10:42:35Z); tested head `fc8867dc`
  carried 15 check-runs, every conclusion `success`.
- **Follow-up pins:** PR [#1036](https://github.com/yahodu/openpic-webapp/pull/1036)
  merged as squash `f7d65278`; it pins the `.env.example` prose and the factory's
  `ConfigError` key names, so a retired name cannot return through the template.
- **Counts** on this branch's tree (base `21c39abd` — the trunk head at the
  branch cut — with this addendum applied): focused unit `12 files`,
  `578 passed (578)` — `env-example.test.ts`, `env-variable-names.test.ts` and
  the ten `adr-*` guards; whole `unit` `216 files`,
  `3880 passed | 3 skipped (3883)`; whole `integration` `168 files`,
  `1826 passed (1826)` at `f7d65278`, one docs-only commit before the base.
- **Shipped surfaces:** `.env.example` declares 50 active keys; the eight retired
  names survive in no production module and in no e2e launcher, only in the pin
  spec that asserts their absence and in the `docs/Configuration.md` old→new
  table.
