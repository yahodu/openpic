import type { Document } from "mongodb";
import { z } from "zod";

import { adminAuthStage, defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { templateVariableDiff } from "@/server/admin/template-variables";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { notificationChannelSchema } from "@/server/notifications/notification-types";
import { notificationTemplateSchema } from "@/server/notifications/notification-templates";
import { platformRepo } from "@/server/repos";

/**
 * `GET`/`POST /api/v1/admin/notification-templates` — the copy collection
 * (OP-146 §4, contract §9.4; ADR-1010 round-1 §B).
 *
 * The list serves every stored row (projected without `_id`) with optional
 * `typeKey`/`channel`/`locale` filters. The create is the one unversioned write:
 * a collection `POST` addresses no stored version, so it carries no `If-Match`;
 * the next write is the versioned `PATCH`. A create whose `variables` disagree
 * with the copy is refused and writes nothing.
 */

/** The collection envelope; rows are served from storage, minus `_id`. */
const collectionSchema = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

export const GET = defineRoute({
  route: "/api/v1/admin/notification-templates",
  response: collectionSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const filter: Document = {};
    const typeKey = params.get("typeKey");
    if (typeKey !== null && typeKey !== "") {
      filter.typeKey = typeKey;
    }
    const channel = params.get("channel");
    if (channel !== null && channel !== "") {
      filter.channel = channel;
    }
    const locale = params.get("locale");
    if (locale !== null && locale !== "") {
      filter.locale = locale;
    }

    const data = await platformRepo(getDb())
      .collection(COLLECTIONS.notificationTemplates)
      .find(filter, { projection: { _id: 0 } })
      .toArray();

    return { body: { data } };
  },
});

/** The create body; the copy/variables pair is validated against each other. */
const createTemplateBodySchema = z.object({
  reason: z.string().optional(),
  typeKey: z.string().min(1),
  channel: notificationChannelSchema,
  locale: z.string().min(1),
  subjectTemplate: z.string(),
  bodyTemplate: z.string(),
  variables: z.array(z.string()),
  providerRefs: z.object({ whatsappTemplateName: z.string().nullable() }).optional(),
  active: z.boolean().optional(),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/notification-templates",
  section: "§9.4",
  action: "admin.notification_template.created",
  reason: "required",
  body: createTemplateBodySchema,
  response: notificationTemplateSchema,
  mutate: async ({ session, body }) => {
    const diff = templateVariableDiff({
      subjectTemplate: body.subjectTemplate,
      bodyTemplate: body.bodyTemplate,
      variables: body.variables,
    });
    if (diff.missing.length > 0 || diff.unused.length > 0) {
      throw appError("template_variable_mismatch", {
        details: { missing: [...diff.missing], unused: [...diff.unused] },
      });
    }

    const document = {
      typeKey: body.typeKey,
      channel: body.channel,
      locale: body.locale,
      subjectTemplate: body.subjectTemplate,
      bodyTemplate: body.bodyTemplate,
      variables: body.variables,
      providerRefs: body.providerRefs ?? { whatsappTemplateName: null },
      version: 1,
      active: body.active ?? true,
    };
    const inserted = await platformRepo(getDb())
      .collection(COLLECTIONS.notificationTemplates)
      .insertOne(document, { session });
    const id = inserted.insertedId.toHexString();

    return {
      body: notificationTemplateSchema.parse({ ...document, _id: inserted.insertedId }),
      target: { kind: "notification_template", id },
      status: 201,
      headers: { location: `/api/v1/admin/notification-templates/${id}` },
      after: { typeKey: body.typeKey, version: 1 },
    };
  },
});
