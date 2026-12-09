import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import type { DbLike } from "../../services/audit.js";
import { variantNameSql, variantOptionsJoinSql } from "../../utils/variantDisplay.js";
import { businessLocalDate } from "../../utils/money.js";
import type { HealthFacts } from "./inventoryHealth.calculations.js";
import { healthSaleCtes } from "./inventoryHealth.salesSql.js";
import { defaultSettings, type HealthSettings } from "./inventoryHealth.validation.js";

export interface HealthFactRow extends HealthFacts, HealthSettings {
  locationId: number;
  variantId: number;
  productId: number;
  productName: string;
  variantOptions: string | null;
  variantName: string;
  sku: string;
  barcode: string | null;
  categoryId: number | null;
  categoryName: string | null;
  brandId: number | null;
  brandName: string | null;
  locationName: string;
  unitId: number | null;
  unitLabel: string | null;
  matchesSearch: boolean;
  soldByWeight: boolean;
  productStatus: string | null;
  variantStatus: string | null;
  trackingType: string | null;
  productType: string | null;
  assembledOnSale: boolean;
  sellingPrice: string;
}

type DateField = "firstStockAt" | "firstExposureAt" | "firstSaleAt" | "lastSaleAt";
type QueryRow = Omit<HealthFactRow, DateField> & Record<DateField, number | null> & Record<string, unknown>;

