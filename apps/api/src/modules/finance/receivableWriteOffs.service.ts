import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { receivableWriteOffs } from "../../db/schema/financialLoss.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { sales } from "../../db/schema/sales.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { findPostedEntryBySource, postJournalEntry, reverseFinancialLossJournalInTx } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { lockFinancialRequest, requireFinancialApproval } from "./financialLossPolicy.js";

type Scope = { businessId: number; actorId: number; locationIds: number[] | null };
type Input = { requestId: string; amount: number; reason: string; approvalToken?: string | undefined };

export const activeWriteOffTotalSql = (saleId: SQL, businessId: SQL) => sql<number>`coalesce(
  (SELECT sum(w.amount) FROM receivable_write_offs w
    WHERE w.sale_id = ${saleId} AND w.business_id = ${businessId} AND w.reversal_journal_id IS NULL), 0)`;

export async function assertNoActiveWriteOff(tx: Tx, businessId: number, saleId: number) {
  const [row] = await tx.select({ id: receivableWriteOffs.id }).from(receivableWriteOffs)
    .where(and(eq(receivableWriteOffs.businessId, businessId), eq(receivableWriteOffs.saleId, saleId),
      isNull(receivableWriteOffs.reversalJournalId))).limit(1);
  if (row) throw new ConflictError("Reverse the receivable write-off before changing the original sale.", "ACTIVE_RECEIVABLE_WRITE_OFF");
}

async function scopedSale(tx: Tx, scope: Scope, saleId: number, lock: boolean) {
  const query = tx.select({
    id: sales.id, invoiceNumber: sales.invoiceNumber, locationId: sales.locationId, customerId: sales.customerId, channel: sales.channel,
    status: sales.status, finalTotal: sql<number>`coalesce(${sales.finalTotal}, 0)::float8`,
    cashAndOtherPayments: sql<number>`coalesce((SELECT sum(p.amount) FROM sale_payments p WHERE p.business_id = sales.business_id AND p.sale_id = sales.id), 0)::float8`,
    refunds: sql<number>`coalesce((SELECT sum(r.refund_total) FROM sale_refunds r WHERE r.business_id = sales.business_id AND r.sale_id = sales.id), 0)::float8`,
  }).from(sales).where(and(eq(sales.id, saleId), eq(sales.businessId, scope.businessId)));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new NotFoundError("Sale not found.");
  assertLocationInScope(row.locationId, scope.locationIds);
  return row;
}

export async function getActiveWriteOffTotal(tx: Tx, businessId: number, saleId: number) {
  const [row] = await tx.select({ amount: sql<number>`coalesce(sum(${receivableWriteOffs.amount}), 0)::float8` })
    .from(receivableWriteOffs).where(and(eq(receivableWriteOffs.businessId, businessId), eq(receivableWriteOffs.saleId, saleId),
      isNull(receivableWriteOffs.reversalJournalId)));
  return row?.amount ?? 0;
}

async function updateSaleRemaining(tx: Tx, businessId: number, sale: Awaited<ReturnType<typeof scopedSale>>, remaining: number) {
  const dueAmount = Math.max(0, roundMoney(remaining));
  const originalCollectible = roundMoney(Math.max(0, sale.finalTotal - sale.refunds));
  await tx.update(sales).set({ dueAmount, paymentStatus: dueAmount === 0 ? "paid" : dueAmount < originalCollectible ? "partial" : "unpaid" })
    .where(and(eq(sales.id, sale.id), eq(sales.businessId, businessId)));
}

export function listReceivableWriteOffs(scope: Scope, saleId: number) {
  return db.transaction(async (tx) => {
    await scopedSale(tx, scope, saleId, false);
    return tx.select({ id: receivableWriteOffs.id, amount: receivableWriteOffs.amount, reason: receivableWriteOffs.reason,
      actorId: receivableWriteOffs.actorId, approvalId: receivableWriteOffs.approvalId, journalId: receivableWriteOffs.journalId,
      createdAt: receivableWriteOffs.createdAt, reversalJournalId: receivableWriteOffs.reversalJournalId,
      reversedAt: journalEntries.createdAt }).from(receivableWriteOffs)
      .leftJoin(journalEntries, and(eq(journalEntries.id, receivableWriteOffs.reversalJournalId),
        eq(journalEntries.businessId, receivableWriteOffs.businessId)))
      .where(and(eq(receivableWriteOffs.businessId, scope.businessId), eq(receivableWriteOffs.saleId, saleId)))
      .orderBy(desc(receivableWriteOffs.id)).limit(50);
  });
}

