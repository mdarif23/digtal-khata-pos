import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { sales } from "../../db/schema/sales.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines, steadfastCodRefunds as refunds,
  steadfastPayoutReversals as reversals, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ensureOpenPeriodInTx, lockPayoutReconciliation, postJournalEntry, resolveCashAccountForMethod, reverseSteadfastCodRefundJournalInTx, todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { findOpenSessionForAttribution, recordCashRefundInTx, recordSteadfastCodCashReturnInTx } from "../cashRegisters/cashRegisters.service.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { getRequireOpenDrawer } from "../posSettings/posSettings.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { getPayoutPostingAccounts } from "./sslcommerzPayoutLedger.js";

type RefundScope = { businessId: number; payoutId: number; lineId: number; actorUserId: number };
type RefundAttempt = RefundScope & { refundId: number };
type Method = typeof refunds.$inferSelect.method;
type ReversalApproval = { entryDate: string; reason: string };
export type CodRefundApproval = { reason: string } & ({ method: "cash" } | { method: "bank"; bankAccountId: number });

async function loadRefundInTx(tx: Tx, input: RefundScope & { refundId?: number }) {
  const { businessId, payoutId, lineId } = input;
  await lockPayoutReconciliation(tx, businessId);
  const [line] = await tx.select({
    saleId: sales.id, locationId: sales.locationId, grossPoisha: lines.grossPoisha,
    matchKey: lines.matchKey,
    completedAt: payouts.completedAt, journalStatus: journalEntries.status,
    reversalApprovedAt: reversals.approvedAt,
  }).from(lines)
    .innerJoin(payouts, and(eq(payouts.id, lines.payoutId), eq(payouts.businessId, lines.businessId)))
    .innerJoin(sales, and(eq(sales.id, lines.saleId), eq(sales.businessId, lines.businessId)))
    .leftJoin(journalEntries, and(eq(journalEntries.id, payouts.postedJournalId), eq(journalEntries.businessId, payouts.businessId)))
    .leftJoin(reversals, and(eq(reversals.payoutId, payouts.id), eq(reversals.businessId, payouts.businessId)))
    .where(and(eq(lines.id, lineId), eq(lines.businessId, businessId), eq(lines.payoutId, payoutId),
      eq(payouts.provider, "steadfast"), eq(lines.steadfastUnexpectedCod, true), eq(lines.kind, "payment"), eq(lines.matchStatus, "matched")));
  if (!line) throw new NotFoundError("Unexpected Steadfast COD entry not found.");
  if (!line.completedAt || line.journalStatus !== "posted" || !line.matchKey) {
    throw new ConflictError("Post the Steadfast payout before refunding its COD. A reversed payout cannot be refunded.");
  }
  if (line.reversalApprovedAt) throw new ConflictError("Reopen the payout reversal approval before refunding its COD.");
  const [refund] = await tx.select().from(refunds).where(and(eq(refunds.businessId, businessId), eq(refunds.lineId, lineId),
    input.refundId === undefined ? undefined : eq(refunds.id, input.refundId))).orderBy(desc(refunds.id)).limit(1);
  if (input.refundId !== undefined && !refund) throw new NotFoundError("Customer COD refund attempt not found.");
  if (refund && refund.amountPoisha !== line.grossPoisha) {
    throw new ConflictError("The held COD amount changed after approval.");
  }
  return { line, refund };
}

function auditRefund(tx: Tx, input: RefundScope, saleId: number, action: string, metadata: Record<string, unknown>) {
  return recordAuditInTx(tx, {
    businessId: input.businessId, actorUserId: input.actorUserId, action,
    entityType: "steadfast_cod_refund", entityId: input.lineId,
    metadata: { payoutId: input.payoutId, saleId, ...metadata },
  });
}

async function activeBankAccount(tx: Tx, businessId: number, bankAccountId: number) {
  const account = (await getPayoutPostingAccounts(tx, businessId)).find(({ id }) => id === bankAccountId);
  if (!account) throw new ConflictError("Choose an active BDT bank account for the refund.");
  return account.glAccountId;
}

