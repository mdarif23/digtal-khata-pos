import { and, desc, eq, isNull, isNotNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import { businesses } from "../../db/schema/businesses.js";
import { chartOfAccounts } from "../../db/schema/chartOfAccounts.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { commissionEntries, commissionPayrollAllocations, commissionRecoveryReceipts, commissionSettlements } from "../../db/schema/commission.js";
import { sales } from "../../db/schema/sales.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { findPostedEntryBySource, isLedgerActivatedInTx, postJournalEntry, requireAccountByCode, resolveCashAccountForMethod, todayForBusiness } from "../../services/ledger.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { formatMinor } from "../../utils/money.js";
import { assertCommissionCanProgress } from "./commission.disputes.js";
import { notifyInTx } from "../../services/notifications.js";
import { minor } from "./commission.calculations.js";

type Entry = typeof commissionEntries.$inferSelect;
export const commissionExpenseCode = "5390-COM";
const expense = commissionExpenseCode;
export const commissionLiabilityCode = "2090-COM";
const liability = commissionLiabilityCode;

async function requireCommissionAccounts(tx: Tx, businessId: number) {
  if (!await isLedgerActivatedInTx(tx, businessId)) {
    throw new ConflictError("Activate the financial ledger before approving commission.");
  }
  await tx.insert(chartOfAccounts).values([
    { businessId, code: expense, name: "Commission Expense", type: "expense", normalBalance: "debit", isSystem: true },
    { businessId, code: liability, name: "Commission Payable", type: "liability", normalBalance: "credit", isSystem: true },
  ]).onConflictDoNothing();
  const accounts = [await requireAccountByCode(tx, businessId, expense), await requireAccountByCode(tx, businessId, liability)];
  if (!accounts[0]!.isSystem || accounts[0]!.type !== "expense" || !accounts[1]!.isSystem || accounts[1]!.type !== "liability") {
    throw new ConflictError("Commission chart of accounts contains conflicting codes.");
  }
}

export async function commissionBalanceInTx(tx: Tx, entry: Entry) {
  const [totals] = await tx.select({
    adjustments: sql<string>`COALESCE(SUM(-${commissionEntries.amount}), 0)`,
    reductions: sql<string>`COALESCE(SUM(${commissionEntries.liabilityReduction}), 0)`,
  }).from(commissionEntries).where(and(
    eq(commissionEntries.businessId, entry.businessId),
    sql`(${commissionEntries.originalEntryId} = ${entry.id} OR (
      ${commissionEntries.originalEntryId} IS NULL AND ${commissionEntries.refundId} IS NOT NULL
      AND ${commissionEntries.saleId} = ${entry.saleId} AND ${commissionEntries.ruleId} = ${entry.ruleId}
      AND ${commissionEntries.salespersonUserId} = ${entry.salespersonUserId}
    ))`,
  ));
  const [payment] = await tx.select({ total: sql<string>`COALESCE(SUM(${commissionSettlements.amount}-${commissionSettlements.recoveredAmount}) FILTER (WHERE ${commissionSettlements.reversedAt} IS NULL), 0)`,
    reversalExpense: sql<string>`COALESCE(SUM(${commissionSettlements.reversalExpenseCredit}),0)` })
    .from(commissionSettlements).where(and(eq(commissionSettlements.businessId, entry.businessId), eq(commissionSettlements.entryId, entry.id)));
  const paid = minor(payment?.total ?? "0");
  const net = minor(entry.amount) - minor(totals?.adjustments ?? "0");
  const [payroll] = await tx.select({ total: sql<string>`coalesce(sum(${commissionPayrollAllocations.amount}),0)` })
    .from(commissionPayrollAllocations).where(and(eq(commissionPayrollAllocations.businessId, entry.businessId),
      eq(commissionPayrollAllocations.entryId, entry.id), isNull(commissionPayrollAllocations.releasedAt),
      isNotNull(commissionPayrollAllocations.approvedAt)));
  const transferred = minor(payroll?.total ?? "0");
  const outstanding = minor(entry.recognizedAmount ?? "0") - minor(totals?.reductions ?? "0")
    - minor(payment?.reversalExpense ?? "0") - paid - transferred;
  return { paid, net, outstanding, transferred };
}

export async function accrueCommission(tx: Tx, entry: Entry, locationId: number | null, actorUserId: number) {
  const { net } = await commissionBalanceInTx(tx, entry);
  if (net <= 0n) return "0.00";
  await requireCommissionAccounts(tx, entry.businessId);
  const amount = Number(formatMinor(net));
  await postJournalEntry(tx, {
    businessId: entry.businessId, sourceType: "commission_accrual", sourceId: entry.id,
    memo: `Commission approval #${entry.id}`, actorUserId,
    lines: [{ accountCode: expense, debit: amount, locationId }, { accountCode: liability, credit: amount, locationId }],
  });
  return formatMinor(net);
}

export async function reduceCommissionLiability(tx: Tx, entry: Entry, adjustment: Entry) {
  const { outstanding } = await commissionBalanceInTx(tx, entry);
  const requested = -minor(adjustment.amount);
  const reduction = requested < outstanding ? requested : outstanding;
  if (reduction <= 0n) return;
  const [sale] = await tx.select({ locationId: sales.locationId }).from(sales)
    .where(and(eq(sales.businessId, entry.businessId), eq(sales.id, entry.saleId)));
  const locationId = sale?.locationId ?? null;
  const amount = Number(formatMinor(reduction));
  await postJournalEntry(tx, {
    businessId: entry.businessId, sourceType: "commission_adjustment", sourceId: adjustment.id,
    memo: `Commission refund adjustment #${adjustment.id}`,
    lines: [{ accountCode: liability, debit: amount, locationId }, { accountCode: expense, credit: amount, locationId }],
  });
  await tx.update(commissionEntries).set({ liabilityReduction: formatMinor(reduction) })
    .where(and(eq(commissionEntries.id, adjustment.id), isNull(commissionEntries.liabilityReduction)));
}

export function reconcileLegacyCommission(
  businessId: number, actorUserId: number, entryId: number, scope: number[] | null,
  input: { reason: string; amount: number; journalId?: number | undefined },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ entry: commissionEntries, locationId: sales.locationId }).from(commissionEntries)
      .innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, entryId)))
      .for("update", { of: commissionEntries });
    if (!row) throw new NotFoundError("Commission entry not found.");
    assertLocationInScope(row.locationId, scope);
    if (row.entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot reconcile your own commission.");
    if (row.entry.recognizedAmount !== null) {
      if (row.entry.legacyJournalId !== null && (input.journalId === undefined || input.journalId === row.entry.legacyJournalId)
        && minor(row.entry.recognizedAmount) === minor(input.amount)) return row.entry;
      throw new ConflictError("This commission is already recognized.");
    }
    if (row.entry.status !== "approved" && row.entry.status !== "payable") throw new ConflictError("Select an unpaid historical approval.");
    await assertCommissionCanProgress(tx, businessId, entryId);
    const balance = await commissionBalanceInTx(tx, row.entry);
    const amount = minor(input.amount);
    if (amount <= 0n || amount !== balance.net || balance.paid > 0n || balance.transferred > 0n) {
      throw new ConflictError("The confirmed unpaid amount must match the outstanding historical entitlement.");
    }
    const existingAccrual = await findPostedEntryBySource(tx, businessId, "commission_accrual", entryId);
    let journalId = input.journalId ?? existingAccrual?.id;
    if (existingAccrual && journalId !== existingAccrual.id) throw new ConflictError("This commission already has a source accrual journal.");
    if (journalId !== undefined) {
      const [journal] = await tx.select().from(journalEntries)
        .where(and(eq(journalEntries.businessId, businessId), eq(journalEntries.id, journalId))).for("update");
      if (!journal || journal.status !== "posted" || journal.reversalOfEntryId !== null ||
        (journal.sourceType !== null && journal.sourceType !== "manual" && journal.id !== existingAccrual?.id)) {
        throw new ConflictError("Select a posted accrual journal for this obligation.");
      }
      const lines = await tx.select({ accountCode: chartOfAccounts.code, debit: journalEntryLines.debit,
        credit: journalEntryLines.credit, locationId: journalEntryLines.locationId }).from(journalEntryLines)
        .innerJoin(chartOfAccounts, and(eq(chartOfAccounts.businessId, businessId), eq(chartOfAccounts.id, journalEntryLines.accountId)))
        .where(and(eq(journalEntryLines.businessId, businessId), eq(journalEntryLines.entryId, journalId)));
      const matches = lines.length === 2 && lines.every((line) => line.locationId === row.locationId)
        && lines.some((line) => line.accountCode === expense && minor(line.debit) === amount && minor(line.credit) === 0n)
        && lines.some((line) => line.accountCode === liability && minor(line.credit) === amount && minor(line.debit) === 0n);
      const [used] = await tx.select({ id: commissionEntries.id }).from(commissionEntries)
        .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.legacyJournalId, journalId)));
      if (!matches || used) throw new ConflictError("The journal is already linked or does not match the location and liability amount.");
    } else {
      await accrueCommission(tx, row.entry, row.locationId, actorUserId);
      journalId = (await findPostedEntryBySource(tx, businessId, "commission_accrual", entryId))?.id;
      if (journalId === undefined) throw new Error("The commission accrual journal is unavailable after posting.");
    }
    const [updated] = await tx.update(commissionEntries).set({ recognizedAmount: formatMinor(amount), legacyJournalId: journalId, updatedAt: new Date() })
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, entryId))).returning();
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: row.locationId, entityType: "commission_entry", entityId: entryId,
      action: "commission.legacy_reconciled", afterState: { journalId, reason: input.reason, amount: formatMinor(amount) } });
    return updated;
  });
}

