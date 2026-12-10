import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { auditLog } from "../../db/schema/auditLog.js";
import { chartOfAccounts } from "../../db/schema/chartOfAccounts.js";
import { receivableWriteOffs, supplierInvoices } from "../../db/schema/financialLoss.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import type { caseSourceKinds } from "../../db/schema/lossPreventionCases.js";
import { purchases } from "../../db/schema/purchases.js";
import { registerReconciliations, registers, registerSessions } from "../../db/schema/registers.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { sales } from "../../db/schema/sales.js";
import { stockCountSessions } from "../../db/schema/stockCount.js";
import { assertLocationInScope } from "../../middleware/location.js";
import type { DbLike } from "../../services/audit.js";
import { ForbiddenError, NotFoundError } from "../../utils/handleError.js";

export type SourceKind = (typeof caseSourceKinds)[number];
export type CaseAccess = { businessId: number; actorId: number; locationIds: number[] | null; permissions: readonly string[] };
export const can = (scope: CaseAccess, permission: string) => scope.permissions.includes("*") || scope.permissions.includes(permission);

const permissions: Record<SourceKind, string> = {
  sale: "sales.view", sale_payment: "customers.view_ledger", refund: "sales.view", supplier_invoice: "purchases.view",
  stock_count: "inventory.adjust", register_reconciliation: "cash_register.view", inventory_movement: "inventory.view",
  receivable_write_off: "customers.view_ledger", transaction_audit: "audit.view",
};

const transactionPermissions: Record<string, string> = {
  sale: "sales.view", sale_payment: "sales.view", sale_refund_allocation: "sales.view", purchase: "purchases.view",
  supplier_invoice: "purchases.view", stock_count_session: "inventory.adjust", inventory_movement: "inventory.view",
  register_session: "cash_register.view", register_reconciliation: "cash_register.view", register_transaction: "cash_register.view",
};

type SourceData = { locationId: number | null; amount?: string | null; journalType?: string; saleId?: number | null; active?: boolean;
  reference?: string | null; stockAdjustment?: boolean; cashRecovery?: boolean; directJournalId?: number };

async function sourceRecord(tx: DbLike, businessId: number, type: SourceKind, id: number): Promise<SourceData | undefined> {
  switch (type) {
    case "sale": {
      const [row] = await tx.select({ locationId: sales.locationId, amount: sql<string | null>`${sales.finalTotal}::text`, saleId: sales.id, reference: sales.invoiceNumber })
        .from(sales).where(and(eq(sales.businessId, businessId), eq(sales.id, id)));
      return row && { ...row, journalType: "sale" };
    }
    case "sale_payment": {
      const [row] = await tx.select({ locationId: sales.locationId, amount: sql<string>`${salePayments.amount}::text`, saleId: sales.id })
        .from(salePayments).innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, salePayments.saleId)))
        .where(and(eq(salePayments.businessId, businessId), eq(salePayments.id, id)));
      return row && { ...row, journalType: "sale_due_collection" };
    }
    case "refund": {
      const [row] = await tx.select({ locationId: saleRefunds.locationId, amount: sql<string | null>`${saleRefunds.refundTotal}::text`, saleId: saleRefunds.saleId })
        .from(saleRefunds).where(and(eq(saleRefunds.businessId, businessId), eq(saleRefunds.id, id)));
      return row && { ...row, journalType: "sale_refund" };
    }
    case "supplier_invoice": {
      const [row] = await tx.select({ locationId: purchases.locationId, amount: sql<string>`${supplierInvoices.invoicedTotal}::text`, reference: supplierInvoices.invoiceNumber,
        active: sql<boolean>`${supplierInvoices.voidedAt} IS NULL` }).from(supplierInvoices)
        .innerJoin(purchases, and(eq(purchases.id, supplierInvoices.purchaseId), eq(purchases.businessId, businessId)))
        .where(and(eq(supplierInvoices.businessId, businessId), eq(supplierInvoices.id, id)));
      return row;
    }
    case "stock_count": {
      const [row] = await tx.select({ locationId: stockCountSessions.locationId, status: stockCountSessions.status })
        .from(stockCountSessions).where(and(eq(stockCountSessions.businessId, businessId), eq(stockCountSessions.id, id)));
      if (!row) return undefined;
      if (row.status !== "completed") return { locationId: row.locationId, active: false };
      const [valuation] = await tx.select({ amount: sql<string | null>`(
        SELECT round(sum(CASE WHEN jsonb_typeof(line->'shortageCost') = 'number'
          THEN (line->>'shortageCost')::numeric END), 2)::text
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${auditLog.metadata}->'variances') = 'array'
          THEN ${auditLog.metadata}->'variances' ELSE '[]'::jsonb END) AS variance(line)
      )` }).from(auditLog).where(and(eq(auditLog.businessId, businessId), eq(auditLog.locationId, row.locationId),
        eq(auditLog.entityId, id), eq(auditLog.entityType, "stock_count_session"), eq(auditLog.action, "stock_count.approved")))
        .orderBy(sql`${auditLog.id} DESC`).limit(1);
      return { locationId: row.locationId, amount: valuation?.amount ?? null, journalType: "stock_count" };
    }
    case "register_reconciliation": {
      const [row] = await tx.select({ locationId: registers.locationId, amount: sql<string>`greatest(-${registerReconciliations.difference}, 0)::text`, reference: registerReconciliations.kind,
        active: sql<boolean>`${registerReconciliations.kind} IN ('closing', 'recount')` })
        .from(registerReconciliations).innerJoin(registerSessions, and(eq(registerSessions.id, registerReconciliations.sessionId), eq(registerSessions.businessId, businessId)))
        .innerJoin(registers, and(eq(registers.id, registerSessions.registerId), eq(registers.businessId, businessId)))
        .where(and(eq(registerReconciliations.businessId, businessId), eq(registerReconciliations.id, id)));
      return row;
    }
    case "inventory_movement": {
      const [row] = await tx.select({ locationId: inventoryMovements.locationId }).from(inventoryMovements)
        .where(and(eq(inventoryMovements.businessId, businessId), eq(inventoryMovements.id, id)));
      return row;
    }
    case "receivable_write_off": {
      const [row] = await tx.select({ locationId: sales.locationId, amount: sql<string>`${receivableWriteOffs.amount}::text`, saleId: sales.id,
        active: sql<boolean>`${receivableWriteOffs.reversalJournalId} IS NULL` })
        .from(receivableWriteOffs).innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, receivableWriteOffs.saleId)))
        .where(and(eq(receivableWriteOffs.businessId, businessId), eq(receivableWriteOffs.id, id)));
      return row && { ...row, journalType: "receivable_write_off" };
    }
    case "transaction_audit": return undefined;
  }
}

