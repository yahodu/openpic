# ADR-1002 — OP-142: a selector value builds the adapter it names, pinned

- **Status:** Accepted · **Date:** 2026-11-30
- **Card:** TEST `t_4bd8b1cc` (openpic-webapp-testcase-writer), the RED sibling of the GREEN card `t_b224bbb3` · **Branch:** `OP-142-task-selector-adapter-correspondence-pins` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_4bd8b1cc`
- **Lane:** board-wide / process (environment and provider decoupling) · **Consumes:** `1002` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). The four `Next free` cells that read `1001` advance to `1003`; no cell is lowered and no range is re-cut
- **Spec sources:** `apps/web/src/server/config/env.ts` (`PROVIDER_SPECS`: five selectors, eleven admitted values), the five composition roots (`server/rate-limit/factory.ts`, `server/storage/get-object-storage.ts`, `server/queue/get-work-queue.ts`, `server/payments/get-payment-provider.ts`, `server/adapters/message-transport-provider.ts`), `src/instrumentation.ts`, `docs/Configuration.md` ("Provider selection")
- **Consumers:** `apps/web/src/server/config/provider-selector-correspondence.test.ts` (new), `apps/web/src/test/helpers/provider-specs.ts` (new), `apps/web/src/instrumentation.test.ts`, `apps/web/src/test/factories/env.ts`
- **Relates to:** [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) (D2, the rule this record pins, and D7, the measured behaviour it records), [ADR-0001](ADR-0001-ports-and-adapters.md) (the port/adapter rule), [ADR-0383](ADR-0383-op105-memory-payment-provider-red.md)/[ADR-0384](ADR-0384-op105-memory-payment-provider-green.md) and [ADR-0421](ADR-0421-op107-checkout-green.md) (the payment port and its runtime wiring), [ADR-0540](ADR-0540-op114-branding-upload-red.md) (the object-storage port), [ADR-0721](ADR-0721-op124-single-put-complete-link-only-green.md) (the queue runtime wiring), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's own ledger row), [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) (the pool draw)

## Context

[ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) D2 states the rule
this record exists to enforce: the value of a `*_PROVIDER` / `MESSAGE_TRANSPORT`
switch is read by exactly one composition root, which constructs exactly one
concrete adapter, so **the value must be that adapter's name**. The same record
measured four values that break it on `origin/main` `cd917fd0`:

```text
MESSAGE_TRANSPORT=ses                   -> the Novu transport (not an SES client)
QUEUE_PROVIDER=mongo, UPSTASH_* set     -> the Upstash REST queue (not a Mongo-backed one)
QUEUE_PROVIDER=mongo, UPSTASH_* unset   -> ConfigError: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
PAYMENT_PROVIDER=stripe, APP_ENV=production -> getConfig() PASSES, so the process BOOTS;
                                             only the first payment call refuses
