import { rmSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { makeTempRepoRoot, repoRoot, tempDirs } from "../helpers/adr-guard-fixtures.js";
import type { SourceFileText } from "../helpers/adr-guard-types.js";
import {
  checkRepositorySelectorVocabulary,
  checkSelectorVocabulary,
} from "../helpers/adr-selector-vocabulary.js";
import { providerSpecs } from "../helpers/provider-specs.js";
import type { ProviderSpec } from "../helpers/provider-specs.js";

/**
 * ADR guard, the **selector-vocabulary invariant** — a frozen record must not
 * state, in the present tense, an admitted set for a `PROVIDER_SPECS` selector
 * that disagrees with `apps/web/src/server/config/env.ts`. Raised by the review
 * of `t_757354ab` (PR #1039) and recorded as
 * `docs/adr/ADR-1003-op142-frozen-record-selector-vocabulary-guard.md`; the
 * guard family's invariants are otherwise tabulated once, in `ADR-0302`.
 *
 * **Why this exists.** ADR-0998 D2 renamed `MESSAGE_TRANSPORT`'s `ses` → `novu`
 * and `QUEUE_PROVIDER`'s `mongo` → `upstash`, and removed `PAYMENT_PROVIDER`'s
 * `stripe` (no adapter was ever built for it). Ten frozen records still spelled
 * the old vocabulary in the present tense, and the drift was found **by hand,
 * one record at a time**, over four rounds, each costing a docs-only PR
 * (PR #1034 ADR-1000; #1035 ADR-0108; #1037 ADR-0380/-0383/-0680/-0681/-0682/
 * -0999; #1039 ADR-0384/-0420). Nothing read `PROVIDER_SPECS` next to
 * `docs/adr/**`: `adr-source-references` checks references and measured heads,
 * `adr-item-sections` checks structure. This invariant closes that hole.
 *
 * **Contract pinned here** (RED and GREEN must not diverge):
 *
 * ```
 * interface SelectorVocabularyIssue {
 *   code: "unadmitted-selector-value";
 *   file: string;   // repo-relative POSIX path of the record
 *   line: number;   // 1-based line of the claim
 *   key: string;    // the PROVIDER_SPECS key the claim is about
 *   value: string;  // the named value that the key does not admit
 * }
 * interface SelectorVocabularyResult {
 *   ok: boolean;
 *   issues: SelectorVocabularyIssue[];
 *   scannedRecords: number;
 *   checkedClaims: number; // present-tense admitted-set claims the sweep read
 * }
 * checkSelectorVocabulary(
 *   records: readonly SourceFileText[],
 *   specs: readonly ProviderSpec[],
 * ): SelectorVocabularyResult
 * checkRepositorySelectorVocabulary(
 *   root: string,
 *   specs?: readonly ProviderSpec[],
 * ): SelectorVocabularyResult   // default: providerSpecs()
 * ```
 *
 * **The rule.** A *claim* is a clause — bounded by `.`, `;`, `:`, `!`, `?`, a
 * blank line or a heading line — that carries a present-tense admission verb
 * (`admits`, `accepts`, `supports`, `allows`, `permits`, in singular or plural)
 * **and** names one of the `PROVIDER_SPECS` keys. Inside such a clause every
 * named value must be admitted by the key that clause is about: backticked
 * value-shaped tokens, `|`-separated lists inside one span, and `KEY=value`
 * spellings are all read. A value outside `values` is one
 * `unadmitted-selector-value` issue.
 *
 * **Discrimination is the point, not recall** — the ten corrected records now
 * carry the stale vocabulary *as history*, and the whole sweep must be green on
 * the trunk:
 *   - the past tense (`admitted`, `accepted`, `was`, `then`, `removed`,
 *     `renamed`, `dropped`) is not a claim: the verb set above is present-tense
 *     only, so `PAYMENT_PROVIDER` **then admitted** `memory | stripe` is silent;
 *   - an **attributed quotation** — anything between a pair of double quotes —
 *     is another author's words, never the record's own present claim, so
 *     `§The persisted key's present-tense "`PAYMENT_PROVIDER` admits `memory`,
 *     `stripe` and `cashfree`" was false` is silent;
 *   - a fenced code block is code, not prose, and is never read.
 * No record is exempted by name: an allowlist of records is how
 * `MEASURED_COMMIT_EXEMPTIONS` became a trap (`adr-source-references.ts:674`).
 *
 * **Values are read from the module under test.** The repository sweep defaults
 * its specs to `providerSpecs()`, the parser of `env.ts`'s `PROVIDER_SPECS`
 * declaration, so a rename lands with no test edit and no second copy of the
 * vocabulary can drift here. The case that passes a narrowed spec proves the
 * rule follows the declaration rather than a literal.
 *
 * **Assumptions resolved in this spec** (flagged in the handoff):
 *   - `docs/adr/README.md` is not a record: the sweep reads only the files whose
 *     names match the family's `IN_SCOPE_ADR_NAME_PATTERN`, so the ledger's
 *     prose cells are out of scope.
 *   - A claim whose clause names **two** keys attributes a `KEY=value` spelling
 *     to its own key and any other value to the nearest key mention; no other
 *     cross-key ambiguity is resolved, because no record on this head has one.
 *   - Header-shaped text outside `##`-free prose (a heading line) ends a clause,
 *     so a heading never lends its subject to the paragraph below it.
 *
 * **Pins added for the measured recall and polarity gaps** (card `t_597c87d6`,
 * review of `t_a108cc31` / PR #1040, squash `8f7b1f84`). The first cut of the
 * guard was pinned only on the shapes the four correction rounds happened to
 * write, so a review measured two holes; the cases below pin them, not a
 * rewrite of the rule:
 *   - **recall** — seven spellings the drift class actually used, on which the
 *     guard is silent because they carry neither a verb of the
 *     `admits`/`accepts` family nor a `|` list: a bare `KEY=value` stamp, a
 *     value beside `PROVIDER_SPECS.<key>`, `… admitted values … reads …`, a
 *     `key: value, value` list, a value list after an admission verb's colon, a
 *     markdown table row, and a bullet list under the key's line;
 *   - **polarity** — a **correct** sentence that names a value the sentence
 *     says the key refuses (`… admits `cashfree` and refuses `stripe``) was
 *     reported as an `unadmitted-selector-value`; the refusal vocabulary
 *     (`refuse`, `reject`, `deny`, `decline`, `disallow`) belongs to the
 *     exclusion arm.
 *
 * **What the widening must not break.** The repository sweep stays
 * `issues: []`, and the ten corrected records' own wording stays silent — those
 * sentences are pinned below as copies, so a later edit to a record cannot
 * quietly drop the arm a widening leans on. A rule that satisfies the recall
 * pins by flagging a corrected record has not generalised; it has moved the
 * drift into the guard.
 *
 * **Assumptions resolved in these pins** (flagged in the handoff):
 *   - A `:` between a key, or an admission verb, and its value list does not end
 *     the claim: `KEY: values` and `KEY admits: values` are one claim. A colon
 *     anywhere else (`env.ts:153`, a `docs/…` citation) still ends the clause,
 *     which is why the ADR-0108 sentence is pinned a second time with its
 *     citation's colon removed.
 *   - A markdown table row, and a bullet list under a key's line, are claims
 *     about that key; the `line` reported is the line the claim starts on —
 *     the key's line, never a value's bullet.
 *   - A value is read only inside the clause that names its key: these pins
 *     never attach a value to a key mentioned in an earlier clause.
 */

/**
 * A synthetic record path for the fixture cases: no such file exists, and the
 * `adr-fixture` marker exempts the line from the reference guard.
 */
const RECORD_A = "docs/adr/ADR-9001-selector-vocabulary.md"; // adr-fixture: synthetic record number

/** A second synthetic record path, so the report's file ordering is pinned. */
const RECORD_B = "docs/adr/ADR-9002-other-vocabulary.md"; // adr-fixture: synthetic record number

/** A record fixture at the family's usual path, with `text` as its whole content. */
function record(text: string, path = RECORD_A): SourceFileText[] {
  return [{ path, text }];
}

/** The five selectors and the values `env.ts` admits for them, read from the parser. */
function declaredSpecs(): readonly ProviderSpec[] {
  return providerSpecs();
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkSelectorVocabulary — an inline value list that names a stale value", () => {
  it("reports the value in a bolded, parenthesised inline-code list", () => {
    // Arrange — the shape of the corrected ADR-0999 bullet, restored to the
    // present tense: one admitted value and one removed one around a bold span.
    const records = record(
      "`PAYMENT_PROVIDER` admits the set (`memory`, `stripe`, **`cashfree`**)."
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      {
        code: "unadmitted-selector-value",
        file: RECORD_A,
        line: 1,
        key: "PAYMENT_PROVIDER",
        value: "stripe",
      },
    ]);
  });

  it.each([
    ["`PAYMENT_PROVIDER` now admits `memory | stripe`.", "PAYMENT_PROVIDER", "stripe"],
    ["`QUEUE_PROVIDER` admits only `memory | mongo`.", "QUEUE_PROVIDER", "mongo"],
    ["`MESSAGE_TRANSPORT` accepts `memory | ses`.", "MESSAGE_TRANSPORT", "ses"],
  ])("reports the stale value in a `|` list: %s", (text, key, value) => {
    // Arrange
    const records = record(text);

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([[key, value]]);
  });

  it("reports a `KEY=value` spelling the key does not admit", () => {
    // Arrange — the shape of the measured ADR-0998 finding: `getConfig()`
    // accepted `stripe` at boot, so the process started and only the first
    // payment call refused.
    const records = record("`getConfig()` accepts `PAYMENT_PROVIDER=stripe` in production.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["PAYMENT_PROVIDER", "stripe"],
    ]);
  });

  it("reads a plain comma-separated value list, not only backticked spans", () => {
    // Arrange
    const records = record("`QUEUE_PROVIDER` supports `memory`, `mongo` and `upstash`.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => issue.value)).toEqual(["mongo"]);
  });
});

