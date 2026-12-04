import { ObjectId } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { getAppEnv } from "@/server/config/env";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { createRateLimiter, rateLimitHeaders, type RateLimitRuleRef } from "@/server/rate-limit";
import { redactAuditSnapshot } from "@/server/admin/audit-redactor";
import { resolveDestination } from "@/server/notifications/dispatch-redelivery";
import type { OutboundChannel, OutboundMessage } from "@/server/notifications/message-transport";
import { notificationTemplateSchema } from "@/server/notifications/notification-templates";
import { FALLBACK_LOCALE, renderTemplate } from "@/server/notifications/render-template";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { getNotificationTransport } from "@/server/services/notification-transport";

/**
 * `POST /api/v1/admin/notifications:resend` — re-render and re-dispatch
 * (OP-147 §5, contract §9.5; ADR-1011 §D6/§D7).
 *
 * The ledger is append-only: the original row is never touched, and the call
 * inserts one **new** row carrying the current template's rendered copy, the
 * original's scope and `contactHash`, and `originalDispatchId`. A resend is not
 * `dispatch-redelivery.ts` — that replays a stored body; §9.5 re-renders from
 * the current template.
 */

/** The resend body; §9.1's reason is required. */
const resendBodySchema = z.object({
  dispatchId: z.string().min(1),
  reason: z.string().optional(),
});

/** The resend answer: ledger facts only, never the copy or the contact. */
const resendResponseSchema = z.object({
  dispatchId: z.string(),
  originalDispatchId: z.string(),
  typeKey: z.string(),
  channel: z.string(),
  status: z.string(),
});

/** §9.5's cap: 20 resends per hour per admin. */
const RESEND_RULE: RateLimitRuleRef = { limit: 20, windowSeconds: 3600 };

/** §19.5's dispatch retention: 180 days. */
const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

/** One day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** A stored channel the transport can deliver on, or `null`. */
function outboundChannel(value: unknown): OutboundChannel | null {
  return value === "email" || value === "sms" || value === "whatsapp" ? value : null;
}

/** Consume one token from the acting admin's hourly window. */
async function consumeResendAllowance(actor: string): Promise<void> {
  const result = await createRateLimiter().limit(
    `admin.notification-resend:user:${actor}`,
    RESEND_RULE
  );
  if (!result.success) {
    throw appError("rate_limited", { headers: rateLimitHeaders(result) });
  }
}

export const POST = defineAdminMutation({
  route: "/api/v1/admin/notifications:resend",
  section: "§9.5",
  action: "admin.notification.resend",
  reason: "required",
  body: resendBodySchema,
  response: resendResponseSchema,
  mutate: async ({ session, body, actor }) => {
    const db = getDb();
    if (!/^[0-9a-f]{24}$/i.test(body.dispatchId)) {
      throw appError("not_found");
    }
    const originalId = new ObjectId(body.dispatchId);

    const raw: unknown = await platformRepo(db)
      .collection(COLLECTIONS.dispatches)
      .findOne({ _id: originalId }, { session });
    const original =
      typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
    if (original === null) {
      throw appError("not_found");
    }

    const typeKey = typeof original.typeKey === "string" ? original.typeKey : "";
    // A credential is never resendable: an OTP is `retainBody: false` and its
    // code has expired by the time support looks (rule 6).
    if (typeKey.startsWith("auth.otp.")) {
      throw appError("validation_failed", { details: { fields: ["dispatchId"] } });
    }

    const channel = outboundChannel(original.channel);
    if (channel === null) {
      throw appError("validation_failed", { details: { fields: ["dispatchId"] } });
    }
    const destination = await resolveDestination(
      db,
      original.userId instanceof ObjectId
        ? original.userId
        : typeof original.userId === "string"
          ? original.userId
          : null,
      channel
    );
    if (destination === null) {
      throw appError("validation_failed", { details: { fields: ["dispatchId"] } });
    }

    await consumeResendAllowance(actor);

    const templates = (
      await platformRepo(db)
        .collection(COLLECTIONS.notificationTemplates)
        .find({ typeKey, channel: original.channelGroup, active: true })
        .sort({ version: -1 })
        .toArray()
    ).map((row) => notificationTemplateSchema.parse(row));
    const rendered = renderTemplate(templates, {}, FALLBACK_LOCALE);

    const message: OutboundMessage =
      channel === "email"
        ? {
            channel,
            to: { userId: String(original.userId), email: destination },
            subject: rendered.subject,
            html: rendered.body,
            text: rendered.body,
          }
        : {
            channel,
            to: { userId: String(original.userId), phoneE164: destination },
            subject: rendered.subject,
            text: rendered.body,
          };
    const receipt = await getNotificationTransport().send(message);

    const now = systemClock.now();
    const dispatch = {
      userId: original.userId ?? null,
      tenantId: original.tenantId ?? null,
      eventId: original.eventId ?? null,
      typeKey,
      channelGroup: typeof original.channelGroup === "string" ? original.channelGroup : "",
      channel,
      status: "sent",
      skipReason: null,
      until: null,
      subject: rendered.subject,
      body: rendered.body,
      contactHash: original.contactHash ?? null,
      templateVersion:
        templates.find((template) => template.locale === rendered.locale)?.version ?? null,
      dedupeKey: null,
      providerRef: {
        provider: "transport",
        env: getAppEnv(),
        messageId: receipt.providerMessageId,
      },
      attempts: 1,
      lastError: null,
      queuedAt: now,
      sentAt: now,
      deliveredAt: null,
      failedAt: null,
      notificationId: null,
      expireAt: new Date(now.getTime() + (RETENTION_MS / DAY_MS) * DAY_MS),
      originalDispatchId: originalId,
    };
    const inserted = await platformRepo(db)
      .collection(COLLECTIONS.dispatches)
      .insertOne(dispatch, { session });
    const id = inserted.insertedId.toHexString();

    return {
      body: {
        dispatchId: id,
        originalDispatchId: originalId.toHexString(),
        typeKey,
        channel,
        status: "sent",
      },
      target: { kind: "notification_dispatch", id },
      before: {},
      after: redactAuditSnapshot({
        typeKey,
        channel,
        status: "sent",
        originalDispatchId: originalId.toHexString(),
      }),
    };
  },
});
