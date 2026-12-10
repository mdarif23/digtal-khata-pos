import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";
import { variantNameSql, variantOptionsJoinSql } from "../../utils/variantDisplay.js";

export interface SupplierEvidence {
  variantId: number;
  supplierId: number;
  supplierName: string;
  configuredDays: number | null;
  minimumOrderValue: number | null;
  targetOrderValue: number | null;
  quotePrice: number | null;
  quoteDate: string | null;
  quotedPackage: number | null;
  receiptCost: number | null;
  receiptDate: string | null;
  landedCost: number | null;
}

export async function readPlanningCatalog(tx: DbLike, businessId: number, ids: number[]) {
  const { rows } = await tx.execute<{ variantId: number; name: string; sku: string | null }>(sql`
    SELECT v.id AS "variantId", ${variantNameSql(sql`p.name`, sql`options.option_label`)} AS name, v.sku
    FROM product_variants v JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
    ${variantOptionsJoinSql("v", "options")}
    WHERE v.business_id = ${businessId} AND v.id = ANY(${sql.param(ids)}::int[])
      AND v.status = 'active' AND p.status IS DISTINCT FROM 'deleted'
    ORDER BY v.id
  `);
  return rows;
}

export async function readSupplierEvidence(tx: DbLike, businessId: number, locationId: number, ids: number[]) {
  const variants = sql`${sql.param(ids)}::int[]`;
  const { rows } = await tx.execute<SupplierEvidence & Record<string, unknown>>(sql`
    WITH scope AS (
      SELECT timezone, (statement_timestamp() AT TIME ZONE timezone)::date AS today
      FROM businesses WHERE id = ${businessId}
    ), receipts AS (
      SELECT DISTINCT ON (r.variant_id, p.supplier_id) r.variant_id, p.supplier_id, r.id AS receipt_id,
        r.unit_cost, (r.created_at AT TIME ZONE scope.timezone)::date AS received_on,
        r.purchase_item_id, r.created_at
      FROM purchase_receiving_records r JOIN purchases p ON p.id = r.purchase_id AND p.business_id = r.business_id
      CROSS JOIN scope
      WHERE r.business_id = ${businessId} AND r.location_id = ${locationId} AND r.variant_id = ANY(${variants})
        AND p.supplier_id IS NOT NULL AND r.accepted_quantity > 0 AND r.created_at <= statement_timestamp()
        AND r.unit_cost >= 0 AND r.unit_cost < 'Infinity'::numeric
      ORDER BY r.variant_id, p.supplier_id, r.created_at DESC, r.id DESC
    ), quotes AS (
      SELECT DISTINCT ON (q.variant_id, q.supplier_id) q.variant_id, q.supplier_id, q.quoted_price,
        q.package_quantity, q.observation_date
      FROM price_observations q CROSS JOIN scope
      WHERE q.business_id = ${businessId} AND q.variant_id = ANY(${variants}) AND q.observation_date <= scope.today
        AND q.quoted_price >= 0 AND q.quoted_price < 'Infinity'::numeric
        AND (q.package_quantity IS NULL OR q.package_quantity > 0)
      ORDER BY q.variant_id, q.supplier_id, q.observation_date DESC, q.id DESC
    ), configured AS (
      SELECT variant_id, supplier_id, lead_time_days FROM supplier_lead_times
      WHERE business_id = ${businessId} AND variant_id = ANY(${variants})
    ), candidates AS (
      SELECT variant_id, supplier_id FROM receipts UNION
      SELECT variant_id, supplier_id FROM quotes UNION SELECT variant_id, supplier_id FROM configured
    ), ranked AS (
      SELECT c.variant_id AS "variantId", s.id AS "supplierId", s.name AS "supplierName",
        config.lead_time_days AS "configuredDays",
        CASE WHEN s.order_settings_enabled THEN s.minimum_order_value::float8 END AS "minimumOrderValue",
        CASE WHEN s.order_settings_enabled THEN s.target_order_value::float8 END AS "targetOrderValue",
        q.quoted_price::float8 AS "quotePrice", q.observation_date::text AS "quoteDate", q.package_quantity::float8 AS "quotedPackage",
        r.unit_cost::float8 AS "receiptCost", r.received_on::text AS "receiptDate", landed.unit_cost AS "landedCost",
        row_number() OVER (
          PARTITION BY c.variant_id ORDER BY GREATEST(q.observation_date, r.received_on) DESC NULLS LAST, s.id
        ) AS priority
      FROM candidates c
      JOIN suppliers s ON s.business_id = ${businessId} AND s.id = c.supplier_id AND s.status = 'active'
      LEFT JOIN receipts r USING (variant_id, supplier_id)
      LEFT JOIN quotes q USING (variant_id, supplier_id)
      LEFT JOIN configured config USING (variant_id, supplier_id)
      LEFT JOIN LATERAL (
        SELECT SUM(b.quantity_received * b.landed_cost_per_unit)::float8 / NULLIF(SUM(b.quantity_received), 0) AS unit_cost
        FROM inventory_batches b
        WHERE b.business_id = ${businessId} AND b.location_id = ${locationId} AND b.variant_id = c.variant_id
          AND b.purchase_item_id = r.purchase_item_id AND b.quantity_received > 0
          AND (b.receiving_record_id = r.receipt_id OR (b.receiving_record_id IS NULL AND b.created_at = r.created_at))
      ) landed ON true
    )
    SELECT * FROM ranked WHERE priority <= 5 ORDER BY "variantId", priority
  `);
  return rows;
}
