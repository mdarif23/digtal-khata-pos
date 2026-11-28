import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productDemands, productDemandSettings } from "../../db/schema/productDemands.js";
import { notifyInTx } from "../../services/notifications.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import type { DemandLevel } from "./demand.schemas.js";

/**
 * Owner signals for the Demand Tracker (Phase 2) — built entirely on the
 * existing in-app notification infrastructure (notifyInTx + SSE). No new
 * notification tables, no second system.
 *
 * Dedupe behavior: notifyInTx keys are per-business per-DAY, so a demand
 * that keeps growing re-notifies at most once per level per day — enough
 * signal without spam. Owners mute via product_demand_settings
 * (ownerNotificationsEnabled) or the per-user notification prefs.
 */

type Tx = AuditTx | typeof db;

export async function notifyDemandLevelReached(
  tx: Tx,
  input: {
    businessId: number;
    demandId: number;
    demandName: string;
    level: DemandLevel;
    requestCount: number;
    uniqueCustomers: number;
    enabled: boolean;
  },
): Promise<void> {
  if (!input.enabled) return;
  if (input.level !== "high" && input.level !== "very_high") return;

  const veryHigh = input.level === "very_high";
  await notifyInTx(tx, {
    businessId: input.businessId,
    kind: "product_demand",
    severity: veryHigh ? "critical" : "warning",
    title: veryHigh
      ? `${input.demandName} — very high demand`
      : `${input.demandName} — high demand`,
    body: `${input.requestCount} customer requests (${input.uniqueCustomers} unique customers). Consider stocking it.`,
    payload: {
      demandId: input.demandId,
      level: input.level,
      requestCount: input.requestCount,
    },
    dedupeKey: `demand.level:${input.demandId}:${input.level}`,
  });
}

/**
 * Stale-review sweep (scheduler): demands sitting in new/under_review for
 * longer than the business's staleReviewDays get one notification per day
 * until decided. Businesses without a settings row use the 7-day default;
    * staleReviewDays = 0 disables the sweep for that business.
 */
export async function runDemandStaleSweep(): Promise<{ notified: number }> {
  const candidates = await db
    .select({
      id: productDemands.id,
      businessId: productDemands.businessId,
      name: productDemands.name,
      requestCount: productDemands.requestCount,
      staleDays: sql<number>`COALESCE(${productDemandSettings.staleReviewDays}, 7)`,
      createdAt: productDemands.createdAt,
      lastRequestedAt: productDemands.lastRequestedAt,
    })
    .from(productDemands)
    .leftJoin(
      productDemandSettings,
      eq(productDemandSettings.businessId, productDemands.businessId),
    )
    .where(
      and(
        isNull(productDemands.mergedIntoId),
        sql`${productDemands.status} IN ('new', 'under_review')`,
        sql`COALESCE(${productDemandSettings.ownerNotificationsEnabled}, true) = true`,
        sql`COALESCE(${productDemandSettings.staleReviewDays}, 7) > 0`,
        sql`COALESCE(${productDemands.lastRequestedAt}, ${productDemands.createdAt}) < now() - (COALESCE(${productDemandSettings.staleReviewDays}, 7) || ' days')::interval`,
      ),
    )
    .limit(200);

  let notified = 0;
  for (const demand of candidates) {
    const created = await notifyInTx(db, {
      businessId: demand.businessId,
      kind: "product_demand",
      severity: "warning",
      title: `Demand awaiting review: ${demand.name}`,
      body: `No decision for ${Number(demand.staleDays)} days (${demand.requestCount} requests). Review, approve, or dismiss.`,
      payload: { demandId: demand.id, staleDays: Number(demand.staleDays) },
      dedupeKey: `demand.stale:${demand.id}`,
    });
    if (created) notified += 1;
  }
  return { notified };
}
