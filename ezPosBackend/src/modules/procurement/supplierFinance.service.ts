import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { supplierCreditLimits } from "../../db/schema/supplierRisk.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { NotFoundError } from "../../utils/handleError.js";
import { supplierLedgerFacts } from "../dueManagement/supplierLedgerFacts.js";

export type SupplierScope = { businessId: number; locationId: number; supplierId: number };
export type SupplierActor = SupplierScope & { actorUserId: number };

export async function getSupplierContext(tx: DbLike, scope: SupplierScope) {
  const { rows: [supplier] } = await tx.execute<{
    name: string; currency: string; today: string; timezone: string; ledgerActive: boolean;
    paymentTermDays: number | null; advancePaymentPercent: number | null;
  }>(sql`
    SELECT s.name,b.currency,b.timezone,(now() AT TIME ZONE b.timezone)::date::text AS today,
      (b.ledger_activated_at IS NOT NULL) AS "ledgerActive",
      terms.payment_term_days AS "paymentTermDays",terms.advance_payment_percent::float8 AS "advancePaymentPercent"
    FROM suppliers s JOIN businesses b ON b.id=s.business_id
    LEFT JOIN supplier_commercial_terms terms ON terms.business_id=s.business_id AND terms.supplier_id=s.id
    WHERE s.business_id=${scope.businessId} AND s.id=${scope.supplierId}
  `);
  if (!supplier) throw new NotFoundError("Supplier not found.");
  return supplier;
}

export function supplierFinancialFacts(scope: { businessId: number; locationId: number; supplierId?: number }, allLocations: boolean) {
  const { businessId, supplierId, locationId } = scope;
  return sql`
    ${supplierLedgerFacts(businessId, { ...(supplierId === undefined ? {} : { supplierId }), ...(allLocations ? {} : { locationId }) })},
    movements AS (
      SELECT e.purchase_id,p.supplier_id,p.currency,p.status,p.purchase_order_number,
        SUM(amount) FILTER(WHERE kind='purchase') AS gross,
        -COALESCE(SUM(amount) FILTER(WHERE kind='return'),0) AS returns,
        -COALESCE(SUM(amount) FILTER(WHERE kind='cancellation'),0) AS cancelled,
        -COALESCE(SUM(amount) FILTER(WHERE kind='payment' AND NOT advance),0) AS paid,
        -COALESCE(SUM(amount) FILTER(WHERE kind='payment' AND advance),0) AS applied_advance,
        SUM(amount) AS balance
      FROM supplier_events e JOIN scoped_purchases p ON p.id=e.purchase_id
      WHERE e.event_at <= statement_timestamp()
      GROUP BY e.purchase_id,p.supplier_id,p.currency,p.status,p.purchase_order_number
    ), obligations AS (
      SELECT m.*,
        CASE WHEN i.count=1 AND i.reviewed AND i.clean AND i.invoice_total=m.gross-m.cancelled THEN i.due_date END AS due_date,
        CASE WHEN i.count=1 THEN i.invoice_number END AS invoice_number,
        disputed.active AS disputed,
        CASE WHEN disputed.active THEN 'disputed'
          WHEN i.count>1 THEN 'multiple_invoices'
          WHEN i.count=0 OR NOT i.reviewed THEN 'unreviewed'
          WHEN NOT i.clean OR i.invoice_total<>m.gross-m.cancelled THEN 'invoice_mismatch'
          WHEN i.due_date IS NULL THEN 'no_due_date'
          ELSE NULL END AS aging_gap
      FROM movements m
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS count, bool_and(reviewed_at IS NOT NULL) AS reviewed,
          bool_and(COALESCE(match_snapshot->'issues'='[]'::jsonb AND
            (match_snapshot->>'verifiedTotal')::numeric=invoiced_total,false)) AS clean,
          MAX(invoiced_total) AS invoice_total, MAX(due_date) AS due_date, MAX(invoice_number) AS invoice_number
        FROM supplier_invoices WHERE business_id=${businessId} AND supplier_id=m.supplier_id
          AND purchase_id=m.purchase_id AND voided_at IS NULL
      ) i ON true
      CROSS JOIN LATERAL (
        SELECT EXISTS (SELECT 1 FROM supplier_issues issue
          WHERE issue.business_id=${businessId} AND issue.supplier_id=m.supplier_id AND issue.purchase_id=m.purchase_id
          AND issue.category IN ('payment_dispute','incorrect_invoice','price_discrepancy','missing_credit')
          AND issue.status NOT IN ('resolved','closed_without_resolution')) AS active
      ) disputed
    )`;
}

