import { quarantinedQuantity, lotIsRecalled } from "../inventory/batchAvailability.js";
import { expiryPolicyField } from "../inventory/batchExpiry.js";
import { asc, eq, sql } from "drizzle-orm";
import { categories } from "../../db/schema/categories.js";
import { db } from "../../db/schema/index.js";
import { getAccountBalances } from "../../services/ledger.js";
import type { DbLike } from "../../services/audit.js";
import { businessLocalDate } from "../../utils/money.js";
import { variantNameSql, variantOptionsJoinSql } from "../../utils/variantDisplay.js";
import { efficiencyRatios } from "./inventoryHealth.insightCalculations.js";
import { saleDemandCtes } from "../demandAnalytics/demandAnalytics.salesSql.js";
import { inboundStockCte } from "../inventory/inventoryPlanningFacts.js";

function locationSet(ids: number[]) {
  return sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::int[]`;
}

export function closedPeriod(asOf: string, timezone: string, days: number) {
  const today = businessLocalDate(new Date(asOf), timezone);
  const dateAt = (offset: number) => new Date(Date.parse(today) - offset * 86_400_000).toISOString().slice(0, 10);
  return { from: dateAt(days), to: dateAt(1), openingDate: dateAt(days + 1), days };
}

type Period = ReturnType<typeof closedPeriod>;

export const stockKey = (locationId: number, variantId: number) => `${locationId}:${variantId}`;

export function inventoryInsightCategories(businessId: number) {
  return db.select({ id: categories.id, name: categories.name }).from(categories)
    .where(eq(categories.businessId, businessId)).orderBy(asc(categories.name), asc(categories.id));
}

export async function readInsightLots(businessId: number, ids: number[], timezone: string, client: DbLike = db, variantId?: number, forecast = false) {
  if (!ids.length) return [];
  const locations = locationSet(ids);
  const variantFilter = variantId === undefined ? sql`` : sql`AND variant_id = ${variantId}`;
  const result = await client.execute<{
    id: number; variantId: number; locationId: number; batchNumber: string; expiryDate: string | null;
    quantity: number; costMicros: string | null; receivedDate: string | null; expiryKnown: boolean;
    quarantined?: number; recalled?: boolean; minimumDays?: number; requiresDate?: boolean;
  }>(sql`
    WITH receipt_events AS (
      SELECT purchase_item_id, variant_id, location_id, created_at, SUM(accepted_quantity) AS accepted
      FROM purchase_receiving_records
      WHERE business_id = ${businessId} AND location_id = ANY(${locations}) AND accepted_quantity > 0
        ${variantFilter}
      GROUP BY purchase_item_id, variant_id, location_id, created_at
    ), batch_events AS (
      SELECT purchase_item_id, variant_id, location_id, created_at, SUM(quantity_received) AS received
      FROM inventory_batches
      WHERE business_id = ${businessId} AND location_id = ANY(${locations}) AND purchase_item_id IS NOT NULL
        ${variantFilter}
      GROUP BY purchase_item_id, variant_id, location_id, created_at
    )
    SELECT b.id, b.variant_id AS "variantId", b.location_id AS "locationId", b.batch_number AS "batchNumber",
           ${forecast ? sql`
             ${quarantinedQuantity(businessId, sql`b.id`)} AS quarantined,
             ${lotIsRecalled(businessId, sql`b.manufacturer_lot_id`)} AS recalled,
             COALESCE(${expiryPolicyField(businessId, sql`b.variant_id`, "min_sale_days")}, 0) AS "minimumDays",
             COALESCE(${expiryPolicyField(businessId, sql`b.variant_id`, "require_expiry")}, false) AS "requiresDate",
           ` : sql``}
           b.expiry_date::text AS "expiryDate", b.quantity_remaining AS quantity,
           CASE WHEN b.landed_cost_per_unit >= 0 AND b.landed_cost_per_unit < 'Infinity'::numeric
             THEN ROUND(b.quantity_remaining::numeric * b.landed_cost_per_unit * 1000000)::text END AS "costMicros",
           COALESCE(b.original_acquired_on, (r.created_at AT TIME ZONE ${timezone})::date)::text AS "receivedDate",
           COALESCE(b.transfer_expiry_known, b.batch_number NOT LIKE 'TRF-%' OR b.expiry_date IS NOT NULL) AS "expiryKnown"
    FROM inventory_batches b
    LEFT JOIN batch_events e ON e.purchase_item_id = b.purchase_item_id AND e.variant_id = b.variant_id
      AND e.location_id = b.location_id AND e.created_at = b.created_at
    LEFT JOIN receipt_events r ON r.purchase_item_id = e.purchase_item_id AND r.variant_id = e.variant_id
      AND r.location_id = e.location_id AND r.created_at = e.created_at AND abs(r.accepted - e.received) <= 1e-8
    WHERE b.business_id = ${businessId} AND b.location_id = ANY(${locations})
      AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
      ${variantId === undefined ? sql`` : sql`AND b.variant_id = ${variantId}`}
  `);
  return result.rows;
}

export async function readIncomingStock(businessId: number, ids: number[], client: DbLike = db, variants?: number[],
  arrivalWindow?: { from: string; through: string }) {
  if (!ids.length) return new Map<string, { onOrder: number; inTransit: number }>();
  const locations = locationSet(ids);
  const variantIds = variants && sql`${sql.param(variants)}::int[]`;
  const result = await client.execute<{ variantId: number; locationId: number; onOrder: number; inTransit: number }>(sql`
    WITH scoped_locations AS (
      SELECT id FROM locations WHERE business_id = ${businessId} AND id = ANY(${locations})
    ), ${inboundStockCte(businessId, variantIds)}
    SELECT variant_id AS "variantId", location_id AS "locationId",
           COALESCE(SUM(quantity) FILTER (WHERE kind = 'purchase'), 0) AS "onOrder",
           COALESCE(SUM(quantity) FILTER (WHERE kind = 'transfer'), 0) AS "inTransit"
    FROM inbound
    ${arrivalWindow ? sql`WHERE confirmed AND expected_date BETWEEN ${arrivalWindow.from}::date AND ${arrivalWindow.through}::date` : sql``}
    GROUP BY variant_id, location_id
  `);
  return new Map(result.rows.map((row) => [stockKey(row.locationId, row.variantId), row]));
}

export async function readAbcContributions(
  businessId: number, ids: number[], asOf: string, timezone: string, period: Period, level: "variant" | "product", categoryId?: number,
) {
  if (!ids.length) return [];
  const identity = level === "variant" ? sql`v.id` : sql`p.id`;
  const label = level === "variant" ? variantNameSql(sql`p.name`, sql`vol.option_label`) : sql`p.name`;
  const result = await db.execute<{
    id: number; name: string; sku: string | null; hasStock: boolean;
    revenue: string; cogs: string; incompleteDemand: boolean; incompleteRevenue: boolean; incompleteCost: boolean;
  }>(sql`
    WITH scoped_locations AS (
      SELECT id FROM locations WHERE business_id = ${businessId} AND id = ANY(${locationSet(ids)})
    ), ${saleDemandCtes(businessId, asOf)}, contribution AS (
      SELECT n.variant_id,
        ROUND(COALESCE(SUM(n.line_total - n.refund_total) FILTER (
          WHERE n.sold_at IS NOT NULL AND NOT n.uncertain AND NOT n.uncertain_refund_value
        ), 0) * 1000000) AS revenue,
        ROUND(COALESCE(SUM(n.cost_at_sale * (n.quantity - n.restocked)::numeric) FILTER (
          WHERE n.sold_at IS NOT NULL AND NOT n.uncertain AND n.cost_at_sale > 0 AND n.cost_at_sale < 'Infinity'::numeric
        ), 0) * 1000000) AS cogs,
        BOOL_OR(n.sold_at IS NULL OR n.uncertain) AS incomplete_demand,
        BOOL_OR(n.uncertain_refund_value) AS incomplete_revenue,
        BOOL_OR(n.cost_at_sale <= 0 OR n.cost_at_sale >= 'Infinity'::numeric) AS incomplete_cost
      FROM net_lines n
      WHERE n.sold_at IS NULL OR (n.sold_at AT TIME ZONE ${timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date
      GROUP BY n.variant_id
    ), stocked AS (
      SELECT DISTINCT st.variant_id FROM inventory_stock st JOIN scoped_locations l ON l.id = st.location_id
      WHERE st.business_id = ${businessId}
    ), contribution_keys AS (
      SELECT variant_id FROM contribution
      UNION
      SELECT variant_id FROM stocked
    )
    SELECT ${identity} AS id, ${label} AS name, ${level === "variant" ? sql`v.sku` : sql`NULL::text`} AS sku,
           BOOL_OR(st.variant_id IS NOT NULL) AS "hasStock",
           COALESCE(SUM(c.revenue), 0)::text AS revenue, COALESCE(SUM(c.cogs), 0)::text AS cogs,
           COALESCE(BOOL_OR(c.incomplete_demand), false) AS "incompleteDemand",
           COALESCE(BOOL_OR(c.incomplete_revenue), false) AS "incompleteRevenue",
           COALESCE(BOOL_OR(c.incomplete_cost), false) AS "incompleteCost"
    FROM contribution_keys k
    LEFT JOIN contribution c ON c.variant_id = k.variant_id
    LEFT JOIN stocked st ON st.variant_id = k.variant_id
    JOIN product_variants v ON v.id = k.variant_id AND v.business_id = ${businessId}
    JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
    ${level === "variant" ? variantOptionsJoinSql("v", "vol") : sql``}
    WHERE ${categoryId === undefined ? sql`TRUE` : sql`p.category_id = ${categoryId}`}
    GROUP BY ${identity}, ${label}, ${level === "variant" ? sql`v.sku` : sql`p.name`}
  `);
  return result.rows;
}

export async function readLedgerEfficiency(businessId: number, period: Period, timezone: string, client?: DbLike) {
  const read = async (tx: DbLike) => {
    const activation = await tx.execute<{ activeDate: string; openingDate: string }>(sql`
      SELECT (b.ledger_activated_at AT TIME ZONE ${timezone})::date::text AS "activeDate",
             MIN(j.entry_date)::text AS "openingDate"
      FROM businesses b JOIN journal_entries j ON j.business_id = b.id
        AND j.source_type = 'opening' AND j.status = 'posted'
      WHERE b.id = ${businessId} AND b.ledger_activated_at IS NOT NULL
      GROUP BY b.ledger_activated_at
    `);
    const entry = activation.rows[0];
    if (!entry || entry.activeDate > period.openingDate || entry.openingDate > period.openingDate) {
      return { metrics: null, reason: "A posted opening balance and an active ledger must cover the full period." };
    }
    const opening = await getAccountBalances(tx, businessId, { toDate: period.openingDate });
    const activity = await getAccountBalances(tx, businessId, { fromDate: period.from, toDate: period.to });
    const balance = (code: string) => Number(activity.find((account) => account.code === code)?.balance ?? 0);
    const openingStock = Number(opening.find((account) => account.code === "1050")?.balance ?? 0);
    const closingStock = openingStock + balance("1050");
    const cogs = balance("5010");
    const grossProfit = -balance("4010") - balance("4020") - cogs;
    const metrics = efficiencyRatios(openingStock, closingStock, cogs, grossProfit, period.days);
    return {
      metrics: metrics ? { ...metrics, opening: openingStock, closing: closingStock, cogs, grossProfit } : null,
      reason: metrics ? null : "The period requires positive average inventory and nonnegative inventory balances and COGS.",
    };
  };
  return client ? read(client) : db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function readSellThroughEvidence(businessId: number, ids: number[], asOf: string, timezone: string, period: Period) {
  if (!ids.length) return new Map<string, { opening: number; additions: number; movementNet: number; sold: number; netUnits: number; grossUnits: number; eligible: boolean }>();
  const result = await db.execute<{
    variantId: number; locationId: number; opening: number; additions: number; movementNet: number; sold: number;
    netUnits: number; grossUnits: number; eligible: boolean;
  }>(sql`
    WITH scoped_locations AS (
      SELECT id FROM locations WHERE business_id = ${businessId} AND id = ANY(${locationSet(ids)})
    ), ${saleDemandCtes(businessId, asOf)}, movements AS (
      SELECT m.variant_id, m.location_id, m.movement_type, m.reference_type, m.created_at, m.id,
             ((m.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date AS local_date,
             (original.sold_at AT TIME ZONE ${timezone})::date AS original_sale_date,
             CASE WHEN m.movement_type IN ('sale', 'transfer_out') THEN -abs(m.quantity)
                  WHEN m.movement_type IN ('purchase', 'return', 'transfer_in') THEN abs(m.quantity)
                  ELSE m.quantity END AS delta
      FROM inventory_movements m JOIN scoped_locations l ON l.id = m.location_id
      LEFT JOIN sale_refunds r ON m.movement_type = 'return' AND m.reference_type = 'sale_refund'
        AND r.id = m.reference_id AND r.business_id = m.business_id AND r.status = 'restock'
      LEFT JOIN eligible_sales original ON original.id = r.sale_id AND original.location_id = m.location_id
      WHERE m.business_id = ${businessId} AND m.created_at < (${asOf}::timestamptz AT TIME ZONE 'UTC')
    ), evidence AS (
      SELECT variant_id, location_id,
             COALESCE(SUM(delta) FILTER (WHERE local_date < ${period.from}::date), 0) AS opening,
             COALESCE(SUM(delta) FILTER (
               WHERE local_date BETWEEN ${period.from}::date AND ${period.to}::date AND delta > 0
                 AND (movement_type <> 'return' OR original_sale_date < ${period.from}::date)
             ), 0) AS additions,
             SUM(delta) AS movement_net,
             COALESCE(SUM(-delta) FILTER (WHERE local_date BETWEEN ${period.from}::date AND ${period.to}::date AND movement_type = 'sale'), 0) AS sold,
             BOOL_OR(((movement_type = 'return' AND original_sale_date IS NULL)
               OR reference_type IN ('stock_adjustment:damaged', 'stock_adjustment:expired'))
               AND local_date BETWEEN ${period.from}::date AND ${period.to}::date) AS uncertain_supply,
             (ARRAY_AGG(delta > 0 AND (movement_type = 'purchase' OR reference_type = 'product_opening') ORDER BY created_at, id))[1] AS has_opening
      FROM movements
      GROUP BY variant_id, location_id
    ), sold AS (
      SELECT variant_id, location_id, SUM(retained) AS net_units, SUM(gross) AS gross_units,
             BOOL_OR(uncertain OR sold_at IS NULL) AS uncertain
      FROM demand_events
      WHERE sold_at IS NULL OR (sold_at AT TIME ZONE ${timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date
      GROUP BY variant_id, location_id
    ), dated AS (
      SELECT DISTINCT b.variant_id, b.location_id
      FROM inventory_batches b JOIN scoped_locations l ON l.id = b.location_id
      WHERE b.business_id = ${businessId} AND (b.expiry_date IS NOT NULL OR (b.batch_number LIKE 'TRF-%' AND b.transfer_expiry_known IS DISTINCT FROM true))
    )
    SELECT e.variant_id AS "variantId", e.location_id AS "locationId", e.opening, e.additions, e.movement_net AS "movementNet",
           e.sold, COALESCE(s.net_units, 0) AS "netUnits", COALESCE(s.gross_units, 0) AS "grossUnits",
           e.has_opening AND NOT e.uncertain_supply AND NOT COALESCE(s.uncertain, false) AND d.variant_id IS NULL AS eligible
    FROM evidence e LEFT JOIN sold s USING (variant_id, location_id) LEFT JOIN dated d USING (variant_id, location_id)
  `);
  return new Map(result.rows.map((row) => [stockKey(row.locationId, row.variantId), row]));
}