export type CommissionPaymentInput = { clientKey: string; amount: number; method: string; paymentAccountId: number; reference: string; settledOn?: string | undefined };

export async function listCommissionSettlements(businessId: number, entryId: number, allowedLocations: number[] | null) {
  const [row] = await db.select({ locationId: sales.locationId }).from(commissionEntries)
    .innerJoin(sales, and(eq(sales.id, commissionEntries.saleId), eq(sales.businessId, businessId)))
    .where(and(eq(commissionEntries.id, entryId), eq(commissionEntries.businessId, businessId)));
  if (!row) throw new NotFoundError("Commission entry not found.");
  assertLocationInScope(row.locationId, allowedLocations);
  return db.select({ id: commissionSettlements.id, amount: commissionSettlements.amount, reference: commissionSettlements.reference,
    settledOn: commissionSettlements.settledOn, recoveredAmount: commissionSettlements.recoveredAmount,
    reversedAt: commissionSettlements.reversedAt, createdAt: commissionSettlements.createdAt })
    .from(commissionSettlements).where(and(eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.entryId, entryId)))
    .orderBy(desc(commissionSettlements.id)).limit(100);
}

export function settleCommission(
  businessId: number, actorUserId: number, entryId: number, allowedLocations: number[] | null,
  input: CommissionPaymentInput,
) {
  return db.transaction((tx) => settleCommissionInTx(tx, businessId, actorUserId, entryId, allowedLocations, input));
}