describe("checkSelectorVocabulary — the admitted vocabulary the trunk now declares", () => {
  it.each([
    "`PAYMENT_PROVIDER` now admits `memory | cashfree`.",
    "`QUEUE_PROVIDER` admits only `memory | upstash`.",
    "`MESSAGE_TRANSPORT` accepts `memory` and `novu`.",
    "`PAYMENT_PROVIDER` accepts `memory | cashfree`, and `PAYMENT_PROVIDER=memory` builds the in-memory adapter.",
  ])("accepts a correct present-tense claim: %s", (text) => {
    // Arrange
    const records = record(text);

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result).toEqual({
      ok: true,
      issues: [],
      scannedRecords: 1,
      checkedClaims: 1,
    });
  });
});

describe("checkSelectorVocabulary — the stale vocabulary as history", () => {
  it.each([
    "ADR-0998 D2 removed `stripe`, so `PAYMENT_PROVIDER` then admitted `memory | stripe`; the selector now admits `memory | cashfree`.",
    "`QUEUE_PROVIDER` formerly admitted `memory | mongo`, and it admits `memory | upstash` today.",
    "`PAYMENT_PROVIDER=stripe` was the value admitted then — ADR-0998 D2 removed it, leaving `memory | cashfree`.",
    "The parenthetical naming `PAYMENT_PROVIDER=stripe` as the non-memory selection was written when this record was measured.",
  ])("accepts a past-tense statement: %s", (text) => {
    // Arrange
    const records = record(text);

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("accepts an attributed quotation of the stale claim", () => {
    // Arrange — the corrected ADR-0999 §Record-correction sentence, verbatim in
    // shape: the present-tense claim sits inside double quotes and is called
    // false at the line it cites.
    const records = record(
      '§The persisted payment provider key\'s present-tense "`PAYMENT_PROVIDER` admits `memory`, `stripe` and `cashfree`" was false at the line it cites.'
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues).toEqual([]);
  });

  it("accepts a claim attributed with typographic quotation marks", () => {
    // Arrange — records also quote an earlier revision with “…” (this card's
    // own record does, in its §Context and §Decision).
    const records = record(
      "§Consequences' “`QUEUE_PROVIDER` admits only `memory | mongo`” is false today; it admits `memory | upstash`."
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues).toEqual([]);
  });

  it("accepts a stale claim inside a fenced code block", () => {
    // Arrange — the selector-adapter correspondence record's pin table is
    // prose, but its transcripts are fenced.
    const records = record(
      ["```", "`PAYMENT_PROVIDER` admits `memory | stripe`", "```"].join("\n")
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues).toEqual([]);
  });

  it("still reads a claim whose key and values straddle a hard-wrapped line break", () => {
    // Arrange — records are wrapped at 100 columns, so the key and its values
    // are usually on different lines of one paragraph.
    const records = record("`PAYMENT_PROVIDER` now admits\n`memory | stripe` in production.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.line, issue.value])).toEqual([[1, "stripe"]]);
  });
});

describe("checkSelectorVocabulary — the report", () => {
  it("reports the 1-based line of the offending claim", () => {
    // Arrange
    const records = record(
      [
        "# A record",
        "",
        "Prose that states nothing.",
        "",
        "`STORAGE_PROVIDER` admits `memory | gcs`.",
      ].join("\n")
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.line, issue.key, issue.value])).toEqual([
      [5, "STORAGE_PROVIDER", "gcs"],
    ]);
  });

  it("orders issues by file, then line, then value", () => {
    // Arrange
    const records: SourceFileText[] = [
      { path: RECORD_B, text: "`PAYMENT_PROVIDER` admits `memory | stripe`." },
      {
        path: RECORD_A,
        text: [
          "`QUEUE_PROVIDER` admits only `memory | mongo`.",
          "`QUEUE_PROVIDER` admits `memory | mongo | upstash`.",
        ].join("\n"),
      },
    ];

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.file, issue.line, issue.value])).toEqual([
      [RECORD_A, 1, "mongo"],
      [RECORD_A, 2, "mongo"],
      [RECORD_B, 1, "stripe"],
    ]);
  });

  it("counts the claims it read, so a silent sweep cannot pass as a clean one", () => {
    // Arrange
    const records = record("`STORAGE_PROVIDER` admits `memory | s3`.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.checkedClaims).toBe(1);
    expect(result.scannedRecords).toBe(1);
  });
});

