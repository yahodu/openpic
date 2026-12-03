import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PATCH as patchTemplate } from "@/app/api/v1/admin/notification-templates/[templateId]/route";
import { POST as previewTemplate } from "@/app/api/v1/admin/notification-templates/[templateId]/preview/route";
import { POST as testSendTemplate } from "@/app/api/v1/admin/notification-templates/[templateId]/test-send/route";
import {
  GET as listTemplates,
  POST as createTemplate,
} from "@/app/api/v1/admin/notification-templates/route";
import { COLLECTIONS } from "@/server/db/collections";
import { contactHashOf } from "@/server/notifications/contact-hash";
import { SEED_NOTIFICATION_TYPES } from "@/server/notifications/notification-types.values";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * I4/I5 + the preview — the admin template editor (OP-146 §4–§6, contract §9.4,
 * schema §19.2; ADR-1010 §D3/§D5/§D6).
 *
 * The user story is *tune notification copy safely so that changes are
 * reviewed, versioned and never break sends*. §9.4 gives that three mechanisms,
 * each pinned here against the real handlers:
 *
 *   - **A broken template is refused at save time.** "`variables[]` is validated
 *     against the template body at save time → `422 template_variable_mismatch`"
 *     (Appendix A.8: `details { missing: [], unused: [] }`). Both directions are
 *     pinned — a placeholder with no declaration, and a declaration with no
 *     placeholder — and a refused save writes nothing.
 *   - **The preview renders without sending.** "`{ sampleData, locale }` →
 *     rendered `subject`/`html`/`text`. No send." The render goes through the
 *     shipped `renderTemplate`, so the preview is HTML-escaped and falls back to
 *     `en-IN` exactly as a real send would; no dispatch row exists afterwards.
 *   - **A test send reaches only the acting admin.** "Sends to an **admin's own**
 *     verified contact only → `422 test_send_self_only` otherwise. Writes a
 *     dispatch with `typeKey` suffixed `.test`." The self arm proves the
 *     dispatch is the acting admin's own contact and that the memory transport
 *     (`MESSAGE_TRANSPORT=memory` in the integration harness) carried it.
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/notification-templates/[templateId]/route` exports
 *   `PATCH` through `defineAdminMutation` (§9.1 `admin` label, `reason`,
 *   one audit row). `{id}` is the stored `notificationTemplates._id` as a
 *   **24-hex** string (`pathObjectId`); a well-formed id with no row, or a
 *   malformed one, is `404 not_found`. The `If-Match` value is the template's
 *   `version` as a strong ETag (`"1"`). Body:
 *   `{ reason, subjectTemplate?, bodyTemplate?, variables?, providerRefs?,
 *   active? }` — `variables` is validated against the **merged** subject and
 *   body. A successful PATCH bumps `version`.
 * - `…/[templateId]/preview/route` exports `POST` for
 *   `{ sampleData, locale }`, answering `{ subject, html, text }` (the rendered
 *   pair, with `text` the same rendered body). It writes nothing and sends
 *   nothing.
 * - `…/[templateId]/test-send/route` exports `POST` for `{ toUserId }`,
 *   answering `{ dispatchId, typeKey, channel }` where `typeKey` is
 *   `` `${template.typeKey}.test` ``, and inserting one `notificationDispatches`
 *   row: `status: "sent"`, `userId` the acting admin, `contactHash` the digest
 *   of the admin's **own** destination (`contactHashOf`), and
 *   `providerRef.messageId` minted by the memory outbox (`memory-<n>`).
 *
 * The response must never echo the destination address — the dispatch ledger
 * keeps only a hash (§19.5), and a test send that printed the admin's email
 * would leak it into every proxy log on the way back.
 */

/** The template the variable and preview cases edit: copy with two variables. */
const MATCHES_TEMPLATE_ID = new ObjectId("64b1a0000000000000000001");

/** The template the test-send cases send: copy with no variables at all. */
const WELCOME_TEMPLATE_ID = new ObjectId("64b1a0000000000000000002");

/** A template row these cases seed and read back (schema §19.2). */
interface StoredTemplate {
  readonly typeKey: string;
  readonly channel: string;
  readonly locale: string;
  readonly subjectTemplate: string;
  readonly bodyTemplate: string;
  readonly variables: readonly string[];
  readonly version: number;
  readonly active: boolean;
}

/** One dispatch-ledger row, as the test-send cases read it (schema §19.5). */
interface StoredDispatch {
  readonly typeKey: string;
  readonly channel: string;
  readonly status: string;
  readonly userId: ObjectId | null;
  readonly contactHash: string | null;
  readonly providerRef: { readonly messageId: string } | null;
}

/** The rendered preview body. */
interface PreviewBody {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

/** The test-send body. */
interface TestSendBody {
  readonly dispatchId: string;
  readonly typeKey: string;
  readonly channel: string;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly header?: string;
      readonly fields?: string[];
      readonly missing?: string[];
      readonly unused?: string[];
      readonly requiredRole?: string;
    };
  };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op146-templates" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.notificationTemplates,
      COLLECTIONS.notificationTypes,
      COLLECTIONS.dispatches,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );

  // The catalogue the fan-out reads: a template send resolves its type row.
  await app.db
    .collection(COLLECTIONS.notificationTypes)
    .insertMany(SEED_NOTIFICATION_TYPES.map((type) => ({ ...type })));

  await app.db.collection(COLLECTIONS.notificationTemplates).insertMany([
    {
      _id: MATCHES_TEMPLATE_ID,
      typeKey: "attendee.matches.new",
      channel: "email",
      locale: "en-IN",
      subjectTemplate: "Hi {{firstName}}",
      bodyTemplate: "{{eventName}} has new matches for you.",
      variables: ["firstName", "eventName"],
      providerRefs: { whatsappTemplateName: null },
      version: 1,
      active: true,
    },
    {
      _id: WELCOME_TEMPLATE_ID,
      typeKey: "account.welcome",
      channel: "email",
      locale: "en-IN",
      subjectTemplate: "Welcome to OpenPic",
      bodyTemplate: "Your account is ready.",
      variables: [],
      providerRefs: { whatsappTemplateName: null },
      version: 1,
      active: true,
    },
  ]);
});

/** Read a template row back, by type key. */
async function storedTemplate(typeKey: string): Promise<StoredTemplate | null> {
  return app.db.collection<StoredTemplate>(COLLECTIONS.notificationTemplates).findOne({ typeKey });
}

/** The dispatch rows this suite seeded or caused. */
async function dispatches(): Promise<ReadonlyArray<StoredDispatch>> {
  return app.db.collection<StoredDispatch>(COLLECTIONS.dispatches).find({}).toArray();
}

/** Drop the rows the arrange's own sign-in wrote, so the case measures its request. */
async function clearDispatches(): Promise<void> {
  await app.db.collection(COLLECTIONS.dispatches).deleteMany({});
}

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

/** A `PATCH /api/v1/admin/notification-templates/{id}` request, `If-Match` optional. */
function templatePatch(
  admin: AdminCaller,
  body: unknown,
  options: { readonly id?: ObjectId; readonly ifMatch?: string } = {}
): Request {
  return adminRequest(
    `/api/v1/admin/notification-templates/${(options.id ?? MATCHES_TEMPLATE_ID).toHexString()}`,
    {
      method: "PATCH",
      cookie: admin.cookie,
      body,
      ...(options.ifMatch === undefined ? {} : { headers: { "if-match": options.ifMatch } }),
    }
  );
}

describe("I4: template variables are validated against the copy at save time (§9.4)", () => {
  it("I4: rejects a placeholder the save does not declare with 422 template_variable_mismatch", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-missing");

    const response = await patchTemplate(
      templatePatch(
        admin,
        {
          reason: "reword the match alert",
          subjectTemplate: "Hi {{firstName}}",
          bodyTemplate: "{{eventName}} has {{matchCount}} new matches for you.",
          variables: ["firstName", "eventName"],
        },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("template_variable_mismatch");
    expect(error.details?.missing).toEqual(["matchCount"]);
    expect(error.details?.unused).toEqual([]);

    // A refused save writes nothing, version included.
    const template = await storedTemplate("attendee.matches.new");
    expect(template?.bodyTemplate).toBe("{{eventName}} has new matches for you.");
    expect(template?.version).toBe(1);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I4: rejects a declaration the copy never uses with 422 template_variable_mismatch", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-unused");

    const response = await patchTemplate(
      templatePatch(
        admin,
        {
          reason: "declare the new variable early",
          variables: ["firstName", "eventName", "matchCount"],
        },
        { ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(422);
    const error = await errorOf(response);
    expect(error.code).toBe("template_variable_mismatch");
    expect(error.details?.missing).toEqual([]);
    expect(error.details?.unused).toEqual(["matchCount"]);
    expect((await storedTemplate("attendee.matches.new"))?.version).toBe(1);
  });

  it("I4: accepts a consistent save and bumps the version", async () => {
    // The control: the same editor with matching copy and declarations saves.
    const admin = await signInPlatformAdmin(app, "op146-tpl-consistent");

    const response = await patchTemplate(
      templatePatch(
        admin,
        {
          reason: "reword the greeting",
          subjectTemplate: "Hello {{firstName}}",
          bodyTemplate: "{{eventName}} has new matches for you.",
          variables: ["firstName", "eventName"],
        },
        { ifMatch: '"1"' }
      )
    );
    const body = (await response.clone().json()) as StoredTemplate;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({ typeKey: "attendee.matches.new", version: 2 });

    const template = await storedTemplate("attendee.matches.new");
    expect(template?.subjectTemplate).toBe("Hello {{firstName}}");
    expect(template?.version).toBe(2);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });

  it("I4: rejects a save without If-Match with 428 precondition_required", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-ifmatch");

    const response = await patchTemplate(
      templatePatch(admin, {
        reason: "reword the greeting",
        subjectTemplate: "Hello {{firstName}}",
      })
    );

    expect(response.status).toBe(428);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("precondition_required");
    expect(error.details).toMatchObject({ header: "If-Match" });
  });

  it("I4: answers 404 not_found for an id no template carries", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-missing-id");

    const response = await patchTemplate(
      templatePatch(
        admin,
        { reason: "reword the greeting", subjectTemplate: "Hello {{firstName}}" },
        { id: new ObjectId("64b1a00000000000000000ff"), ifMatch: '"1"' }
      )
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });
});

describe("the preview renders without sending (§9.4)", () => {
  it("I4: renders the subject, html and text from the sample data and sends nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-preview");
    await clearDispatches();

    const response = await previewTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${MATCHES_TEMPLATE_ID.toHexString()}/preview`,
        {
          method: "POST",
          cookie: admin.cookie,
          body: {
            sampleData: { firstName: "Ada", eventName: "Gala" },
            locale: "en-IN",
          },
        }
      )
    );
    const body = (await response.clone().json()) as PreviewBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({
      subject: "Hi Ada",
      html: "Gala has new matches for you.",
      text: "Gala has new matches for you.",
    });
    // "No send": the ledger stays empty.
    expect(await dispatches()).toHaveLength(0);
  });

  it("I4: escapes a sample value exactly as a real send would and falls back to `en-IN`", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-preview-fallback");
    await clearDispatches();

    const response = await previewTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${MATCHES_TEMPLATE_ID.toHexString()}/preview`,
        {
          method: "POST",
          cookie: admin.cookie,
          body: {
            sampleData: { firstName: "Ada <b>", eventName: "Gala" },
            locale: "fr-FR",
          },
        }
      )
    );
    const body = (await response.clone().json()) as PreviewBody;

    expect(response.status).toBe(200);
    // The only stored locale is `en-IN`, so the request falls back to it, and
    // the renderer escapes the value rather than trusting it as markup.
    expect(body).toMatchObject({ subject: "Hi Ada &lt;b&gt;" });
    expect(body.html).toBe("Gala has new matches for you.");
    expect(await dispatches()).toHaveLength(0);
  });
});

describe("I5: a test send reaches the acting admin and nobody else (§9.4)", () => {
  it("I5: refuses a test send to another user with 422 test_send_self_only and sends nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-test-send-other");
    const other = await app.signIn(makeIdentity("op146-tpl-other"));
    await clearDispatches();

    const response = await testSendTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${WELCOME_TEMPLATE_ID.toHexString()}/test-send`,
        {
          method: "POST",
          cookie: admin.cookie,
          body: { toUserId: other.userId.toHexString() },
        }
      )
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("test_send_self_only");
    expect(await dispatches()).toHaveLength(0);
  });

  it("I5: sends to the acting admin's own contact as a `.test` dispatch through the memory transport", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-test-send-self");
    await clearDispatches();

    const response = await testSendTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${WELCOME_TEMPLATE_ID.toHexString()}/test-send`,
        {
          method: "POST",
          cookie: admin.cookie,
          body: { toUserId: admin.userId.toHexString() },
        }
      )
    );
    const body = (await response.clone().json()) as TestSendBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toMatchObject({ typeKey: "account.welcome.test", channel: "email" });
    // The response names the dispatch, never the destination address.
    expect(JSON.stringify(body)).not.toContain(admin.identity.email);

    const rows = await dispatches();
    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    if (row === undefined) {
      throw new Error("expected one dispatch row for the test send");
    }
    expect(row).toMatchObject({
      typeKey: "account.welcome.test",
      channel: "email",
      status: "sent",
    });
    expect(String(row.userId)).toBe(admin.userId.toHexString());
    // The destination is the admin's own verified address — as a digest, never
    // as the address itself (§19.5).
    expect(row.contactHash).toBe(contactHashOf(admin.identity.email));
    expect(row.providerRef?.messageId).toMatch(/^memory-\d+$/);
  });
});

/**
 * Round-1 review follow-up (OP-146, `t_7de50688` items A, B, D and E).
 *
 * Four gaps the round-1 review found in this pack, pinned additively:
 *
 *   - **A — the actions are admin-only.** §9.1: "Auth `admin` (platform role
 *     **and** 2FA) on every route, no exceptions." The preview and the test
 *     send were only ever exercised as a platform admin, so an unguarded action
 *     shipped green.
 *   - **B — the collection exists.** §9.4 names
 *     `GET /admin/notification-templates?typeKey=&channel=&locale=` and a
 *     `POST` on the same path; without a case the console could not discover or
 *     add copy, and nothing would notice a missing route.
 *   - **D — a missing template is 404.** The PATCH arm above pins the unknown-id
 *     `404`; the two actions read `{templateId}` the same way, so the same
 *     well-formed-but-absent and malformed-segment pair applies.
 *   - **E — one `If-Match` admits one writer.** §0.10: two concurrent writes
 *     carrying the same version ETag must resolve to one `200` and one `412`,
 *     never two `200`s that both bump the version to `3`.
 *
 * ## The `POST`-create decision (recorded in ADR-1010, round-1 section)
 *
 * §9.4's "**`If-Match` required.**" sits on the row
 * `POST` / `PATCH /admin/notification-templates/{id}` — a versioned write
 * against an existing row. A `POST` on the **collection** addresses no version,
 * so no case sends `If-Match` and the create must answer `201` without one; the
 * very next write (the PATCH) is the versioned one and pins `428`/`412` above.
 */

/** The canonical collection envelope (§9.4). */
interface ListBody {
  readonly data: ReadonlyArray<Record<string, unknown>>;
}

/** A user id no template action can match; a refused request never reads it. */
const OTHER_USER_ID = "64b1a00000000000000000aa";

/** A create body whose copy and declarations agree. */
function templateCreate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    typeKey: "account.welcome",
    channel: "email",
    locale: "en-IN",
    subjectTemplate: "Welcome, {{firstName}}",
    bodyTemplate: "Your account is ready.",
    variables: ["firstName"],
    reason: "add the welcome email copy",
    ...overrides,
  };
}

/** The stable identity of a listed template row: type key, channel and locale. */
function rowIdentity(row: Record<string, unknown>): string {
  return `${String(row.typeKey)}|${String(row.channel)}|${String(row.locale)}`;
}

describe("the admin label on the template actions (§9.1)", () => {
  it("I4: refuses an unauthenticated preview with 401 authentication_required", async () => {
    const response = await previewTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${MATCHES_TEMPLATE_ID.toHexString()}/preview`,
        {
          method: "POST",
          body: { sampleData: { firstName: "Ada", eventName: "Gala" }, locale: "en-IN" },
        }
      )
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I4: refuses a signed-in non-admin's preview with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-tpl-preview-client"));

    const response = await previewTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${MATCHES_TEMPLATE_ID.toHexString()}/preview`,
        {
          method: "POST",
          cookie: client.cookie,
          body: { sampleData: { firstName: "Ada", eventName: "Gala" }, locale: "en-IN" },
        }
      )
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });

  it("I5: refuses an unauthenticated test send with 401 authentication_required", async () => {
    const response = await testSendTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${WELCOME_TEMPLATE_ID.toHexString()}/test-send`,
        { method: "POST", body: { toUserId: OTHER_USER_ID } }
      )
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I5: refuses a signed-in non-admin's test send with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-tpl-test-send-client"));

    const response = await testSendTemplate(
      adminRequest(
        `/api/v1/admin/notification-templates/${WELCOME_TEMPLATE_ID.toHexString()}/test-send`,
        { method: "POST", cookie: client.cookie, body: { toUserId: client.userId.toHexString() } }
      )
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });
});