```

Nothing measured the correspondence, so all four shipped, and the documentation
that described them drifted with them. ADR-0998 routes the repair as a contract
change (its §Consequences items 1–3), because a rename touches tests, the
template and the documentation at once; the GREEN card `t_b224bbb3` performs it.
A rename with no pin is a rename that can be undone by the next refactor, so the
pins have to land first, and they have to be written so that the rename itself
does not edit them.

## Decision

**D1 — the value list is derived from `PROVIDER_SPECS`, never written in the
spec.** `provider-specs.ts` reads the `PROVIDER_SPECS` declaration out of
`apps/web/src/server/config/env.ts` — the same technique `env-example.test.ts`
already uses for `rawSchema` — and the correspondence cases are
`it.each` over every `(selector, value)` pair it admits (eleven today). A value
added to the declaration is pinned in the next run without editing anything, and
it fails until a composition root builds the adapter it names.

**D2 — the assertion is "which adapter was built", observed at the composition
root.** The five roots are the only place a vendor is chosen (ADR-0001,
`docs/CONVENTIONS.md` §6), so the seam under test is the root, and the ten
adapter modules it draws from are replaced by a brand object carrying **the
selector value that adapter implements**. The case
`$selector=$value builds the $value adapter` then reads the brand and compares it
with the admitted value:

```text
MESSAGE_TRANSPORT=ses  ->  built novu   (expected 'novu' to be 'ses')
QUEUE_PROVIDER=mongo   ->  built upstash (expected 'upstash' to be 'mongo')
PAYMENT_PROVIDER=stripe -> ConfigError: Invalid application configuration: PAYMENT_PROVIDER
```

The brands are the rule's other half, and two of them name a protocol rather than
a vendor (ADR-0998 §Context): `redis` builds the Upstash REST rate limiter and
`s3` builds the `@aws-sdk/client-s3` object store. Both values stay, because they
name the protocol the adapter speaks; the vendor names are what ADR-0998 D3/D4
move out of the _credential_ keys, not out of the value.

**D3 — the credential prerequisite belongs to the capability, not to the value
name.** `CREDENTIALS` carries one row per selector — the variables
`docs/Configuration.md`'s "Provider selection" row names for it — and the cases
are `it.each` over the admitted non-memory selections: every prerequisite absent
must refuse naming **exactly** that set, and each single name blanked must refuse
naming **that name alone** (a blank is a missing credential, never a wildcard).
Because the row is keyed by selector, the `ses`→`novu` and `mongo`→`upstash`
renames change only the case names. `MESSAGE_TRANSPORT`'s prerequisite is the
case ADR-0998 found documented as "—": it demands `NOVU_API_KEY`.

**D4 — characterization, and exactly where the RED is.** The two `memory` arms,
the `redis` and `s3` arms and all credential cases describe behaviour that is
already correct on this tree: they are characterization pins, and they must stay
green. The RED is five cases, and it is the whole point of the card: the three
mismatched values, the boot validator accepting `stripe`, and the production boot
resolving instead of refusing. The measured behaviour of the three bad values is
recorded **here and in the assertion messages**, never as a separate case keyed to
a value the GREEN card is about to rename — a shipped case that stubs `ses`,
`mongo` or `stripe` would have to be edited by the GREEN card, and editing a test
to make a rename land is how a pin rots.

**D5 — `PAYMENT_PROVIDER` is the one value-keyed credential set.** Only
`cashfree` builds a payment adapter, so its four `CASHFREE_*` names are demanded
when and only when that value is selected; any **other** admitted non-memory
payment value names no adapter, and the boot validator must refuse it naming
`PAYMENT_PROVIDER` rather than accept a deployment that cannot take a payment.
That is one case, and it reports every offending value in a single failure.

**D6 — the production fixture derives its selections from `PROVIDER_SPECS`.**
`makeProductionEnv()`'s `NON_MEMORY_PROVIDERS` was a literal naming `ses`,
`mongo` and `stripe`; after the GREEN rename every spec that builds a production
environment would have stubbed a value the validator refuses, reddening suites for
a reason that is not their own. It now takes, per selector, the **last** non-memory
value the declaration admits — default-first order, adapter-backed value last —
which is byte-identical to the old literal for four selectors and moves
`PAYMENT_PROVIDER` from `stripe` (which builds nothing) to `cashfree`. The
factory-derived fixtures therefore needed no edit. Two shipped specs still
hard-coded a dropped literal **outside** `makeProductionEnv()` — `env.test.ts`
asserted `"mongo"` and `message-transport-provider.test.ts` defaulted `"ses"` —
and the TEST lane renamed them to `upstash` and `novu` in `b0643dc2`, before the
GREEN. The "no test edit" property holds for the GREEN card; these two renames
belong to the TEST lane.

**D7 — the boot is pinned twice.** `getConfig()` under a production environment
whose `PAYMENT_PROVIDER` the validator refuses (previously `stripe`, admitted
without any adapter; now an unknown value) must refuse naming `PAYMENT_PROVIDER`
(the "names no adapter" case), and `src/instrumentation.ts`'s `register()` must
propagate that refusal, because that call is the only validation the production
boot performs. Today the second case fails with `promise resolved "undefined"
instead of rejecting`: the production process starts and the first payment call
is the first thing to fail.

**D8 — no pin on the documentation's text.** The payments row names its
credentials in prose ("the four `CASHFREE_*` values below"), so no row parser can
read a credential set for it, and the row is rewritten by the GREEN card. A
text-sensitive assertion here would compile the GREEN card's documentation into a
test it is forbidden to edit. The doc↔code agreement is GREEN's acceptance
criterion; this record's `CREDENTIALS` table is the pin, and it names the same
variables.

**D9 — the parser fails loudly.** A missing `PROVIDER_SPECS` declaration, a
declaration with no `= [` … `\n];` array literal, a block whose `key: "…"`
entries do not all parse as `{ key, values }`, and an entry that admits no value
each throw. A reformatted declaration must fail the run, never quietly shrink the
pinned value set — the same contract the `docs/Configuration.md` parsers carry.

**Rejected alternatives.** Listing the admitted values in the spec: it is the
drift the card exists to prevent, and it is the reason the three bad values
shipped. Asserting on the vendor `fetch` traffic instead of the constructed
adapter: it observes the adapter's behaviour rather than the selection, so a
value that builds the wrong adapter would read green until the adapter is called,
which is exactly the `stripe` defect. Keeping a characterization case for
`ses`/`mongo`: it would be a shipped spec stubbing a value the next card renames.
Pinning `PROVIDER_SPECS` against the `Configuration.md` row's allowed-values cell:
that is a documentation pin with its own owner, and the cell is rewritten by the
GREEN card. Making `getConfig()` the only boot pin: it would not show that
`instrumentation.ts` actually calls it, which is the half that decides whether a
production process starts.

## Evidence

Measured on this branch (off `origin/main` `cd917fd0`, rebased onto the trunk that
carries [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md)), four
files, no production change:

```text
focused  apps/web/src/server/config/provider-selector-correspondence.test.ts
         + apps/web/src/instrumentation.test.ts        ->  5 failed | 45 passed (50)