async function resolveCashRefund(tx: Tx, input: RefundScope, saleLocationId: number | null, staffLocationId?: number) {
  if (saleLocationId === null || saleLocationId !== staffLocationId) {
    throw new ForbiddenError("Switch to the order's location to record this cash movement.");
  }
  const drawer = await findOpenSessionForAttribution(tx, input.businessId, input.actorUserId, saleLocationId);
  if (!drawer && await getRequireOpenDrawer(input.businessId, tx)) {
    throw new ConflictError("Open your register before recording this cash movement.");
  }
  const { account } = await resolveCashAccountForMethod(tx, input.businessId, "cash", { registerSessionId: drawer?.id ?? null });
  if (!account.isCash || account.type !== "asset" || account.archivedAt) {
    throw new ConflictError("Choose an active cash account before issuing the refund.");
  }
  return { accountId: account.id, sessionId: drawer?.id ?? null };
}

export async function setSteadfastCodRefundApproval(
  input: RefundScope, decision: { approval: CodRefundApproval; previousRefundId: number | null } | { refundId: number },
) {
  await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, "approval" in decision ? input : { ...input, refundId: decision.refundId });
    if (!("approval" in decision)) {
      if (!refund || refund.postedAt) throw new ConflictError("Only a pending refund approval can be reopened.");
      if (refund.claimedBy !== null) throw new ConflictError("The staff member preparing the refund must release the unpaid claim first.");
      await tx.delete(refunds).where(eq(refunds.id, refund.id));
      await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reopened",
        { refundId: refund.id, amountPoisha: refund.amountPoisha, approvedBy: refund.approvedBy });
      return;
    }
    const { approval, previousRefundId } = decision;
    const bankAccountId = approval.method === "bank" ? approval.bankAccountId : null;
    if (refund && !refund.reversalPostedAt) {
      if (refund.postedAt) throw new ConflictError("This customer refund is already recorded.");
      if (refund.method === approval.method && refund.bankAccountId === bankAccountId && refund.reason === approval.reason) return;
      throw new ConflictError("Reopen the approval before changing how the customer will be refunded.");
    }
    if (previousRefundId !== (refund?.id ?? null)) throw new ConflictError("Refresh the payout before approving a new refund.");
    if (bankAccountId !== null) await activeBankAccount(tx, input.businessId, bankAccountId);
    const [created] = await tx.insert(refunds).values({
      businessId: input.businessId, lineId: input.lineId, amountPoisha: line.grossPoisha,
      method: approval.method, bankAccountId, reason: approval.reason, approvedBy: input.actorUserId,
    }).returning({ id: refunds.id });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_approved",
      { refundId: created!.id, previousRefundId, amountPoisha: line.grossPoisha, method: approval.method, bankAccountId, reason: approval.reason });
  });
}

export async function claimSteadfastCodRefund(input: RefundAttempt, method: Method, staffLocationId?: number) {
  await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund || refund.method !== method) throw new ConflictError("Approve the refund method before starting the refund.");
    if (refund.postedAt) throw new ConflictError("This customer refund is already recorded.");
    if (refund.claimedBy !== null && refund.claimedBy !== input.actorUserId) {
      throw new ConflictError("Another staff member is already preparing this refund.");
    }
    if (method === "bank") await activeBankAccount(tx, input.businessId, refund.bankAccountId!);
    else await resolveCashRefund(tx, input, line.locationId, staffLocationId);
    await ensureOpenPeriodInTx(tx, input.businessId, await todayForBusiness(tx, input.businessId));
    if (refund.claimedBy === input.actorUserId) return;
    await tx.update(refunds).set({ claimedBy: input.actorUserId, claimedAt: new Date() }).where(eq(refunds.id, refund.id));
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_claimed", { refundId: refund.id, amountPoisha: refund.amountPoisha });
  });
}

export async function releaseSteadfastCodRefund(input: RefundAttempt) {
  await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund || refund.postedAt) throw new ConflictError("Only a pending refund can be released.");
    if (refund.claimedBy === null) return;
    if (refund.claimedBy !== input.actorUserId) throw new ForbiddenError("Only the staff member preparing this refund can release the claim.");
    await tx.update(refunds).set({ claimedBy: null, claimedAt: null }).where(eq(refunds.id, refund.id));
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_claim_released", { refundId: refund.id, amountPoisha: refund.amountPoisha });
  });
}

