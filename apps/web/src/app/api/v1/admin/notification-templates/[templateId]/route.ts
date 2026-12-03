import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { templateVariableDiff } from "@/server/admin/template-variables";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { ifMatchSatisfied, strongETag } from "@/server/http/etag";
import { appError } from "@/server/http/errors";
import {
  notificationTemplateSchema,
  type NotificationTemplate,
} from "@/server/notifications/notification-templates";
import { platformRepo } from "@/server/repos";

/**
 * `PATCH /api/v1/admin/notification-templates/{templateId}` — the copy editor
 * (OP-146 §4, contract §9.4, schema §19.2; ADR-1010 §D3).
 *
 * `{id}` is the stored `_id` as 24-hex (`pathObjectId` answers `404` for anything
 * else). The save is versioned with `If-Match` on `version`, and the merged copy
 * is diffed against `variables[]` before the write: a mismatch is `422
 * template_variable_mismatch` with both directions, and nothing is written.
 */

/** The PATCH body; `reason` stays optional so §9.1's gate answers `reason_required`. */
const patchTemplateBodySchema = z.object({
  reason: z.string().optional(),
  subjectTemplate: z.string().optional(),
  bodyTemplate: z.string().optional(),
  variables: z.array(z.string()).optional(),
  providerRefs: z.object({ whatsappTemplateName: z.string().nullable() }).optional(),
  active: z.boolean().optional(),
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/notification-templates/:templateId",
  section: "§9.4",
  action: "admin.notification_template.modified",
  reason: "required",
  body: patchTemplateBodySchema,
  response: notificationTemplateSchema,
  mutate: async ({ session, body, request }) => {
    const db = getDb();
    const templates = platformRepo(db).collection(COLLECTIONS.notificationTemplates);
    const templateId = pathObjectId(request);

    const row = await templates.findOne({ _id: templateId }, { session });
    if (row === null) {
      throw appError("not_found");
    }
    const template = notificationTemplateSchema.parse(row);

    const currentETag = strongETag(template.version);
    if (request.headers.get("if-match") === null) {
      throw appError("precondition_required", { details: { header: "If-Match" } });
    }
    if (!ifMatchSatisfied(request, currentETag)) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    const merged: NotificationTemplate = {
      ...template,
      ...(body.subjectTemplate === undefined ? {} : { subjectTemplate: body.subjectTemplate }),
      ...(body.bodyTemplate === undefined ? {} : { bodyTemplate: body.bodyTemplate }),
      ...(body.variables === undefined ? {} : { variables: body.variables }),
      ...(body.providerRefs === undefined ? {} : { providerRefs: body.providerRefs }),
      ...(body.active === undefined ? {} : { active: body.active }),
    };

    const diff = templateVariableDiff(merged);
    if (diff.missing.length > 0 || diff.unused.length > 0) {
      throw appError("template_variable_mismatch", {
        details: { missing: [...diff.missing], unused: [...diff.unused] },
      });
    }

    const version = template.version + 1;
    const stored = await templates.findOneAndUpdate(
      { _id: templateId, version: template.version },
      {
        $set: {
          subjectTemplate: merged.subjectTemplate,
          bodyTemplate: merged.bodyTemplate,
          variables: merged.variables,
          providerRefs: merged.providerRefs,
          active: merged.active,
          version,
        },
      },
      { returnDocument: "after", session }
    );
    if (stored === null) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    return {
      body: notificationTemplateSchema.parse(stored),
      target: { kind: "notification_template", id: templateId.toHexString() },
      before: { version: template.version, subjectTemplate: template.subjectTemplate },
      after: { version, subjectTemplate: merged.subjectTemplate },
    };
  },
});
