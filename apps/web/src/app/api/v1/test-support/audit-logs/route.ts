import { getAppEnv, isTestSurfaceEnabled } from "@/server/config/env";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { jsonResponse } from "@/server/http/respond";
import { REQUEST_ID_HEADER, resolveRequestId } from "@/server/runtime/request-context";

/**
 * Test-only audit dump (OP-143 §D8, ADR-1006 §D8).
 *
 * The e2e suite asserts that a mutation through the real HTTP surface wrote its
 * `auditLogs` row, and the server runs in another process. The production reader
 * for audit rows is `GET /admin/audit-logs` (§9.9), which OP-151 owns; this seam
 * exists only outside production and answers `404` everywhere else, exactly as
 * the OTP read-back and log-dump routes do.
 */

/** Node runtime so the route shares the server process's database client. */
export const runtime = "nodejs";

/**
 * Serve the captured audit rows, newest first.
 *
 * @param request - The inbound request; `?action=` narrows the dump.
 * @returns `404` outside the `test`/`e2e` environments, otherwise `200` with
 *   `{ entries }` and the §0.12 headers.
 */
export async function GET(request: Request): Promise<Response> {
  if (!isTestSurfaceEnabled(getAppEnv())) {
    return new Response(null, { status: 404 });
  }

  const action = new URL(request.url).searchParams.get("action");
  const entries = await getDb()
    .collection(COLLECTIONS.auditLogs)
    .find(action === null ? {} : { action })
    .sort({ at: -1 })
    .limit(100)
    .toArray();

  const requestId = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  return jsonResponse({ entries }, 200, { [REQUEST_ID_HEADER]: requestId });
}
