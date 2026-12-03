import { ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { getAppEnv } from "@/server/config/env";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { contactHashOf } from "@/server/notifications/contact-hash";
import type { OutboundChannel, OutboundMessage } from "@/server/notifications/message-transport";
import { notificationTemplateSchema } from "@/server/notifications/notification-templates";
import { FALLBACK_LOCALE, renderTemplate } from "@/server/notifications/render-template";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { getNotificationTransport } from "@/server/services/notification-transport";

/**
 * `POST /api/v1/admin/notification-templates/{templateId}/test-send` — send one
 * real message to the acting admin (OP-146 §6, contract §9.4; ADR-1010 §D7).
 *
 * The destination is the admin's **own** verified contact: any other `toUserId`
 * is `422 test_send_self_only`, and a signed-in non-admin never reaches the body
 * at all (`admin` label). The dispatch row is the ledger record — `typeKey`
 * suffixed `.test`, `status: "sent"`, the contact only as a digest — and the
 * response names the dispatch, never the address.
 */

/** The test-send body. */
const testSendBodySchema = z.object({
  toUserId: z.string().min(1),
  /** Values for a template whose copy declares variables. */
  sampleData: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  locale: z.string().optional(),
});

/** The test-send response. */
const testSendResponseSchema = z.object({
  dispatchId: z.string(),
  typeKey: z.string(),
  channel: z.string(),
});

/** The outbound channel a template's routing group delivers on. */
function outboundChannel(group: "in_app" | "email" | "mobile"): OutboundChannel | null {
  if (group === "email") return "email";
  if (group === "mobile") return "sms";
  return null;
}

export const POST = defineRoute({
  route: "/api/v1/admin/notification-templates/:templateId/test-send",
  response: testSendResponseSchema,
  auth: adminAuthStage(),
  body: testSendBodySchema,
  handler: async (ctx) => {
    const db = getDb();
    const actor = ctx.principal ?? "";
    const templateId = pathObjectId(ctx.request, 1);

    const templateRow = await platformRepo(db)
      .collection(COLLECTIONS.notificationTemplates)
      .findOne({ _id: templateId });
    if (templateRow === null) {
      throw appError("not_found");
    }
    const template = notificationTemplateSchema.parse(templateRow);

    if (ctx.body.toUserId !== actor) {
      throw appError("test_send_self_only");
    }

    const channel = outboundChannel(template.channel);
    if (channel === null) {
      throw appError("test_send_self_only");
    }

    const contactRow: unknown = await platformRepo(db)
      .collection("user")
      .findOne({ _id: new ObjectId(actor) });
    const contactRecord =
      typeof contactRow === "object" && contactRow !== null
        ? (contactRow as Record<string, unknown>)
        : {};
    const contact: unknown = channel === "email" ? contactRecord.email : contactRecord.phoneNumber;
    if (typeof contact !== "string" || contact === "") {
      throw appError("test_send_self_only");
    }

    const rendered = renderTemplate(
      [template],
      ctx.body.sampleData ?? {},
      ctx.body.locale ?? FALLBACK_LOCALE
    );
    const typeKey = `${template.typeKey}.test`;
    const message: OutboundMessage =
      channel === "email"
        ? {
            channel,
            to: { userId: actor, email: contact },
            subject: rendered.subject,
            html: rendered.body,
            text: rendered.body,
          }
        : {
            channel,
            to: { userId: actor, phoneE164: contact },
            subject: rendered.subject,
            text: rendered.body,
          };

    const receipt = await getNotificationTransport().send(message);

    const now = systemClock.now();
    const dispatch = {
      userId: new ObjectId(actor),
      tenantId: null,
      eventId: null,
      typeKey,
      channelGroup: template.channel,
      channel,
      status: "sent",
      skipReason: null,
      until: null,
      subject: rendered.subject,
      body: rendered.body,
      contactHash: contactHashOf(contact),
      templateVersion: template.version,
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
      expireAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    };
    const inserted = await platformRepo(db).collection(COLLECTIONS.dispatches).insertOne(dispatch);

    return {
      body: { dispatchId: inserted.insertedId.toHexString(), typeKey, channel },
    };
  },
});
