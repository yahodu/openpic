# ADR-1003 — OP-142: a frozen record may not state a stale admitted set

- **Status:** Accepted · **Date:** 2026-12-01
- **Card:** TEST `t_a108cc31` (openpic-worker-testcase-writer), the follow-up raised by the review of PR [#1039](https://github.com/yahodu/openpic-webapp/pull/1039) · **Branch:** `OP-142-task-adr-selector-vocab-guard` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_d2e5dcae`
- **Lane:** board-wide / process (environment and provider decoupling) · **Consumes:** `1003` — a **pool draw**, because the `0300`–`0319` block is exhausted ([ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18). The four `Next free` cells that read `1003` advance to `1004`; no cell is lowered and no range is re-cut
- **Spec sources:** `apps/web/src/server/config/env.ts` (`PROVIDER_SPECS`, `:148`–`:154`: five selectors, eleven admitted values), `docs/adr/*.md` (the frozen records), `docs/Configuration.md` (“Provider selection”)
- **Consumers:** `apps/web/src/test/unit/adr-selector-vocabulary.test.ts` (new), `apps/web/src/test/helpers/adr-selector-vocabulary.ts` (new), which reads the declaration through the existing `apps/web/src/test/helpers/provider-specs.ts`
- **Relates to:** [ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) (D2, the decision whose renames the ten drifted records predate), [ADR-1002](ADR-1002-op142-selector-adapter-correspondence-pins.md) (the code-side pin of the same vocabulary; this record pins the prose side), [ADR-0302](ADR-0302-adr-number-guard-contract.md) (the guard family this spec joins), [ADR-0319](ADR-0319-every-adr-record-carries-a-ledger-row.md) (this record's own ledger row), [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) (the pool draw)

## Context

The admitted vocabulary of the five capability selectors lives in exactly one place,
`PROVIDER_SPECS` in `apps/web/src/server/config/env.ts`. When
[ADR-0998](ADR-0998-provider-naming-and-selector-vocabulary.md) D2 renamed
`MESSAGE_TRANSPORT`'s `ses` → `novu` and `QUEUE_PROVIDER`'s `mongo` → `upstash`, and
**removed** `PAYMENT_PROVIDER`'s `stripe` because no adapter was ever built for it,
every record that predates the decision kept stating the old vocabulary in the
**present tense**. The drift was found by hand, one record at a time, four times, and
each round cost a docs-only correction PR:

| Round | Card / PR                                                                    | Records corrected                           | The stale claim                                       |
| ----- | ---------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------- |
| 1     | `t_5d40ba8c`, PR [#1034](https://github.com/yahodu/openpic-webapp/pull/1034) | ADR-1000                                    | `ses` as a `MESSAGE_TRANSPORT` value                  |
| 2     | `t_ce4c36a7`, PR [#1035](https://github.com/yahodu/openpic-webapp/pull/1035) | ADR-0108                                    | `memory \| ses`, and “`novu` is not a valid selector” |
| 3     | `t_cabb48ad`, PR [#1037](https://github.com/yahodu/openpic-webapp/pull/1037) | ADR-0380, -0383, -0680, -0681, -0682, -0999 | `mongo` / `stripe` as admitted values                 |
| 4     | `t_757354ab`, PR [#1039](https://github.com/yahodu/openpic-webapp/pull/1039) | ADR-0384 (×2), ADR-0420                     | `PAYMENT_PROVIDER=stripe` as an admitted value        |

Nothing red under `apps/web/src/test/unit/adr*` for any of the ten:
`adr-source-references` checks references and measured heads, `adr-item-sections`
checks `§N item M` citations, `adr-ledger-shape` checks the ledger table, and the rest
check numbering, links, ranges, consumers and code-span hygiene. **No guard read
`PROVIDER_SPECS` next to `docs/adr/**`.** [ADR-1002](ADR-1002-op142-selector-adapter-correspondence-pins.md)
pins the code side of the same vocabulary — that every admitted value builds the
adapter it names — and says nothing about what the records claim it admits, which is
why the prose could keep drifting while the code was pinned.

## Decision

**D1 — the sweep covers every in-scope record, and the vocabulary comes from the
declaration.** `checkRepositorySelectorVocabulary(root)` reads every file under
`docs/adr` whose name matches the family's `IN_SCOPE_ADR_NAME_PATTERN`
(`^ADR-.*\.md$`; the ledger `README.md` is not a record), and its specs default to
`providerSpecs()`, the existing parser of the `PROVIDER_SPECS` block. A value added to
or renamed in `env.ts` therefore lands with **no edit to the guard**, and no second
copy of the vocabulary exists to drift. The spec's narrowed-declaration case passes a
spec list whose `PAYMENT_PROVIDER` values are `memory` and `stripe`; the sentence
stating `memory | cashfree` then reds, and `cashfree` — not `stripe` — is reported.

**D2 — a claim is a clause with a present-tense admission verb and a declared key.**
The unit is a **clause**: it ends at `.`, `;`, `:`, `!`, `?`, a blank line, a heading
line, a conjunction phrase (`and`, `but`, `so`, `while`, `whereas`, `yet`, `nor`,
`which`, `then` after a comma) and a fenced block's edges. A single line break is a
_soft_ break, because records are hard-wrapped at 100 columns and a key and its values
routinely sit on different lines of one clause. A clause is a claim only when it
carries `admits` / `accepts` / `supports` / `allows` / `permits` (singular or plural)
**and** names one of the five declared keys.

**D3 — every value a claim names must be admitted by the key it is about.** Three
spellings are read inside a claim: a backticked value (`stripe`), a backticked
`|`-separated list (`memory | stripe`), and a `KEY=value` assignment
(`PAYMENT_PROVIDER=stripe`). A `KEY=value` is attributed to its own key; every other
value to the nearest key mention in the clause. A value outside `values` is one
`unadmitted-selector-value` issue naming the file, the clause's 1-based line, the key
and the value.

**D4 — discrimination is the point, not recall, and no record is allowlisted.** The
ten corrected records now carry the stale vocabulary **as history**, and the whole
sweep must be green on the trunk, so four exclusions are structural rather than
per-record:

- **the past tense is not a claim** — `admitted`, `accepted`, `was`, `then`, `removed`,
  `renamed`, `dropped` are outside the verb set, so
  “`PAYMENT_PROVIDER` then admitted `memory | stripe`” is silent;
- **an attributed quotation is not the record's own claim** — every quoted span, straight
  (`"…"`) or typographic (`“…”`), is blanked before the clause is read, so
  “§The persisted key's present-tense "`PAYMENT_PROVIDER` admits `memory`, `stripe`
  and `cashfree`" was false” is silent (ADR-0999, ADR-0380, ADR-0383, ADR-0384 and
  ADR-0681 all report the earlier revision this way);
- **a fenced block is code, not prose** — never read, so a transcript that echoes
  `PAYMENT_PROVIDER=stripe` stays silent (ADR-1002's pin table carries one);
- **a value's own polarity is respected** — a value negated in place (`not `ses``,
“`ses` is not an admitted value”), named as a replacement's source (`from
`stripe``), or removed (`removed `stripe``) is not an admission, so ADR-0998's
  routed-rename list and ADR-1000's cost paragraph stay silent.

An allowlist of records was rejected outright: `MEASURED_COMMIT_EXEMPTIONS`
(`apps/web/src/test/helpers/adr-source-references.ts:674`) is an **equality**
allowlist, and a docs-only correction of an exempt record has no legal repair path —
the same trap must not be rebuilt here.

**D5 — the report is deterministic and the sweep cannot pass vacuously.** Issues are
sorted by file, then line, then key, then value; `scannedRecords` and `checkedClaims`
are returned so a sweep that read nothing, or read no claim, reds instead of passing,
and a root with no `docs/adr` **throws** rather than reporting an empty green.

**D6 — characterisation, a fixture RED, and mutation evidence.** The repository sweep
is green on arrival and must stay green: this card changes no record. What the RED
is, is the guard's own arm — the file cannot load without
`apps/web/src/test/helpers/adr-selector-vocabulary.js`, and each of the six drift
shapes is a fixture case that reds when its arm is removed. The mutations are the
evidence, and the shipped code is what the last run measured.

**Rejected alternatives.** Reading `docs/Configuration.md` instead of `PROVIDER_SPECS`
— the document is the other thing that drifts, and ADR-1002 D8 already refuses to pin
its prose. Pinning the six shapes as the only patterns — ADR-0999's
`PAYMENT_PROVIDER` admitted `memory`, `stripe` and `cashfree` bullet is none of them,
and a pattern list is an allowlist by another name. Reading a whole sentence rather
than a clause — a sentence may carry a present claim and a historical restatement
(ADR-1002 §D6 carries both), and the clause is the narrowest unit that still contains
one verb and its values. Making the verb set past-tense-inclusive to raise recall —
measured: it reds eight real records (the mutation below) for exactly the history the
corrections stamped.

## Evidence

Measured on this branch, cut from `origin/main` `8f50025f`, two test files, no
production change:

```text
baseline  vitest run --project unit apps/web/src/test/unit/adr ->  10 files, 396 passed (396)  at 8f50025f
RED       the spec before the helper exists              ->  Cannot find module '../helpers/adr-selector-vocabulary.js'
GREEN     vitest run --project unit apps/web/src/test/unit/adr ->  11 files, 423 passed (423)  (+27 cases)
sweep     scannedRecords 507, checkedClaims 11, issues 0
```

The six shipped drift shapes are fixture cases, and each reds on its own arm: the
bolded parenthesised list ``(`memory`, `stripe`, **`cashfree`**)``, `PAYMENT_PROVIDER=stripe`,
`memory | stripe`, `memory | mongo`, `memory | ses`; the corrected forms —
“`PAYMENT_PROVIDER=stripe`, the value admitted then”, the past-tense restatements and
the attributed quotations — are cases that must pass.

**Four probes, each on a tracked file (mutate, focused spec, restore), and nothing
committed:**

```text
1. ADR-0384 §Record correction restored to the present tense
   `PAYMENT_PROVIDER` now admits `memory | stripe`
   -> 1 failed, issue { file: docs/adr/ADR-0384-…-green.md, line: 104,
                        key: PAYMENT_PROVIDER, value: stripe }
   restored: sha256 bc58a7ae…e1f8a, `git status --short` clean

2. the quotation arm removed (blanking skipped)
   -> sweep reds 5 records: ADR-0383, -0681, -0682, -0999 and the fixture
      (the attributed quotations of the earlier revision)

3. the verb set widened to the past tense (`admits|admitted|accepts|accepted`)
   -> sweep reds 8 records (ADR-0108, -0383, -0384, -0420, -0681, -0682, -0999,
      -1000) and the three past-tense fixture cases

4. the identical tree with no mutation
   -> 27 passed (27), and the repository sweep 423 passed (423) across 11 files
```

`tsc -p apps/web/tsconfig.json --noEmit` exit 0; `eslint` 0 errors and 0 warnings on
both files; `prettier --check` clean.

## Consequences

- A record that states a present-tense admitted set now has an owner: the vocabulary
  is read from `PROVIDER_SPECS`, so the next rename reds any record that keeps the
  old value in the present tense, with the file, the line, the key and the value in
  the failure.
- A correction still lands the way the four rounds did — by stamping the claim as
  history in a `## Record correction` section; the guard pushes the author toward the
  past tense and the attributed quotation rather than an exception.
- **Not covered on purpose:** a bare value with no key in the same clause (“the
  selector admits `stripe`” after `PAYMENT_PROVIDER` was named in the previous
  sentence) is out of scope — measured, the corpus has eleven claims and every one
  names its key, and widening the window is how the false positives return. A
  selector-shaped name that is not in `PROVIDER_SPECS` (`LOG_TRANSPORTS`) is out of
  scope, and the ledger's prose cells are out of scope because `README.md` is not a
  record. `.env.example` and `docs/Configuration.md` are not read here; their pins
  have their own owners.
- **Reversal condition:** when a sixth capability is declared, it is pinned by the
  next run with no edit; when a record legitimately needs to quote a stale claim, it
  quotes it, and the quotation is what makes it silent.

## Numbering

The four-surface sweep that drew `1003`, at this cut (`origin/main` `8f50025f`):

1. the trunk's `docs/adr` ends at `ADR-1002`, and the ledger's four pool-mirror cells
   read `1003`;
2. the all-ref object listing over this directory holds `ADR-1000`, `ADR-1001` and
   `ADR-1002`, and no `ADR-1003`;
3. the worktree trees hold `ADR-1000`–`ADR-1002` and no `ADR-1003`;
4. no board card in a non-`done` status names `Consumes: 1003` (seven live cards
   read), and the repository had **no open pull request** at the sweep.

`1003` is therefore held by no live head, so this record draws it under
[ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) §11 item 18 / §13 item 30,
and the four `Next free` cells read `1003` at this cut and advance to **`1004`**. Hot
spot: the ledger in this directory (this record's row and the four cells) — merge as a
union keeping the highest value in every cell. The number is re-checked against every
open PR head immediately before the merge (§9.1 G7).

## Record correction — 2026-12-01 (the mention arm and the golden residue)

Appended on card `t_cdd2b4ae`, the GREEN half of the lane whose RED pin is card
`t_5d29174d` (decision **Option 2**, recorded on `t_1110620b` by `t_51fb61df`).
Nothing in §Context, §Decision `D1`–`D6`, §Evidence, §Consequences or
§Numbering is retracted: the contract those sections state still holds, and the
figures they carry are corrected below in the order the lane card fixed.

**(a) Measured coverage, shipped and widened.** The rule as shipped on
`8f7b1f84` measured **508 records, 11 claims, 0 issues**. The widened rule this
file's guard now enforces measures **508 records, 34 claims, 7 issues**, and
every one of the seven is a legitimate mention, not a drift.

**(b) The widened contract.** A value is a _mention_, not an admission, when a
metalinguistic cue in the value's **own clause** governs the token that spells
it. The measured family is exactly five words — `naming`, `assignment`,
`echoes`, `spelling`, `written`. The cue must end immediately before the value
token, with only whitespace and markup between the two, so a cue that governs
the key, or that sits in a neighbouring clause, clears nothing; a hard wrap is
joined before the clause is read, so a cue and its value may straddle one. A
mention is still read as a claim — the arm suppresses the value, not the clause
— and on the trunk the residue is **exactly seven enumerated legitimate hits**:

```text
docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md:MESSAGE_TRANSPORT:ses
docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md:MESSAGE_TRANSPORT:ses
docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md:QUEUE_PROVIDER:mongo
docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md:PAYMENT_PROVIDER:stripe
docs/adr/ADR-1003-op142-frozen-record-selector-vocabulary-guard.md:MESSAGE_TRANSPORT:ses
docs/adr/ADR-1003-op142-frozen-record-selector-vocabulary-guard.md:PAYMENT_PROVIDER:stripe
docs/adr/ADR-1003-op142-frozen-record-selector-vocabulary-guard.md:PAYMENT_PROVIDER:stripe
```

**(c) The trunk state is seven legitimate mentions, not zero, and the list is a
golden assertion rather than a production allowlist.** These records name the
stale vocabulary in a table cell, a context list or an evidence list, where no
metalinguistic cue exists for the clause-scoped arm to read. The spec asserts
the residue as an exact `file:key:value` multiset, so a new hit, a lost hit and
a second claim of the same triple all fail. It is a **golden list**: the helper
carries no exempt-record list, no exemption parameter and no knowledge of file
paths, record numbers, section headings or table columns, so a new claim inside
those very records breaks the count instead of hiding under an exemption.

**(d) Corrected §Evidence figures.** §Evidence records `scannedRecords 507`;
the measured figure is **508**, because that line was measured before this
record itself existed — `docs/adr` held 507 in-scope records at `8f50025f` and
holds 508 from `8f7b1f84`, this file being the 508th. §Evidence records
`checkedClaims 11`; the widened rule reads **34**, because the arm added at
`6248859d` counts six claims shapes the shipped rule did not: a `KEY=value`
stamp beside a declared key with no admission verb, a `PROVIDER_SPECS` property
reference, a markdown table row, a key-introduced colon list, an
admission-verb-introduced colon list, and a present-tense `reads` report. The
mention arm changes neither figure: a mention-bearing clause is still counted.

**(e) Correction to §Consequences, first bullet.** “A record that states a
present-tense admitted set now has an owner” overstates the reach. The covered
shapes are the six claim shapes listed in (d), each read against the declared
vocabulary, plus the five mention cues of (b) for the values they govern. The
two shapes **not** covered on purpose are: a bare value in a clause whose key
was named only in a previous clause, and a selector-shaped name that is not in
`PROVIDER_SPECS` at all. A mention outside the five-word family is likewise not
covered by (b), which is why the residue of (c) is enumerated rather than
assumed empty.