export async function resolveCaseSource(tx: DbLike, scope: CaseAccess, caseLocationId: number | null, type: SourceKind, id: number) {
  if (!can(scope, "loss_prevention.case_evidence") || !can(scope, permissions[type])) throw new ForbiddenError("Source evidence permission is required.");
  let source: SourceData | undefined;
  if (type === "transaction_audit") {
    const stockAdjustment = sql<boolean>`${auditLog.entityType} = 'product_variant' AND ${auditLog.action} = 'stock.adjusted'`;
    const postedJournal = sql<boolean>`${auditLog.entityType} = 'journal_entry' AND ${auditLog.action} = 'finance.journal.posted'`;
    const [row] = await tx.select({ locationId: auditLog.locationId, entityType: auditLog.entityType, entityId: auditLog.entityId, stockAdjustment, postedJournal,
      amount: sql<string | null>`CASE WHEN ${stockAdjustment} AND jsonb_typeof(${auditLog.metadata}->'removedCost') = 'number'
        THEN round((${auditLog.metadata}->>'removedCost')::numeric, 2)::text END`,
    }).from(auditLog).where(and(eq(auditLog.businessId, scope.businessId), eq(auditLog.id, id),
      sql`(${inArray(auditLog.entityType, Object.keys(transactionPermissions))} OR (${stockAdjustment}) OR (${postedJournal}))`));
    if (row?.stockAdjustment && can(scope, "inventory.adjust") && can(scope, "products.view_cost")) {
      source = { locationId: row.locationId, stockAdjustment: true, amount: row.amount, reference: "Recorded stock removal" };
    } else if (row?.postedJournal && row.entityId && can(scope, "finance.journal.view")) {
      const [entry] = await tx.select({ id: journalEntries.id, reference: journalEntries.entryNo,
        locationId: sql<number | null>`CASE WHEN count(DISTINCT ${journalEntryLines.locationId}) = 1 AND bool_and(${journalEntryLines.locationId} IS NOT NULL)
          THEN min(${journalEntryLines.locationId}) END`,
        amount: sql<string>`coalesce(sum(${journalEntryLines.debit} - ${journalEntryLines.credit}) FILTER (WHERE ${chartOfAccounts.isCash}), 0)::numeric(14,2)::text`,
      }).from(journalEntries).innerJoin(journalEntryLines, and(eq(journalEntryLines.businessId, scope.businessId), eq(journalEntryLines.entryId, journalEntries.id)))
        .innerJoin(chartOfAccounts, and(eq(chartOfAccounts.businessId, scope.businessId), eq(chartOfAccounts.id, journalEntryLines.accountId)))
        .where(and(eq(journalEntries.businessId, scope.businessId), eq(journalEntries.id, row.entityId), isNull(journalEntries.sourceType),
          isNull(journalEntries.reversalOfEntryId), inArray(journalEntries.status, ["posted", "reversed"])))
        .groupBy(journalEntries.id, journalEntries.entryNo);
      if (entry) source = { ...entry, directJournalId: entry.id, cashRecovery: Number(entry.amount) > 0 };
    } else if (row && !row.stockAdjustment && !row.postedJournal && can(scope, transactionPermissions[row.entityType]!)) {
      source = { locationId: row.locationId };
    }
  } else {
    source = await sourceRecord(tx, scope.businessId, type, id);
  }
  if (!source || (caseLocationId !== null && source.locationId !== caseLocationId)) throw new NotFoundError("Case source not found.");
  assertLocationInScope(source.locationId, scope.locationIds);

  const journalIdentity = source.directJournalId ? eq(journalEntries.id, source.directJournalId)
    : source.journalType ? and(eq(journalEntries.sourceType, source.journalType), eq(journalEntries.sourceId, id)) : undefined;
  const linkedJournal = journalIdentity ? (await tx.select({ id: journalEntries.id, status: journalEntries.status })
    .from(journalEntries).where(and(eq(journalEntries.businessId, scope.businessId), journalIdentity, inArray(journalEntries.status, ["posted", "reversed"])))
    .orderBy(sql`(${journalEntries.status} = 'posted') DESC`, sql`${journalEntries.id} DESC`).limit(1))[0] : undefined;

  if (linkedJournal) {
    const lines = await tx.selectDistinct({ locationId: journalEntryLines.locationId }).from(journalEntryLines)
      .where(and(eq(journalEntryLines.businessId, scope.businessId), eq(journalEntryLines.entryId, linkedJournal.id)));
    for (const line of lines) {
      if (caseLocationId !== null && line.locationId !== caseLocationId) throw new ForbiddenError("The journal covers a different location.");
      assertLocationInScope(line.locationId, scope.locationIds);
    }
  }
  return { ...source, journal: linkedJournal ?? null };
}