describe("the template collection (§9.4)", () => {
  it("I4: lists every stored template at 200 without `_id`", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-list-all");

    const response = await listTemplates(
      adminRequest("/api/v1/admin/notification-templates", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const body = (await response.clone().json()) as ListBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data.map((row) => rowIdentity(row)).sort()).toEqual([
      "account.welcome|email|en-IN",
      "attendee.matches.new|email|en-IN",
    ]);
  });

  it("I4: applies the typeKey, channel and locale filters when they are present", async () => {
    // Two extra rows so every filter has something to exclude: the same type
    // over `sms`, and another locale for the same type and channel.
    await app.db.collection(COLLECTIONS.notificationTemplates).insertMany([
      {
        _id: new ObjectId("64b1a0000000000000000011"),
        typeKey: "attendee.matches.new",
        channel: "sms",
        locale: "en-IN",
        subjectTemplate: "New matches",
        bodyTemplate: "{{eventName}} has new matches for you.",
        variables: ["eventName"],
        providerRefs: { whatsappTemplateName: null },
        version: 1,
        active: true,
      },
      {
        _id: new ObjectId("64b1a0000000000000000012"),
        typeKey: "account.welcome",
        channel: "email",
        locale: "fr-FR",
        subjectTemplate: "Bienvenue",
        bodyTemplate: "Votre compte est pret.",
        variables: [],
        providerRefs: { whatsappTemplateName: null },
        version: 1,
        active: true,
      },
    ]);
    const admin = await signInPlatformAdmin(app, "op146-tpl-list-filters");

    const byTypeKey = await listTemplates(
      adminRequest("/api/v1/admin/notification-templates?typeKey=account.welcome", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const byChannel = await listTemplates(
      adminRequest("/api/v1/admin/notification-templates?channel=sms", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const byLocale = await listTemplates(
      adminRequest("/api/v1/admin/notification-templates?locale=fr-FR", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const combined = await listTemplates(
      adminRequest(
        "/api/v1/admin/notification-templates?typeKey=attendee.matches.new&channel=sms&locale=en-IN",
        { method: "GET", cookie: admin.cookie }
      )
    );

    const typeKeyBody = (await byTypeKey.clone().json()) as ListBody;
    const channelBody = (await byChannel.clone().json()) as ListBody;
    const localeBody = (await byLocale.clone().json()) as ListBody;
    const combinedBody = (await combined.clone().json()) as ListBody;

    expect(byTypeKey.status).toBe(200);
    expect(byChannel.status).toBe(200);
    expect(byLocale.status).toBe(200);
    expect(combined.status).toBe(200);
    expectContractResponse(byTypeKey, typeKeyBody);
    expectContractResponse(byChannel, channelBody);
    expectContractResponse(byLocale, localeBody);
    expectContractResponse(combined, combinedBody);

    expect(typeKeyBody.data.map((row) => rowIdentity(row)).sort()).toEqual([
      "account.welcome|email|en-IN",
      "account.welcome|email|fr-FR",
    ]);
    expect(channelBody.data.map((row) => rowIdentity(row))).toEqual([
      "attendee.matches.new|sms|en-IN",
    ]);
    expect(localeBody.data.map((row) => rowIdentity(row))).toEqual(["account.welcome|email|fr-FR"]);
    expect(combinedBody.data.map((row) => rowIdentity(row))).toEqual([
      "attendee.matches.new|sms|en-IN",
    ]);
  });

  it("I4: creates a template at 201 with `Location`, version 1 and one audit row", async () => {
    // The create is the only row for this type, so a second one would be visible.
    await app.db
      .collection(COLLECTIONS.notificationTemplates)
      .deleteMany({ typeKey: "account.welcome" });
    const admin = await signInPlatformAdmin(app, "op146-tpl-create");

    const response = await createTemplate(
      adminRequest("/api/v1/admin/notification-templates", {
        method: "POST",
        cookie: admin.cookie,
        body: templateCreate(),
      })
    );
    const body = (await response.clone().json()) as StoredTemplate;

    expect(response.status).toBe(201);
    expectContractResponse(response, body);
    expect(body).toMatchObject({
      typeKey: "account.welcome",
      channel: "email",
      locale: "en-IN",
      subjectTemplate: "Welcome, {{firstName}}",
      bodyTemplate: "Your account is ready.",
      variables: ["firstName"],
      version: 1,
      active: true,
    });

    const stored = await app.db
      .collection<StoredTemplate>(COLLECTIONS.notificationTemplates)
      .findOne({ typeKey: "account.welcome" });
    expect(stored).toMatchObject({ version: 1, active: true });
    const storedId = String(stored?._id);
    expect(storedId).toMatch(/^[0-9a-f]{24}$/);

    // §0.7: a `201` carries `Location` naming the created resource.
    expect(response.headers.get("location")).toBe(
      `/api/v1/admin/notification-templates/${storedId}`
    );

    // §9.1: every admin `POST` writes one `auditLogs` row.
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });

  it("I4: refuses a create whose `variables` disagree with the copy with 422 template_variable_mismatch", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-create-mismatch");

    const response = await createTemplate(
      adminRequest("/api/v1/admin/notification-templates", {
        method: "POST",
        cookie: admin.cookie,
        body: templateCreate({
          bodyTemplate: "{{eventName}} starts in {{minutes}} minutes.",
          variables: ["firstName", "eventName", "matchUrl"],
        }),
      })
    );

    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("template_variable_mismatch");
    expect(error.details?.missing).toEqual(["minutes"]);
    expect(error.details?.unused).toEqual(["matchUrl"]);

    // A refused create writes neither the row nor an audit row.
    expect(await app.db.collection(COLLECTIONS.notificationTemplates).countDocuments({})).toBe(2);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});

describe("the template actions answer 404 for an id no template carries (§9.4)", () => {
  it("I4: answers 404 not_found for a preview of a well-formed id with no row", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-preview-missing");

    const response = await previewTemplate(
      adminRequest("/api/v1/admin/notification-templates/64b1a00000000000000000ff/preview", {
        method: "POST",
        cookie: admin.cookie,
        body: { sampleData: {}, locale: "en-IN" },
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });

  it("I4: answers 404 not_found for a preview of a malformed id segment", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-preview-malformed");

    const response = await previewTemplate(
      adminRequest("/api/v1/admin/notification-templates/not-a-template-id/preview", {
        method: "POST",
        cookie: admin.cookie,
        body: { sampleData: {}, locale: "en-IN" },
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });

  it("I5: answers 404 not_found for a test send to a well-formed id with no row", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-test-send-missing");

    const response = await testSendTemplate(
      adminRequest("/api/v1/admin/notification-templates/64b1a00000000000000000ff/test-send", {
        method: "POST",
        cookie: admin.cookie,
        body: { toUserId: admin.userId.toHexString() },
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });

  it("I5: answers 404 not_found for a test send to a malformed id segment", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-test-send-malformed");

    const response = await testSendTemplate(
      adminRequest("/api/v1/admin/notification-templates/not-a-template-id/test-send", {
        method: "POST",
        cookie: admin.cookie,
        body: { toUserId: admin.userId.toHexString() },
      })
    );

    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("not_found");
  });
});

describe("one `If-Match` admits one template writer (§0.10/§9.4)", () => {
  it("I4: answers one 200 and one 412 etag_mismatch, leaving the stored version at 2", async () => {
    const admin = await signInPlatformAdmin(app, "op146-tpl-concurrent");
    const body = {
      reason: "reword the greeting",
      subjectTemplate: "Hello {{firstName}}",
      bodyTemplate: "{{eventName}} has new matches for you.",
      variables: ["firstName", "eventName"],
    };

    const responses = await Promise.all([
      patchTemplate(templatePatch(admin, body, { ifMatch: '"1"' })),
      patchTemplate(templatePatch(admin, body, { ifMatch: '"1"' })),
    ]);
    // `Promise.all` over a two-element tuple always yields two responses, so the
    // destructure is total and needs no undefined guard.
    const [first, second] = responses;

    expect([first.status, second.status].sort()).toEqual([200, 412]);
    const firstBody: unknown = await first.clone().json();
    const secondBody: unknown = await second.clone().json();
    expectContractResponse(first, firstBody);
    expectContractResponse(second, secondBody);

    const refused = (first.status === 412 ? firstBody : secondBody) as ErrorBody;
    expect(refused.error.code).toBe("etag_mismatch");

    // One accepted write: the version moved by exactly one, not two.
    expect((await storedTemplate("attendee.matches.new"))?.version).toBe(2);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });
});