export async function readHealthFacts(businessId: number, locationIds: number[], asOf: Date, timezone: string,
  search?: string, client: DbLike = db, variantId?: number | number[]) {
  if (locationIds.length === 0 || (Array.isArray(variantId) && !variantId.length)) return [];
  const variantIds = variantId === undefined ? undefined : typeof variantId === "number" ? [variantId] : variantId;
  const variants = variantIds && sql`${sql.param(variantIds)}::int[]`;
  const requestedLocations = sql.join(locationIds.map((id) => sql`${id}`), sql`, `);
  const cutoff = asOf.toISOString();
  const today = businessLocalDate(asOf, timezone);
  const defaults = defaultSettings;
  const variantName = variantNameSql(sql`c.name`, sql`vol.option_label`);

  const result = await client.execute<QueryRow>(sql`
    WITH scoped_locations AS (
      SELECT id, name FROM locations
      WHERE business_id = ${businessId} AND id = ANY(ARRAY[${requestedLocations}]::int[])
    ), catalog AS (
      SELECT v.id, v.sku, v.barcode, v.selling_price, v.sold_by_weight, v.status AS variant_status, p.status AS product_status,
             p.tracking_type, p.product_type, p.id AS product_id, p.name, p.category_id, p.brand_id, p.unit_id,
             COALESCE(cr.slow_days, bs.slow_days, ${defaults.slowDays}) AS slow_days,
             COALESCE(cr.at_risk_days, bs.at_risk_days, ${defaults.atRiskDays}) AS at_risk_days,
             COALESCE(cr.dead_days, bs.dead_days, ${defaults.deadDays}) AS dead_days,
             COALESCE(cr.new_days, bs.new_days, ${defaults.newDays}) AS new_days,
             COALESCE(cr.never_sold_days, bs.never_sold_days, ${defaults.neverSoldDays}) AS never_sold_days,
             COALESCE(cr.lookback_days, bs.lookback_days, ${defaults.lookbackDays}) AS lookback_days
      FROM product_variants v
      JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
      LEFT JOIN inventory_health_settings bs ON bs.business_id = v.business_id
      LEFT JOIN inventory_health_category_rules cr ON cr.business_id = v.business_id AND cr.category_id = p.category_id
      WHERE v.business_id = ${businessId}
        AND p.status IS DISTINCT FROM 'deleted' AND v.status IS DISTINCT FROM 'deleted'
        ${variants ? sql`AND v.id = ANY(${variants})` : sql``}
    ), stock AS (
      SELECT ist.id, ist.variant_id, ist.location_id,
             CASE WHEN abs(ist.quantity) < 'Infinity'::float8 THEN ist.quantity END AS quantity
      FROM inventory_stock ist
      JOIN scoped_locations l ON l.id = ist.location_id
      WHERE ist.business_id = ${businessId}
        ${variants ? sql`AND ist.variant_id = ANY(${variants})` : sql``}
    ), online_holds AS (
      SELECT r.stock_id, SUM(r.quantity)::float8 AS quantity
      FROM inventory_reservations r
      JOIN stock st ON st.id = r.stock_id AND st.variant_id = r.variant_id AND st.location_id = r.location_id
      WHERE r.business_id = ${businessId} AND r.status = 'active' AND r.quantity > 0
        AND r.expires_at > ${cutoff}::timestamptz
      GROUP BY r.stock_id
    ), card_holds AS (
      SELECT h.stock_id, SUM(h.quantity)::float8 AS quantity
      FROM pos_card_stock_holds h
      JOIN stock st ON st.id = h.stock_id
      WHERE h.business_id = ${businessId} AND h.quantity > 0 AND h.quantity < 'Infinity'::float8
        AND h.expires_at > ${cutoff}::timestamptz
      GROUP BY h.stock_id
    ), lots AS (
      SELECT b.variant_id, b.location_id, SUM(b.quantity_remaining) AS quantity,
             SUM(b.quantity_remaining) FILTER (WHERE b.expiry_date < ${today}::date) AS expired,
             SUM(b.quantity_remaining) FILTER (WHERE c.priced) AS priced_quantity,
             SUM(b.quantity_remaining) FILTER (WHERE c.priced AND c.sellable) AS priced_sellable_quantity,
             ROUND(SUM(b.quantity_remaining::numeric * b.landed_cost_per_unit)
               FILTER (WHERE c.priced) * 1000000) AS cost_micros,
             ROUND(SUM(b.quantity_remaining::numeric * b.landed_cost_per_unit)
               FILTER (WHERE c.priced AND c.sellable) * 1000000) AS sellable_cost_micros
      FROM inventory_batches b
      JOIN scoped_locations l ON l.id = b.location_id
      CROSS JOIN LATERAL (
        SELECT b.landed_cost_per_unit >= 0 AND b.landed_cost_per_unit < 'Infinity'::numeric AS priced,
               b.expiry_date IS NULL OR b.expiry_date >= ${today}::date AS sellable
      ) c
      WHERE b.business_id = ${businessId} AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
        ${variants ? sql`AND b.variant_id = ANY(${variants})` : sql``}
      GROUP BY b.variant_id, b.location_id
    ), inventory_keys AS (
      SELECT variant_id, location_id FROM stock
      UNION
      SELECT variant_id, location_id FROM lots
    ), exposure AS (
      SELECT m.variant_id, m.location_id,
             MIN(m.created_at AT TIME ZONE 'UTC') AS first_exposure_at,
             MIN(m.created_at AT TIME ZONE 'UTC') FILTER (
               WHERE m.movement_type = 'purchase' OR m.reference_type = 'product_opening'
             ) AS first_stock_at
      FROM inventory_movements m
      JOIN inventory_keys k ON k.variant_id = m.variant_id AND k.location_id = m.location_id
      WHERE m.business_id = ${businessId} AND m.quantity > 0
        AND m.created_at < (${cutoff}::timestamptz AT TIME ZONE 'UTC')
        AND (m.movement_type IN ('purchase', 'transfer_in')
          OR m.reference_type = 'product_opening' OR m.reference_type LIKE 'product_import:%')
      GROUP BY m.variant_id, m.location_id
    ), ${healthSaleCtes(businessId, cutoff, variants)}, demand AS (
      SELECT d.variant_id, d.location_id, MIN(d.sold_at) AS first_sale_at,
             MAX(d.sold_at) FILTER (WHERE d.retained > 1e-8 AND NOT d.uncertain) AS last_sale_at,
             SUM(d.retained) FILTER (WHERE d.retained > 1e-8 AND NOT d.uncertain
               AND (d.sold_at AT TIME ZONE ${timezone})::date >= ${today}::date - (c.lookback_days - 1)) AS net_quantity,
             BOOL_OR(d.uncertain OR (d.sold_at IS NULL AND d.retained > 1e-8)) AS uncertain
      FROM demand_events d
      JOIN inventory_keys k ON k.variant_id = d.variant_id AND k.location_id = d.location_id
      JOIN catalog c ON c.id = d.variant_id
      GROUP BY d.variant_id, d.location_id
    )
    SELECT k.variant_id AS "variantId", k.location_id AS "locationId",
           l.name AS "locationName", c.product_id AS "productId", c.category_id AS "categoryId",
           cat.name AS "categoryName", c.brand_id AS "brandId", brand.name AS "brandName",
           c.unit_id AS "unitId", COALESCE(u.abbreviation, u.name) AS "unitLabel",
           c.name AS "productName", vol.option_label AS "variantOptions",
           ${variantName} AS "variantName", c.sku, c.barcode,
           c.selling_price::text AS "sellingPrice", c.sold_by_weight AS "soldByWeight",
           c.product_status AS "productStatus", c.variant_status AS "variantStatus",
           c.tracking_type AS "trackingType", c.product_type AS "productType",
           EXISTS (SELECT 1 FROM bom_components bom WHERE bom.business_id = ${businessId}
             AND bom.parent_variant_id = c.id) AS "assembledOnSale",
           ${search ? sql`(
             strpos(lower(${variantName}), lower(${search})) > 0
             OR strpos(lower(c.sku), lower(${search})) > 0
             OR strpos(lower(COALESCE(c.barcode, '')), lower(${search})) > 0
             OR EXISTS (
               SELECT 1 FROM variant_barcode_aliases a
               WHERE a.business_id = ${businessId} AND a.variant_id = k.variant_id
                 AND strpos(lower(a.barcode), lower(${search})) > 0
             )
           )` : sql`true`} AS "matchesSearch",
           c.slow_days AS "slowDays", c.at_risk_days AS "atRiskDays", c.dead_days AS "deadDays",
           c.new_days AS "newDays", c.never_sold_days AS "neverSoldDays", c.lookback_days AS "lookbackDays",
           st.quantity AS "onHand", COALESCE(oh.quantity, 0) AS "onlineReserved",
           COALESCE(ch.quantity, 0) AS "cardReserved", COALESCE(b.expired, 0) AS expired,
           COALESCE(b.quantity, 0) AS "layerQuantity", COALESCE(b.priced_quantity, 0) AS "pricedQuantity",
           COALESCE(b.priced_sellable_quantity, 0) AS "pricedSellableQuantity",
           COALESCE(b.cost_micros, 0)::text AS "knownCostMicros",
           COALESCE(b.sellable_cost_micros, 0)::text AS "knownSellableCostMicros",
           (EXTRACT(EPOCH FROM e.first_stock_at) * 1000)::float8 AS "firstStockAt",
           (EXTRACT(EPOCH FROM e.first_exposure_at) * 1000)::float8 AS "firstExposureAt",
           (EXTRACT(EPOCH FROM d.first_sale_at) * 1000)::float8 AS "firstSaleAt",
           (EXTRACT(EPOCH FROM d.last_sale_at) * 1000)::float8 AS "lastSaleAt",
           COALESCE(d.net_quantity, 0) AS "netSalesQuantity", COALESCE(d.uncertain, false) AS "uncertainSales"
    FROM inventory_keys k
    JOIN catalog c ON c.id = k.variant_id
    JOIN scoped_locations l ON l.id = k.location_id
    LEFT JOIN categories cat ON cat.id = c.category_id AND cat.business_id = ${businessId}
    LEFT JOIN brands brand ON brand.id = c.brand_id AND brand.business_id = ${businessId}
    LEFT JOIN units u ON u.id = c.unit_id AND u.business_id = ${businessId}
    LEFT JOIN stock st ON st.variant_id = k.variant_id AND st.location_id = k.location_id
    LEFT JOIN online_holds oh ON oh.stock_id = st.id
    LEFT JOIN card_holds ch ON ch.stock_id = st.id
    LEFT JOIN lots b ON b.variant_id = k.variant_id AND b.location_id = k.location_id
    LEFT JOIN exposure e ON e.variant_id = k.variant_id AND e.location_id = k.location_id
    LEFT JOIN demand d ON d.variant_id = k.variant_id AND d.location_id = k.location_id
    ${variantOptionsJoinSql("c", "vol")}
  `);
  const date = (epoch: number | null) => epoch === null ? null : new Date(epoch);
  return result.rows.map((row): HealthFactRow => ({
    ...row,
    firstStockAt: date(row.firstStockAt), firstExposureAt: date(row.firstExposureAt),
    firstSaleAt: date(row.firstSaleAt), lastSaleAt: date(row.lastSaleAt),
  }));
}

