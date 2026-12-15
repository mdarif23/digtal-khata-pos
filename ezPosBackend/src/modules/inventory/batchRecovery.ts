import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";

/** Event months are business-local. Later refunds restate the original offer cohort. */
export async function recoveryReport(business: number, scope: ReportLocationScope | undefined) {
  const result = await db.execute(sql`
    WITH clock AS (
      SELECT timezone,currency,(now() AT TIME ZONE timezone)::date AS today FROM businesses WHERE id=${business}
    ), layers AS MATERIALIZED (
      SELECT b.id,b.batch_number,b.expiry_date,sp.id AS supplier_id,sp.name AS supplier,
        b.expiry_date-(rr.created_at AT TIME ZONE clock.timezone)::date AS shelf_days
      FROM inventory_batches b CROSS JOIN clock
      LEFT JOIN purchase_items i ON i.business_id=b.business_id AND i.id=b.purchase_item_id
      LEFT JOIN purchases p ON p.business_id=b.business_id AND p.id=i.purchase_id AND p.location_id=b.location_id
      LEFT JOIN suppliers sp ON sp.id=p.supplier_id AND sp.business_id=b.business_id
      LEFT JOIN purchase_receiving_records rr ON rr.business_id=b.business_id AND rr.location_id=b.location_id AND rr.id=b.receiving_record_id
      WHERE b.business_id=${business} ${reportLocationFilter(sql`b.location_id`,scope)}
    ), credits AS (
      SELECT r.*,SUM(amount) OVER (PARTITION BY return_id) AS allocated
      FROM inventory_batch_reviews r WHERE business_id=${business} AND kind='credit'
    ), flows AS (
      SELECT e.batch_id,e.created_at,ROUND(e.quantity::numeric*e.unit_cost,2) AS loss,
        0::numeric AS credit,0::numeric AS revenue,0::numeric AS profit,0::numeric AS reduction,0::numeric AS units,false AS mismatch
      FROM inventory_batch_quality_events e WHERE e.business_id=${business} AND e.action='dispose'
      UNION ALL
      SELECT c.batch_id,c.created_at,0,c.amount,0,0,0,0,
        c.allocated<>p.total_amount OR c.allocated<>(SELECT COALESCE(SUM(l.credit),0) FROM supplier_ledger l
          WHERE l.business_id=c.business_id AND l.supplier_id=p.supplier_id AND l.transaction_type='PURCHASE_RETURN' AND l.reference_id=c.return_id)
      FROM credits c JOIN purchase_returns p ON p.business_id=c.business_id AND p.id=c.return_id
      UNION ALL
      SELECT m.batch_id,a.created_at,0,0,net.value,net.value-k.qty*a.unit_cost,
        k.qty*(m.list_price-m.offer_price),k.qty,false
      FROM batch_markdown_allocations a JOIN inventory_batch_markdowns m ON m.id=a.markdown_id AND m.business_id=a.business_id
      JOIN sale_items i ON i.id=a.sale_item_id AND i.business_id=a.business_id
      JOIN sales s ON s.id=i.sale_id AND s.business_id=a.business_id AND s.status='completed'
      CROSS JOIN LATERAL (SELECT GREATEST(0,a.quantity-COALESCE(SUM(r.quantity),0))::numeric AS qty
        FROM sale_refund_items r WHERE r.business_id=a.business_id AND r.sale_item_id=i.id) k
      CROSS JOIN LATERAL (SELECT ROUND(a.net_revenue*k.qty/a.quantity::numeric,2) AS value) net
      WHERE a.business_id=${business} AND k.qty>0
    ), monthly AS (
      SELECT to_char(f.created_at AT TIME ZONE clock.timezone,'YYYY-MM') AS month,
        SUM(loss) AS disposal, SUM(credit) AS credit, SUM(revenue) AS revenue, ROUND(SUM(profit),2) AS profit,
        ROUND(SUM(reduction),2) AS reduction,SUM(units) AS units,BOOL_OR(mismatch) AS mismatch
      FROM flows f JOIN layers b ON b.id=f.batch_id CROSS JOIN clock
      WHERE (f.created_at AT TIME ZONE clock.timezone)::date>=date_trunc('month',clock.today)-interval '11 months'
      GROUP BY 1
    ), by_supplier AS (
      SELECT b.supplier_id,b.supplier,COUNT(*) AS batches,COUNT(b.shelf_days) AS measured,
        ROUND(AVG(b.shelf_days),1) AS days,COALESCE(SUM(f.loss),0) AS disposal,COALESCE(SUM(f.credit),0) AS credit
      FROM layers b LEFT JOIN (SELECT batch_id,SUM(loss) AS loss,SUM(credit) AS credit FROM flows GROUP BY batch_id) f ON f.batch_id=b.id
      WHERE b.supplier_id IS NOT NULL GROUP BY b.supplier_id,b.supplier
    ), latest AS (
      SELECT DISTINCT ON (batch_id) * FROM inventory_batch_reviews
      WHERE business_id=${business} AND kind IN ('claim','withdraw') ORDER BY batch_id,id DESC
    ), outstanding AS (
      SELECT b.id,b.batch_number AS batch,b.supplier,r.due_on AS due,r.quantity-COALESCE(SUM(c.quantity),0) AS remaining
      FROM latest r JOIN layers b ON b.id=r.batch_id LEFT JOIN credits c ON c.batch_id=r.batch_id AND c.id>r.id
      WHERE r.kind='claim' GROUP BY b.id,b.batch_number,b.supplier,r.due_on,r.quantity
      HAVING r.quantity-COALESCE(SUM(c.quantity),0)>0.00000001
    )
    SELECT currency,today::text,
      COALESCE((SELECT jsonb_agg(m ORDER BY month DESC) FROM monthly m),'[]') AS months,
      COALESCE((SELECT jsonb_agg(b ORDER BY batches DESC,supplier_id) FROM by_supplier b),'[]') AS suppliers,
      COALESCE((SELECT jsonb_agg(c ORDER BY due,id) FROM outstanding c),'[]') AS claims
    FROM clock`);
  return result.rows[0];
}