export function recordReceivableWriteOff(scope: Scope, saleId: number, input: Input) {
  return db.transaction(async (tx) => {
    const { businessId, actorId } = scope;
    const amount = roundMoney(input.amount);
    const identity = { saleId, amount, reason: input.reason };
    const payloadHash = sha256OfJson(identity);
    await lockFinancialRequest(tx, businessId, "receivable-write-off", input.requestId);
    await scopedSale(tx, scope, saleId, true);
    // Re-read the payment aggregate after waiting for the sale lock.
    const sale = await scopedSale(tx, scope, saleId, false);
    const [prior] = await tx.select().from(receivableWriteOffs)
      .where(and(eq(receivableWriteOffs.businessId, businessId), eq(receivableWriteOffs.requestId, input.requestId)));
    if (prior) {
      if (prior.payloadHash !== payloadHash || prior.actorId !== actorId) throw new ConflictError("This request was already used with different details.");
      return prior;
    }
    if (sale.status !== "completed" || sale.customerId === null || !["pos", "offline"].includes(sale.channel)) {
      throw new ConflictError("A write-off requires a completed customer credit sale from POS.");
    }
    if (!await findPostedEntryBySource(tx, businessId, "sale", saleId)) {
      throw new ConflictError("This sale needs a posted receivable journal before a write-off can be recorded.");
    }
    const writtenOff = await getActiveWriteOffTotal(tx, businessId, saleId);
    const before = roundMoney(sale.finalTotal - sale.cashAndOtherPayments - sale.refunds - writtenOff);
    if (amount > before) throw new ConflictError("The write-off exceeds the remaining receivable.");
    const approval = await requireFinancialApproval(tx, { businessId, actorId, locationId: sale.locationId }, "receivable.write_off",
      { ...identity, requestId: input.requestId, outstanding: before }, input.approvalToken);
    const [row] = await tx.insert(receivableWriteOffs).values({
      ...identity, businessId, requestId: input.requestId, payloadHash, actorId, approvalId: approval.id,
    }).returning();
    if (!row) throw new Error("Write-off insert returned no row.");
    const { entry } = await postJournalEntry(tx, {
      businessId, actorUserId: actorId, memo: `Receivable write-off on ${sale.invoiceNumber}`,
      sourceType: "receivable_write_off", sourceId: row.id,
      lines: [{ accountCode: "5900", debit: amount, locationId: sale.locationId, description: "Bad debt expense" },
        { accountCode: "1040", credit: amount, locationId: sale.locationId, description: "Receivable written off" }],
    });
    await tx.update(receivableWriteOffs).set({ journalId: entry.id }).where(eq(receivableWriteOffs.id, row.id));
    await updateSaleRemaining(tx, businessId, sale, before - amount);
    await recordAuditInTx(tx, { businessId, actorUserId: actorId, locationId: sale.locationId, entityType: "sale",
      entityId: saleId, action: "receivable.written_off", approvalId: approval.id, metadata: { ...identity, writeOffId: row.id, journalId: entry.id } });
    return { ...row, journalId: entry.id };
  });
}

export function reverseReceivableWriteOff(scope: Scope, saleId: number, writeOffId: number, reason: string, token?: string) {
  return db.transaction(async (tx) => {
    const { businessId, actorId } = scope;
    await scopedSale(tx, scope, saleId, true);
    const sale = await scopedSale(tx, scope, saleId, false);
    const [row] = await tx.select().from(receivableWriteOffs).where(and(eq(receivableWriteOffs.id, writeOffId),
      eq(receivableWriteOffs.businessId, businessId), eq(receivableWriteOffs.saleId, saleId))).for("update");
    if (!row || row.journalId === null) throw new NotFoundError("Posted write-off not found.");
    if (row.reversalJournalId) return { journalId: row.reversalJournalId };
    const approval = await requireFinancialApproval(tx, { businessId, actorId, locationId: sale.locationId },
      "receivable.write_off", { type: "reversal", saleId, writeOffId, reason, journalId: row.journalId }, token);
    const { entry } = await reverseFinancialLossJournalInTx(tx, { businessId, entryId: row.journalId, actorUserId: actorId, reason });
    await tx.update(receivableWriteOffs).set({ reversalJournalId: entry.id }).where(eq(receivableWriteOffs.id, row.id));
    const writtenOff = await getActiveWriteOffTotal(tx, businessId, saleId);
    await updateSaleRemaining(tx, businessId, sale, sale.finalTotal - sale.cashAndOtherPayments - sale.refunds - writtenOff);
    await recordAuditInTx(tx, { businessId, actorUserId: actorId, locationId: sale.locationId, entityType: "sale",
      entityId: saleId, action: "receivable.write_off_reversed", approvalId: approval.id, metadata: { writeOffId, reason, journalId: entry.id } });
    return { journalId: entry.id };
  });
}