describe("checkSelectorVocabulary — the vocabulary comes from the declaration", () => {
  it("flags a value that a narrowed declaration does not admit", () => {
    // Arrange — the pre-ADR-0998 declaration, in which `stripe` was still a
    // value, so `cashfree` is the one the selector did not admit.
    const narrowed: readonly ProviderSpec[] = declaredSpecs().map((spec) =>
      spec.key === "PAYMENT_PROVIDER" ? { key: spec.key, values: ["memory", "stripe"] } : spec
    );
    const records = record("`PAYMENT_PROVIDER` now admits `memory | cashfree`.");

    // Act
    const result = checkSelectorVocabulary(records, narrowed);

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["PAYMENT_PROVIDER", "cashfree"],
    ]);
  });

  it("ignores a selector that is not declared in PROVIDER_SPECS", () => {
    // Arrange — `LOG_TRANSPORTS` is a selector-shaped name with no PROVIDER_SPECS
    // entry, so its values are not this invariant's business.
    const records = record("`LOG_TRANSPORTS` admits `better-stack` and `console`.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues).toEqual([]);
  });
});

describe("checkRepositorySelectorVocabulary — the repository sweep", () => {
  it("is green on the merged trunk, with the real declaration", () => {
    // Arrange — the sweep's own specs default to `providerSpecs()`, so nothing
    // is passed here: a rename in `env.ts` lands with no test edit.

    // Act
    const result = checkRepositorySelectorVocabulary(repoRoot);

    // Assert
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("reads every record and finds present-tense admitted-set claims in them", () => {
    // Arrange

    // Act
    const result = checkRepositorySelectorVocabulary(repoRoot);

    // Assert — non-vacuous: a sweep that read nothing, or read no claim, cannot
    // pass as clean.
    expect(result.scannedRecords).toBeGreaterThan(100);
    expect(result.checkedClaims).toBeGreaterThan(0);
  });

  it("reports a stale claim in a fixture tree rather than passing it", () => {
    // Arrange
    const root = makeTempRepoRoot({
      [RECORD_A]: "`PAYMENT_PROVIDER` admits `memory | stripe`.",
    });

    // Act
    const result = checkRepositorySelectorVocabulary(root, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.file, issue.line, issue.value])).toEqual([
      [RECORD_A, 1, "stripe"],
    ]);
  });

  it("throws when the root has no docs/adr, instead of reporting a vacuous pass", () => {
    // Arrange
    const root = makeTempRepoRoot({ "README.md": "# no records here" });

    // Act
    const act = (): unknown => checkRepositorySelectorVocabulary(root, declaredSpecs());

    // Assert
    expect(act).toThrow();
  });
});

