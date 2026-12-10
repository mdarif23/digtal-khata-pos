import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";

export interface ReceiptPriceChange extends Record<string, unknown> {
  variantId: number;
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  previousPurchaseId: number | null;
  receiptId: number;
  previousReceiptId: number | null;
  currency: string | null;
  purchaseCost: number;
  previousPurchaseCost: number | null;
  landedCost: number | null;
  previousLandedCost: number | null;
}

export async function readReceiptPriceChanges(tx: DbLike, scope: {
  businessId: number; locationId: number; supplierId: number; purchaseId: number; batchIds: number[];
}) {
  const { businessId, locationId, supplierId, purchaseId, batchIds } = scope;
  const { rows } = await tx.execute<ReceiptPriceChange>(sql`
    WITH current_ids AS (
      SELECT DISTINCT b.receiving_record_id
      FROM inventory_batches b
      WHERE b.business_id = ${businessId} AND b.location_id = ${locationId}
        AND b.id = ANY(${sql.param(batchIds)}::int[]) AND b.receiving_record_id IS NOT NULL
    )
    SELECT r.variant_id AS "variantId", p.supplier_id AS "supplierId", s.name AS "supplierName",
      p.id AS "purchaseId", preceding.purchase_id AS "previousPurchaseId",
      r.id AS "receiptId", preceding.id AS "previousReceiptId", r.currency,
      r.unit_cost::float8 AS "purchaseCost", preceding.unit_cost::float8 AS "previousPurchaseCost",
      actual.cost AS "landedCost", earlier.cost AS "previousLandedCost"
    FROM current_ids c
    JOIN purchase_receiving_records r ON r.id = c.receiving_record_id AND r.business_id = ${businessId} AND r.location_id = ${locationId}
    JOIN purchases p ON p.id = r.purchase_id AND p.business_id = r.business_id AND p.supplier_id = ${supplierId}
    JOIN suppliers s ON s.id = p.supplier_id AND s.business_id = p.business_id
    LEFT JOIN LATERAL (
      SELECT prior.id, prior.purchase_id, prior.purchase_item_id, prior.created_at, prior.unit_cost
      FROM purchase_receiving_records prior
      JOIN purchases source ON source.id = prior.purchase_id AND source.business_id = prior.business_id
      WHERE prior.business_id = r.business_id AND prior.location_id = r.location_id AND prior.variant_id = r.variant_id
        AND source.supplier_id = p.supplier_id AND prior.accepted_quantity > 0
        AND prior.unit_cost >= 0 AND prior.unit_cost < 'Infinity'::numeric
        AND prior.currency IS NOT DISTINCT FROM r.currency
        AND (prior.created_at, prior.id) < (r.created_at, r.id)
        AND NOT EXISTS (SELECT 1 FROM current_ids same_delivery WHERE same_delivery.receiving_record_id = prior.id)
      ORDER BY prior.created_at DESC, prior.id DESC LIMIT 1
    ) preceding ON true
    LEFT JOIN LATERAL (
      SELECT (SUM(b.quantity_received::numeric * b.landed_cost_per_unit) / NULLIF(SUM(b.quantity_received::numeric), 0))::float8 AS cost
      FROM inventory_batches b
      WHERE b.business_id = r.business_id AND b.location_id = r.location_id AND b.receiving_record_id = r.id
        AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
    ) actual ON true
    LEFT JOIN LATERAL (
      SELECT (SUM(b.quantity_received::numeric * b.landed_cost_per_unit) / NULLIF(SUM(b.quantity_received::numeric), 0))::float8 AS cost
      FROM inventory_batches b
      WHERE b.business_id = r.business_id AND b.location_id = r.location_id
        AND b.purchase_item_id = preceding.purchase_item_id
        AND (b.receiving_record_id = preceding.id OR (b.receiving_record_id IS NULL AND b.created_at = preceding.created_at))
        AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
    ) earlier ON true
    WHERE p.id = ${purchaseId} AND r.accepted_quantity > 0 AND r.unit_cost >= 0 AND r.unit_cost < 'Infinity'::numeric
    ORDER BY r.id
  `);
  return rows;
}
