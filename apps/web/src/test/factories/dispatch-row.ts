import { ObjectId } from "mongodb";

/**
 * `notificationDispatches` row factory for the OP-147 specs (schema §19.5).
 *
 * The dispatch ledger is broad — 21 fields, six of them a timestamp pair plus a
 * `providerRef` — and a support-forensics spec seeds a dozen of them per case.
 * Spelling the whole document out each time buries the two fields a case is
 * actually about (the `skipReason`, the `contactHash`), so every case states
 * only its override and this factory supplies the fan-out's own shape
 * (`apps/web/src/server/notifications/fan-out.ts`, `dispatchBase`). A field the
 * fan-out writes and this factory forgets would make a route read `undefined`,
 * not a wrong value, so the defaults are the *stored* nulls, never omissions.
 */

/** The values a case may override; everything else keeps the fan-out default. */
export interface DispatchRowOverrides {
  readonly userId?: ObjectId;
  readonly tenantId?: ObjectId | null;
  readonly eventId?: ObjectId | null;
  readonly typeKey?: string;
  readonly channelGroup?: string;
  readonly channel?: string;
  readonly status?: string;
  readonly skipReason?: string | null;
  readonly until?: Date | null;
  readonly subject?: string | null;
  readonly body?: string | null;
  readonly contactHash?: string | null;
  readonly templateVersion?: number | null;
  readonly dedupeKey?: string | null;
  readonly providerRef?: { provider: string; env: string; messageId: string } | null;
  readonly attempts?: number;
  readonly lastError?: { retryable: boolean; code: string } | null;
  readonly queuedAt?: Date;
  readonly sentAt?: Date | null;
  readonly deliveredAt?: Date | null;
  readonly failedAt?: Date | null;
  readonly notificationId?: ObjectId | null;
  readonly expireAt?: Date;
  readonly originalDispatchId?: ObjectId;
}

/** Thirty days, the TTL the fan-out stamps on every dispatch row. */
const DISPATCH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Build one stored dispatch row.
 *
 * @param overrides - The fields the case is about.
 * @returns A document ready to `insertOne` into `notification_dispatches`.
 */
export function makeDispatchRow(overrides: DispatchRowOverrides = {}): Record<string, unknown> {
  const queuedAt = overrides.queuedAt ?? new Date();
  return {
    userId: overrides.userId ?? new ObjectId(),
    tenantId: overrides.tenantId ?? null,
    eventId: overrides.eventId ?? null,
    typeKey: overrides.typeKey ?? "account.welcome",
    channelGroup: overrides.channelGroup ?? "email",
    channel: overrides.channel ?? "email",
    status: overrides.status ?? "sent",
    skipReason: overrides.skipReason ?? null,
    until: overrides.until ?? null,
    subject: overrides.subject ?? null,
    body: overrides.body ?? null,
    contactHash: overrides.contactHash ?? null,
    templateVersion: overrides.templateVersion ?? 1,
    dedupeKey: overrides.dedupeKey ?? null,
    providerRef: overrides.providerRef ?? null,
    attempts: overrides.attempts ?? 1,
    lastError: overrides.lastError ?? null,
    queuedAt,
    sentAt: overrides.sentAt ?? null,
    deliveredAt: overrides.deliveredAt ?? null,
    failedAt: overrides.failedAt ?? null,
    notificationId: overrides.notificationId ?? null,
    expireAt: overrides.expireAt ?? new Date(queuedAt.getTime() + DISPATCH_RETENTION_MS),
    ...(overrides.originalDispatchId === undefined
      ? {}
      : { originalDispatchId: overrides.originalDispatchId }),
  };
}
