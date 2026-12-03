import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { pathSegment } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET /api/v1/admin/notification-types/{typeKey}/impact` — the routing change's
 * estimated traffic (OP-146 §3, contract §9.4; ADR-1010 §D5).
 *
 * "Estimated recipients" is measured from the dispatch ledger: the fan-out writes
 * one row per recipient per channel, so the last 30 days of rows are the only
 * honest measurement. `skipped` rows count too — a skip is still a routing
 * decision the type made. An unknown `typeKey` is `404`, never a silent zero.
 */

/** The window the estimate covers. */
const WINDOW_DAYS = 30;

/** The estimate envelope. */
const impactSchema = z.object({
  typeKey: z.string(),
  windowDays: z.number().int(),
  channels: z.array(
    z.object({ channel: z.string(), dispatchCount: z.number().int(), perDay: z.number() })
  ),
  overrideUserCount: z.number().int(),
});

/** Round `count / WINDOW_DAYS` half-up to two decimals (§9.4). */
function perDay(count: number): number {
  return Math.round((count / WINDOW_DAYS) * 100) / 100;
}

export const GET = defineRoute({
  route: "/api/v1/admin/notification-types/:typeKey/impact",
  response: impactSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const typeKey = pathSegment(ctx.request, 1);

    const type = await platformRepo(db)
      .collection(COLLECTIONS.notificationTypes)
      .findOne({ typeKey });
    if (type === null) {
      throw appError("not_found");
    }

    const now = systemClock.now();
    const since = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const dispatched = await platformRepo(db)
      .collection(COLLECTIONS.dispatches)
      .find({ typeKey, queuedAt: { $gte: since, $lte: now } }, { projection: { channel: 1 } })
      .toArray();

    const counts = new Map<string, number>();
    for (const row of dispatched) {
      const channel: unknown = row.channel;
      if (typeof channel === "string") {
        counts.set(channel, (counts.get(channel) ?? 0) + 1);
      }
    }

    const preferences = await platformRepo(db)
      .collection(COLLECTIONS.notificationPreferences)
      .find({ byType: { $exists: true } }, { projection: { byType: 1 } })
      .toArray();
    const overrideUserCount = preferences.filter((row) => {
      const byType: unknown = row.byType;
      return typeof byType === "object" && byType !== null && Object.hasOwn(byType, typeKey);
    }).length;

    const channels = [...counts.entries()]
      .map(([channel, dispatchCount]) => ({
        channel,
        dispatchCount,
        perDay: perDay(dispatchCount),
      }))
      .sort((left, right) => left.channel.localeCompare(right.channel));

    return { body: { typeKey, windowDays: WINDOW_DAYS, channels, overrideUserCount } };
  },
});
