import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businessLocalDate } from "../../utils/money.js";
import { readIncomingStock, stockKey } from "./inventoryHealth.insightQueries.js";
import { overstock } from "./inventoryHealth.insightCalculations.js";
import { formatCost } from "./inventoryHealth.calculations.js";
import { loadInventoryHealth } from "./inventoryHealth.service.js";
import type { ActionIdentity, RecommendationEvidence } from "./inventoryHealth.actionRules.js";

const tolerance = 1e-8;
const targetDays = 30;

export interface ActionCandidate extends ActionIdentity {
  evidence: RecommendationEvidence;
  purchaseId: number | null;
  knownExposure: string | null;
}

/** Remaining purchased stock with intact purchase provenance at the receiving location. */
async function supplierStock(businessId: number, ids: number[], today: string, identity?: ActionIdentity) {
  if (!ids.length) return [];
  const locations = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute<{
    variantId: number; locationId: number; sourceId: number; purchaseId: number;
    supplierName: string; purchaseNumber: string; returnable: number;
  }>(sql`
    WITH received_stock AS (
      SELECT pi.id AS item_id, p.id AS purchase_id, p.location_id, pi.variant_id, pi.received_quantity,
             p.purchase_order_number, s.name AS supplier_name,
             SUM(CASE WHEN product.tracking_type = 'serial' THEN LEAST(b.quantity_remaining, serials.in_stock)
               ELSE b.quantity_remaining END) AS remaining_stock
      FROM purchases p
      JOIN purchase_items pi ON pi.purchase_id = p.id AND pi.business_id = p.business_id
      JOIN inventory_batches b ON b.purchase_item_id = pi.id AND b.business_id = pi.business_id
        AND b.location_id = p.location_id AND b.variant_id = pi.variant_id
      JOIN product_variants v ON v.id = pi.variant_id AND v.business_id = p.business_id
      JOIN products product ON product.id = v.product_id AND product.business_id = v.business_id
      JOIN suppliers s ON s.id = p.supplier_id AND s.business_id = p.business_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::float8 AS in_stock FROM serial_numbers n
        WHERE product.tracking_type = 'serial' AND n.business_id = b.business_id AND n.batch_id = b.id
          AND n.purchase_item_id = pi.id AND n.variant_id = pi.variant_id
          AND n.location_id = b.location_id AND n.status = 'in_stock'
      ) serials ON TRUE
      WHERE p.business_id = ${businessId} AND p.location_id = ANY(ARRAY[${locations}]::int[])
        ${identity ? sql`AND pi.variant_id = ${identity.variantId} AND pi.id = ${identity.sourceId}` : sql``}
        AND pi.received_quantity > 0 AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
        AND (b.expiry_date IS NULL OR b.expiry_date >= GREATEST(CURRENT_DATE, ${today}::date))
      GROUP BY pi.id, p.id, p.location_id, pi.variant_id, pi.received_quantity, p.purchase_order_number, s.name
    ), returned AS (
      SELECT i.purchase_item_id, SUM(i.quantity) AS returned
      FROM purchase_return_items i JOIN received_stock stock ON stock.item_id = i.purchase_item_id
      WHERE i.business_id = ${businessId}
      GROUP BY i.purchase_item_id
    )
    SELECT variant_id AS "variantId", location_id AS "locationId", item_id AS "sourceId", purchase_id AS "purchaseId",
           supplier_name AS "supplierName", purchase_order_number AS "purchaseNumber",
           GREATEST(0, LEAST(remaining_stock, received_quantity - COALESCE(r.returned, 0)))::float8 AS returnable
    FROM received_stock LEFT JOIN returned r ON r.purchase_item_id = received_stock.item_id
  `);
  return result.rows;
}