/**
 * One sentence copied from a corrected record, so the widening is checked
 * against the trunk's own prose and not only against synthetic arms.
 *
 * The copy is deliberate: a later edit to the record must not change what this
 * case pins, and the record's live bytes are covered by the repository sweep.
 */
interface CorrectedRecordSentence {
  /** The record's four-digit number, so a reader can compare the copy in place. */
  record: string;

  /**
   * The sentence, verbatim from `docs/adr/ADR-<record>-*.md` on `origin/main`
   * `8f7b1f84`, with the 100-column hard wrap joined by the single space
   * `clausesOf` substitutes for a line break.
   */
  text: string;

  /** The rule arm the sentence exercises, so a failure names why it is silent. */
  arm: string;
}

/** A sentence that names a value it also marks as not admitted. */
interface ValuePolaritySentence {
  /** The sentence, written so a polarity cue sits beside the named value. */
  text: string;

  /** The cue the sentence exercises, so a failure says which one was lost. */
  cue: string;
}

/**
 * One sentence from each of the ten records the four correction rounds fixed, as
 * the record now carries it: the stale vocabulary is stamped as history, quoted
 * as a previous revision's words, or the source of a rename or a removal. Each
 * must stay silent, or the recall pins below were met by flagging corrected
 * prose.
 */
