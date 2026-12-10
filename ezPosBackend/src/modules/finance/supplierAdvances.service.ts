import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { supplierAdvances, supplierAdvanceAllocations } from "../../db/schema/financialLoss.js";
import { purchasePayments } from "../../db/schema/purchasePayments.js";
import { purchases } from "../../db/schema/purchases.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { businesses } from "../../db/schema/businesses.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { postJournalEntry, resolveCashAccountForMethod, reverseFinancialLossJournalInTx } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { recordSupplierAdvanceCashInTx } from "../cashRegisters/cashRegisters.service.js";
import { getPurchaseCancelledValueInTx, getPurchaseReturnedValueInTx } from "../purchases/outstandingResolution.service.js";
import { calculatePayments, calculatePaymentStatus } from "../purchases/receive/receive.calculations.js";
import { getPurchaseReceivedAmountInTx } from "../purchases/receive/receive.service.js";
import { assertNewSupplierReference, assertReviewedInvoiceCoverage, financialLossPolicy, lockFinancialRequest, requireFinancialApproval } from "./financialLossPolicy.js";

type Scope = { businessId: number; actorId: number; locationId: number; locationIds: number[] | null };
type Advance = typeof supplierAdvances.$inferSelect;
type RecordAdvance = { requestId: string; supplierId: number; amount: number; method: Advance["method"];
  reason: string; externalReference?: string | undefined; approvalToken?: string | undefined };
type AllocateAdvance = { requestId: string; purchaseId: number; amount: number; approvalToken?: string | undefined };

async function lockedAdvance(tx: Tx, scope: Scope, advanceId: number) {
  const [advance] = await tx.select().from(supplierAdvances)
    .where(and(eq(supplierAdvances.id, advanceId), eq(supplierAdvances.businessId, scope.businessId))).for("update");
  if (!advance) throw new NotFoundError("Supplier advance not found.");
  assertLocationInScope(advance.locationId, scope.locationIds);
  return advance;
}

async function lockedPurchase(tx: Tx, scope: Scope, purchaseId: number, advance: Advance) {
  const [purchase] = await tx.select().from(purchases)
    .where(and(eq(purchases.id, purchaseId), eq(purchases.businessId, scope.businessId))).for("update");
  if (!purchase) throw new NotFoundError("Purchase not found.");
  assertLocationInScope(purchase.locationId, scope.locationIds);
  if (purchase.supplierId !== advance.supplierId) throw new ConflictError("The purchase and advance must have the same supplier.");
  return purchase;
}

async function outstandingAdvance(tx: Tx, advance: Advance) {
  const [row] = await tx.select({ applied: sql<number>`coalesce(sum(${supplierAdvanceAllocations.amount}), 0)::float8` })
    .from(supplierAdvanceAllocations).where(and(eq(supplierAdvanceAllocations.advanceId, advance.id),
      eq(supplierAdvanceAllocations.businessId, advance.businessId), isNull(supplierAdvanceAllocations.reversalJournalId)));
  return roundMoney(advance.amount - (row?.applied ?? 0));
}

