import { sql } from "drizzle-orm";
import { allocatedRefundLinesSql, merchandiseRevenueSql, netRefundSql } from "../../utils/salesReportingAmounts.js";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getDateBounds } from "../reports/reports.service.js";
import { dateRangeSchema } from "../reports/reports.validation.js";
import { getPricingSettingsView } from "./pricing.service.js";

export const profitabilityQuerySchema = dateRangeSchema.pick({ period: true, startDate: true, endDate: true, page: true, search: true }).extend({
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  channel: z.enum(["pos", "offline", "custom_storefront", "woocommerce"]).optional(),
  classification: z.enum(["star", "traffic_driver", "hidden_gem", "underperformer"]).optional(),
  sort: z.enum(["profit", "margin", "quantity", "discount"]).default("profit"),
  highVolume: z.coerce.number().min(0.01).max(1_000_000).default(20),
  targetMargin: z.coerce.number().min(0).max(99.99).optional(),
}).refine((q) => q.period !== "custom" || (q.startDate != null && q.endDate != null &&
  q.startDate <= q.endDate && Date.parse(q.endDate) - Date.parse(q.startDate) <= 366 * 86400000),
  "Enter an ordered date range of at most 367 days.");

type Query = z.output<typeof profitabilityQuerySchema>;
type Metrics = { quantity: number; revenue: number; cogs: number; grossProfit: number; margin: number | null; discounts: number };
export type ProfitabilityRow = Metrics & {
  variantId: number; name: string; sku: string; sellingPrice: number; category: string; brand: string;
  classification: "star" | "traffic_driver" | "hidden_gem" | "underperformer";
};
type Breakdown = { name: string; revenue: number; grossProfit: number; contribution?: number };
interface Dashboard extends Record<string, unknown> {
  totals: Metrics & {
    contribution: number; belowTarget: number; lossVariants: number; pendingProposals: number | null; scheduledChanges: number | null;
  };
  matrix: { classification: ProfitabilityRow["classification"]; count: number; grossProfit: number }[];
  series: { day: string; revenue: number; grossProfit: number; margin: number | null; discounts: number }[];
  channels: Breakdown[];
  categories: Breakdown[];
  brands: Breakdown[];
  rows: ProfitabilityRow[];
  totalRows: number;
}

/** Operational facts use sold cost snapshots. Sale-level adjustments are
 * attributed to merchandise lines while preserving the order total. Refunds
 * enter on their own date, with COGS reversed only for restocked lines. */
