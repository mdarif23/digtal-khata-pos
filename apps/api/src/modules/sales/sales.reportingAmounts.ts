import { sql, type SQL } from "drizzle-orm";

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
