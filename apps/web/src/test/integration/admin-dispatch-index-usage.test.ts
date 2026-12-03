import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildDispatchFilter } from "@/server/admin/dispatch-forensics";
import { COLLECTIONS } from "@/server/db/collections";
import { ensureIndexes } from "@/server/db/indexes";

import { startTestApp, type TestApp } from "../helpers/authed-app";
import { makeDispatchRow } from "../factories/dispatch-row";

/**
 * U2 (integration half) — the ledger query plan is an index scan (OP-147 §1,
 * contract §9.5, schema §19.5).
 *
 * `admin-dispatch-filter.test.ts` pins *which keys* the builder emits; that is
 * necessary and not sufficient. A key can be spelled correctly and still be
 * unindexed, and §19.5 names the plans the console depends on: the ledger is
 * served from `{userId, queuedAt}`, summarised from `{typeKey, channel,
 * queuedAt}`, and the reason-first support question ("every suppressed skip")
 * from `{skipReason, queuedAt}`. This file asks the database itself —
 * `explain("executionStats")` on the exact filter the route builds — because a
 * collection scan over the ledger is the failure those sentences exist to
 * prevent, and only the planner can confirm it is not happening.
 *
 * The three indexes are declared in `apps/web/src/server/db/indexes.ts` as
 * `dispatches_user_queued_at`, `dispatches_type_channel_queued_at` and
 * `dispatches_skip_reason_queued_at`; the suite builds them with the shipped
 * `ensureIndexes` bootstrap, so a case reddens until the declaration exists
 * rather than passing over a hand-created index.
 *
 * A second assertion reads `executionStats.totalDocsExamined`: an `IXSCAN` that
 * the planner then abandons for a full scan still reports `COLLSCAN` in the
 * winning plan, but a plan that scanned every document *and* named an index would
 * pass a stage-only check — the examined count is what makes the pin honest.
 */

/** The index this suite pins for the `userId` + `typeKey` filter. */
const USER_INDEX = "dispatches_user_queued_at";

/** The index this suite pins for the `typeKey` + `channel` + window filter. */
const TYPE_CHANNEL_INDEX = "dispatches_type_channel_queued_at";

/** The index this suite pins for the reason-first skip filter. */
const SKIP_REASON_INDEX = "dispatches_skip_reason_queued_at";

/** The window the analytics case measures. */
const FROM = new Date("2026-12-01T00:00:00.000Z");
const TO = new Date("2026-12-01T01:00:00.000Z");

/** The type and channel whose 40 in-window rows the analytics case counts. */
const ANALYTICS_TYPE = "attendee.matches.new";

/**
 * The type the reason-first seed rows carry, so they never compete with the two
 * pins that filter on `ANALYTICS_TYPE` or on the support user's type.
 */
const SKIP_TYPE = "collab.member.added";

/** The shape of the plan facts these cases assert on. */
interface PlanFacts {
  readonly stages: readonly string[];
  readonly indexes: readonly string[];
  readonly docsExamined: number;
}

let app: TestApp;

/** The user the support query names; one row is theirs and nobody else's. */
const SUPPORT_USER = ObjectId.createFromHexString("670bbb0000000000000000a1");

