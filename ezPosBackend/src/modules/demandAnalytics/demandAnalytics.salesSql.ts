import { sql, type SQL } from "drizzle-orm";

/** Sale eligibility, timing and refund attribution shared by inventory analytics. */
export function saleDemandCtes(businessId: number, cutoff: string | SQL, variants?: SQL, earliestSale?: SQL) {
  // Keep parent sale lines when a requested component was consumed by a bundle.
  // Their original fulfillment and refund facts drive component demand.
  const targetLines = variants ? sql`
    target_lines AS MATERIALIZED (
      SELECT si.id, si.sale_id FROM sale_items si
      WHERE si.business_id = ${businessId} AND si.variant_id = ANY(${variants})
      UNION
      SELECT bc.sale_item_id, bc.sale_id FROM sale_item_batch_consumptions bc
      WHERE bc.business_id = ${businessId} AND bc.variant_id = ANY(${variants})
        AND bc.quantity > 0 AND bc.quantity < 'Infinity'::float8
    ),` : sql``;
  return sql`${targetLines} scoped_sales AS (
      SELECT s.id, s.location_id, s.channel, s.created_at
      FROM sales s
      JOIN scoped_locations l ON l.id = s.location_id
      WHERE s.business_id = ${businessId} AND s.status IN ('completed', 'refunded')
        ${variants ? sql`AND EXISTS (SELECT 1 FROM target_lines t WHERE t.sale_id = s.id)` : sql``}
        ${earliestSale ? sql`AND (s.channel IS DISTINCT FROM 'pos' OR s.created_at IS NULL OR s.created_at >= ${earliestSale})` : sql``}
    ), online_confirmation AS (
      SELECT e.sale_id, MIN(e.created_at) AS confirmed_at
      FROM sale_order_events e
      JOIN scoped_sales s ON s.id = e.sale_id AND s.channel <> 'pos'
      WHERE e.business_id = ${businessId}
        AND e.created_at IS NOT NULL
        AND e.event_type IN ('confirmed', 'picked_up')
      GROUP BY e.sale_id
    ), online_consumption AS (
      SELECT s.id AS sale_id, MIN(im.created_at AT TIME ZONE 'UTC') AS consumed_at
      FROM inventory_movements im
      JOIN scoped_sales s ON s.id = im.reference_id AND s.location_id = im.location_id AND s.channel <> 'pos'
      LEFT JOIN online_confirmation c ON c.sale_id = s.id
      WHERE im.business_id = ${businessId} AND im.movement_type = 'sale' AND c.sale_id IS NULL
        AND im.reference_type IN ('sale', 'bom_sale')
      GROUP BY s.id
    ), eligible_sales AS (
      SELECT s.id, s.location_id,
             CASE WHEN s.channel = 'pos' THEN s.created_at
               ELSE COALESCE(c.confirmed_at, m.consumed_at)
             END AS sold_at
      FROM scoped_sales s
      LEFT JOIN online_confirmation c ON c.sale_id = s.id
      LEFT JOIN online_consumption m ON m.sale_id = s.id
    ), candidate_lines AS (
      SELECT si.id, si.sale_id, si.variant_id, si.quantity, si.line_total, si.cost_at_sale, s.location_id, s.sold_at
      FROM sale_items si
      JOIN eligible_sales s ON s.id = si.sale_id
      ${variants ? sql`JOIN target_lines t ON t.id = si.id AND t.sale_id = si.sale_id` : sql``}
      WHERE si.business_id = ${businessId} AND si.quantity > 0 AND si.quantity < 'Infinity'::float8
        AND (s.sold_at IS NULL OR s.sold_at < ${cutoff}::timestamptz)
        ${earliestSale ? sql`AND (s.sold_at IS NULL OR s.sold_at >= ${earliestSale})` : sql``}
    ), line_refunds AS (
      SELECT si.id,
             SUM(ri.quantity) FILTER (WHERE r.created_at < ${cutoff}::timestamptz
               AND ri.quantity > 0 AND ri.quantity < 'Infinity'::float8) AS quantity,
             SUM(ri.quantity) FILTER (WHERE r.status = 'restock' AND r.created_at < ${cutoff}::timestamptz
               AND ri.quantity > 0 AND ri.quantity < 'Infinity'::float8) AS restocked,
             SUM(ri.refund_total) FILTER (WHERE r.created_at < ${cutoff}::timestamptz) AS refund_total,
             BOOL_OR(r.created_at IS NULL OR ri.refund_total IS NULL OR ri.refund_total < 0
               OR ri.refund_total >= 'Infinity'::numeric) AS uncertain_refund_value,
             BOOL_OR(r.created_at IS NULL OR ri.quantity IS NULL OR ri.quantity < 0
               OR ri.quantity >= 'Infinity'::float8) AS uncertain
      FROM candidate_lines si
      JOIN sale_refund_items ri ON ri.sale_item_id = si.id AND ri.business_id = ${businessId}
      JOIN sale_refunds r ON r.id = ri.refund_id AND r.business_id = ri.business_id AND r.sale_id = si.sale_id
      WHERE r.created_at IS NULL OR r.created_at < ${cutoff}::timestamptz
      GROUP BY si.id
    ), net_lines AS (
      SELECT si.*, GREATEST(0, si.quantity - COALESCE(r.quantity, 0)) AS retained,
             COALESCE(r.restocked, 0) AS restocked, COALESCE(r.refund_total, 0) AS refund_total,
             COALESCE(r.uncertain_refund_value, false) AS uncertain_refund_value,
             COALESCE(r.uncertain, false) OR COALESCE(r.quantity, 0) > si.quantity + 1e-8 AS uncertain
      FROM candidate_lines si
      LEFT JOIN line_refunds r ON r.id = si.id
    ), demand_events AS (
      SELECT si.variant_id, si.location_id, si.sold_at, si.quantity AS gross, si.retained, si.uncertain,
             si.id AS sale_item_id, false AS is_component
      FROM net_lines si
      UNION ALL
      SELECT bc.variant_id, si.location_id, si.sold_at, bc.quantity, bc.quantity * (si.retained / si.quantity), si.uncertain,
             si.id AS sale_item_id, true AS is_component
      FROM net_lines si
      JOIN sale_item_batch_consumptions bc ON bc.business_id = ${businessId}
        AND bc.sale_item_id = si.id AND bc.sale_id = si.sale_id AND bc.variant_id <> si.variant_id
        AND bc.quantity > 0 AND bc.quantity < 'Infinity'::float8
    )`;
}