export async function readSupplierCredit(tx: DbLike, scope: SupplierScope, currency: string) {
  const [limit] = await tx.select({ amount: supplierCreditLimits.amount, currency: supplierCreditLimits.currency })
    .from(supplierCreditLimits)
    .where(and(eq(supplierCreditLimits.businessId, scope.businessId), eq(supplierCreditLimits.supplierId, scope.supplierId)));
  const { rows: [result] } = await tx.execute<{
    exposure: number; uncertain: number; pendingOrders: number; otherCurrencyOrders: number; available: number | null; utilization: number | null; aboveLimit: number | null;
  }>(sql`
    ${supplierFinancialFacts(scope, true)}, totals AS (
      SELECT COALESCE(SUM(balance) FILTER(WHERE currency=${currency} AND balance>0 AND status='received'),0) AS exposure,
        COALESCE(SUM(balance) FILTER(WHERE currency=${currency} AND balance>0 AND status='partially_received'),0) AS uncertain,
        COALESCE(SUM(balance) FILTER(WHERE currency=${currency} AND balance>0 AND status='ordered'),0) AS pending,
        COUNT(*) FILTER(WHERE currency IS DISTINCT FROM ${currency} AND balance>0)::int AS other_currency_orders
      FROM obligations
    ), cap AS (SELECT ${limit?.currency === currency ? limit.amount : null}::numeric AS amount)
    SELECT exposure::float8,uncertain::float8,pending::float8 AS "pendingOrders",other_currency_orders AS "otherCurrencyOrders",
      (CASE WHEN amount IS NOT NULL AND uncertain=0 AND other_currency_orders=0 THEN greatest(0,amount-exposure) END)::float8 AS available,
      (CASE WHEN amount>0 AND uncertain=0 AND other_currency_orders=0 THEN round(exposure/amount*100,2) END)::float8 AS utilization,
      (CASE WHEN amount IS NOT NULL THEN greatest(0,exposure-amount) END)::float8 AS "aboveLimit"
    FROM totals CROSS JOIN cap
  `);
  return { ...result!, limit: limit?.amount ?? null, limitCurrency: limit?.currency ?? null, currency };
}

export async function readOverduePayables(tx: DbLike, scope: SupplierScope, currency: string, today: string) {
  const { rows: [row] } = await tx.execute<{ amount: number; orders: number }>(sql`
    ${supplierFinancialFacts(scope, false)}
    SELECT COALESCE(SUM(balance),0)::float8 AS amount,COUNT(*)::int AS orders FROM obligations
    WHERE currency=${currency} AND aging_gap IS NULL AND due_date<${today}::date AND balance>0
  `);
  return row!;
}