export async function settleCommissionInTx(
  tx: Tx, businessId: number, actorUserId: number, entryId: number, allowedLocations: number[] | null, input: CommissionPaymentInput,
) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`commission-payment:${businessId}:${input.clientKey}`}, 0))`);
    const [row] = await tx.select({ entry: commissionEntries, locationId: sales.locationId })
      .from(commissionEntries).innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.id, entryId), eq(commissionEntries.businessId, businessId)))
      .for("update", { of: commissionEntries });
    if (!row) throw new NotFoundError("Commission entry not found.");
    assertLocationInScope(row.locationId, allowedLocations);
    const { entry, locationId } = row;
    if (actorUserId === entry.salespersonUserId) throw new ForbiddenError("You cannot settle your own commission.");
    const amount = minor(input.amount);
    const [existing] = await tx.select().from(commissionSettlements).where(and(
      eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.clientKey, input.clientKey),
    ));
    if (existing) {
      if (existing.entryId !== entryId || minor(existing.amount) !== amount || existing.method !== input.method
        || existing.paymentAccountId !== input.paymentAccountId || existing.reference !== input.reference
        || (input.settledOn !== undefined && existing.settledOn !== input.settledOn)) {
        throw new ConflictError("The settlement key belongs to a different payment.");
      }
      return existing;
    }
    const [sameReference] = await tx.select().from(commissionSettlements).where(and(
      eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.entryId, entryId),
      eq(commissionSettlements.paymentAccountId, input.paymentAccountId), eq(commissionSettlements.reference, input.reference),
    )).limit(1);
    if (sameReference) {
      if (sameReference.reversedAt || minor(sameReference.amount) !== amount || sameReference.method !== input.method
        || (input.settledOn !== undefined && sameReference.settledOn !== input.settledOn)) {
        throw new ConflictError("This payment account and reference already identify a different settlement.");
      }
      return sameReference;
    }
    await assertCommissionCanProgress(tx, businessId, entryId);
    const [reservation] = await tx.select({ id: commissionPayrollAllocations.id }).from(commissionPayrollAllocations)
      .where(and(eq(commissionPayrollAllocations.businessId, businessId), eq(commissionPayrollAllocations.entryId, entryId),
        isNull(commissionPayrollAllocations.releasedAt))).limit(1);
    if (reservation) throw new ConflictError("This commission is reserved for payroll.");
    if (entry.status !== "approved" && entry.status !== "payable") {
      throw new ConflictError("Commission must be approved before settlement.");
    }
    if (entry.recognizedAmount === null) throw new ConflictError("This historical approval requires accounting reconciliation.");
    const { outstanding, net, paid } = await commissionBalanceInTx(tx, entry);
    if (amount <= 0n || amount > outstanding || amount > net - paid) {
      throw new ConflictError("The payment exceeds the outstanding commission.");
    }
    const [paymentAccount] = await tx.select({ type: paymentAccounts.type, currency: paymentAccounts.currency,
      businessCurrency: businesses.currency }).from(paymentAccounts).innerJoin(businesses, eq(businesses.id, paymentAccounts.businessId))
      .where(and(eq(paymentAccounts.businessId, businessId), eq(paymentAccounts.id, input.paymentAccountId),
        eq(paymentAccounts.isActive, true)));
    if (!paymentAccount) throw new NotFoundError("Payment account not found.");
    if (paymentAccount.currency !== paymentAccount.businessCurrency
      || paymentAccount.type !== (input.method === "mobile" ? "mfs" : input.method)) {
      throw new ConflictError("The payment account does not match the method or business currency.");
    }
    const { account, paymentAccountId } = await resolveCashAccountForMethod(tx, businessId, input.method, {
      paymentAccountId: input.paymentAccountId,
    });
    if (paymentAccountId !== input.paymentAccountId || !account.isCash) throw new NotFoundError("Payment account not found.");
    const today = await todayForBusiness(tx, businessId);
    if (input.settledOn && input.settledOn > today) throw new ConflictError("The recorded payment date cannot be in the future.");
    const settledOn = input.settledOn ?? today;
    const [payment] = await tx.insert(commissionSettlements).values({
      businessId, entryId, ...input, settledOn, amount: formatMinor(amount), paymentAccountId, paidBy: actorUserId,
    }).returning();
    if (!payment) throw new Error("Commission settlement insert returned no row.");
    await postJournalEntry(tx, {
      businessId, sourceType: "commission_payment", sourceId: payment.id, actorUserId, entryDate: settledOn,
      memo: `Commission payment #${payment.id}`, cashFlowCategory: "operating",
      lines: [{ accountCode: liability, debit: input.amount, locationId }, { accountId: account.id, credit: input.amount, locationId }],
    });
    const paidInFull = outstanding === amount;
    await tx.update(commissionEntries).set({
      status: paidInFull ? "paid" : "payable", paidAt: paidInFull ? new Date() : null, updatedAt: new Date(),
    }).where(eq(commissionEntries.id, entryId));
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.payment_recorded",
      entityType: "commission_entry", entityId: entryId, afterState: { settlementId: payment.id, amount: payment.amount },
    });
    await notifyInTx(tx, { businessId, recipientUserId: entry.salespersonUserId, kind: "system",
      title: "Commission payment recorded", body: "View your commission statement for details.",
      dedupeKey: `commission-payment:${payment.id}`, dedupeWindow: "exact",
    }, false);
    return payment;
}

