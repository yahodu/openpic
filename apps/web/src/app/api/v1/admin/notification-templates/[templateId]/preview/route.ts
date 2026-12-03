import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { notificationTemplateSchema } from "@/server/notifications/notification-templates";
import { FALLBACK_LOCALE, renderTemplate } from "@/server/notifications/render-template";
import { platformRepo } from "@/server/repos";

/**
 * `POST /api/v1/admin/notification-templates/{templateId}/preview` — render the
 * copy without sending (OP-146 §5, contract §9.4; ADR-1010 §D6).
 *
 * The render goes through the shipped `renderTemplate`, so the preview escapes and
 * falls back to `en-IN` exactly as a send would. It writes nothing.
 */

/** The preview body: the sample values and the requested locale. */
const previewBodySchema = z.object({
  sampleData: z.record(z.string(), z.union([z.string(), z.number()])),
  locale: z.string().optional(),
});

/** The rendered preview. */
const previewSchema = z.object({ subject: z.string(), html: z.string(), text: z.string() });

export const POST = defineRoute({
  route: "/api/v1/admin/notification-templates/:templateId/preview",
  response: previewSchema,
  auth: adminAuthStage(),
  body: previewBodySchema,
  handler: async (ctx) => {
    const db = getDb();
    const templateId = pathObjectId(ctx.request, 1);

    const row = await platformRepo(db)
      .collection(COLLECTIONS.notificationTemplates)
      .findOne({ _id: templateId });
    if (row === null) {
      throw appError("not_found");
    }
    const template = notificationTemplateSchema.parse(row);

    const rendered = renderTemplate(
      [template],
      ctx.body.sampleData,
      ctx.body.locale ?? FALLBACK_LOCALE
    );

    return { body: { subject: rendered.subject, html: rendered.body, text: rendered.body } };
  },
});
