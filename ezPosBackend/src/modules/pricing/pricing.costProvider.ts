import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { MICROS, parseNumericToMicros } from "./pricing.money.js";

/**
 * PricingCostProvider (report §3): the ONE place the pricing system reads
 * cost from. It wraps the authoritative inventory costing — the generated
 * `inventory_batches.landed_cost_per_unit` column — with the same
 * weighted-average-of-on-hand-batches definition the products API exposes as
 * variant `purchaseCost` (barcodes.service loadVariantPurchaseCost /
 * products.service subquery). The engine NEVER re-derives cost from purchase
 * rows and NEVER substitutes zero: no priced batches → explicit
 * `unavailable` result (master prompt Part 8).
 */

type CostExecutor = Pick<typeof db, "select">;

export type CostResolution =
  | {
      status: "available";
      /** Exact weighted-average landed cost in micros (6-dp grid preserved). */
      costMicros: bigint;
      /** Display convenience: the same cost as a JS number (≤ 6 dp). */
      cost: number;
      batchCount: number;
      onHandQuantity: number;
    }
  | { status: "unavailable"; reason: string };

/**
 * Weighted-average landed cost of the variant's on-hand batches, optionally
 * narrowed to one location (cost is per-location; the products-list variant
 * of this query is business-global).
 */
export async function resolveVariantCost(
  dbe: CostExecutor,
  businessId: number,
  variantId: number,
  locationId?: number | null,
): Promise<CostResolution> {
  const costs = await resolveVariantCosts(dbe, businessId, [variantId], locationId);
  return costs.get(variantId) ?? { status: "unavailable", reason: "No priced inventory batches are on hand for this variant." };
}

export async function resolveVariantCosts(
  dbe: CostExecutor, businessId: number, variantIds: number[], locationId?: number | null,
) {
  const costs = new Map<number, Extract<CostResolution, { status: "available" }>>();
  if (!variantIds.length) return costs;
  const filters = [
    eq(inventoryBatches.businessId, businessId),
    inArray(inventoryBatches.variantId, variantIds),
    sql`${inventoryBatches.quantityRemaining} > 0`,
    sql`${inventoryBatches.quantityRemaining} < 'Infinity'::float8`,
  ];
  if (locationId != null) {
    filters.push(eq(inventoryBatches.locationId, locationId));
  }
  const rows = await dbe
    .select({
      variantId: inventoryBatches.variantId,
      // Keep fractional quantities in decimal arithmetic until the average
      // is calculated. Round the unit cost once, after the division.
      averageCost: sql<string | null>`CASE WHEN bool_and(${inventoryBatches.landedCostPerUnit} IS NOT NULL
        AND ${inventoryBatches.landedCostPerUnit} >= 0 AND ${inventoryBatches.landedCostPerUnit} < 'Infinity'::numeric) THEN ROUND(
        SUM(${inventoryBatches.landedCostPerUnit} * ${inventoryBatches.quantityRemaining}::numeric)
        / NULLIF(SUM(${inventoryBatches.quantityRemaining}::numeric), 0), 6
      )::text END`,
      totalQuantity: sql<string | null>`SUM(${inventoryBatches.quantityRemaining}::numeric)::text`,
      batchCount: sql<number>`COUNT(*)::int`,
    })
    .from(inventoryBatches)
    .where(and(...filters)).groupBy(inventoryBatches.variantId);

  for (const row of rows) {
    if (row.variantId == null || row.averageCost == null) continue;
    const costMicros = parseNumericToMicros(row.averageCost);
    costs.set(row.variantId, {
      status: "available", costMicros, cost: Number(costMicros) / Number(MICROS),
      batchCount: row.batchCount, onHandQuantity: Number(row.totalQuantity),
    });
  }
  return costs;
}