export async function postSteadfastCodRefund(
  input: RefundAttempt,
  payment: { method: "cash"; staffLocationId: number } | { method: "bank"; bankReference: string },
) {
  const saleId = await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund || refund.method !== payment.method || refund.claimedBy !== input.actorUserId) {
      throw new ConflictError("Start the approved refund before recording the payment.");
    }
    const bankReference = payment.method === "bank" ? payment.bankReference.replace(/\s+/g, " ").toUpperCase() : null;
    if (refund.postedAt) {
      if (refund.reversalPostedAt) throw new ConflictError("This refund attempt was reversed. Start the newly approved refund.");
      if (refund.bankReference === bankReference) return null;
      throw new ConflictError("This customer refund was already recorded with a different reference.");
    }
    const amount = refund.amountPoisha / 100;
    let accountId: number;
    if (payment.method === "bank") {
      if (!bankReference) throw new BadRequestError("Enter the bank transfer reference.");
      const account = refund.bankAccountId!;
      accountId = await activeBankAccount(tx, input.businessId, account);
      const [duplicate] = await tx.select({ id: refunds.lineId }).from(refunds).where(and(
        eq(refunds.businessId, input.businessId), eq(refunds.bankAccountId, account), eq(refunds.bankReference, bankReference),
      )).limit(1);
      if (duplicate) throw new ConflictError("This bank transfer is already recorded as a COD refund.");
    } else {
      ({ accountId } = await resolveCashRefund(tx, input, line.locationId, payment.staffLocationId));
      await recordCashRefundInTx(tx, input.businessId, input.actorUserId, line.locationId, amount, refund.id, null, "steadfast_cod_refund");
    }
    const { entry, reused } = await postJournalEntry(tx, {
      businessId: input.businessId, actorUserId: input.actorUserId, sourceType: "steadfast_cod_refund", sourceId: refund.id,
      cashFlowCategory: "operating", memo: `Steadfast COD refund for sale ${line.saleId}`,
      lines: [
        { accountCode: STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT, debit: amount, locationId: line.locationId },
        { accountId, credit: amount, locationId: line.locationId },
      ],
    });
    if (reused) throw new ConflictError("A journal already exists for this customer COD refund.");
    await tx.update(refunds).set({ postedAt: new Date(), journalId: entry.id, bankReference }).where(eq(refunds.id, refund.id));
    await recordOrderEventInTx(tx, {
      businessId: input.businessId, saleId: line.saleId, actorUserId: input.actorUserId,
      eventType: "courier_unexpected_cod_refunded", note: "Unexpected Steadfast COD refunded to the customer",
      metadata: { payoutId: input.payoutId, lineId: input.lineId, refundId: refund.id, journalId: entry.id, amountPoisha: refund.amountPoisha, method: refund.method },
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_posted",
      { refundId: refund.id, amountPoisha: refund.amountPoisha, method: refund.method, approvedBy: refund.approvedBy, journalId: entry.id, accountId });
    return line.saleId;
  });
  if (saleId !== null) publishRealtime(input.businessId, null, { kind: "order.updated", saleId });
}

async function requireRefundReversalDate(tx: Tx, input: RefundAttempt, journalId: number, entryDate: string) {
  const [journal] = await tx.select({ entryDate: journalEntries.entryDate }).from(journalEntries).where(and(
    eq(journalEntries.businessId, input.businessId), eq(journalEntries.id, journalId),
    eq(journalEntries.sourceType, "steadfast_cod_refund"), eq(journalEntries.sourceId, input.refundId), eq(journalEntries.status, "posted"),
  ));
  if (!journal) throw new ConflictError("The original customer refund journal could not be verified.");
  if (entryDate < journal.entryDate || entryDate > await todayForBusiness(tx, input.businessId)) {
    throw new ConflictError("Choose a reversal date between the original refund date and today.");
  }
  await ensureOpenPeriodInTx(tx, input.businessId, entryDate);
}