export async function readSupplierFinance(tx: DbLike, scope: SupplierScope, creditAccess: boolean) {
  const supplier = await getSupplierContext(tx, scope);
  const { businessId, locationId, supplierId } = scope;
  const facts = supplierFinancialFacts(scope, false);
  const { rows: balances } = await tx.execute<{
    currency: string | null; gross: number; net: number; returns: number; cancelled: number; paid: number;
    appliedAdvance: number; outstanding: number; creditBalance: number; ledgerBalance: number; orderedOutstanding: number; disputed: number;
  }>(sql`
    ${facts}
    SELECT currency,SUM(gross)::float8 AS gross,SUM(gross-returns-cancelled)::float8 AS net,
      SUM(returns)::float8 AS returns,SUM(cancelled)::float8 AS cancelled,SUM(paid)::float8 AS paid,
      SUM(applied_advance)::float8 AS "appliedAdvance",SUM(greatest(0,balance))::float8 AS outstanding,
      SUM(greatest(0,-balance))::float8 AS "creditBalance",SUM(balance)::float8 AS "ledgerBalance",
      COALESCE(SUM(balance) FILTER(WHERE status='ordered' AND balance>0),0)::float8 AS "orderedOutstanding",
      COALESCE(SUM(balance) FILTER(WHERE disputed AND balance>0),0)::float8 AS disputed
    FROM obligations GROUP BY currency ORDER BY currency NULLS LAST
  `);
  const { rows: aging } = await tx.execute<{ bucket: string; amount: number; count: number }>(sql`
    ${facts}, ages AS (
      SELECT balance, CASE WHEN aging_gap IS NOT NULL THEN aging_gap
        WHEN due_date=${supplier.today}::date THEN 'due_today'
        WHEN due_date<=${supplier.today}::date+7 AND due_date>${supplier.today}::date THEN 'due_7'
        WHEN due_date<=${supplier.today}::date+30 AND due_date>${supplier.today}::date THEN 'due_30'
        WHEN due_date>${supplier.today}::date THEN 'later'
        WHEN due_date>=${supplier.today}::date-30 THEN 'late_30'
        WHEN due_date>=${supplier.today}::date-60 THEN 'late_60'
        WHEN due_date>=${supplier.today}::date-90 THEN 'late_90'
        ELSE 'late_older' END AS bucket
      FROM obligations WHERE currency=${supplier.currency} AND balance>0
    )
    SELECT bucket,SUM(balance)::float8 AS amount,COUNT(*)::int AS count FROM ages GROUP BY bucket
  `);
  const { rows: orders } = await tx.execute<{
    purchaseId: number; orderNumber: string; invoiceNumber: string | null; dueDate: string | null; amount: number; agingGap: string | null;
  }>(sql`
    ${facts}
    SELECT purchase_id AS "purchaseId",purchase_order_number AS "orderNumber",invoice_number AS "invoiceNumber",
      CASE WHEN aging_gap IS NULL THEN due_date::text END AS "dueDate",balance::float8 AS amount,aging_gap AS "agingGap"
    FROM obligations WHERE currency=${supplier.currency} AND balance>0
    ORDER BY (aging_gap IS NOT NULL),due_date NULLS LAST,purchase_id LIMIT 30
  `);
  const { rows: advances } = await tx.execute<{ currency: string | null; paid: number; unapplied: number }>(sql`
    SELECT cash.currency,SUM(cash.amount)::float8 AS paid,
      SUM(cash.amount-COALESCE(applied.amount,0))::float8 AS unapplied
    FROM supplier_advances cash
    LEFT JOIN LATERAL (
      SELECT SUM(a.amount) AS amount FROM supplier_advance_allocations a
      WHERE a.business_id=cash.business_id AND a.advance_id=cash.id AND a.reversal_journal_id IS NULL
    ) applied ON true
    WHERE cash.business_id=${businessId} AND cash.location_id=${locationId} AND cash.supplier_id=${supplierId}
      AND cash.reversal_journal_id IS NULL
    GROUP BY cash.currency ORDER BY cash.currency NULLS LAST
  `);
  const { rows: [paymentTiming] } = await tx.execute<{ averageDays: number | null; count: number }>(sql`
    ${supplierLedgerFacts(businessId, { supplierId, locationId })}, eligible_payments AS (
      SELECT (e.event_at AT TIME ZONE ${supplier.timezone})::date -
        ((p.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${supplier.timezone})::date AS days
      FROM supplier_events e JOIN scoped_purchases p ON p.id=e.purchase_id
      WHERE e.kind='payment' AND NOT e.advance AND e.amount<0 AND e.event_at<=statement_timestamp()
    )
    SELECT ROUND(AVG(days),1)::float8 AS "averageDays", COUNT(*)::int AS count
    FROM eligible_payments WHERE days>=0
  `);
  let attributedGeneralLedger: number | null = null;
  if (supplier.ledgerActive) {
    const { rows: [result] } = await tx.execute<{ balance: number | null }>(sql`
      ${facts}, sources AS (
        SELECT 'purchase_receive' AS kind,r.id FROM purchase_receiving_records r
          JOIN scoped_purchases p ON p.id=r.purchase_id AND p.business_id=r.business_id AND p.currency=${supplier.currency}
        UNION ALL
        SELECT 'purchase_payment',pay.id FROM purchase_payments pay
          JOIN scoped_purchases p ON p.id=pay.purchase_id AND p.business_id=pay.business_id AND p.currency=${supplier.currency}
        UNION ALL
        SELECT 'purchase_return',r.related_id FROM supplier_events r
          JOIN scoped_purchases p ON p.id=r.purchase_id AND p.currency=${supplier.currency} WHERE r.kind='return'
        UNION ALL
        SELECT 'supplier_advance_allocation',a.id FROM supplier_advance_allocations a
          JOIN scoped_purchases p ON p.id=a.purchase_id AND p.business_id=a.business_id AND p.currency=${supplier.currency}
      )
      SELECT SUM(l.credit-l.debit)::float8 AS balance
      FROM sources s
      JOIN journal_entries origin ON origin.business_id=${businessId} AND origin.source_type=s.kind AND origin.source_id=s.id
      JOIN journal_entries e ON e.business_id=origin.business_id AND (e.id=origin.id OR e.reversal_of_entry_id=origin.id)
      JOIN journal_entry_lines l ON l.entry_id=e.id AND l.business_id=e.business_id
      JOIN chart_of_accounts a ON a.id=l.account_id AND a.business_id=l.business_id AND a.code='2010'
      WHERE e.status IN ('posted','reversed') AND origin.reversal_of_entry_id IS NULL AND e.entry_date<=${supplier.today}::date
    `);
    attributedGeneralLedger = result?.balance ?? null;
  }
  const credit = creditAccess ? await readSupplierCredit(tx, scope, supplier.currency) : null;
  const terms = { paymentTermDays: supplier.paymentTermDays, advancePaymentPercent: supplier.advancePaymentPercent };
  return { currency: supplier.currency, today: supplier.today, balances, advances, aging, orders,
    attributedGeneralLedger, paymentTiming: paymentTiming!, terms, credit };
}

