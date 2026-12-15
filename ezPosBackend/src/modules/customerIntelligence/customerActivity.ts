import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { activeWriteOffTotalSql } from "../finance/receivableWriteOffs.service.js";
import { attributedCustomerSql, identityJoinsSql } from "./customerAnalytics.js";

export async function getPaymentEvidence(businessId: number, locationId: number, customerId: number, timezone: string, today: string) {
  const result = await db.execute<{
    datedInvoices: number; overdueInvoices: number; overdueBalance: string;
    postedCollections: number; medianDaysToFirstCollection: number | null;
  }>(sql`
    WITH customer_sales AS MATERIALIZED (
      SELECT s.id, s.collection_due_date, s.purchase_date, s.final_total,
        greatest(s.final_total
          - coalesce((SELECT sum(p.amount) FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id), 0)
          - coalesce((SELECT sum(r.refund_total) FROM sale_refunds r WHERE r.business_id=s.business_id AND r.sale_id=s.id), 0)
          - ${activeWriteOffTotalSql(sql`s.id`, sql`s.business_id`)}, 0) AS outstanding
      FROM sales s WHERE s.business_id=${businessId} AND s.location_id=${locationId}
        AND s.customer_id=${customerId} AND s.status IN ('completed', 'refunded')
    ), collection_evidence AS (
      SELECT min(j.entry_date) - ((s.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date AS delay
      FROM customer_sales s
      JOIN sale_payments p ON p.business_id=${businessId} AND p.sale_id=s.id AND p.amount>0
      JOIN journal_entries j ON j.business_id=p.business_id AND j.source_id=p.id
        AND j.source_type='sale_due_collection' AND j.status='posted'
      WHERE j.entry_date <= ${today}::date
      GROUP BY s.id, s.purchase_date
    )
    SELECT count(*) FILTER (WHERE collection_due_date IS NOT NULL)::int AS "datedInvoices",
      count(*) FILTER (WHERE outstanding>0 AND collection_due_date<${today}::date)::int AS "overdueInvoices",
      coalesce(round(sum(outstanding) FILTER (WHERE collection_due_date<${today}::date) * 100), 0)::text AS "overdueBalance",
      (SELECT count(*)::int FROM collection_evidence WHERE delay>=0) AS "postedCollections",
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY delay) FROM collection_evidence WHERE delay>=0) AS "medianDaysToFirstCollection"
    FROM customer_sales
  `);
  const row = result.rows[0]!;
  return { ...row, overdueBalance: Number(row.overdueBalance) };
}

export async function getActivity(businessId: number, locationId: number, customerId: number) {
  const result = await db.execute<{ type: string; id: number; saleId: number; at: Date }>(sql`
    SELECT * FROM (
      (SELECT 'Purchase' AS type, s.id, s.id AS "saleId", s.created_at AS at FROM sales s ${identityJoinsSql}
       WHERE s.business_id=${businessId} AND s.location_id=${locationId} AND ${attributedCustomerSql}=${customerId}
         AND s.status IN ('completed','refunded') ORDER BY s.created_at DESC NULLS LAST LIMIT 20)
      UNION ALL
      (SELECT 'Refund', r.id, s.id, r.created_at FROM sale_refunds r
       JOIN sales s ON s.business_id=r.business_id AND s.id=r.sale_id ${identityJoinsSql}
       WHERE s.business_id=${businessId} AND s.location_id=${locationId} AND ${attributedCustomerSql}=${customerId}
         AND s.status IN ('completed','refunded') ORDER BY r.created_at DESC NULLS LAST LIMIT 20)
    ) events ORDER BY at DESC NULLS LAST, id DESC LIMIT 20
  `);
  return result.rows;
}
