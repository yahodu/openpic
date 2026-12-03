import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET as transportHealth } from "@/app/api/v1/admin/transport/health/route";
import {
  makeCanonicalTransportWorkflows,
  makeNovuWorkflowList,
  makeTransportWorkflow,
  makeTransportWorkflowList,
} from "@/test/factories/transport";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

import { server } from "./setup";

/**
 * I6 — transport health reports the drift assertion (§9.4, notification design
 * §8.3; ADR-1010 §D7).
 *
 * §9.4's `GET /admin/transport/health` is "adapter reachability **+ the CI drift
 * assertion result** (notification §8.3): exactly three pass-through workflows,
 * one step each, channel matching the name". The drift assertion already exists
 * as `checkTransportWorkflows` over a fetched workflow list (OP-92, ADR-0074),
 * so this route is the operator's view of the same facts CI gates on — a
 * dashboard edit that adds a workflow or disables a step must be visible here
 * **before** it silently changes production.
 *
 * The three arms below drive the real Novu read through MSW, so the case proves
 * the route asks the mock and reports what came back — not that the route
 * re-implements the rules (which `workflow-drift.test.ts` already pins).
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/transport/health/route` exports `GET` (admin label,
 * read-only) answering `200` with
 *
 * ```json
 * { "adapter": "memory", "reachable": true,
 *   "drift": { "ok": false, "problems": ["… the offending workflow id …"] } }
 * ```
 *
 *   - `adapter` is the configured `MESSAGE_TRANSPORT` selector (`memory` here;
 *     the harness boots with `MESSAGE_TRANSPORT=memory`) and `reachable` says
 *     whether it can send at all — an in-memory outbox always can;
 *   - `drift` is the OP-92 assertion's `{ ok, problems }` verbatim. **Drift is a
 *     reported fact, not an HTTP failure**: the answer stays `200` so the
 *     operator reads the problem list; failing the build is the CI script's job
 *     (`scripts/novu/assert-no-drift.ts`), not this route's;
 *   - the workflow read uses the configured credentials
 *     (`getNovuRuntimeConfig()`), so the request carries `ApiKey <key>`.
 *
 * ## Assumption recorded in ADR-1010
 *
 * The body names the configured adapter and says it is reachable; it does **not**
 * probe Novu's trigger endpoint (that would send traffic). "Reachability" for
 * the `novu` selector therefore means "credentials and origin are configured",
 * which the memory selector satisfies trivially. No case boots the `novu`
 * selector: the integration harness refuses a non-memory provider without a
 * key, and the drift half is what this card pins.
 */

/** The Novu origin the harness is booted with. */
const NOVU_BASE_URL = "https://api.novu.co";

/** The key the harness is booted with; the route must present it. */
const NOVU_API_KEY = "test-novu-api-key";

/** The workflow list endpoint the drift read calls. */
const WORKFLOWS_URL = `${NOVU_BASE_URL}/v1/workflows`;

/** The transport-health body, as these cases read it. */
interface HealthBody {
  readonly adapter: string;
  readonly reachable: boolean;
  readonly drift: {
    readonly ok: boolean;
    readonly problems: readonly string[];
  };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({
    prefix: "op146-transport",
    env: { NOVU_BASE_URL, NOVU_API_KEY },
  });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

/** Read the health body for one signed-in admin. */
async function readHealth(): Promise<{ readonly response: Response; readonly body: HealthBody }> {
  const admin = await signInPlatformAdmin(app, "op146-transport-admin");
  const response = await transportHealth(
    adminRequest("/api/v1/admin/transport/health", { method: "GET", cookie: admin.cookie })
  );
  return { response, body: (await response.clone().json()) as HealthBody };
}

describe("I6: transport health reports the drift assertion from the Novu workflow list (§9.4)", () => {
  it("I6: reports an ok drift for the canonical three workflows and presents the configured key", async () => {
    let authorization: string | null = null;
    server.use(
      http.get(WORKFLOWS_URL, ({ request }) => {
        authorization = request.headers.get("authorization");
        return HttpResponse.json(makeNovuWorkflowList(makeCanonicalTransportWorkflows()));
      })
    );

    const { response, body } = await readHealth();

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({
      adapter: "memory",
      reachable: true,
      drift: { ok: true, problems: [] },
    });
    expect(authorization).toBe(`ApiKey ${NOVU_API_KEY}`);
  });

  it("I6: reports drift for a workflow that is not a transport workflow, and still answers 200", async () => {
    // The dashboard edit this guard exists for: someone adds a workflow in Novu.
    server.use(
      http.get(WORKFLOWS_URL, () =>
        HttpResponse.json(
          makeNovuWorkflowList(
            makeTransportWorkflowList([
              ...makeCanonicalTransportWorkflows(),
              makeTransportWorkflow({
                workflowId: "welcome-email",
                steps: [{ active: true, channel: "email" }],
              }),
            ])
          )
        )
      )
    );

    const { response, body } = await readHealth();

    expect(response.status).toBe(200);
    expect(body.drift.ok).toBe(false);
    expect(body.drift.problems).toHaveLength(1);
    expect(body.drift.problems.join("\n")).toContain("welcome-email");
  });

  it("I6: reports drift for a transport workflow whose only step is inactive", async () => {
    // The other dashboard edit: the workflow stays, but it would deliver nothing.
    server.use(
      http.get(WORKFLOWS_URL, () =>
        HttpResponse.json(
          makeNovuWorkflowList(
            makeTransportWorkflowList([
              makeTransportWorkflow({
                workflowId: "transport-email",
                steps: [{ active: false, channel: "email" }],
              }),
              makeTransportWorkflow({
                workflowId: "transport-sms",
                steps: [{ active: true, channel: "sms" }],
              }),
              makeTransportWorkflow({
                workflowId: "transport-whatsapp",
                steps: [{ active: true, channel: "whatsapp" }],
              }),
            ])
          )
        )
      )
    );

    const { response, body } = await readHealth();

    expect(response.status).toBe(200);
    expect(body.drift.ok).toBe(false);
    expect(body.drift.problems).toHaveLength(1);
    expect(body.drift.problems.join("\n")).toContain("transport-email");
  });
});

/**
 * Round-1 review follow-up (OP-146, `t_7de50688` item A).
 *
 * §9.1: "Auth `admin` (platform role **and** 2FA) on every route, no
 * exceptions." This route publishes the configured adapter and the Novu drift
 * problem list, so an unguarded read is a configuration leak; the drift arms
 * above only ever ran as a platform admin.
 */

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly requiredRole?: string };
  };
}

/** The refusal a response carried. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  const payload = (await response.json()) as ErrorBody;
  return payload.error;
}

describe("the admin label on the transport health read (§9.1)", () => {
  it("I6: refuses an unauthenticated read with 401 authentication_required", async () => {
    const response = await transportHealth(
      adminRequest("/api/v1/admin/transport/health", { method: "GET" })
    );

    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response)).code).toBe("authentication_required");
  });

  it("I6: refuses a signed-in non-admin with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op146-transport-client"));

    const response = await transportHealth(
      adminRequest("/api/v1/admin/transport/health", { method: "GET", cookie: client.cookie })
    );

    expect(response.status).toBe(403);
    expectContractResponse(response, await response.clone().json());
    const error = await errorOf(response);
    expect(error.code).toBe("forbidden");
    expect(error.details?.requiredRole).toBe("admin");
  });
});