/** A variant's fast-moving threshold only depends on peers in its category and base unit. */
export async function readHealthVariantPeers(businessId: number, variantId: number) {
  const { rows } = await db.execute<{ id: number }>(sql`
    SELECT v.id
    FROM product_variants target
    JOIN products product ON product.business_id=target.business_id AND product.id=target.product_id
    JOIN products peers ON peers.business_id=product.business_id
      AND (peers.id=product.id OR (peers.category_id=product.category_id AND peers.unit_id=product.unit_id))
    JOIN product_variants v ON v.business_id=peers.business_id AND v.product_id=peers.id
    WHERE target.business_id=${businessId} AND target.id=${variantId}
      AND (v.id=target.id OR (product.category_id IS NOT NULL AND product.unit_id IS NOT NULL))
      AND peers.status IS DISTINCT FROM 'deleted' AND v.status IS DISTINCT FROM 'deleted'
  `);
  return rows.map(({ id }) => id);
}

export async function readHealthBatches(businessId: number, variantId: number, locationIds: number[], includeCost: boolean) {
  if (locationIds.length === 0) return [];
  const limit = 25;
  const locations = sql.join(locationIds.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute<{
    id: number; locationId: number; batchNumber: string; remainingQuantity: number;
    expiryDate: string | null; unitCost: string | null; totalBatches: number;
  }>(sql`
    SELECT id, location_id AS "locationId", batch_number AS "batchNumber",
           quantity_remaining AS "remainingQuantity", expiry_date::text AS "expiryDate",
           unit_cost AS "unitCost", total AS "totalBatches"
    FROM (
      SELECT id, location_id, batch_number, quantity_remaining, expiry_date,
             ${includeCost ? sql`CASE WHEN landed_cost_per_unit >= 0 AND landed_cost_per_unit < 'Infinity'::numeric
               THEN landed_cost_per_unit::text END` : sql`NULL::text`} AS unit_cost,
             COUNT(*) OVER (PARTITION BY location_id)::int AS total,
             ROW_NUMBER() OVER (PARTITION BY location_id ORDER BY expiry_date ASC NULLS LAST, id) AS row_number
      FROM inventory_batches
      WHERE business_id = ${businessId} AND variant_id = ${variantId}
        AND location_id = ANY(ARRAY[${locations}]::int[])
        AND quantity_remaining > 0 AND quantity_remaining < 'Infinity'::float8
    ) ranked
    WHERE row_number <= ${limit}
    ORDER BY location_id, row_number
  `);
  return result.rows;
}