const CORRECTED_RECORD_SENTENCES: CorrectedRecordSentence[] = [
  {
    record: "0108",
    text: "`ses` is stamped as the value then admitted and the current pair is `memory | novu`.",
    arm: "a stamp with no key in its clause",
  },
  {
    record: "0380",
    text: 'removed `stripe` from `PAYMENT_PROVIDER` — it built no adapter — so §Consequences\' present-tense "`PAYMENT_PROVIDER` still lists `stripe`, not `cashfree`" is false today.',
    arm: "a removal and an attributed quotation",
  },
  {
    record: "0383",
    text: '§Context\'s "already accepts `memory | stripe`"',
    arm: "an attributed quotation",
  },
  {
    record: "0384",
    text: '§4\'s "including whether `PAYMENT_PROVIDER=stripe` (the value `e2e/start-production-server.mjs` sets)"',
    arm: "an attributed quotation of a `KEY=value` stamp",
  },
  {
    record: "0420",
    text: '§4\'s provider-selection parenthetical "(`memory`, `stripe`, **`cashfree`**)"',
    arm: "an attributed quotation of a value set",
  },
  {
    record: "0680",
    text: '§Assumptions and open questions\' present-tense "which today reads `memory | mongo`" is false today.',
    arm: "an attributed quotation",
  },
  {
    record: "0681",
    text: '§Consequences\' present-tense "`QUEUE_PROVIDER` still admits only `memory | mongo`" is false today.',
    arm: "an attributed quotation of an admission",
  },
  {
    record: "0682",
    text: '§Context\'s present-tense "`QUEUE_PROVIDER` still admits only `memory|mongo`" is false today.',
    arm: "an attributed quotation of an admission",
  },
  {
    record: "0999",
    text: 'removed `stripe` from `PAYMENT_PROVIDER` — it built no adapter — so §The persisted payment provider key\'s present-tense "`PAYMENT_PROVIDER` admits `memory`, `stripe` and `cashfree`" was false at the line it cites.',
    arm: "a removal and an attributed quotation",
  },
  {
    record: "1000",
    text: "The cost outlives the rename: `ses` is not an admitted value (`getConfig()` accepts `memory` and `novu` for `MESSAGE_TRANSPORT`, `apps/web/src/server/config/env.ts:153`), so a `ses` selection is refused by config validation and the route answers `500` for the **selector**, not for the missing key.",
    arm: "a negation after the value, and a later clause with no key",
  },
];

