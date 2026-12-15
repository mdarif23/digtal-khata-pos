import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";

export const reconciliationViews = ["balances", "physical_counts", "write_offs", "cycle_counts"] as const;
type View = (typeof reconciliationViews)[number];

export async function listInventoryReconciliation(
  businessId: number, locationIds: number[], canViewCost: boolean, input: { view: View; page: number; days: number },
) {
  const { view, page, days } = input;
  const from = new Date(Date.now() - days * 86_400_000).toISOString();
  const limit = 25;
  const offset = (page - 1) * limit;
  if (!locationIds.length) return { rows: [], hasNext: false };
  const locations = sql.join(locationIds.map((id) => sql`${id}`), sql`, `);

  const result = view === "balances" ? await db.execute(sql`
    WITH scoped_stock AS (
      SELECT location_id, variant_id, quantity, coalesce(reserved_quantity, 0) AS reserved
      FROM inventory_stock WHERE business_id = ${businessId} AND location_id IN (${locations})
    ), scoped_batches AS (
      SELECT location_id, variant_id, sum(quantity_remaining)::float8 AS quantity
      FROM inventory_batches WHERE business_id = ${businessId} AND location_id IN (${locations})
      GROUP BY location_id, variant_id
    ), scoped_serials AS (
      SELECT location_id, variant_id, count(*)::integer AS quantity
      FROM serial_numbers WHERE business_id = ${businessId} AND location_id IN (${locations}) AND status IN ('in_stock', 'reserved')
      GROUP BY location_id, variant_id
    ), movement_totals AS (
      SELECT location_id, variant_id, min(id) AS first_id,
        sum(CASE WHEN movement_type IN ('sale', 'transfer_out') THEN -abs(quantity) ELSE quantity END) AS quantity
      FROM inventory_movements
      WHERE business_id = ${businessId} AND location_id IN (${locations}) AND quantity <> 0
      GROUP BY location_id, variant_id
      HAVING bool_and(abs(quantity) < 'Infinity'::float8)
    ), scoped_movements AS (
      SELECT total.location_id, total.variant_id, total.quantity
      FROM movement_totals total JOIN inventory_movements opening ON opening.id = total.first_id
      WHERE opening.business_id = ${businessId} AND opening.quantity > 0
        AND (opening.reference_type = 'product_opening' OR opening.movement_type IN ('purchase', 'transfer_in'))
    ), variants AS (
      SELECT location_id, variant_id FROM scoped_stock
      UNION SELECT location_id, variant_id FROM scoped_batches
      UNION SELECT location_id, variant_id FROM scoped_serials
      UNION SELECT location_id, variant_id FROM scoped_movements
    )
    SELECT variants.variant_id AS "variantId", p.name AS "productName", pv.sku, c.name AS category,
           variants.location_id AS "locationId", l.name AS "locationName",
           s.quantity AS "systemQuantity", coalesce(b.quantity,0) AS "batchQuantity", coalesce(s.reserved,0) AS reserved,
           m.quantity AS "ledgerQuantity",
           CASE WHEN p.tracking_type = 'serial' THEN coalesce(sn.quantity,0) END AS "serialQuantity"
    FROM variants
    JOIN product_variants pv ON pv.id = variants.variant_id AND pv.business_id = ${businessId}
    JOIN products p ON p.id = pv.product_id AND p.business_id = ${businessId}
    JOIN locations l ON l.id = variants.location_id AND l.business_id = ${businessId}
    LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = ${businessId}
    LEFT JOIN scoped_stock s ON s.variant_id = variants.variant_id AND s.location_id = variants.location_id
    LEFT JOIN scoped_batches b ON b.variant_id = variants.variant_id AND b.location_id = variants.location_id
    LEFT JOIN scoped_serials sn ON sn.variant_id = variants.variant_id AND sn.location_id = variants.location_id
    LEFT JOIN scoped_movements m ON m.variant_id = variants.variant_id AND m.location_id = variants.location_id
    WHERE s.quantity IS NULL OR s.quantity < 0 OR s.reserved > s.quantity + 0.00000001
      OR abs(s.quantity - coalesce(b.quantity,0)) > 0.00000001
      OR abs(s.quantity - m.quantity) > 0.00000001
      OR (p.tracking_type = 'serial' AND s.quantity <> coalesce(sn.quantity,0))
    ORDER BY p.name, variants.variant_id, variants.location_id LIMIT ${limit + 1} OFFSET ${offset}
  `) : view === "physical_counts" ? await db.execute(sql`
    SELECT a.id AS "eventId", a.entity_id AS "sessionId", a.created_at AS "recordedAt",
      p.name AS "productName", pv.sku, c.name AS category, pv.id AS "variantId", l.name AS "locationName",
      (v->>'expected')::numeric::float8 AS expected, (v->>'counted')::numeric::float8 AS counted,
      (v->>'variance')::numeric::float8 AS variance,
      ${canViewCost ? sql`(v->>'shortageCost')::numeric::float8` : sql`NULL`} AS "cost"
    FROM audit_log a
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(a.metadata->'variances') = 'array' THEN a.metadata->'variances' ELSE '[]'::jsonb END
    ) AS v
    JOIN product_variants pv ON pv.id = (v->>'variantId')::integer AND pv.business_id = a.business_id
    JOIN products p ON p.id = pv.product_id AND p.business_id = a.business_id
    JOIN locations l ON l.id = a.location_id AND l.business_id = a.business_id
    LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = a.business_id
    WHERE a.business_id = ${businessId} AND a.location_id IN (${locations})
      AND a.action = 'stock_count.approved' AND a.created_at >= ${from}::timestamptz
    ORDER BY a.id DESC, pv.id LIMIT ${limit + 1} OFFSET ${offset}
  `) : view === "cycle_counts" ? await db.execute(sql`
    SELECT pv.id AS "variantId", p.name AS "productName", pv.sku, c.name AS category,
      l.name AS "locationName", s.location_id AS "locationId", cadence.days AS "intervalDays",
      previous.counted_at AS "lastCountedAt",
      to_char((previous.counted_at AT TIME ZONE org.timezone)::date + cadence.days, 'YYYY-MM-DD') AS "dueDate"
    FROM inventory_stock s
    JOIN businesses org ON org.id = s.business_id
    JOIN pos_settings settings ON settings.business_id = s.business_id
    JOIN product_variants pv ON pv.id = s.variant_id AND pv.business_id = s.business_id
    JOIN products p ON p.id = pv.product_id AND p.business_id = s.business_id
    JOIN locations l ON l.id = s.location_id AND l.business_id = s.business_id
    LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = s.business_id
    CROSS JOIN LATERAL (
      SELECT LEAST(
        (settings.inventory_loss_policy #>> '{defaults,cycleCountDays}')::integer,
        (settings.inventory_loss_policy #>> ARRAY['locations', s.location_id::text, 'cycleCountDays'])::integer,
        (settings.inventory_loss_policy #>> ARRAY['categories', p.category_id::text, 'cycleCountDays'])::integer
      ) AS days
    ) cadence
    LEFT JOIN LATERAL (
      SELECT max(line.counted_at) AS counted_at
      FROM stock_count_sessions session
      JOIN stock_count_lines line ON line.session_id = session.id AND line.business_id = session.business_id
      WHERE session.business_id = s.business_id AND session.location_id = s.location_id AND session.status = 'completed'
        AND line.variant_id = s.variant_id
        AND (SELECT o.batch_id FROM stock_count_observations o
          WHERE o.business_id = line.business_id AND o.session_id = line.session_id AND o.variant_id = line.variant_id
          ORDER BY o.id DESC LIMIT 1) IS NULL
    ) previous ON true
    WHERE s.business_id = ${businessId} AND s.location_id IN (${locations}) AND p.status = 'active'
      AND cadence.days IS NOT NULL
      AND (previous.counted_at IS NULL OR
        (previous.counted_at AT TIME ZONE org.timezone)::date + cadence.days <= (now() AT TIME ZONE org.timezone)::date)
    ORDER BY "dueDate" NULLS FIRST, p.name, pv.id, s.location_id LIMIT ${limit + 1} OFFSET ${offset}
  `) : await db.execute(sql`
    SELECT m.id AS "movementId", m.created_at AT TIME ZONE 'UTC' AS "recordedAt",
      p.name AS "productName", pv.sku, c.name AS category, pv.id AS "variantId", l.name AS "locationName",
      -m.quantity AS quantity, substring(m.reference_type FROM 18) AS reason,
      ${canViewCost ? sql`(a.metadata->>'removedCost')::numeric::float8` : sql`NULL`} AS "cost",
      a.approval_id AS "approvalId"
    FROM inventory_movements m
    JOIN product_variants pv ON pv.id = m.variant_id AND pv.business_id = m.business_id
    JOIN products p ON p.id = pv.product_id AND p.business_id = m.business_id
    JOIN locations l ON l.id = m.location_id AND l.business_id = m.business_id
    LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = m.business_id
    LEFT JOIN LATERAL (
      SELECT event.metadata, event.approval_id FROM audit_log event
      WHERE event.business_id = m.business_id AND event.location_id = m.location_id AND event.entity_id = m.variant_id
        AND event.entity_type = 'product_variant' AND event.action = 'stock.adjusted'
        AND event.metadata->>'movementId' = m.id::text
      ORDER BY event.id DESC LIMIT 1
    ) a ON true
    WHERE m.business_id = ${businessId} AND m.location_id IN (${locations})
      AND m.movement_type = 'adjustment' AND m.quantity < 0
      AND m.reference_type IN ('stock_adjustment:damaged','stock_adjustment:expired','stock_adjustment:lost')
      AND m.created_at >= (${from}::timestamptz AT TIME ZONE 'UTC')
    ORDER BY m.created_at DESC, m.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `);
  return { rows: result.rows.slice(0, limit), hasNext: result.rows.length > limit };
}
