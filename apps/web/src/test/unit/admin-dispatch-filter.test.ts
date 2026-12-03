import { ObjectId, type Document } from "mongodb";
import { describe, expect, it } from "vitest";

import { buildDispatchFilter, DISPATCH_INDEXED_FIELDS } from "@/server/admin/dispatch-forensics";

/**
 * U2 — the admin dispatch filter builder uses indexed fields only (OP-147 §1,
 * contract §9.5, schema §19.5).
 *
 * `GET /admin/notification-dispatches` is the support console's only read of the
 * ledger, and the ledger is the largest collection in the platform (one row per
 * recipient per channel). §9.5 serves it *"by the indexes `{userId, queuedAt}`
 * and `{typeKey, channel, queuedAt}`"*, so the filter the route builds is a
 * performance contract, not a convenience: a key no index covers turns a support
 * question into a collection scan over the whole ledger.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/dispatch-forensics` exports:
 *
 * ```ts
 * const DISPATCH_INDEXED_FIELDS: readonly string[];
 * function buildDispatchFilter(params: URLSearchParams): Document;
 * ```
 *
 * `DISPATCH_INDEXED_FIELDS` is the ledger's indexed key set — exactly
 * `userId`, `typeKey`, `channel`, `status`, `skipReason`, `eventId`, `queuedAt`
 * — and `buildDispatchFilter` may emit **no other key**. `userId` and `eventId`
 * are ObjectIds (a 24-hex query value is parsed; anything else is
 * `422 validation_failed` with `details.fields: [<name>]`), `from`/`to` become a
 * `queuedAt` `$gte`/`$lte` range, and `status`/`skipReason` are the closed
 * enums of §9.5. A blank value and an unknown parameter are ignored rather than
 * carried into the filter.
 *
 * The integration half — that Mongo actually *chooses* those indexes — is
 * `admin-dispatch-index-usage.test.ts`; this file pins what the builder emits.
 */

/** The three closed statuses the case table uses (contract §9.5). */
const STATUS_VALUES = ["queued", "sent", "delivered", "failed", "skipped", "bounced"] as const;

/**
 * Run the builder and read the refusal it threw.
 *
 * @param run - The call expected to refuse.
 * @returns The error `code` and the `details.fields` it named.
 * @throws When the call did **not** refuse — a builder that answers a filter for
 *   an unusable query is the defect these cases exist for.
 */
function refusalOf(run: () => Document): { code: string; fields: readonly string[] } {
  try {
    run();
  } catch (error) {
    const thrown = error as { code?: unknown; details?: { fields?: unknown } };
    const fields = thrown.details?.fields;
    return {
      code: String(thrown.code),
      fields: Array.isArray(fields) ? fields.map(String) : [],
    };
  }
  throw new Error("expected the dispatch filter builder to refuse this query");
}

describe("the admin dispatch filter builder (§9.5, schema §19.5)", () => {
  it("declares exactly the ledger's indexed key set", () => {
    expect([...DISPATCH_INDEXED_FIELDS].sort()).toEqual([
      "channel",
      "eventId",
      "queuedAt",
      "skipReason",
      "status",
      "typeKey",
      "userId",
    ]);
  });

  it("parses userId into the ObjectId the {userId, queuedAt} index is keyed on", () => {
    const userId = new ObjectId();

    const filter = buildDispatchFilter(new URLSearchParams({ userId: userId.toHexString() }));

    expect(filter).toEqual({ userId });
  });

  it("carries typeKey, channel, status and skipReason as string equalities", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({
        typeKey: "collab.invite.sent",
        channel: "sms",
        status: "skipped",
        skipReason: "no_verified_contact",
      })
    );

    expect(filter).toEqual({
      typeKey: "collab.invite.sent",
      channel: "sms",
      status: "skipped",
      skipReason: "no_verified_contact",
    });
  });

  it("parses eventId into an ObjectId equality", () => {
    const eventId = new ObjectId();

    const filter = buildDispatchFilter(new URLSearchParams({ eventId: eventId.toHexString() }));

    expect(filter).toEqual({ eventId });
  });

  it("turns from and to into an inclusive queuedAt range", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({ from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" })
    );

    expect(filter).toEqual({
      queuedAt: {
        $gte: new Date("2026-11-01T00:00:00.000Z"),
        $lte: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
  });

  it("leaves the range open-ended when only from is supplied", () => {
    const filter = buildDispatchFilter(new URLSearchParams({ from: "2026-11-01T00:00:00.000Z" }));

    expect(filter).toEqual({ queuedAt: { $gte: new Date("2026-11-01T00:00:00.000Z") } });
  });

  it("ignores a blank value and an unknown parameter instead of filtering on an unindexed key", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({ userId: " ", q: "invite", page: "2" })
    );

    expect(filter).toEqual({});
  });

  it("emits no key outside the declared index set for a filter naming every parameter", () => {
    const userId = new ObjectId();
    const eventId = new ObjectId();

    const filter = buildDispatchFilter(
      new URLSearchParams({
        userId: userId.toHexString(),
        typeKey: "collab.invite.sent",
        channel: "email",
        status: "failed",
        skipReason: "suppressed",
        eventId: eventId.toHexString(),
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-12-01T00:00:00.000Z",
        q: "ignored",
      })
    );

    expect(Object.keys(filter).sort()).toEqual([
      "channel",
      "eventId",
      "queuedAt",
      "skipReason",
      "status",
      "typeKey",
      "userId",
    ]);
    expect(Object.keys(filter).filter((key) => !DISPATCH_INDEXED_FIELDS.includes(key))).toEqual([]);
  });

  it("refuses a malformed userId with 422 validation_failed naming the field", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ userId: "not-an-id" })))
    ).toEqual({ code: "validation_failed", fields: ["userId"] });
  });

  it("refuses a malformed from instant with 422 validation_failed naming the field", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ from: "yesterday" })))
    ).toEqual({ code: "validation_failed", fields: ["from"] });
  });

  it("refuses a status outside the ledger's closed set", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ status: "delivered-ish" })))
    ).toEqual({ code: "validation_failed", fields: ["status"] });
  });

  it("accepts every status the ledger stores", () => {
    const statuses = STATUS_VALUES.map(
      (status) => buildDispatchFilter(new URLSearchParams({ status })).status
    );

    expect(statuses).toEqual([...STATUS_VALUES]);
  });
});