export function reverseCommissionSettlement(
  businessId: number, settlementId: number, actorUserId: number, allowedLocations: number[] | null, reason: string,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ payment: commissionSettlements, entry: commissionEntries, locationId: sales.locationId })
      .from(commissionSettlements)
      .innerJoin(commissionEntries, and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, commissionSettlements.entryId)))
      .innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.id, settlementId)))
      .for("update", { of: [commissionEntries, commissionSettlements] });
    if (!row) throw new NotFoundError("Commission settlement not found.");
    assertLocationInScope(row.locationId, allowedLocations);
    if (row.entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot reverse your own commission payment.");
    if (row.payment.reversedAt) {
      if (row.payment.reversalReason !== reason) throw new ConflictError("This settlement already has a different reversal.");
      return row.payment;
    }
    const journal = await findPostedEntryBySource(tx, businessId, "commission_payment", settlementId);
    if (!journal) throw new ConflictError("The original payment journal is unavailable.");
    const [cash] = await tx.select({ accountId: journalEntryLines.accountId }).from(journalEntryLines)
      .innerJoin(chartOfAccounts, and(eq(chartOfAccounts.id, journalEntryLines.accountId), eq(chartOfAccounts.businessId, businessId)))
      .where(and(eq(journalEntryLines.entryId, journal.id), eq(journalEntryLines.businessId, businessId),
        eq(chartOfAccounts.isCash, true), sql`${journalEntryLines.credit} > 0`));
    if (!cash) throw new ConflictError("The cash side of the original payment is unavailable.");
    const balance = await commissionBalanceInTx(tx, row.entry);
    const amount = minor(row.payment.amount) - minor(row.payment.recoveredAmount);
    if (amount <= 0n) throw new ConflictError("The payment has already been recovered in full.");
    const headroom = balance.net - (balance.paid - amount) - balance.transferred - balance.outstanding;
    const restored = headroom <= 0n ? 0n : headroom < amount ? headroom : amount;
    const excess = amount - restored;
    await postJournalEntry(tx, {
      businessId, actorUserId, sourceType: "commission_payment_reversal", sourceId: settlementId, cashFlowCategory: "operating",
      memo: `Commission payment reversal #${settlementId}`,
      lines: [
        { accountId: cash.accountId, debit: Number(formatMinor(amount)), locationId: row.locationId },
        ...(restored > 0n ? [{ accountCode: liability, credit: Number(formatMinor(restored)), locationId: row.locationId }] : []),
        ...(excess > 0n ? [{ accountCode: expense, credit: Number(formatMinor(excess)), locationId: row.locationId }] : []),
      ],
    });
    const [reversed] = await tx.update(commissionSettlements).set({
      reversedAt: new Date(), reversalReason: reason, reversalExpenseCredit: formatMinor(minor(row.payment.reversalExpenseCredit ?? "0") + excess),
    }).where(and(eq(commissionSettlements.id, settlementId), eq(commissionSettlements.businessId, businessId))).returning();
    if (balance.outstanding + restored > 0n) await tx.update(commissionEntries).set({
      status: "payable", paidAt: null, updatedAt: new Date(),
    }).where(and(eq(commissionEntries.id, row.entry.id), eq(commissionEntries.businessId, businessId)));
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: row.locationId, action: "commission.payment_reversed",
      entityType: "commission_entry", entityId: row.entry.id,
      afterState: { settlementId, amount: formatMinor(amount), restored: formatMinor(restored), reason } });
    return reversed;
  });
}

