import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import type { DailyDemandEvidence } from "./demandAnalytics.calculations.js";
import { saleDemandCtes } from "./demandAnalytics.salesSql.js";

interface DemandRow extends DailyDemandEvidence, Record<string, unknown> {
  variantId: number;
  timezone: string;
  asOf: string;
  forecastStart: string;
  closingOnHand: number | null;
}

// Keep the current stock anchor, movement history and sales on one statement snapshot.
export async function readDemandEvidence(
  businessId: number,
  locationId: number,
  variantIds: number[],
  historyDays: number,
  client: Pick<typeof db, "execute"> = db,
) {
  const variants = sql`${sql.param(variantIds)}::int[]`;
  const start = sql`(SELECT (today - ${historyDays}::int)::timestamp AT TIME ZONE timezone FROM scope)`;
  const result = await client.execute<DemandRow>(sql`
    WITH scope AS (
      SELECT timezone, statement_timestamp() AS as_of,
             (statement_timestamp() AT TIME ZONE timezone)::date AS today
      FROM businesses WHERE id = ${businessId}
    ), scoped_locations AS (
      SELECT id FROM locations WHERE business_id = ${businessId} AND id = ${locationId}
    ), series AS (
      SELECT v.id AS variant_id, st.quantity AS on_hand
      FROM product_variants v
      JOIN products p ON p.business_id = v.business_id AND p.id = v.product_id
      CROSS JOIN scoped_locations l
      LEFT JOIN inventory_stock st ON st.business_id = v.business_id
        AND st.variant_id = v.id AND st.location_id = l.id
      WHERE v.business_id = ${businessId} AND v.id = ANY(${variants})
        AND p.status IS DISTINCT FROM 'deleted' AND v.status IS DISTINCT FROM 'deleted'
    ), days AS (
      SELECT today - n AS day, timezone, as_of, today,
             ((today - n)::timestamp AT TIME ZONE timezone) AS starts_at,
             ((today - n + 1)::timestamp AT TIME ZONE timezone) AS ends_at
      FROM scope CROSS JOIN generate_series(1, ${historyDays}::int) n
    ), moves AS (
      SELECT m.variant_id, m.id, m.created_at, m.movement_type, m.reference_type,
             (m.created_at AT TIME ZONE 'UTC' AT TIME ZONE s.timezone)::date AS day,
             CASE
               WHEN NOT (abs(m.quantity) < 'Infinity'::float8) THEN NULL
               WHEN m.movement_type IN ('sale', 'transfer_out') THEN -abs(m.quantity)
               WHEN m.movement_type IN ('purchase', 'return', 'transfer_in') AND m.quantity >= 0 THEN m.quantity
               WHEN m.movement_type = 'adjustment' THEN m.quantity
             END AS delta
      FROM inventory_movements m
      JOIN series v ON v.variant_id = m.variant_id
      JOIN scoped_locations l ON l.id = m.location_id
      CROSS JOIN scope s
      WHERE m.business_id = ${businessId} AND m.created_at < (s.as_of AT TIME ZONE 'UTC')
    ), balances AS (
      SELECT *,
             SUM(delta) OVER (PARTITION BY variant_id ORDER BY created_at, id ROWS UNBOUNDED PRECEDING) AS balance
      FROM moves
    ), first_moves AS (
      SELECT DISTINCT ON (variant_id) variant_id, day,
             delta > 0 AND (movement_type IN ('purchase', 'transfer_in')
               OR reference_type = 'product_opening') AS opening_recorded
      FROM moves WHERE delta <> 0
      ORDER BY variant_id, created_at, id
    ), anchors AS (
      SELECT variant_id, SUM(delta) AS total, MIN(balance) AS minimum,
             BOOL_AND(delta IS NOT NULL) AS valid,
             COALESCE(SUM(delta) FILTER (WHERE day < s.today - ${historyDays}::int), 0) AS opening
      FROM balances CROSS JOIN scope s GROUP BY variant_id
    ), daily_moves AS (
      SELECT b.variant_id, b.day, SUM(b.delta) AS delta, MIN(b.balance) AS low, MAX(b.balance) AS high,
             COALESCE(-SUM(b.delta) FILTER (WHERE b.movement_type = 'sale'), 0) AS sale_outflow,
             COALESCE(SUM(b.delta) FILTER (WHERE b.movement_type = 'return'
               AND b.reference_type = 'sale_refund'), 0) AS restocked
      FROM balances b JOIN days d ON d.day = b.day GROUP BY b.variant_id, b.day
    ), activity AS (
      SELECT DISTINCT (m.created_at AT TIME ZONE 'UTC' AT TIME ZONE s.timezone)::date AS day
      FROM inventory_movements m
      JOIN scoped_locations l ON l.id = m.location_id
      CROSS JOIN scope s
      WHERE m.business_id = ${businessId} AND m.movement_type = 'sale'
        AND abs(m.quantity) > 0 AND abs(m.quantity) < 'Infinity'::float8
        AND m.created_at >= (((s.today - ${historyDays}::int)::timestamp AT TIME ZONE s.timezone) AT TIME ZONE 'UTC')
        AND m.created_at < ((s.today::timestamp AT TIME ZONE s.timezone) AT TIME ZONE 'UTC')
    ), lots AS (
      SELECT b.variant_id, MIN(b.expiry_date) AS first_expiry, SUM(b.quantity_remaining) AS remaining,
             BOOL_AND(b.quantity_remaining >= 0 AND b.quantity_remaining < 'Infinity'::float8) AS valid
      FROM inventory_batches b
      JOIN series v ON v.variant_id = b.variant_id
      JOIN scoped_locations l ON l.id = b.location_id
      WHERE b.business_id = ${businessId}
      GROUP BY b.variant_id
    ), holds AS (
      SELECT r.variant_id, r.created_at, r.expires_at
      FROM inventory_reservations r
      JOIN series v ON v.variant_id = r.variant_id
      JOIN scoped_locations l ON l.id = r.location_id
      WHERE r.business_id = ${businessId}
    ), card_hold_days AS (
      -- Completed card checkouts retain the hold timing after the stock holds are deleted.
      -- With no durable component-level card hold history, treat the branch day as uncertain.
      SELECT DISTINCT d.day
      FROM pos_card_checkouts c
      JOIN scoped_locations l ON l.id = c.location_id
      JOIN days d ON c.created_at < d.ends_at AND c.hold_expires_at > d.starts_at
      WHERE c.business_id = ${businessId}
    ), ${saleDemandCtes(businessId, sql`(SELECT as_of FROM scope)`, variants, start)}, stock_sales AS (
      SELECT e.*, (e.sold_at AT TIME ZONE s.timezone)::date AS day
      FROM demand_events e
      JOIN series v ON v.variant_id = e.variant_id
      CROSS JOIN scope s
      WHERE e.is_component OR NOT EXISTS (
        SELECT 1 FROM sale_item_batch_consumptions bc
        WHERE bc.business_id = ${businessId} AND bc.sale_item_id = e.sale_item_id
          AND bc.variant_id <> e.variant_id AND bc.quantity > 0 AND bc.quantity < 'Infinity'::float8
      ) OR EXISTS (
        SELECT 1 FROM sale_item_batch_consumptions bc
        WHERE bc.business_id = ${businessId} AND bc.sale_item_id = e.sale_item_id
          AND bc.variant_id = e.variant_id AND bc.quantity > 0 AND bc.quantity < 'Infinity'::float8
      )
    ), daily_sales AS (
      SELECT e.variant_id, e.day, SUM(e.gross) AS gross, SUM(e.retained) AS retained,
             BOOL_OR(e.uncertain) AS refund_uncertain
      FROM stock_sales e
      WHERE e.day >= (SELECT today FROM scope) - ${historyDays}::int OR e.day IS NULL
      GROUP BY e.variant_id, e.day
    ), calendar AS (
      SELECT v.variant_id, v.on_hand, d.*, a.total, a.minimum, a.valid, f.opening_recorded,
             f.day AS first_stock_day, m.low, m.high, m.delta, m.sale_outflow, m.restocked,
             a.opening + COALESCE(SUM(m.delta) OVER (
               PARTITION BY v.variant_id ORDER BY d.day ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
             ), 0) AS start_balance
      FROM series v CROSS JOIN days d
      LEFT JOIN anchors a ON a.variant_id = v.variant_id
      LEFT JOIN first_moves f ON f.variant_id = v.variant_id
      LEFT JOIN daily_moves m ON m.variant_id = v.variant_id AND m.day = d.day
    )
    SELECT c.variant_id AS "variantId", c.day::text AS day, c.timezone,
           TO_CHAR(c.as_of AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "asOf",
           c.today::text AS "forecastStart", ds.gross AS "grossUnits", ds.retained AS "retainedUnits",
           COALESCE(c.restocked, 0) AS "restockedUnits", COALESCE(c.sale_outflow, 0) AS "recordedSaleOutflow",
           COALESCE(ds.refund_uncertain, false) AS "refundUncertain", undated.variant_id IS NOT NULL AS "undatedSales",
           COALESCE(c.opening_recorded AND c.valid AND c.minimum >= -1e-8
             AND abs(c.total - c.on_hand) <= 1e-8 AND COALESCE(x.valid, true)
             AND abs(c.on_hand - COALESCE(x.remaining, 0)) <= 1e-8, false) AS "replayReconciled",
           c.first_stock_day::text AS "firstStockDay",
           LEAST(c.start_balance, c.low) AS "minOnHand", GREATEST(c.start_balance, c.high) AS "maxOnHand",
           c.start_balance + COALESCE(c.delta, 0) AS "closingOnHand",
           (COALESCE(x.first_expiry < c.day, false) OR ch.day IS NOT NULL OR EXISTS (
             SELECT 1 FROM holds h WHERE h.variant_id = c.variant_id
               AND h.created_at < c.ends_at AND h.expires_at > c.starts_at
           )) AS "expiryOrHoldRisk",
           ac.day IS NOT NULL AS "locationActivity"
    FROM calendar c
    LEFT JOIN daily_sales ds ON ds.variant_id = c.variant_id AND ds.day = c.day
    LEFT JOIN daily_sales undated ON undated.variant_id = c.variant_id AND undated.day IS NULL
    LEFT JOIN activity ac ON ac.day = c.day
    LEFT JOIN lots x ON x.variant_id = c.variant_id
    LEFT JOIN card_hold_days ch ON ch.day = c.day
    ORDER BY c.variant_id, c.day
  `);
  return result.rows;
}
