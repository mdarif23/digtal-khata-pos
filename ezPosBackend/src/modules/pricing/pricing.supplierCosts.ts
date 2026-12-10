import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";

export interface SupplierCostChange extends Record<string, unknown> {
  variantId: number;
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  previousPurchaseId: number | null;
  purchaseCost: number;
  previousPurchaseCost: number | null;
  landedCost: number;
  previousLandedCost: number | null;
}

/**
 * Replacement cost is based on accepted inventory batches, on
 * the same base-unit basis as stock. Exclude PO quotes and rejected units.
 * Batch IDs order receipt activity, even for backdated purchase orders.
 */
export async function readSupplierCostChanges(
  db: DbLike,
  scope: { businessId: number; locationId: number; supplierId?: number; variantIds?: number[]; purchaseId?: number; batchIds?: number[]; includeFirstReceipt?: boolean },
) {
  if (scope.batchIds?.length === 0 || scope.variantIds?.length === 0) return [];
  const asList = (ids: number[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute<SupplierCostChange>(sql`
    WITH batches AS (
      SELECT b.id, b.variant_id, p.id AS purchase_id, p.supplier_id,
        b.quantity_received::numeric AS qty, b.purchase_price, b.landed_cost_per_unit
      FROM inventory_batches b
      JOIN purchase_items pi ON pi.id = b.purchase_item_id AND pi.business_id = b.business_id
      JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = b.business_id
      WHERE b.business_id = ${scope.businessId} AND b.location_id = ${scope.locationId}
        AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
        AND p.supplier_id IS NOT NULL AND p.status IN ('received', 'partially_received')
        ${scope.supplierId === undefined ? sql`` : sql`AND p.supplier_id = ${scope.supplierId}`}
        ${scope.variantIds === undefined ? sql`` : sql`AND b.variant_id IN (${asList(scope.variantIds)})`}
        ${scope.batchIds === undefined ? sql`` : sql`AND (p.id <> ${scope.purchaseId} OR b.id IN (${asList(scope.batchIds)}))`}
    ), receipts AS (
      SELECT variant_id, supplier_id, purchase_id, max(id) AS latest_batch,
        round(sum(qty * purchase_price) / sum(qty), 6)::float8 AS purchase_cost,
        round(sum(qty * landed_cost_per_unit) / sum(qty), 6)::float8 AS landed_cost
      FROM batches GROUP BY variant_id, supplier_id, purchase_id
    ), ranked AS (
      SELECT *, row_number() OVER history AS position,
        lead(purchase_id) OVER history AS previous_purchase_id,
        lead(purchase_cost) OVER history AS previous_purchase_cost,
        lead(landed_cost) OVER history AS previous_landed_cost
      FROM receipts WINDOW history AS (PARTITION BY variant_id, supplier_id ORDER BY latest_batch DESC)
    )
    SELECT variant_id AS "variantId", supplier_id AS "supplierId", s.name AS "supplierName", purchase_id AS "purchaseId",
      previous_purchase_id AS "previousPurchaseId",
      purchase_cost AS "purchaseCost", previous_purchase_cost AS "previousPurchaseCost",
      landed_cost AS "landedCost", previous_landed_cost AS "previousLandedCost"
    FROM ranked JOIN suppliers s ON s.id = ranked.supplier_id AND s.business_id = ${scope.businessId}
    WHERE position = 1
      ${scope.includeFirstReceipt ? sql`` : sql`AND previous_purchase_id IS NOT NULL`}
      ${scope.purchaseId == null ? sql`` : sql`AND purchase_id = ${scope.purchaseId}`}
    ORDER BY latest_batch DESC, variant_id
  `);
  return result.rows;
}

export function costChange(previous: number, latest: number) {
  const amount = Math.round((latest - previous) * 1_000_000) / 1_000_000;
  return { amount, percent: previous > 0 ? amount / previous * 100 : null };
}
