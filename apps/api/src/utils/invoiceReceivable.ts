import { sql } from "drizzle-orm";

/**
 * An invoice's receivable is separate from cash/provider payouts and the
 * customer's spendable store credit. Use qualified names even in single-table
 * Drizzle selects so a subquery never resolves an outer id to its own id.
 */
export function invoiceReceivableSql(alias: "s" | "sales") {
  const sale = sql.identifier(alias);
  const paid = sql<number>`coalesce((SELECT sum(sp.amount) FROM sale_payments sp
    WHERE sp.sale_id = ${sale}.id AND sp.business_id = ${sale}.business_id), 0)`;
  const writtenOff = sql<number>`coalesce((SELECT sum(w.amount) FROM receivable_write_offs w
    WHERE w.sale_id = ${sale}.id AND w.business_id = ${sale}.business_id AND w.reversal_journal_id IS NULL), 0)`;

  // Exchanges are settled at creation. Only additional tender has payment
  // rows on the replacement invoice. The remainder is funded by the return.
  const exchangeCredit = sql<number>`CASE WHEN ${sale}.exchange_of_sale_id IS NOT NULL
    THEN greatest(0, ${sale}.final_total - ${paid} - coalesce(${sale}.due_amount, 0)) ELSE 0 END`;

  function refundCredit(refundAlias: "sr" | "sale_refunds") {
    const refund = sql.identifier(refundAlias);
    // Migration 0122 defaulted older reductions to zero. Before the split a
    // refund reduced the stored due first. For unallocated historical rows
    // only, reconstruct that residual in id order, capped at each refund.
    return sql<number>`CASE
      WHEN ${refund}.receivable_reduction > 0 OR EXISTS (
        SELECT 1 FROM sale_refund_allocations a
        WHERE a.refund_id = ${refund}.id AND a.business_id = ${sale}.business_id
      ) THEN ${refund}.receivable_reduction
      WHEN ${sale}.exchange_of_sale_id IS NOT NULL OR ${sale}.due_amount IS NULL THEN 0
      ELSE least(coalesce(${refund}.refund_total, 0), greatest(0,
        ${sale}.final_total - ${sale}.due_amount - ${paid} - ${writtenOff}
        - coalesce((SELECT sum(CASE WHEN r.id < ${refund}.id AND r.receivable_reduction = 0
            AND NOT EXISTS (SELECT 1 FROM sale_refund_allocations a
              WHERE a.refund_id = r.id AND a.business_id = r.business_id)
          THEN r.refund_total ELSE r.receivable_reduction END)
          FROM sale_refunds r WHERE r.sale_id = ${sale}.id AND r.business_id = ${sale}.business_id), 0)
      )) END`;
  }

  const reduced = sql<number>`coalesce((SELECT sum(${refundCredit("sr")}) FROM sale_refunds sr
    WHERE sr.sale_id = ${sale}.id AND sr.business_id = ${sale}.business_id), 0)`;
  const outstanding = sql<number>`round(coalesce(${sale}.final_total, 0)
    - ${paid} - ${exchangeCredit} - ${reduced} - ${writtenOff}, 2)`;
  return { paid, writtenOff, reduced, exchangeCredit, outstanding, refundCredit };
}