/**
 * The polarity cues `EXCLUDED_BEFORE` and `EXCLUDED_AFTER` carry. They were
 * load-bearing only through the corpus, so a change to either regex reddened no
 * fixture case; each sentence below puts one cue in the claim's own clause, next
 * to a value the key does not admit, and must stay silent.
 */
const VALUE_POLARITY_SENTENCES: ValuePolaritySentence[] = [
  {
    text: "`MESSAGE_TRANSPORT` admits `novu`, not `ses`.",
    cue: "a trailing negation",
  },
  {
    text: "`MESSAGE_TRANSPORT` admits `novu`; `ses` is not an admitted value.",
    cue: "a negation that opens its own clause",
  },
  {
    text: "Since `ses` is not an admitted value, `MESSAGE_TRANSPORT` admits `novu`.",
    cue: "a negation that follows the value, inside the claim",
  },
  {
    text: "`MESSAGE_TRANSPORT` admits `novu`, renamed from `ses`.",
    cue: "the source of a rename",
  },
  {
    text: "`PAYMENT_PROVIDER` admits `memory` and `cashfree` because ADR-0998 D2 removed `stripe`.",
    cue: "a removed value",
  },
];

describe("checkSelectorVocabulary — the drifted spellings the correction rounds measured", () => {
  it("reports a `KEY=value` stamp that stands outside any admission sentence", () => {
    // Arrange — ADR-0384 §4 as it shipped: no verb of the admission family, just
    // an assignment and the popup a reader needs.
    const records = record(
      "`PAYMENT_PROVIDER=stripe` (the value `e2e/start-production-server.mjs` sets)"
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      {
        code: "unadmitted-selector-value",
        file: RECORD_A,
        line: 1,
        key: "PAYMENT_PROVIDER",
        value: "stripe",
      },
    ]);
  });

  it("reports a value listed beside `PROVIDER_SPECS.<key>`", () => {
    // Arrange — ADR-0420's §4 parenthetical as it shipped: the key appears only
    // as a property of `PROVIDER_SPECS`, and the value set is a plain list.
    const records = record(
      "`cashfree` joins `PROVIDER_SPECS.PAYMENT_PROVIDER` in `@/server/config/env` (`memory`, `stripe`, **`cashfree`**)"
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["PAYMENT_PROVIDER", "stripe"],
    ]);
  });

  it("reports the value a `… admitted values … reads …` clause names", () => {
    // Arrange — ADR-0680's §Assumptions sentence as it shipped. `admitted` is
    // past tense, but `reads` reports what the declaration says today.
    const records = record(
      "`QUEUE_PROVIDER`'s admitted values, which today reads `memory | mongo`"
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["QUEUE_PROVIDER", "mongo"],
    ]);
  });
});