export async function setSteadfastCodRefundReversalApproval(input: RefundAttempt, approval: ReversalApproval | null) {
  await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund?.journalId) throw new ConflictError("Record the customer refund before reviewing a reversal.");
    if (refund.reversalPostedAt) throw new ConflictError("The refund reversal is already posted.");
    if (approval) {
      if (refund.reversalApprovedAt) {
        if (refund.reversalReason === approval.reason && refund.reversalEntryDate === approval.entryDate) return;
        throw new ConflictError("Reopen the refund reversal approval before changing its date or reason.");
      }
      await requireRefundReversalDate(tx, input, refund.journalId, approval.entryDate);
    } else if (!refund.reversalApprovedAt) return;
    await tx.update(refunds).set({
      reversalReason: approval?.reason ?? null, reversalEntryDate: approval?.entryDate ?? null,
      reversalApprovedBy: approval ? input.actorUserId : null, reversalApprovedAt: approval ? new Date() : null,
    }).where(eq(refunds.id, refund.id));
    await auditRefund(tx, input, line.saleId, approval
      ? "finance.steadfast_cod_refund_reversal_approved" : "finance.steadfast_cod_refund_reversal_approval_reopened",
    { refundId: refund.id, journalId: refund.journalId, amountPoisha: refund.amountPoisha,
      entryDate: approval?.entryDate ?? refund.reversalEntryDate, reason: approval?.reason ?? refund.reversalReason });
  });
}

export async function postSteadfastCodRefundReversal(input: RefundAttempt, method: Method, staffLocationId?: number) {
  const saleId = await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund?.journalId || !refund.reversalEntryDate || !refund.reversalReason || refund.method !== method) {
      throw new ConflictError("Approve the refund reversal and confirm the original refund method.");
    }
    if (refund.reversalPostedAt) return null;
    await requireRefundReversalDate(tx, input, refund.journalId, refund.reversalEntryDate);
    if (refund.method === "cash") {
      const { accountId, sessionId } = await resolveCashRefund(tx, input, line.locationId, staffLocationId);
      const originalCashLines = await tx.select({ accountId: journalEntryLines.accountId, credit: journalEntryLines.credit })
        .from(journalEntryLines).where(and(eq(journalEntryLines.businessId, input.businessId), eq(journalEntryLines.entryId, refund.journalId)));
      const credits = originalCashLines.filter(({ credit }) => Number(credit) > 0);
      if (credits.length !== 1 || credits[0]?.accountId !== accountId || Math.round(Number(credits[0]?.credit) * 100) !== refund.amountPoisha) {
        throw new ConflictError("Record the returned cash using the original refund's cash account.");
      }
      if (sessionId !== null) await recordSteadfastCodCashReturnInTx(tx, {
        businessId: input.businessId, userId: input.actorUserId, sessionId, refundId: refund.id, amount: refund.amountPoisha / 100,
      });
    }
    const { entry } = await reverseSteadfastCodRefundJournalInTx(tx, {
      businessId: input.businessId, entryId: refund.journalId, actorUserId: input.actorUserId,
      entryDate: refund.reversalEntryDate, reason: refund.reversalReason,
    });
    await tx.update(refunds).set({
      reversalPostedAt: new Date(), reversalPostedBy: input.actorUserId, reversalJournalId: entry.id,
    }).where(eq(refunds.id, refund.id));
    const metadata = {
      payoutId: input.payoutId, lineId: input.lineId, refundId: refund.id, originalJournalId: refund.journalId,
      reversalJournalId: entry.id, amountPoisha: refund.amountPoisha, method: refund.method,
    };
    await recordOrderEventInTx(tx, {
      businessId: input.businessId, saleId: line.saleId, actorUserId: input.actorUserId,
      eventType: "courier_unexpected_cod_refund_reversed", note: "Steadfast customer COD refund reversed", metadata,
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reversal_posted",
      { ...metadata, approvedBy: refund.reversalApprovedBy, entryDate: refund.reversalEntryDate, reason: refund.reversalReason });
    return line.saleId;
  });
  if (saleId !== null) publishRealtime(input.businessId, null, { kind: "order.updated", saleId });
}