export function setSupplierCreditLimit(scope: SupplierActor, amount: number | null, reason: string) {
  return db.transaction(async (tx) => {
    // Serialize updates with the same supplier row used by commercial terms.
    await tx.execute(sql`SELECT id FROM suppliers WHERE business_id=${scope.businessId} AND id=${scope.supplierId} FOR UPDATE`);
    const { currency } = await getSupplierContext(tx, scope);
    const filter = and(eq(supplierCreditLimits.businessId, scope.businessId), eq(supplierCreditLimits.supplierId, scope.supplierId));
    const [previous] = await tx.select().from(supplierCreditLimits).where(filter);
    if (amount === null) {
      await tx.delete(supplierCreditLimits).where(filter);
    } else {
      await tx.insert(supplierCreditLimits).values({ businessId: scope.businessId, supplierId: scope.supplierId, currency, amount })
        .onConflictDoUpdate({ target: supplierCreditLimits.supplierId, set: { currency, amount, updatedAt: new Date() } });
    }
    await recordAuditInTx(tx, { businessId: scope.businessId, locationId: scope.locationId, actorUserId: scope.actorUserId,
      entityType: "supplier", entityId: scope.supplierId, action: "supplier.credit_limit.updated",
      beforeState: { amount: previous?.amount ?? null, currency: previous?.currency ?? null },
      afterState: { amount, currency }, metadata: { reason } });
    return { amount, currency };
  });
}