export async function getPricingProfitability(businessId: number, locationId: number, query: Query, canViewProposals: boolean) {
  const [bounds, timezone, settings] = await Promise.all([
    getDateBounds(businessId, { ...query, sortDir: "desc" }),
    getBusinessTimezone(db, businessId),
    getPricingSettingsView(businessId),
  ]);
  const targetMargin = query.targetMargin ?? settings.minMarginPercent ?? 20;
  const start = sql`${bounds.start}::timestamp AT TIME ZONE 'UTC'`;
  const end = sql`${bounds.end}::timestamp AT TIME ZONE 'UTC'`;
  const ordering = {
    profit: sql`gross_profit DESC`,
    margin: sql`margin ASC NULLS LAST`,
    quantity: sql`quantity DESC`,
    discount: sql`discounts DESC`,
  }[query.sort];
  const result = await db.execute<Dashboard>(sql`
    WITH refund_window AS MATERIALIZED (
      SELECT id, sale_id, status, created_at, refund_total
      FROM sale_refunds
      WHERE business_id = ${businessId} AND created_at BETWEEN (${start}) AND (${end})
    ), headers AS MATERIALIZED (
      SELECT s.id, s.created_at, s.channel, s.discount, s.final_total, s.vat, ${merchandiseRevenueSql} AS net,
        s.created_at BETWEEN (${start}) AND (${end}) AS sold_in_window
      FROM sales s
      WHERE s.business_id = ${businessId} AND s.location_id = ${locationId}
        AND s.status IN ('completed', 'refunded')
        AND (s.created_at BETWEEN (${start}) AND (${end}) OR EXISTS (SELECT 1 FROM refund_window r WHERE r.sale_id = s.id))
        ${query.channel ? sql`AND s.channel = ${query.channel}` : sql``}
    ), sold_headers AS MATERIALIZED (
      SELECT h.*, coalesce(h.discount, 0) + coalesce((
          SELECT sum(cr.discount_amount) FROM coupon_redemptions cr WHERE cr.sale_id = h.id AND cr.business_id = ${businessId}
        ), 0) AS booked_discount,
        coalesce(s.delivery_fee, 0)
          - coalesce(s.marketplace_commission, 0)
          - coalesce((SELECT sum(coalesce(sh.shipping_cost, 0) + coalesce(sh.return_shipping_cost, 0)) FROM sale_shipments sh WHERE sh.sale_id = s.id AND sh.business_id = s.business_id), 0)
          - coalesce((SELECT sum(pkg.packing_cost) FROM sale_packages pkg WHERE pkg.sale_id = s.id AND pkg.business_id = s.business_id), 0)
          - coalesce((SELECT sum(sp.gateway_fee) FROM sale_payments sp WHERE sp.sale_id = s.id AND sp.business_id = s.business_id
                      AND sp.steadfast_reconciled_line_id IS NULL), 0) AS contribution_adjustment
      FROM headers h JOIN sales s ON s.id = h.id WHERE h.sold_in_window
    ), line_bases AS (
      SELECT h.*, si.id AS line_id, si.variant_id, si.quantity::numeric, si.line_total,
        (si.quantity::numeric * si.cost_at_sale) AS cost,
        si.discount AS item_discount,
        coalesce((SELECT sum((j->>'amount')::numeric) FROM jsonb_array_elements(si.price_adjustments) j
          WHERE j->>'kind' IN ('group', 'promotion')), 0) AS automatic_discount,
        coalesce((SELECT sum((j->>'amount')::numeric) FROM jsonb_array_elements(si.tax_detail) j
          WHERE j->>'isInclusive' = 'true'), 0) AS inclusive_vat
      FROM sold_headers h JOIN sale_items si ON si.sale_id = h.id AND si.business_id = ${businessId}
    ), weighted AS (
      SELECT *, greatest(0, line_total - automatic_discount - inclusive_vat
        - coalesce(greatest(0, discount - sum(item_discount + automatic_discount) OVER sale)
          * line_total / nullif(sum(line_total) OVER sale, 0), 0)) AS weight
      FROM line_bases WINDOW sale AS (PARTITION BY id)
    ), weights AS (
      SELECT *, CASE WHEN sum(weight) OVER (PARTITION BY id) > 0 THEN weight ELSE greatest(quantity, 0) END AS basis
      FROM weighted
    ), shares AS (
      SELECT *, coalesce(sum(basis) OVER (PARTITION BY id ORDER BY line_id) / nullif(sum(basis) OVER (PARTITION BY id), 0), 0) AS share,
        coalesce(basis / nullif(sum(basis) OVER (PARTITION BY id), 0), 0) AS unit_share
      FROM weights
    ), refund_lines AS (
      SELECT r.id AS refund_id, ri.id AS line_id, h.channel, r.created_at, si.variant_id, ri.quantity::numeric,
        greatest(0, coalesce(ri.refund_total, 0)) AS weight,
        ${netRefundSql(sql`r.refund_total`, sql`h.vat`, sql`h.final_total`)} AS refunded,
        CASE WHEN r.status = 'restock' THEN ri.quantity::numeric * si.cost_at_sale ELSE 0 END AS restocked
      FROM refund_window r JOIN headers h ON h.id = r.sale_id
      JOIN sale_refund_items ri ON ri.refund_id = r.id AND ri.business_id = ${businessId}
      JOIN sale_items si ON si.id = ri.sale_item_id AND si.sale_id = h.id AND si.business_id = ri.business_id
    ), events AS MATERIALIZED (
      SELECT channel, (created_at AT TIME ZONE ${timezone})::date AS day, variant_id, quantity,
        round(net * share, 2) - round(net * (share - unit_share), 2) AS revenue, cost AS cogs,
        round(booked_discount * share, 2) - round(booked_discount * (share - unit_share), 2) AS discounts,
        round(contribution_adjustment * share, 2) - round(contribution_adjustment * (share - unit_share), 2) AS contribution_adjustment
      FROM shares
      UNION ALL
      SELECT channel, (created_at AT TIME ZONE ${timezone})::date, variant_id, -quantity,
        -net_refund, -restocked, 0, 0
      FROM (${allocatedRefundLinesSql}) refunds
    ), variants AS MATERIALIZED (
      SELECT variant_id, sum(quantity) AS quantity, sum(revenue) AS revenue, sum(cogs) AS cogs,
        sum(revenue - cogs) AS gross_profit, round(sum(revenue - cogs)*100 / nullif(greatest(sum(revenue), 0), 0), 2) AS margin,
        sum(discounts) AS discounts
      FROM events GROUP BY variant_id
    ), ranked AS MATERIALIZED (
      SELECT v.*, coalesce(p.name, 'Archived product') AS name, coalesce(pv.sku, '') AS sku,
        coalesce(pv.selling_price, 0) AS selling_price, coalesce(c.name, 'Uncategorized') AS category,
        coalesce(b.name, 'Unbranded') AS brand,
        CASE WHEN v.quantity >= ${query.highVolume} AND v.margin >= ${targetMargin} THEN 'star'
          WHEN v.quantity >= ${query.highVolume} THEN 'traffic_driver'
          WHEN v.margin >= ${targetMargin} THEN 'hidden_gem' ELSE 'underperformer' END AS classification
      FROM variants v
      LEFT JOIN product_variants pv ON pv.id = v.variant_id AND pv.business_id = ${businessId}
      LEFT JOIN products p ON p.id = pv.product_id AND p.business_id = ${businessId}
      LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = ${businessId}
      LEFT JOIN brands b ON b.id = p.brand_id AND b.business_id = ${businessId}
    ), filtered AS (
      SELECT * FROM ranked WHERE true
        ${query.classification ? sql`AND classification = ${query.classification}` : sql``}
        ${query.search ? sql`AND (strpos(lower(name), lower(${query.search})) > 0 OR strpos(lower(sku), lower(${query.search})) > 0)` : sql``}
    ), product_page AS (
      SELECT * FROM filtered ORDER BY ${ordering}, variant_id LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}
    )
    SELECT
      (SELECT jsonb_build_object(
        'quantity', coalesce(sum(quantity), 0), 'revenue', coalesce(sum(revenue), 0), 'cogs', coalesce(sum(cogs), 0),
        'grossProfit', coalesce(sum(revenue - cogs), 0), 'discounts', coalesce(sum(discounts), 0),
        'margin', round(sum(revenue - cogs) * 100 / nullif(greatest(sum(revenue), 0), 0), 2),
        'contribution', coalesce(sum(revenue - cogs + contribution_adjustment), 0),
        'belowTarget', (SELECT count(*) FROM variants WHERE margin < ${targetMargin}),
        'lossVariants', (SELECT count(*) FROM variants WHERE gross_profit < 0),
        'pendingProposals', ${canViewProposals
          ? sql`(SELECT count(*) FROM price_change_proposals WHERE business_id = ${businessId} AND status = 'pending')`
          : sql`NULL`},
        'scheduledChanges', ${canViewProposals
          ? sql`(SELECT count(*) FROM price_schedules WHERE business_id = ${businessId} AND status = 'approved'
              AND (location_id IS NULL OR location_id = ${locationId}))`
          : sql`NULL`}
      ) FROM events) AS totals,
      coalesce((SELECT jsonb_agg(to_jsonb(m)) FROM (
        SELECT classification, count(*) AS count, sum(gross_profit) AS "grossProfit" FROM ranked GROUP BY classification
      ) m), '[]') AS matrix,
      coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY day) FROM (
        SELECT day, sum(revenue) AS revenue, sum(revenue - cogs) AS "grossProfit", sum(discounts) AS discounts,
          round(sum(revenue - cogs) * 100 / nullif(greatest(sum(revenue), 0), 0), 2) AS margin FROM events GROUP BY day
      ) d), '[]') AS series,
      coalesce((SELECT jsonb_agg(to_jsonb(ch) ORDER BY "grossProfit" DESC) FROM (
        SELECT channel AS name, sum(revenue) AS revenue, sum(cogs) AS cogs, sum(revenue - cogs) AS "grossProfit",
          sum(revenue - cogs + contribution_adjustment) AS contribution FROM events GROUP BY channel
      ) ch), '[]') AS channels,
      ${keyBreakdown("category")} AS categories, ${keyBreakdown("brand")} AS brands,
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'variantId', variant_id, 'name', name, 'sku', sku, 'sellingPrice', selling_price, 'category', category, 'brand', brand,
        'quantity', quantity, 'revenue', revenue, 'cogs', cogs, 'grossProfit', gross_profit, 'margin', margin,
        'discounts', discounts, 'classification', classification
      ) ORDER BY ${ordering}, variant_id) FROM product_page), '[]') AS rows,
      (SELECT count(*)::int FROM filtered) AS "totalRows"
  `);
  return {
    ...result.rows[0]!,
    thresholds: { highVolume: query.highVolume, targetMargin },
    period: { start: bounds.startDateOnly, end: bounds.endDateOnly },
  };
}

function keyBreakdown(key: "category" | "brand") {
  const field = sql.identifier(key);
  return sql`coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY "grossProfit" DESC) FROM (
    SELECT ${field} AS name, sum(revenue) AS revenue, sum(gross_profit) AS "grossProfit"
    FROM ranked GROUP BY ${field} ORDER BY "grossProfit" DESC, ${field} LIMIT 8
  ) b), '[]')`;
}
