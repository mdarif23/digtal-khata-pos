import { sql, type SQL } from "drizzle-orm";
import { lotIsRecalled, unrestrictedBatchQuantity } from "./batchAvailability.js";
import { expiryPolicyField } from "./batchExpiry.js";

/** Keep physical quantities intact for reconciliation. Holds apply after restrictions. */
export function planningLotsCte(businessId: number, day: string | SQL) {
  return sql`planning_policy AS MATERIALIZED (
    SELECT keys.variant_id,
      COALESCE(${expiryPolicyField(businessId, sql`keys.variant_id`, "min_sale_days")}, 0) AS buffer_days,
      COALESCE(${expiryPolicyField(businessId, sql`keys.variant_id`, "require_expiry")}, false) AS required
    FROM (SELECT DISTINCT variant_id FROM live_lots) keys
  ), planning_lots AS (
    SELECT l.*, l.expiry_date - p.buffer_days AS sale_until,
      CASE WHEN l.expiry_date IS NULL AND (p.required OR p.buffer_days > 0)
        OR l.expiry_date < ${day}::date + p.buffer_days THEN 0::float8
        ELSE ${unrestrictedBatchQuantity(businessId, sql`l.id`, sql`l.manufacturer_lot_id`, sql`l.quantity_remaining`)}
      END AS usable
    FROM live_lots l JOIN planning_policy p ON p.variant_id = l.variant_id
  )`;
}

/** Expects scoped_locations(id). Quantities are always in base units. */
export function stockAvailabilityCtes(businessId: number, cutoff: string | SQL, day: string | SQL, variants?: SQL) {
  return sql`stock AS (
    SELECT s.id, s.variant_id, s.location_id, stock_transfer_held_quantity(s.id) AS transfer_reserved,
           CASE WHEN abs(s.quantity) < 'Infinity'::float8 THEN s.quantity END AS quantity
    FROM inventory_stock s JOIN scoped_locations l ON l.id = s.location_id
    WHERE s.business_id = ${businessId}
      ${variants ? sql`AND s.variant_id = ANY(${variants})` : sql``}
  ), online_holds AS (
    SELECT r.stock_id, SUM(r.quantity)::float8 AS quantity
    FROM inventory_reservations r
    JOIN stock st ON st.id = r.stock_id AND st.variant_id = r.variant_id AND st.location_id = r.location_id
    WHERE r.business_id = ${businessId} AND r.status = 'active' AND r.quantity > 0
      AND r.expires_at > ${cutoff}::timestamptz
    GROUP BY r.stock_id
  ), card_holds AS (
    SELECT h.stock_id, SUM(h.quantity)::float8 AS quantity
    FROM pos_card_stock_holds h JOIN stock st ON st.id = h.stock_id
    WHERE h.business_id = ${businessId} AND h.quantity > 0 AND h.quantity < 'Infinity'::float8
      AND h.expires_at > ${cutoff}::timestamptz
    GROUP BY h.stock_id
  ), live_lots AS (
    SELECT b.id, b.variant_id, b.location_id, b.quantity_remaining, b.expiry_date, b.landed_cost_per_unit, b.manufacturer_lot_id,
           b.expiry_date IS NULL OR b.expiry_date >= ${day}::date AS sellable
    FROM inventory_batches b JOIN scoped_locations l ON l.id = b.location_id
    WHERE b.business_id = ${businessId} AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
      ${variants ? sql`AND b.variant_id = ANY(${variants})` : sql``}
  )`;
}

