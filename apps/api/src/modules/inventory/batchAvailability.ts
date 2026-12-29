import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { inventoryManufacturerLots } from "../../db/schema/inventoryManufacturerLots.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import type { Tx } from "../../services/audit.js";
import { batchSaleEligible, expiryPolicyField } from "./batchExpiry.js";
import { freeStock, stockTolerance } from "./stockAvailability.js";

// An assembled item must draw from usable FIFO layers. A stock balance
// without any corresponding layers cannot satisfy a component requirement.
export function componentAvailability(physical:number, eligible:number|undefined, held:number, needed:number) {
  const usable = eligible ?? 0;
  const available = freeStock(physical, usable, held);
  return { available, short: needed > available + stockTolerance, restricted: usable + stockTolerance < physical };
}

export function quarantinedQuantity(businessId: number, batchId: number | SQL) {
  return sql<number>`COALESCE((SELECT SUM(q.open_quantity) FROM inventory_batch_quality_cases q
    WHERE q.business_id = ${businessId} AND q.batch_id = ${batchId} AND q.open_quantity > 0), 0)::float8`;
}

export function lotIsRecalled(businessId: number, lotId: number | null | SQL) {
  return sql<boolean>`EXISTS (SELECT 1 FROM inventory_lot_recalls recalled
    WHERE recalled.business_id = ${businessId} AND recalled.lot_id = ${lotId})`;
}

export function unrestrictedBatchQuantity(businessId: number, batchId: SQL, lotId: SQL, quantity: SQL) {
  return sql<number>`CASE WHEN ${lotIsRecalled(businessId, lotId)} THEN 0::float8
    ELSE GREATEST(0::float8, ${quantity} - ${quarantinedQuantity(businessId, batchId)}) END`;
}

export function layerAvailability(businessId: number) {
  return unrestrictedBatchQuantity(businessId, sql`${inventoryBatches.id}`,
    sql`${inventoryBatches.manufacturerLotId}`, sql`${inventoryBatches.quantityRemaining}`);
}

/** Checkout and dispatch hold a lock compatible with receipts and conflicting with recall activation. */
export async function lockLotsAgainstRecall(tx: Pick<Tx, "select">, businessId: number, lotIds: (number | null)[]) {
  const ids = [...new Set(lotIds.filter((id): id is number => id !== null))];
  if (ids.length === 0) return;
  await tx.select({ id: inventoryManufacturerLots.id }).from(inventoryManufacturerLots)
    .where(and(eq(inventoryManufacturerLots.businessId, businessId), inArray(inventoryManufacturerLots.id, ids)))
    .orderBy(asc(inventoryManufacturerLots.id)).for("key share");
}

/** A stock row can contain expired or restricted layers even while its physical quantity is positive. */
export async function readEligibleStock(
  tx: Pick<Tx,"execute">, businessId: number, locationId: number, variantIds: number[], allowExactSelection: boolean,
) {
  if (variantIds.length === 0) return new Map<number, number>();
  const usable = unrestrictedBatchQuantity(businessId, sql`b.id`, sql`b.manufacturer_lot_id`, sql`b.quantity_remaining`);
  const saleEligible = batchSaleEligible(businessId, sql`pv.id`, sql`b.expiry_date`);
  const exact = expiryPolicyField(businessId, sql`pv.id`, "require_exact_batch");
  const rows = await tx.execute<{ variantId: number; quantity: number }>(sql`
    SELECT pv.id AS "variantId", COALESCE(SUM(CASE WHEN b.id IS NOT NULL
      AND ${saleEligible} AND (${allowExactSelection} OR NOT COALESCE(${exact}, false))
      THEN ${usable} ELSE 0 END), 0)::float8 AS quantity
    FROM product_variants pv JOIN products p ON p.id = pv.product_id AND p.business_id = pv.business_id
    LEFT JOIN inventory_batches b ON b.business_id = pv.business_id AND b.variant_id = pv.id
      AND b.location_id = ${locationId} AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
    WHERE pv.business_id = ${businessId} AND pv.id IN (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})
    GROUP BY pv.id, p.tracking_type
    HAVING COUNT(b.id) > 0 OR p.tracking_type = 'batch'
  `);
  return new Map(rows.rows.map((row) => [row.variantId, row.quantity]));
}
