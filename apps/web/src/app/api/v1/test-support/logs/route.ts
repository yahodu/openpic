import { getAppEnv, isTestSurfaceEnabled } from "@/server/config/env";
import { jsonResponse } from "@/server/http/respond";
import { processLogCapture } from "@/server/logging";
import { REQUEST_ID_HEADER, resolveRequestId } from "@/server/runtime/request-context";

/**
 * Test-only log dump (OP-142 §8, ADR-1005 D6).
 *
 * The e2e suite asserts that the deployed server's own log stream carries no
 * credential or contact (§0.15), and the server runs in a different process, so
 * the only way to read it is an endpoint over the process-wide capture. Like
 * the OTP read-back route it answers only in `test`/`e2e` and `404` everywhere
 * else; unlike it, the body goes through the response pipeline's `jsonResponse`
 * so the dump itself carries the §0.12 headers (and the e2e asserts them).
 *
 * The contract path `/api/v1/__test__/logs` cannot host a route file (Next.js
 * treats `__test__` as a private folder); a rewrite in `next.config.ts` maps it
 * onto this handler.
 */

/** Node runtime so the route shares the server process's log capture. */
export const runtime = "nodejs";

/**
 * Serve the captured log entries.
 *
 * @param request - The inbound request (used to resolve the correlation id).
 * @returns `404` outside the `test`/`e2e` environments, otherwise `200` with
 *   `{ entries }` and the §0.12 headers.
 */
export function GET(request: Request): Response {
  if (!isTestSurfaceEnabled(getAppEnv())) {
    return new Response(null, { status: 404 });
  }

  const requestId = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  return jsonResponse({ entries: processLogCapture.entries }, 200, {
    [REQUEST_ID_HEADER]: requestId,
  });
}