/** Expects scoped_locations(id). Open quantities are branch-scoped and floored per line. */
export function inboundStockCte(businessId: number, variants?: SQL, planningDay?: SQL) {
  // Non-serial receipts consume shipment lots in order. Serial receipts can resolve out of order.
  const blocked = (lots: SQL, resolved: SQL, serials: SQL, arrival: SQL) => !planningDay ? sql`0::float8` : sql`(
    SELECT COALESCE(SUM(CASE WHEN jsonb_array_length(${serials}) > 0 THEN
      (SELECT count(*) FROM jsonb_array_elements_text(part.lot->'serials') sn(value)
       WHERE NOT (${serials} ? sn.value))
      ELSE LEAST(part.units, GREATEST(0, part.running - ${resolved})) END), 0)::float8
    FROM (
      SELECT lot, (lot->>'quantity')::float8 AS units,
        SUM((lot->>'quantity')::float8) OVER (ORDER BY ord) AS running
      FROM jsonb_array_elements(${lots}) WITH ORDINALITY AS shipped(lot, ord)
    ) part
    LEFT JOIN inventory_batches src ON src.business_id = i.business_id AND src.variant_id = i.variant_id
      AND src.id = (part.lot->>'sourceBatchId')::int
    WHERE ${lotIsRecalled(businessId, sql`src.manufacturer_lot_id`)}
      OR CASE WHEN part.lot->>'expiresOn' IS NULL THEN
        COALESCE(${expiryPolicyField(businessId, sql`i.variant_id`, "require_expiry")}, false)
        OR COALESCE(${expiryPolicyField(businessId, sql`i.variant_id`, "min_sale_days")}, 0) > 0
      ELSE (part.lot->>'expiresOn')::date < GREATEST(${planningDay}::date, ${arrival})
        + COALESCE(${expiryPolicyField(businessId, sql`i.variant_id`, "min_sale_days")}, 0) END
  )`;
  return sql`inbound AS (
    SELECT pi.id AS line_id, p.id AS source_id, pi.variant_id, p.location_id,
           'purchase' AS kind, GREATEST(0, pi.quantity - pi.received_quantity - pi.cancelled_quantity)::float8 AS quantity,
           p.expected_delivery_date AS expected_date, p.supplier_response_status,
           (p.supplier_response_status = 'accepted' OR
             (p.supplier_response_status = 'awaiting_response' AND pi.received_quantity > 0)) AS confirmed,
           0::float8 AS restricted
    FROM purchase_items pi
    JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
    JOIN scoped_locations l ON l.id = p.location_id
    WHERE pi.business_id = ${businessId} AND p.status IN ('ordered', 'partially_received')
      AND pi.quantity - pi.received_quantity - pi.cancelled_quantity > 0
      AND pi.quantity - pi.received_quantity - pi.cancelled_quantity < 'Infinity'::numeric
      ${variants ? sql`AND pi.variant_id = ANY(${variants})` : sql``}
    UNION ALL
    SELECT i.id, t.id, i.variant_id, t.to_location_id, 'transfer',
           (i.quantity_shipped - i.quantity_received)::float8, NULL::date, NULL::varchar, true,
           ${blocked(sql`i.shipped_lots`, sql`i.quantity_received`, sql`'[]'::jsonb`, sql`NULL::date`)}
    FROM stock_transfer_items i
    JOIN stock_transfers t ON t.id = i.transfer_id AND t.business_id = i.business_id
    JOIN scoped_locations l ON l.id = t.to_location_id
    WHERE i.business_id = ${businessId} AND t.status IN ('shipped', 'partially_received')
      AND i.quantity_shipped > i.quantity_received
      AND NOT EXISTS (SELECT 1 FROM stock_transfer_shipments sh
        WHERE sh.business_id = t.business_id AND sh.transfer_id = t.id)
      ${variants ? sql`AND i.variant_id = ANY(${variants})` : sql``}
    UNION ALL
    SELECT si.id, sh.id, i.variant_id, t.to_location_id, 'transfer',
           (si.quantity - si.quantity_resolved)::float8, sh.expected_date, NULL::varchar, true,
           ${blocked(sql`si.lots`, sql`si.quantity_resolved`, sql`si.resolved_serials`, sql`sh.expected_date`)}
    FROM stock_transfer_shipment_items si
    JOIN stock_transfer_shipments sh ON sh.business_id = si.business_id AND sh.transfer_id = si.transfer_id AND sh.id = si.shipment_id
    JOIN stock_transfer_items i ON i.business_id = si.business_id AND i.transfer_id = si.transfer_id AND i.id = si.item_id
    JOIN stock_transfers t ON t.business_id = si.business_id AND t.id = si.transfer_id
    JOIN scoped_locations l ON l.id = t.to_location_id
    WHERE si.business_id = ${businessId} AND si.quantity > si.quantity_resolved
      ${variants ? sql`AND i.variant_id = ANY(${variants})` : sql``}
  )`;
}