beforeAll(async () => {
  app = await startTestApp({ prefix: "op147-dispatch-index" });
  await ensureIndexes(app.db);

  const rows: Record<string, unknown>[] = [
    // The one row the userId filter answers.
    makeDispatchRow({
      userId: SUPPORT_USER,
      typeKey: "collab.invite.sent",
      channelGroup: "mobile",
      channel: "sms",
      status: "skipped",
      skipReason: "no_verified_contact",
      queuedAt: new Date("2026-12-01T00:30:00.000Z"),
    }),
    // 40 rows inside the analytics window…
    ...Array.from({ length: 40 }, (_unused, index) =>
      makeDispatchRow({
        typeKey: ANALYTICS_TYPE,
        channelGroup: "email",
        channel: "email",
        status: "sent",
        queuedAt: new Date(FROM.getTime() + index * 60_000),
      })
    ),
    // …160 of the same type and channel outside it…
    ...Array.from({ length: 160 }, () =>
      makeDispatchRow({
        typeKey: ANALYTICS_TYPE,
        channelGroup: "email",
        channel: "email",
        status: "sent",
        queuedAt: new Date("2026-08-01T00:00:00.000Z"),
      })
    ),
    // …and 1 800 rows of other types and channels, so a full scan is expensive.
    ...Array.from({ length: 1_800 }, (_unused, index) =>
      makeDispatchRow({
        typeKey: `bulk.type.${String(index % 6)}`,
        channelGroup: index % 2 === 0 ? "email" : "mobile",
        channel: index % 2 === 0 ? "email" : "whatsapp",
        status: "delivered",
        queuedAt: new Date("2026-08-02T00:00:00.000Z"),
      })
    ),
    // 30 reason-first skip rows inside the analytics window…
    ...Array.from({ length: 30 }, (_unused, index) =>
      makeDispatchRow({
        typeKey: SKIP_TYPE,
        channelGroup: "email",
        channel: "email",
        status: "skipped",
        skipReason: "suppressed",
        queuedAt: new Date(FROM.getTime() + index * 60_000),
      })
    ),
    // …10 of the same reason outside it…
    ...Array.from({ length: 10 }, () =>
      makeDispatchRow({
        typeKey: SKIP_TYPE,
        channelGroup: "email",
        channel: "email",
        status: "skipped",
        skipReason: "suppressed",
        queuedAt: new Date("2026-08-03T00:00:00.000Z"),
      })
    ),
    // …20 rows of a second reason…
    ...Array.from({ length: 20 }, () =>
      makeDispatchRow({
        typeKey: SKIP_TYPE,
        status: "skipped",
        skipReason: "no_verified_contact",
        queuedAt: new Date("2026-08-04T00:00:00.000Z"),
      })
    ),
    // …and 10 quiet-hours deferral rows: a deferral is stored `status: "deferred"`,
    // never `"skipped"`, so a partial index on `status: "skipped"` could not cover a
    // reason-first query over them. The shipped quiet-hours writer stores a null
    // reason on the deferral row and `quiet_hours_deferred` is its resolve-channel
    // decision reason; these rows carry the §19.5 enum value, and ADR-1011
    // assumption 11 records that doc/writer gap.
    ...Array.from({ length: 10 }, () =>
      makeDispatchRow({
        typeKey: SKIP_TYPE,
        status: "deferred",
        skipReason: "quiet_hours_deferred",
        queuedAt: new Date("2026-08-05T00:00:00.000Z"),
      })
    ),
  ];

  await app.db.collection(COLLECTIONS.dispatches).insertMany(rows);
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

/**
 * Collect every stage and index name the **winning** plan repeats, plus the
 * examined count.
 *
 * Only the winning plan is walked: Mongo also reports the plans it considered
 * and rejected, and those routinely carry a `COLLSCAN` the server never ran, so
 * walking the whole explain document would fail this pin on a query that used an
 * index.
 *
 * @param explain - The document `explain("executionStats")` answered.
 * @returns The flattened plan facts.
 */
function planFacts(explain: unknown): PlanFacts {
  const stages: string[] = [];
  const indexes: string[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node !== "object" || node === null) {
      return;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.stage === "string") {
      stages.push(record.stage);
    }
    if (typeof record.indexName === "string") {
      indexes.push(record.indexName);
    }
    Object.values(record).forEach(visit);
  };

  const document = explain as {
    queryPlanner?: { winningPlan?: unknown };
    executionStats?: { totalDocsExamined?: unknown };
  };
  visit(document.queryPlanner?.winningPlan);

  const docsExamined =
    typeof document.executionStats?.totalDocsExamined === "number"
      ? document.executionStats.totalDocsExamined
      : -1;

  return { stages, indexes, docsExamined };
}

/**
 * Explain one ledger query through the shipped builder.
 *
 * @param params - The route's query parameters.
 * @returns The plan facts for that filter.
 */
async function explainQuery(params: URLSearchParams): Promise<PlanFacts> {
  const filter = buildDispatchFilter(params);
  const explain: unknown = await app.db
    .collection(COLLECTIONS.dispatches)
    .find(filter)
    .explain("executionStats");
  return planFacts(explain);
}

describe("the admin ledger query uses the §19.5 indexes", () => {
  it("serves the userId + typeKey filter from dispatches_user_queued_at, not a collection scan", async () => {
    const facts = await explainQuery(
      new URLSearchParams({ userId: SUPPORT_USER.toHexString(), typeKey: "collab.invite.sent" })
    );

    expect(facts.indexes).toContain(USER_INDEX);
    expect(facts.stages).not.toContain("COLLSCAN");
    expect(facts.docsExamined).toBe(1);
  });

  it("serves the typeKey + channel + window filter from dispatches_type_channel_queued_at", async () => {
    const facts = await explainQuery(
      new URLSearchParams({
        typeKey: ANALYTICS_TYPE,
        channel: "email",
        from: FROM.toISOString(),
        to: TO.toISOString(),
      })
    );

    expect(facts.indexes).toContain(TYPE_CHANNEL_INDEX);
    expect(facts.stages).not.toContain("COLLSCAN");
    expect(facts.docsExamined).toBe(40);
  });

  it("serves the reason-first skip filter from dispatches_skip_reason_queued_at, not a collection scan", async () => {
    const facts = await explainQuery(new URLSearchParams({ skipReason: "suppressed" }));

    expect(facts.indexes).toContain(SKIP_REASON_INDEX);
    expect(facts.stages).not.toContain("COLLSCAN");
    expect(facts.docsExamined).toBe(40);
  });

  it("serves the same skip filter with a window from that index and examines only in-window rows", async () => {
    const facts = await explainQuery(
      new URLSearchParams({
        skipReason: "suppressed",
        from: FROM.toISOString(),
        to: TO.toISOString(),
      })
    );

    expect(facts.indexes).toContain(SKIP_REASON_INDEX);
    expect(facts.stages).not.toContain("COLLSCAN");
    expect(facts.docsExamined).toBe(30);
  });
});
