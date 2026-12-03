import { readNovuWorkflowList } from "@/server/adapters/novu/novu-http";
import {
  checkTransportWorkflows,
  toTransportWorkflows,
} from "@/server/adapters/novu/workflow-drift";
import { getConfig, getNovuRuntimeConfig } from "@/server/config/env";

/**
 * The transport-health read (OP-146 §7, contract §9.4, notification §8.3;
 * ADR-1010 §D8).
 *
 * The admin route may not import `@/server/adapters/**` (`eslint.config.mjs`), so
 * the Novu workflow read and the OP-92 drift assertion are wired here. Drift is a
 * reported fact, not a transport failure: the route answers `200` with the
 * problem list, and `scripts/novu/assert-no-drift.ts` stays the gate.
 */

/** What `GET /admin/transport/health` answers. */
export interface TransportHealth {
  /** The configured `MESSAGE_TRANSPORT` selector (`memory` | `novu`). */
  readonly adapter: string;
  /** Whether the configured adapter can send at all. */
  readonly reachable: boolean;
  /** The OP-92 drift assertion's result. */
  readonly drift: { readonly ok: boolean; readonly problems: readonly string[] };
}

/** The problem reported when the workflow list cannot be read. */
function unreadable(status?: number): string {
  return status === undefined
    ? "the Novu workflow list could not be read"
    : `the Novu workflow list could not be read (status ${String(status)})`;
}

/**
 * Read adapter reachability and the workflow drift assertion.
 *
 * `reachable` for the `novu` selector means "credentials and origin are
 * configured"; probing the trigger endpoint would send traffic.
 *
 * @returns The configured adapter, its reachability and the drift report.
 */
export async function readTransportHealth(): Promise<TransportHealth> {
  const adapter = getConfig().transport.provider;
  const novu = getNovuRuntimeConfig();
  const reachable =
    adapter === "memory" || (novu.apiKey.trim() !== "" && novu.baseUrl.trim() !== "");

  let drift: { readonly ok: boolean; readonly problems: readonly string[] };
  try {
    const read = await readNovuWorkflowList({ baseUrl: novu.baseUrl, apiKey: novu.apiKey });
    drift = read.ok
      ? checkTransportWorkflows(toTransportWorkflows(read.workflows))
      : { ok: false, problems: [unreadable(read.status)] };
  } catch {
    drift = { ok: false, problems: [unreadable()] };
  }

  return { adapter, reachable, drift };
}
