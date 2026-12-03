import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { defineRoute } from "@/server/http/define-route";
import { readTransportHealth } from "@/server/services/transport-health";

/**
 * `GET /api/v1/admin/transport/health` — adapter reachability plus the OP-92
 * workflow drift assertion (OP-146 §7, contract §9.4, notification §8.3;
 * ADR-1010 §D8).
 *
 * Drift never fails this route: the operator reads the problem list and the CI
 * script (`scripts/novu/assert-no-drift.ts`) stays the gate. The adapter read
 * lives in a service because route handlers may not import `@/server/adapters/**`.
 */

/** The health envelope. */
const healthSchema = z.object({
  adapter: z.string(),
  reachable: z.boolean(),
  drift: z.object({ ok: z.boolean(), problems: z.array(z.string()) }),
});

export const GET = defineRoute({
  route: "/api/v1/admin/transport/health",
  response: healthSchema,
  auth: adminAuthStage(),
  handler: async () => ({ body: await readTransportHealth() }),
});