whole    vitest run --project unit                     ->  5 failed | 3656 passed | 3 skipped (3664) / 204 files
pre-pin  vitest run --project unit (pins absent)       ->  3619 passed | 3 skipped (3622) / 203 files
adr      vitest run --project unit apps/web/src/test/unit/adr ->  396 passed (396) / 10 files
```

The five failures are the pins, and each names its defect:

```text
× QUEUE_PROVIDER=mongo builds the mongo adapter            expected 'upstash' to be 'mongo'
× PAYMENT_PROVIDER=stripe builds the stripe adapter        ConfigError: Invalid application configuration: PAYMENT_PROVIDER
× MESSAGE_TRANSPORT=ses builds the ses adapter              expected 'novu' to be 'ses'
× refuses every admitted PAYMENT_PROVIDER value that builds no adapter, naming the selector
                                                            [ "stripe: accepted at boot (the process would start)" ]
× refuses to boot when PAYMENT_PROVIDER names a payment backend no root builds
                                                            promise resolved "undefined" instead of rejecting
```

A sixth failure is recorded because it is the datum that proves this record has
to land with the pins: with the specs and the helper in place and **this record
absent**, the whole `unit` project reported `6 failed | 3655 passed | 3 skipped
(3664)` / 204 files, the sixth being `adr-source-references.test.ts` reporting
`apps/web/src/test/helpers/provider-specs.ts` as citing a record that did not
exist (`dangling-reference`, `0998`). It clears with this record on the same
branch — the same datum ADR-0997 recorded for its own record.

**One discriminating probe**, on the tracked `env.ts` (mutate, focused spec,
restore): the queue arm's reported name changed from `UPSTASH_REDIS_REST_TOKEN`
to `UPSTASH_REDIS_URL` — a typo, not a missing refusal — reds exactly the two
cases that own that name:

```text
× QUEUE_PROVIDER=mongo refuses when every prerequisite is absent, naming exactly them
    expected [ 'UPSTASH_REDIS_URL', 'UPSTASH_REDIS_REST_URL' ] to deeply equal
             [ 'UPSTASH_REDIS_REST_TOKEN', 'UPSTASH_REDIS_REST_URL' ]