describe("checkSelectorVocabulary — the enumeration shapes a record lists values in", () => {
  it("reports a stale value in a `key: value, value` list", () => {
    // Arrange
    const records = record("`PAYMENT_PROVIDER`: `memory`, `stripe`.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert — one issue, from the one value the declaration no longer admits.
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["PAYMENT_PROVIDER", "stripe"],
    ]);
  });

  it("reports a stale value after an admission verb's colon", () => {
    // Arrange
    const records = record("`PAYMENT_PROVIDER` admits: `memory | stripe`.");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result.issues.map((issue) => [issue.key, issue.value])).toEqual([
      ["PAYMENT_PROVIDER", "stripe"],
    ]);
  });

  it("reports a stale value in a markdown table row", () => {
    // Arrange — the shape a record's decision table uses: the key in the first
    // cell, the admitted set in the second, prose in the third.
    const records = record("| `PAYMENT_PROVIDER` | `memory`, `stripe` | the non-memory value |");

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert — the claim starts on the row's only line.
    expect(result.issues.map((issue) => [issue.line, issue.key, issue.value])).toEqual([
      [1, "PAYMENT_PROVIDER", "stripe"],
    ]);
  });

  it("reports a stale value in a bullet list under the key's line", () => {
    // Arrange
    const records = record(
      ["`PAYMENT_PROVIDER` admits these values:", "- `memory`", "- `stripe`"].join("\n")
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert — the issue is attributed to the key's line, not to a value's
    // bullet: `line` is the line the claim starts on.
    expect(result.issues.map((issue) => [issue.line, issue.key, issue.value])).toEqual([
      [1, "PAYMENT_PROVIDER", "stripe"],
    ]);
  });
});

describe("checkSelectorVocabulary — a value the sentence says the key refuses", () => {
  it.each(["refuses", "rejects", "denies", "declines", "disallows"])(
    "accepts a sentence that names the refused value with `%s`",
    (refusal) => {
      // Arrange — the refusal names the value the key does not admit, so the
      // sentence is correct and its `stripe` is the opposite of a claim.
      const records = record(`\`PAYMENT_PROVIDER\` admits \`cashfree\` and ${refusal} \`stripe\`.`);

      // Act
      const result = checkSelectorVocabulary(records, declaredSpecs());

      // Assert — the claim is still read, and it reports nothing.
      expect(result).toEqual({
        ok: true,
        issues: [],
        scannedRecords: 1,
        checkedClaims: 1,
      });
    }
  );

  it("accepts the corrected ADR-0108 sentence with a citation that carries no colon", () => {
    // Arrange — the trunk's corrected sentence, with its inline citation
    // rewritten to carry no dot or colon. It stayed green only because the
    // citation's colon ended the clause before `refuses `ses``; with the colon
    // gone the refusal is in the claim, and the claim is still correct.
    const records = record(
      "`getConfig()` accepts `memory` and `novu` for `MESSAGE_TRANSPORT` (`apps/web/src/server/config/env`) and refuses `ses`, and `docs/Configuration.md:93` lists `NOVU_API_KEY` against that pair."
    );

    // Act
    const result = checkSelectorVocabulary(records, declaredSpecs());

    // Assert
    expect(result).toEqual({
      ok: true,
      issues: [],
      scannedRecords: 1,
      checkedClaims: 1,
    });
  });
});

describe("checkSelectorVocabulary — the corrected records as they now stand", () => {
  it.each(CORRECTED_RECORD_SENTENCES)(
    "accepts ADR-$record's corrected wording ($arm)",
    ({ text }) => {
      // Arrange — the sentence is the record's own, copied so a later edit to
      // the record cannot drop the arm this widening leans on.
      const records = record(text);

      // Act
      const result = checkSelectorVocabulary(records, declaredSpecs());

      // Assert
      expect(result.ok).toBe(true);
      expect(result.issues).toEqual([]);
    }
  );
});

describe("checkSelectorVocabulary — the value-polarity cues", () => {
  it.each(VALUE_POLARITY_SENTENCES)(
    "accepts a claim that names a refused value ($cue)",
    ({ text }) => {
      // Arrange
      const records = record(text);

      // Act
      const result = checkSelectorVocabulary(records, declaredSpecs());

      // Assert
      expect(result.ok).toBe(true);
      expect(result.issues).toEqual([]);
    }
  );
});
