import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";

// Shared source events for the supplier ledger and every supplier financial
// rollup. Advance allocations already appear as signed purchase payments.
export function supplierLedgerFacts(businessId: number, scope: { supplierId?: number; locationId?: ReportLocationScope | undefined } = {}) {
  return sql`
    WITH scoped_purchases AS (
      SELECT p.* FROM purchases p WHERE p.business_id=${businessId}
        ${scope.supplierId === undefined ? sql`` : sql`AND p.supplier_id=${scope.supplierId}`}
        ${reportLocationFilter(sql`p.location_id`, scope.locationId)}
    ), supplier_events AS (
      SELECT p.id AS purchase_id, 'purchase'::text AS kind, p.purchase_date AT TIME ZONE 'UTC' AS event_at,
        p.purchase_order_number::text AS reference, 'Purchase invoice'::text AS description, p.total_amount AS amount,
        p.id AS related_id, false AS advance
      FROM scoped_purchases p
      UNION ALL
      SELECT p.id, 'payment', pay.payment_date AT TIME ZONE 'UTC',
        coalesce(pay.external_reference, 'PAY-' || pay.id),
        CASE WHEN pay.is_advance_allocation AND pay.amount < 0 THEN 'Advance allocation reversed'
             WHEN pay.is_advance_allocation THEN 'Supplier advance applied'
             ELSE 'Payment made (' || pay.method || ')' END,
        -pay.amount, pay.id, pay.is_advance_allocation
      FROM scoped_purchases p JOIN purchase_payments pay ON pay.purchase_id=p.id AND pay.business_id=p.business_id
      UNION ALL
      SELECT p.id, 'return', r.return_date AT TIME ZONE 'UTC', 'RET-' || r.id, 'Purchase return', -r.total_amount, r.id, false
      FROM scoped_purchases p JOIN purchase_returns r ON r.purchase_id=p.id AND r.business_id=p.business_id
        AND r.supplier_id IS NOT DISTINCT FROM p.supplier_id AND r.status='completed'
      UNION ALL
      SELECT p.id, 'cancellation', d.resolved_at, 'CAN-' || d.id, 'Cancelled outstanding quantity',
        -ROUND((i.quantity*i.unit_cost-i.discount+i.tax)*d.quantity/NULLIF(i.quantity,0),2), d.id, false
      FROM scoped_purchases p JOIN purchase_discrepancies d ON d.purchase_id=p.id AND d.business_id=p.business_id
        AND d.type='shortage' AND d.resolution='cancel' AND d.status='resolved' AND d.resolved_at IS NOT NULL
      JOIN purchase_items i ON i.id=d.purchase_item_id AND i.purchase_id=p.id AND i.business_id=p.business_id
    )`;
}

export async function readSupplierLedgerEvents(db: DbLike, businessId: number, supplierId: number) {
  const { rows } = await db.execute<{
    type: "purchase" | "payment" | "return" | "cancellation";
    transactionDate: Date; reference: string; description: string; debit: number; credit: number; relatedId: number;
  }>(sql`
    ${supplierLedgerFacts(businessId, { supplierId })}
    SELECT kind AS type,event_at AS "transactionDate",reference,description,
      greatest(0,amount)::float8 AS debit,greatest(0,-amount)::float8 AS credit,related_id AS "relatedId"
    FROM supplier_events WHERE amount IS NOT NULL
  `);
  return rows;
}