export async function currentActionCandidates(businessId: number, locations: number[], now: Date,
  options: { cost: boolean; purchase: boolean }, identity?: ActionIdentity) {
  const health = await loadInventoryHealth(businessId, locations, now, undefined, identity ? [identity.variantId] : undefined);
  const today = businessLocalDate(now, health.scope.timezone);
  const [supply, purchases] = await Promise.all([
    !identity || identity.type !== "clearance" ? readIncomingStock(businessId, locations, db, identity ? [identity.variantId] : undefined) : new Map(),
    options.purchase && (!identity || identity.type === "supplier_return") ? supplierStock(businessId, locations, today, identity) : [],
  ]);
  const byStock = new Map<string, typeof purchases>();
  for (const purchase of purchases) {
    const key = stockKey(purchase.locationId, purchase.variantId);
    const group = byStock.get(key) ?? [];
    group.push(purchase);
    byStock.set(key, group);
  }

  const candidates: ActionCandidate[] = [];
  for (const { fact, metrics, classification, reason } of health.rows) {
    if (metrics.available <= tolerance || metrics.mismatched || fact.uncertainSales ||
        fact.productStatus === "inactive" || fact.variantStatus === "inactive" ||
        fact.assembledOnSale || (fact.productType !== null && fact.productType !== "physical")) continue;
    const stale = ["slow_moving", "at_risk", "dead_stock", "never_sold"].includes(classification);
    const priority = classification === "dead_stock" || classification === "never_sold" ? "high" : "medium";
    const key = stockKey(fact.locationId, fact.variantId);
    const incoming = supply.get(key);
    const onOrder = incoming?.onOrder ?? 0;
    const inTransit = incoming?.inTransit ?? 0;
    const measured = metrics.observationDays === fact.lookbackDays ? metrics.velocity : null;
    const excess = overstock(metrics.available, onOrder + inTransit, measured, targetDays);
    const evidence = {
      variantName: fact.variantName, locationName: fact.locationName, sku: fact.sku, unitLabel: fact.unitLabel,
      priority, available: metrics.available, daysSinceLastSale: metrics.daysSinceLastSale,
    } satisfies Omit<RecommendationEvidence, "reason" | "suggestedQuantity">;
    const identity = { locationId: fact.locationId, variantId: fact.variantId, sourceId: 0, purchaseId: null };
    const knownExposure = options.cost && metrics.unpricedQuantity <= tolerance ? formatCost(metrics.availableCost) : null;
    if (stale) candidates.push({ ...identity, type: "clearance", knownExposure,
      evidence: { ...evidence, reason, suggestedQuantity: metrics.available } });

    if (stale || (excess?.projectedExcess ?? 0) > tolerance) {
      const suggested = excess && excess.projectedExcess > tolerance
        ? (onOrder > 0 ? Math.min(onOrder, excess.projectedExcess) : excess.projectedExcess)
        : metrics.available;
      candidates.push({ ...identity, type: "reduce_purchasing", knownExposure,
        evidence: { ...evidence, onOrder, inTransit, targetQuantity: excess?.target ?? null,
          reason: excess && excess.projectedExcess > tolerance
            ? `Projected stock exceeds the ${targetDays}-day demand target. Review replenishment before ordering more.`
            : `${reason} Review whether to pause or reduce future purchases.`,
          suggestedQuantity: suggested } });
    }

    const returnCap = stale ? metrics.available : excess?.excess ?? 0;
    if (returnCap >= 1) {
      for (const purchase of byStock.get(key) ?? []) {
        // The existing supplier-return endpoint accepts whole base units.
        const suggestedQuantity = Math.floor(Math.min(purchase.returnable, returnCap));
        if (suggestedQuantity < 1) continue;
        candidates.push({
          ...identity, type: "supplier_return", sourceId: purchase.sourceId, purchaseId: purchase.purchaseId, knownExposure: null,
          evidence: { ...evidence, suggestedQuantity, supplierName: purchase.supplierName, purchaseNumber: purchase.purchaseNumber,
            reason: `Stock can be traced to purchase ${purchase.purchaseNumber}. Review the supplier's return terms and confirm acceptance.` },
        });
      }
    }
  }
  return { scope: health.scope, candidates };
}