export async function listSupplierAdvances(scope: Scope, supplierId?: number) {
  if (scope.locationIds?.length === 0) return [];
  const rows = await db.select({
    advance: supplierAdvances, supplierName: suppliers.name,
    amountApplied: sql<number>`coalesce((select sum(a.amount) from supplier_advance_allocations a
      where a.business_id = supplier_advances.business_id and a.advance_id = supplier_advances.id and a.reversal_journal_id is null), 0)::float8`,
  }).from(supplierAdvances).innerJoin(suppliers, and(eq(suppliers.id, supplierAdvances.supplierId), eq(suppliers.businessId, supplierAdvances.businessId)))
    .where(and(eq(supplierAdvances.businessId, scope.businessId),
      scope.locationIds ? inArray(supplierAdvances.locationId, scope.locationIds) : undefined,
      supplierId ? eq(supplierAdvances.supplierId, supplierId) : undefined))
    .orderBy(desc(supplierAdvances.id)).limit(50);
  const ids = rows.map(({ advance }) => advance.id);
  const allocations = ids.length ? await db.select({ id: supplierAdvanceAllocations.id, advanceId: supplierAdvanceAllocations.advanceId,
    purchaseId: supplierAdvanceAllocations.purchaseId, amount: supplierAdvanceAllocations.amount, reversalJournalId: supplierAdvanceAllocations.reversalJournalId,
  }).from(supplierAdvanceAllocations).innerJoin(purchases, and(eq(purchases.id, supplierAdvanceAllocations.purchaseId),
    eq(purchases.businessId, supplierAdvanceAllocations.businessId))).where(and(
    eq(supplierAdvanceAllocations.businessId, scope.businessId), inArray(supplierAdvanceAllocations.advanceId, ids),
    scope.locationIds ? inArray(purchases.locationId, scope.locationIds) : undefined,
  )).orderBy(desc(supplierAdvanceAllocations.id)).limit(250) : [];
  return rows.map(({ advance, supplierName, amountApplied }) => ({
    id: advance.id, supplierId: advance.supplierId, supplierName, amount: advance.amount,
    amountRemaining: advance.reversalJournalId ? 0 : roundMoney(advance.amount - amountApplied),
    method: advance.method, reason: advance.reason, externalReference: advance.externalReference,
    journalId: advance.journalId, reversed: advance.reversalJournalId !== null,
    createdAt: advance.createdAt, allocations: allocations.filter((row) => row.advanceId === advance.id),
  }));
}

export function recordSupplierAdvance(scope: Scope, input: RecordAdvance) {
  return db.transaction(async (tx) => {
    const { businessId, actorId, locationId } = scope;
    const amount = roundMoney(input.amount);
    const externalReference = input.externalReference ?? null;
    const identity = { supplierId: input.supplierId, locationId, amount, method: input.method, externalReference, reason: input.reason };
    const payloadHash = sha256OfJson(identity);
    await lockFinancialRequest(tx, businessId, "supplier-advance", input.requestId);
    const [prior] = await tx.select().from(supplierAdvances)
      .where(and(eq(supplierAdvances.businessId, businessId), eq(supplierAdvances.requestId, input.requestId)));
    if (prior) {
      assertLocationInScope(prior.locationId, scope.locationIds);
      if (prior.payloadHash !== payloadHash || prior.actorId !== actorId) throw new ConflictError("This request was already used with different details.");
      return prior;
    }
    const [supplier] = await tx.select({ id: suppliers.id, currency: businesses.currency }).from(suppliers)
      .innerJoin(businesses, eq(businesses.id, suppliers.businessId))
      .where(and(eq(suppliers.businessId, businessId), eq(suppliers.id, input.supplierId)));
    if (!supplier) throw new NotFoundError("Supplier not found.");
    if (input.method !== "cash" && externalReference === null) throw new BadRequestError("Enter the transfer or payment reference.");
    await assertNewSupplierReference(tx, businessId, input.method, externalReference);
    const approval = await requireFinancialApproval(tx, scope, "purchase.disbursement",
      { type: "advance", ...identity, requestId: input.requestId }, input.approvalToken);
    const [row] = await tx.insert(supplierAdvances).values({
      ...identity, businessId, currency: supplier.currency, requestId: input.requestId, payloadHash, actorId, approvalId: approval.id,
    }).returning();
    if (!row) throw new Error("Supplier advance insert returned no row.");
    const { account } = await resolveCashAccountForMethod(tx, businessId, input.method === "cash" ? "cash" : "bank");
    const { entry } = await postJournalEntry(tx, {
      businessId, actorUserId: actorId, memo: `Supplier advance #${row.id}`, sourceType: "supplier_advance", sourceId: row.id,
      cashFlowCategory: "operating", lines: [{ accountCode: "1070", debit: amount, locationId }, { accountId: account.id, credit: amount, locationId }],
    });
    await tx.update(supplierAdvances).set({ journalId: entry.id }).where(eq(supplierAdvances.id, row.id));
    if (input.method === "cash") await recordSupplierAdvanceCashInTx(tx, { businessId, userId: actorId, locationId, amount, advanceId: row.id, reversal: false });
    await recordAuditInTx(tx, {
      businessId, actorUserId: actorId, locationId, entityType: "supplier_advance", entityId: row.id,
      action: "purchase.supplier_advance_recorded", approvalId: approval.id, metadata: { supplierId: supplier.id, amount, journalId: entry.id },
    });
    return { ...row, journalId: entry.id };
  });
}