× QUEUE_PROVIDER=mongo treats a blank UPSTASH_REDIS_REST_TOKEN as missing
    expected [ 'UPSTASH_REDIS_URL' ] to deeply equal [ 'UPSTASH_REDIS_REST_TOKEN' ]
```

`env.ts` was restored to `sha256 24c773cd…967858c4` after the probe and
`git status --short` showed only this card's four files.

## Consequences

- A value added to `PROVIDER_SPECS` is pinned by the next run: it either builds
  the adapter it names or reds the suite with the pair in the message. A sixth
  capability is a sixth root, and its absence reds `declares the five capability
selectors` before any case runs.
- The GREEN rename lands with **no test edit**: the correspondence cases follow
  the declaration, the credential rows follow the capability, and the production
  fixture follows the declaration. Two shipped specs outside the fixture
  hard-coded a dropped value (`env.test.ts` `"mongo"`,
  `message-transport-provider.test.ts` `"ses"`) and the TEST lane renamed both in
  `b0643dc2` before the GREEN; the factory-derived fixtures needed no edit. The
  property the GREEN card's "do not edit a test to make the suite green"
  instruction needs is satisfied by the declaration.
- A selector whose value names no adapter cannot be added quietly: it fails at
  the correspondence case, at the boot case, or both.
- Not covered on purpose: the adapters' own behaviour (each adapter has its own
  spec), the `memory`-in-production refusal (`config/env.test.ts` owns it), the
  `Configuration.md` and `.env.example` text (D8), and whether a credential set is
  _correct_ — only that it is demanded and named. `STORAGE_PROVIDER=s3` keeps its
  `R2_*` prerequisite names, because renaming those keys is a separate decision
  card (ADR-0998 D3).
- Reversal condition: when a **second** payment adapter exists, `PAYMENT_ADAPTER_VALUES`
  gains it and the credential table becomes value-keyed for that selector; the
  "names no adapter" case then covers only the values with no adapter, and the
  per-value credential cases run for both.

## Numbering

The four-surface sweep that drew `1000`:

1. the trunk (`origin/main` `5924da3a` at the draw) carried this directory up to
   `ADR-0998`, and `ADR-0999` was reserved by the then-running LAND+RECORD card
   `t_cad43d84`, whose reservation field names it before its record exists;
2. the all-ref object listing over this directory ended at `ADR-0998`, so no ref
   held `0999` or `1000`;
3. the lane worktree trees were this card's (this record was the only `10xx`) and
   the env-provider-decoupling tree (which holds `ADR-0998`);
4. the only open PR head other than this card's held no `10xx`.

So the highest in-flight reservation was `0999` and this record drew **`1000`**,
the next free number above it under
[ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §3, and no number was
reissued. The four `Next free` cells read `0999` at that cut and advanced to
`1001`.

**The re-check (card `t_afba4138`, 2026-11-30).** The review of `t_4bd8b1cc`
measured that PR #998 drew `1000` independently at `06:21:29Z`, after this
branch's head already held it: a pool draw is not a lock
([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 28, the
`0968` condition). At `origin/main` `fb8351cb` the four surfaces read:

1. the trunk ends at `ADR-0999`;
2. the all-ref object listing holds `ADR-1000` and `ADR-1001`;
3. the open PR heads hold `ADR-1001` (PR #1000, `95d10db5`) and `ADR-1000`
   (PR #998, `51a36e72`), and the lane worktree trees hold `ADR-1000` and
   `ADR-1001`;
4. `ADR-1002` is held by no head, no worktree tree and no ref.

`1001` is therefore held by a live head that is not this one, so this record
moves to **`1002`** — the next free number above the highest live head, never a
number another live head holds. The four `Next free` cells read `1001` at this
cut; the higher of `1001` and `1002 + 1` is `1003`, so each advances to `1003`
and none is lowered. Hot spot: the ledger in this directory (this record's row
and the four cells) — merge as a union keeping the highest value in every cell.
The number is re-checked against every open PR head immediately before the merge
(§9.1 G7).
