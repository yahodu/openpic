import type { Db } from "mongodb";
import { z } from "zod";

import { COLLECTIONS } from "@/server/db/collections";
import { platformRepo } from "@/server/repos";

/**
 * The admin tenant projection (OP-144 §1–§3, contract §9.2, ADR-1007 §D3/§D4).
 *
 * A tenant row carries the workspace counters plus the **subscription** facts
 * (`activePlanKey`, `subscriptionStatus`) beside the workspace's own `status`:
 * the two controls are presented separately because they are separate (§9.2).
 * A workspace with no subscription reports `null` for both (schema §13.2).
 */

/** The counters every tenant row carries (schema §13.3). */
const countersSchema = z.object({
  eventCount: z.number().int().nonnegative(),
  activeEventCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  storageBytes: z.number().int().nonnegative(),
  attendeeCount: z.number().int().nonnegative(),
});

/** One tenant, as the admin list and the detail view project it. */
export const tenantRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  activePlanKey: z.string().nullable(),
  subscriptionStatus: z.string().nullable(),
  counters: countersSchema,
});

/** A projected tenant row. */
export type TenantRow = z.infer<typeof tenantRowSchema>;

/** The subscription facts a row reports. */
export interface TenantSubscriptionFacts {
  readonly status: string;
  readonly activePlanKey: string;
}

/** The stored subscription fields the projection reads (schema §14.4). */
interface SubscriptionDocument {
  readonly tenantId?: unknown;
  readonly status?: unknown;
  readonly activePlanKey?: unknown;
}

/** A stored tenant document (schema §13.3). */
export type TenantDocument = Record<string, unknown>;

/** Read a counter value, defaulting to `0`. */
function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Read a value as a string, or `null`. */
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Project one stored tenant document to the admin row.
 *
 * @param tenant - The stored document.
 * @param subscription - The tenant's subscription facts, or `null`.
 * @returns The wire row.
 */
export function projectTenantRow(
  tenant: TenantDocument,
  subscription: TenantSubscriptionFacts | null
): TenantRow {
  const counters = (tenant.counters ?? {}) as Record<string, unknown>;
  return {
    id: String(tenant._id),
    slug: text(tenant.slug) ?? "",
    name: text(tenant.name) ?? "",
    status: text(tenant.status) ?? "active",
    activePlanKey: subscription?.activePlanKey ?? null,
    subscriptionStatus: subscription?.status ?? null,
    counters: {
      eventCount: counter(counters.eventCount),
      activeEventCount: counter(counters.activeEventCount),
      imageCount: counter(counters.imageCount),
      storageBytes: counter(counters.storageBytes),
      attendeeCount: counter(counters.attendeeCount),
    },
  };
}

/**
 * Load the subscription facts of several tenants, keyed by tenant id (hex).
 *
 * `subscriptions.tenantId` is the hex string every tenant-scoped row carries.
 *
 * @param db - The database handle.
 * @param tenantIds - The tenant ids (hex), as the page holds them.
 * @returns One entry per tenant that has a subscription.
 */
export async function subscriptionsByTenant(
  db: Db,
  tenantIds: readonly string[]
): Promise<Map<string, TenantSubscriptionFacts>> {
  const facts = new Map<string, TenantSubscriptionFacts>();
  if (tenantIds.length === 0) {
    return facts;
  }

  const rows = (await platformRepo(db)
    .collection(COLLECTIONS.subscriptions)
    .find({ tenantId: { $in: [...tenantIds] } })
    .toArray()) as readonly SubscriptionDocument[];

  for (const row of rows) {
    const tenantId = text(row.tenantId);
    const status = text(row.status);
    const activePlanKey = text(row.activePlanKey);
    if (tenantId !== null && status !== null && activePlanKey !== null) {
      facts.set(tenantId, { status, activePlanKey });
    }
  }
  return facts;
}

/**
 * Load the subscription facts of exactly one tenant.
 *
 * @param db - The database handle.
 * @param tenantId - The tenant id (hex).
 * @returns The facts, or `null` when the workspace has no subscription.
 */
export async function subscriptionOf(
  db: Db,
  tenantId: string
): Promise<TenantSubscriptionFacts | null> {
  const facts = await subscriptionsByTenant(db, [tenantId]);
  return facts.get(tenantId) ?? null;
}