export function allocateSupplierAdvance(scope: Scope, advanceId: number, input: AllocateAdvance) {
  return db.transaction(async (tx) => {
    const { businessId, actorId } = scope;
    const amount = roundMoney(input.amount);
    const identity = { advanceId, purchaseId: input.purchaseId, amount };
    const payloadHash = sha256OfJson(identity);
    await lockFinancialRequest(tx, businessId, "supplier-advance-allocation", input.requestId);
    const advance = await lockedAdvance(tx, scope, advanceId);
    const purchase = await lockedPurchase(tx, scope, input.purchaseId, advance);
    const [prior] = await tx.select().from(supplierAdvanceAllocations)
      .where(and(eq(supplierAdvanceAllocations.businessId, businessId), eq(supplierAdvanceAllocations.requestId, input.requestId)));
    if (prior) {
      if (prior.payloadHash !== payloadHash || prior.actorId !== actorId) throw new ConflictError("This request was already used with different details.");
      return prior;
    }
    if (advance.reversalJournalId || amount > await outstandingAdvance(tx, advance)) throw new ConflictError("The advance has insufficient unapplied funds.");
    const receivedAmount = await getPurchaseReceivedAmountInTx(tx, businessId, purchase.id);
    const cancelledAmount = await getPurchaseCancelledValueInTx(tx, businessId, purchase.id);
    const returnedAmount = await getPurchaseReturnedValueInTx(tx, businessId, purchase.id);
    const updated = calculatePayments({ paidAmount: purchase.paidAmount, paymentAmount: amount, totalAmount: purchase.totalAmount,
      receivedAmount, cancelledAmount, returnedAmount });
    const policy = await financialLossPolicy(businessId, tx);
    if (policy?.requireReviewedInvoice) await assertReviewedInvoiceCoverage(tx, businessId, purchase.id, updated.updatedPaidAmount);
    const approval = amount >= (policy?.supplierPaymentApprovalAmount ?? Infinity) ? await requireFinancialApproval(tx,
      { ...scope, locationId: purchase.locationId }, "purchase.disbursement",
      { type: "allocation", ...identity, requestId: input.requestId, paidBefore: purchase.paidAmount }, input.approvalToken) : null;
    const [payment] = await tx.insert(purchasePayments).values({
      businessId, purchaseId: purchase.id, amount, method: advance.method, isAdvanceAllocation: true, notes: `Supplier advance #${advanceId}`,
    }).returning({ id: purchasePayments.id });
    if (!payment) throw new Error("Advance settlement insert returned no row.");
    const [allocation] = await tx.insert(supplierAdvanceAllocations).values({
      ...identity, businessId, purchasePaymentId: payment.id, requestId: input.requestId, payloadHash, actorId, approvalId: approval?.id ?? null,
    }).returning();
    if (!allocation) throw new Error("Advance allocation insert returned no row.");
    const { entry } = await postJournalEntry(tx, {
      businessId, actorUserId: actorId, memo: `Apply supplier advance #${advanceId} to purchase #${purchase.id}`,
      sourceType: "supplier_advance_allocation", sourceId: allocation.id,
      lines: [{ accountCode: "2010", debit: amount, locationId: purchase.locationId }, { accountCode: "1070", credit: amount, locationId: advance.locationId }],
    });
    await tx.update(supplierAdvanceAllocations).set({ journalId: entry.id }).where(eq(supplierAdvanceAllocations.id, allocation.id));
    await tx.update(purchases).set({
      paidAmount: updated.updatedPaidAmount, dueAmount: updated.updatedDueAmount, updatedAt: new Date(),
      paymentStatus: calculatePaymentStatus(updated.updatedPaidAmount, updated.updatedDueAmount),
    }).where(eq(purchases.id, purchase.id));
    await recordAuditInTx(tx, { businessId, actorUserId: actorId, locationId: purchase.locationId, entityType: "supplier_advance",
      entityId: advanceId, action: "purchase.supplier_advance_allocated", approvalId: approval?.id ?? null,
      metadata: { ...identity, allocationId: allocation.id, journalId: entry.id } });
    return { ...allocation, journalId: entry.id };
  });
}