export function recordCommissionRecovery(businessId: number, settlementId: number, actorUserId: number, scope: number[] | null,
  input: { clientKey: string; amount: number; reference: string; reason: string }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`commission-recovery:${businessId}:${input.clientKey}`},0))`);
    const [row] = await tx.select({ payment: commissionSettlements, entry: commissionEntries, locationId: sales.locationId })
      .from(commissionSettlements).innerJoin(commissionEntries, and(eq(commissionEntries.id, commissionSettlements.entryId),
        eq(commissionEntries.businessId, businessId))).innerJoin(sales, and(eq(sales.id, commissionEntries.saleId), eq(sales.businessId, businessId)))
      .where(and(eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.id, settlementId)))
      .for("update", { of: [commissionEntries, commissionSettlements] });
    if (!row) throw new NotFoundError("Commission settlement not found.");
    assertLocationInScope(row.locationId, scope);
    if (row.entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot reconcile your own commission payment.");
    const amount = minor(input.amount);
    const [prior] = await tx.select().from(commissionRecoveryReceipts).where(and(eq(commissionRecoveryReceipts.businessId, businessId),
      eq(commissionRecoveryReceipts.clientKey, input.clientKey)));
    if (prior) {
      if (prior.settlementId !== settlementId || prior.recordedBy !== actorUserId || minor(prior.amount) !== amount
        || prior.reference !== input.reference || prior.reason !== input.reason) throw new ConflictError("This recovery key identifies a different receipt.");
      return prior;
    }
    const { net, paid } = await commissionBalanceInTx(tx, row.entry);
    if (row.payment.reversedAt || amount <= 0n || amount > paid - (net > 0n ? net : 0n)
      || amount > minor(row.payment.amount) - minor(row.payment.recoveredAmount)) throw new ConflictError("The receipt exceeds recoverable standalone commission.");
    const journal = await findPostedEntryBySource(tx, businessId, "commission_payment", settlementId);
    const [cash] = journal ? await tx.select({ id: journalEntryLines.accountId }).from(journalEntryLines)
      .innerJoin(chartOfAccounts, and(eq(chartOfAccounts.id, journalEntryLines.accountId), eq(chartOfAccounts.businessId, businessId)))
      .where(and(eq(journalEntryLines.entryId, journal.id), eq(journalEntryLines.businessId, businessId), eq(chartOfAccounts.isCash, true),
        sql`${journalEntryLines.credit} > 0`)) : [];
    if (!cash) throw new ConflictError("The original payment account is unavailable.");
    const [receipt] = await tx.insert(commissionRecoveryReceipts).values({ ...input, businessId, settlementId, recordedBy: actorUserId,
      amount: formatMinor(amount) }).onConflictDoNothing().returning();
    if (!receipt) throw new ConflictError("This recovery reference was already recorded.");
    await postJournalEntry(tx, { businessId, actorUserId, sourceType: "commission_payment_recovery", sourceId: receipt.id,
      memo: `Returned commission receipt #${receipt.id}`, cashFlowCategory: "operating",
      lines: [{ accountId: cash.id, debit: input.amount, locationId: row.locationId }, { accountCode: expense, credit: input.amount, locationId: row.locationId }] });
    await tx.update(commissionSettlements).set({ recoveredAmount: formatMinor(minor(row.payment.recoveredAmount) + amount),
      reversalExpenseCredit: formatMinor(minor(row.payment.reversalExpenseCredit ?? "0") + amount) })
      .where(and(eq(commissionSettlements.businessId, businessId), eq(commissionSettlements.id, settlementId)));
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: row.locationId, entityType: "commission_entry", entityId: row.entry.id,
      action: "commission.overpayment_recovered", afterState: { settlementId, recoveryId: receipt.id, amount: receipt.amount, reason: input.reason } });
    return receipt;
  });
}
