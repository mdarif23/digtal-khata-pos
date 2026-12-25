import { sql, type SQL } from "drizzle-orm";
import { reportLocationFilter, type ReportLocationScope } from "./reportLocationScope.js";

/** The sale header is aliased as s in the reporting queries. */
export function merchandiseRevenueWithChargesSql(charges: SQL) {
  return sql`coalesce(s.final_total, 0) - coalesce(s.vat, 0) - coalesce(s.delivery_fee, 0) - coalesce(${charges}, 0)`;
}

export const merchandiseRevenueSql = merchandiseRevenueWithChargesSql(
  sql`(select sum(sc.amount) from sale_charges sc where sc.sale_id = s.id and sc.business_id = s.business_id)`,
);

/** Match the VAT allocation used by the refund journal when line VAT was not booked separately. */
export function netRefundSql(refund: SQL, originalVat: SQL, originalTotal: SQL) {
  return sql`coalesce(${refund}, 0) - case when ${originalTotal} > 0 then coalesce(
    least(round(${refund} * coalesce(${originalVat}, 0) / nullif(${originalTotal}, 0), 2), ${refund}), 0)
    else 0 end`;
}

/** Allocate the header's refund to its items and preserve the header's total to the cent. */
export const allocatedRefundLinesSql = sql`
  select ranked.*, coalesce(
    round(refunded * cumulative / nullif(total_weight, 0), 2) -
    round(refunded * (cumulative - weight) / nullif(total_weight, 0), 2), 0) as net_refund
  from (
    select refund_lines.*, sum(weight) over (partition by refund_id order by line_id) as cumulative,
      sum(weight) over (partition by refund_id) as total_weight
    from refund_lines
  ) ranked
`;

/** One row per sale line or refund line, each on its own posting date.
 * Checkout snapshots the exact after-discount, ex-tax allocation. Older
 * invoices have no snapshot, so split their merchandise amount by line value.
 * Cumulative rounding keeps every invoice and refund balanced to the cent. */
export function merchandiseEvents(businessId: number, location: ReportLocationScope | undefined,
  start: SQL, end: SQL) {
  return sql`
    WITH sold AS (
      SELECT s.id AS sale_id, s.created_at, si.id AS line_id, si.variant_id,
        si.cost_at_sale * si.quantity::numeric AS cost,
        si.commission_revenue AS snapshot, si.line_total AS weight,
        CASE WHEN si.commission_revenue IS NULL THEN ${merchandiseRevenueSql} END AS header_revenue
      FROM sales s JOIN sale_items si ON si.sale_id = s.id AND si.business_id = s.business_id
      WHERE s.business_id = ${businessId}${reportLocationFilter(sql`s.location_id`, location)}
        AND s.status IN ('completed','refunded') AND s.created_at >= ${start} AND s.created_at < ${end}
    ), ranked AS (
      SELECT *, SUM(weight) OVER (PARTITION BY sale_id ORDER BY line_id) AS cumulative,
        SUM(weight) OVER (PARTITION BY sale_id) AS basis FROM sold
    ), refund_lines AS (
      SELECT sr.id AS refund_id, sr.created_at, ri.id AS line_id, si.variant_id, ri.sale_item_id,
        CASE WHEN sr.status = 'restock' THEN si.cost_at_sale * ri.quantity::numeric ELSE 0 END AS restocked,
        COALESCE(ri.refund_total, sr.refund_total) AS weight,
        ${netRefundSql(sql`sr.refund_total`, sql`s.vat`, sql`s.final_total`)} AS refunded
      FROM sale_refunds sr LEFT JOIN sales s ON s.id = sr.sale_id AND s.business_id = sr.business_id
      LEFT JOIN sale_refund_items ri ON ri.refund_id = sr.id AND ri.business_id = sr.business_id
      LEFT JOIN sale_items si ON si.id = ri.sale_item_id AND si.sale_id = s.id AND si.business_id = sr.business_id
      WHERE sr.business_id = ${businessId}${reportLocationFilter(sql`sr.location_id`, location)}
        AND sr.created_at >= ${start} AND sr.created_at < ${end}
    )
    SELECT created_at, variant_id, line_id AS sale_item_id, TRUE AS is_sale,
      COALESCE(snapshot, ROUND(header_revenue * cumulative / NULLIF(basis, 0), 2)
        - ROUND(header_revenue * (cumulative - weight) / NULLIF(basis, 0), 2), 0) AS revenue,
      COALESCE(cost, 0) AS cost, 0::numeric AS refunded, 0::numeric AS restocked
    FROM ranked
    UNION ALL
    SELECT created_at, variant_id, sale_item_id, FALSE, 0, 0, net_refund, COALESCE(restocked, 0)
    FROM (${allocatedRefundLinesSql}) refunds
  `;
}