export function reverseSupplierAdvance(scope: Scope, advanceId: number, reason: string, token?: string, allocationId?: number) {
  return db.transaction(async (tx) => {
    const { businessId, actorId } = scope;
    const advance = await lockedAdvance(tx, scope, advanceId);
    const [allocation] = allocationId ? await tx.select().from(supplierAdvanceAllocations)
      .where(and(eq(supplierAdvanceAllocations.advanceId, advanceId), eq(supplierAdvanceAllocations.id, allocationId),
        eq(supplierAdvanceAllocations.businessId, businessId))).for("update") : [];
    if (allocationId && !allocation) throw new NotFoundError("Advance allocation not found.");
    const purchase = allocation ? await lockedPurchase(tx, scope, allocation.purchaseId, advance) : null;
    const original = allocation ?? advance;
    if (original.reversalJournalId) return { journalId: original.reversalJournalId };
    if (!original.journalId || (!allocation && await outstandingAdvance(tx, advance) !== advance.amount)) {
      throw new ConflictError("Reverse any active allocations before correcting the advance.");
    }
    const approval = await requireFinancialApproval(tx, { ...scope, locationId: purchase?.locationId ?? advance.locationId },
      "purchase.disbursement", { type: "reversal", advanceId, allocationId, reason, originalJournal: original.journalId }, token);
    const { entry } = await reverseFinancialLossJournalInTx(tx, { businessId, entryId: original.journalId, actorUserId: actorId, reason });
    if (allocation && purchase) {
      await tx.update(supplierAdvanceAllocations).set({ reversalJournalId: entry.id }).where(eq(supplierAdvanceAllocations.id, allocation.id));
      await tx.insert(purchasePayments).values({ businessId, purchaseId: purchase.id, amount: -allocation.amount,
        method: advance.method, isAdvanceAllocation: true, notes: `Reversed supplier advance allocation #${allocation.id}` });
      const paidAmount = Math.max(0, roundMoney(purchase.paidAmount - allocation.amount));
      const [cancelledAmount, returnedAmount] = await Promise.all([
        getPurchaseCancelledValueInTx(tx, businessId, purchase.id), getPurchaseReturnedValueInTx(tx, businessId, purchase.id),
      ]);
      const dueAmount = Math.max(0, roundMoney(purchase.totalAmount - cancelledAmount - returnedAmount - paidAmount));
      await tx.update(purchases).set({ paidAmount, dueAmount, paymentStatus: calculatePaymentStatus(paidAmount, dueAmount), updatedAt: new Date() })
        .where(eq(purchases.id, purchase.id));
    } else {
      await tx.update(supplierAdvances).set({ reversalJournalId: entry.id }).where(eq(supplierAdvances.id, advanceId));
      if (advance.method === "cash") await recordSupplierAdvanceCashInTx(tx, { businessId, userId: actorId, locationId: advance.locationId,
        amount: advance.amount, advanceId, reversal: true });
    }
    await recordAuditInTx(tx, { businessId, actorUserId: actorId, locationId: purchase?.locationId ?? advance.locationId,
      entityType: "supplier_advance", entityId: advanceId, action: "purchase.supplier_advance_reversed", approvalId: approval.id,
      metadata: { allocationId, reason, journalId: entry.id } });
    return { journalId: entry.id };
  });
}
