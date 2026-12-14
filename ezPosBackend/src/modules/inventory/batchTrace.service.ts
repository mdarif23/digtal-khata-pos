import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { NotFoundError } from "../../utils/handleError.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";
import { lotIsRecalled, quarantinedQuantity } from "./batchAvailability.js";
import { businessExpiryDateSql } from "./batchExpiry.js";

type EventRow = {
  id: number; source: string; kind: string; quantity: number; at: string;
  referenceId: number; referenceLabel: string | null; actorId: number | null; reason: string | null;
};

export async function readBatchTrace(
  businessId: number, batchId: number, locationScope: ReportLocationScope | undefined, viewCost: boolean, page: number,
) {
  const result = await db.execute<{ batch: Record<string, unknown>; distribution: { location: string; quantity: number }[]; history: EventRow[]; cases: { id: number; openQuantity: number }[] }>(sql`
    WITH target AS (
      SELECT b.id, b.business_id, b.location_id, b.variant_id, b.batch_number AS "batchNumber",
        b.quantity_received AS "quantityReceived", b.quantity_remaining AS "quantityRemaining",
        b.manufactured_date::text AS "manufacturedDate", b.expiry_date::text AS "expiryDate",
        b.expiry_date - ${businessExpiryDateSql(businessId)} AS "daysRemaining",
        b.manufacturer_lot_id AS "manufacturerLotId", p.name AS "productName",
        v.sku, p.tracking_type AS "trackingType", loc.name AS "locationName",
        lot.manufacturer, lot.lot_number AS "manufacturerLotNumber",
        previous.id AS "sourceBatchId", previous.batch_number AS "sourceBatchNumber",
        po.id AS "purchaseId", po.purchase_order_number AS "purchaseOrderNumber", supplier.name AS "supplierName",
        receipt.id AS "receiptId", receipt.created_at AS "receivedAt", receipt.received_by_user_id AS "receiverId",
        ${quarantinedQuantity(businessId, sql`b.id`)} AS "quarantinedQuantity",
        ${lotIsRecalled(businessId, sql`b.manufacturer_lot_id`)} AS recalled,
        CASE WHEN ${viewCost} THEN b.landed_cost_per_unit::float8 END AS "landedCost"
      FROM inventory_batches b
      JOIN product_variants v ON v.id = b.variant_id AND v.business_id = b.business_id
      JOIN products p ON p.id = v.product_id AND p.business_id = b.business_id
      LEFT JOIN locations loc ON loc.id = b.location_id AND loc.business_id = b.business_id
      LEFT JOIN inventory_manufacturer_lots lot ON lot.id = b.manufacturer_lot_id AND lot.business_id = b.business_id
      LEFT JOIN inventory_batches previous ON previous.id = b.source_batch_id AND previous.business_id = b.business_id
        ${reportLocationFilter(sql`previous.location_id`, locationScope)}
      LEFT JOIN purchase_receiving_records receipt ON receipt.id = b.receiving_record_id
        AND receipt.business_id = b.business_id AND receipt.location_id = b.location_id
      LEFT JOIN purchase_items pi ON pi.id = b.purchase_item_id AND pi.business_id = b.business_id
      LEFT JOIN purchases po ON po.id = pi.purchase_id AND po.business_id = b.business_id AND po.location_id = b.location_id
      LEFT JOIN suppliers supplier ON supplier.id = po.supplier_id AND supplier.business_id = b.business_id
      WHERE b.business_id = ${businessId} AND b.id = ${batchId}
      ${reportLocationFilter(sql`b.location_id`, locationScope)}
    ), events AS (
      SELECT t."receiptId" AS id, 'receipt' AS source, 'received' AS kind,
        t."quantityReceived" AS quantity, t."receivedAt" AS at, t."receiptId" AS "referenceId",
        t."purchaseOrderNumber"::text AS "referenceLabel", t."receiverId" AS "actorId", NULL::text AS reason
      FROM target t WHERE t."receiptId" IS NOT NULL
      UNION ALL
      SELECT s.id, 'sale', 'sold', -SUM(c.quantity)::float8, MAX(c.created_at), s.id,
        s.invoice_number, s.cashier_user_id, NULL::text
      FROM target t JOIN sale_item_batch_consumptions c ON c.business_id = t.business_id AND c.batch_id = t.id
      JOIN sales s ON s.business_id = t.business_id AND s.id = c.sale_id AND s.location_id = t.location_id
      GROUP BY s.id
      UNION ALL
      SELECT m.id, m.reference_type, m.movement_type::text, m.quantity, m.created_at AT TIME ZONE 'UTC',
        m.reference_id, NULL::text, NULL::int, NULL::text
      FROM target t JOIN inventory_movements m ON m.business_id = t.business_id AND m.batch_id = t.id
        AND m.location_id = t.location_id AND m.variant_id = t.variant_id
      WHERE m.movement_type <> 'sale' AND m.reference_type <> 'batch_disposal'
        AND (m.movement_type <> 'purchase' OR t."receiptId" IS NULL)
      UNION ALL
      SELECT a.id, 'purchase_return', 'supplier_credit', -a.quantity, a.created_at, a.return_id, NULL::text, a.actor_user_id, a.reason
      FROM target t JOIN inventory_batch_reviews a ON a.business_id=t.business_id AND a.batch_id=t.id AND a.kind='credit'
      UNION ALL
      SELECT e.id, 'quality', e.action, CASE WHEN e.action = 'dispose' THEN -e.quantity ELSE e.quantity END,
        e.created_at, e.id, e.serial_number::text, e.actor_user_id, e.reason
      FROM target t JOIN inventory_batch_quality_events e ON e.business_id = t.business_id AND e.batch_id = t.id
      UNION ALL
      SELECT r.id, 'recall', 'recall', 0::float8, r.created_at, r.id, NULL::text, r.actor_user_id, r.reason
      FROM target t JOIN inventory_lot_recalls r ON r.business_id = t.business_id AND r.lot_id = t."manufacturerLotId"
    )
    SELECT to_jsonb(t) - 'business_id' - 'variant_id' - 'location_id' - 'receiverId' AS batch,
      COALESCE((SELECT jsonb_agg(dist ORDER BY dist.location) FROM (
        SELECT loc.name AS location, SUM(peer.quantity_remaining) AS quantity
        FROM inventory_batches peer JOIN locations loc ON loc.id=peer.location_id AND loc.business_id=peer.business_id
        WHERE peer.business_id=t.business_id AND peer.variant_id=t.variant_id AND peer.quantity_remaining>0
          AND peer.manufacturer_lot_id=t."manufacturerLotId"
          ${reportLocationFilter(sql`peer.location_id`, locationScope)}
        GROUP BY loc.id,loc.name
      ) dist),'[]') AS distribution,
      coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.at DESC, h.source, h.id DESC)
        FROM (SELECT * FROM events ORDER BY at DESC, source, id DESC LIMIT 26 OFFSET ${(page - 1) * 25}) h), '[]') AS history,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', q.id, 'openQuantity', q.open_quantity, 'serialNumber', q.serial_number) ORDER BY q.id)
        FROM inventory_batch_quality_cases q WHERE q.business_id = t.business_id AND q.batch_id = t.id AND q.open_quantity > 0), '[]') AS cases
    FROM target t
  `);
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Batch not found.");
  return { ...row, history: row.history.slice(0, 25), page, hasNext: row.history.length > 25 };
}
