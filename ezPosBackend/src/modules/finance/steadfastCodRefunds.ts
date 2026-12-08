import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { sales } from "../../db/schema/sales.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines, steadfastCodRefunds as refunds,
  steadfastCodRefundFollowUps as followUps,
  steadfastCodRefundRecoveries as recoveries,
  steadfastPayoutReversals as reversals, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ensureOpenPeriodInTx, lockPayoutReconciliation, postJournalEntry, resolveCashAccountForMethod, reverseSteadfastCodRefundJournalInTx, todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { findOpenSessionForAttribution, recordCashRefundInTx, recordSteadfastCodCashReturnInTx } from "../cashRegisters/cashRegisters.service.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { getRequireOpenDrawer } from "../posSettings/posSettings.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { getPayoutPostingAccounts } from "./sslcommerzPayoutLedger.js";
import { normalizeBankTransferReference } from "./sslcommerzSettlementCsv.js";
import { clearSettledSteadfastRefundReminderInTx, createDueSteadfastRefundRemindersInTx } from "./steadfastCodRefundReminders.js";

type RefundScope = { businessId: number; payoutId: number; lineId: number; actorUserId: number; completedFollowUpOnly?: boolean };
type RefundAttempt = RefundScope & { refundId: number };
type Method = typeof refunds.$inferSelect.method;
type ReversalApproval = { entryDate: string; reason: string; amountPoisha: number; recoveryReference: string };
export type CodRefundApproval = { reason: string } & ({ method: "cash" } | { method: "bank"; bankAccountId: number });

async function loadRefundInTx(tx: Tx, input: RefundScope & { refundId?: number }) {
  const { businessId, payoutId, lineId } = input;
  await lockPayoutReconciliation(tx, businessId);
  const [line] = await tx.select({
    saleId: sales.id, locationId: sales.locationId, grossPoisha: lines.grossPoisha,
    matchKey: lines.matchKey, consignment: lines.reference,
    completedAt: payouts.completedAt, journalStatus: journalEntries.status,
    reversalApprovedAt: reversals.approvedAt,
    followUpCompletedAt: followUps.completedAt,
  }).from(lines)
    .innerJoin(payouts, and(eq(payouts.id, lines.payoutId), eq(payouts.businessId, lines.businessId)))
    .innerJoin(sales, and(eq(sales.id, lines.saleId), eq(sales.businessId, lines.businessId)))
    .leftJoin(journalEntries, and(eq(journalEntries.id, payouts.postedJournalId), eq(journalEntries.businessId, payouts.businessId)))
    .leftJoin(reversals, and(eq(reversals.payoutId, payouts.id), eq(reversals.businessId, payouts.businessId)))
    .leftJoin(followUps, and(eq(followUps.lineId, lines.id), eq(followUps.businessId, lines.businessId)))
    .where(and(eq(lines.id, lineId), eq(lines.businessId, businessId), eq(lines.payoutId, payoutId),
      eq(payouts.provider, "steadfast"), eq(lines.steadfastUnexpectedCod, true), eq(lines.kind, "payment"), eq(lines.matchStatus, "matched")));
  if (!line) throw new NotFoundError("Unexpected Steadfast COD entry not found.");
  if (input.completedFollowUpOnly && !line.followUpCompletedAt) {
    throw new ConflictError("This refund no longer has a completed follow-up.");
  }
  if (!line.completedAt || line.journalStatus !== "posted" || !line.matchKey) {
    throw new ConflictError("Post the Steadfast payout before refunding its COD. A reversed payout cannot be refunded.");
  }
  if (line.reversalApprovedAt) throw new ConflictError("Reopen the payout reversal approval before refunding its COD.");
  const [refund] = await tx.select().from(refunds).where(and(eq(refunds.businessId, businessId), eq(refunds.lineId, lineId),
    input.refundId === undefined ? undefined : eq(refunds.id, input.refundId))).orderBy(desc(refunds.id)).limit(1);
  if (input.refundId !== undefined && !refund) throw new NotFoundError("Customer COD refund attempt not found.");
  if (refund && refund.amountPoisha > line.grossPoisha) {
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
  input: RefundScope, decision: { approval: CodRefundApproval; previousRefundId: number | null; expectedAmountPoisha?: number | undefined } | { refundId: number },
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
    const { approval, previousRefundId, expectedAmountPoisha } = decision;
    const bankAccountId = approval.method === "bank" ? approval.bankAccountId : null;
    if (refund && !refund.postedAt) {
      if (refund.method === approval.method && refund.bankAccountId === bankAccountId && refund.reason === approval.reason
        && (expectedAmountPoisha === undefined || refund.amountPoisha === expectedAmountPoisha)) return;
      throw new ConflictError("Reopen the approval before changing how the customer will be refunded.");
    }
    if (previousRefundId !== (refund?.id ?? null)) throw new ConflictError("Refresh the payout before approving a new refund.");
    const attempts = await tx.select({ amountPoisha: refunds.amountPoisha, reversedPoisha: refunds.reversedPoisha })
      .from(refunds).where(and(eq(refunds.businessId, input.businessId), eq(refunds.lineId, input.lineId)));
    const amountPoisha = attempts.reduce((balance, attempt) => balance - attempt.amountPoisha + attempt.reversedPoisha, line.grossPoisha);
    if (amountPoisha <= 0) throw new ConflictError("There is no outstanding customer refund on this line.");
    if ((previousRefundId !== null || expectedAmountPoisha !== undefined) && expectedAmountPoisha !== amountPoisha) {
      throw new ConflictError("The amount payable changed. Refresh the payout and review the replacement amount.");
    }
    if (bankAccountId !== null) await activeBankAccount(tx, input.businessId, bankAccountId);
    const [created] = await tx.insert(refunds).values({
      businessId: input.businessId, lineId: input.lineId, amountPoisha,
      method: approval.method, bankAccountId, reason: approval.reason, approvedBy: input.actorUserId,
    }).returning({ id: refunds.id });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_approved",
      { refundId: created!.id, previousRefundId, amountPoisha, method: approval.method, bankAccountId, reason: approval.reason });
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
  payment: { method: "cash"; staffLocationId: number } | {
    method: "bank"; bankReference: string;
    confirmation?: { consignment: string; bankAccountId: number; amountPoisha: number };
  },
) {
  const saleId = await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund || refund.method !== payment.method || refund.claimedBy !== input.actorUserId) {
      throw new ConflictError("Start the approved refund before recording the payment.");
    }
    if (payment.method === "bank" && payment.confirmation) {
      const { consignment, amountPoisha, bankAccountId } = payment.confirmation;
      if (consignment !== line.consignment || bankAccountId !== refund.bankAccountId || amountPoisha !== refund.amountPoisha) {
        throw new ConflictError("The CSV consignment, bank account, or amount differs from the approved refund.");
      }
    }
    const bankReference = payment.method === "bank" ? normalizeBankTransferReference(payment.bankReference) : null;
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
    await clearSettledSteadfastRefundReminderInTx(tx, input.businessId, input.lineId);
    await recordOrderEventInTx(tx, {
      businessId: input.businessId, saleId: line.saleId, actorUserId: input.actorUserId,
      eventType: "courier_unexpected_cod_refunded", note: "Unexpected Steadfast COD refunded to the customer",
      metadata: { payoutId: input.payoutId, lineId: input.lineId, refundId: refund.id, journalId: entry.id, amountPoisha: refund.amountPoisha, method: refund.method },
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_posted",
      {
        refundId: refund.id, amountPoisha: refund.amountPoisha, method: refund.method, approvedBy: refund.approvedBy,
        journalId: entry.id, accountId,
        ...(payment.method === "bank" && payment.confirmation && { source: "bank_confirmation_csv", bankReference }),
      });
    return line.saleId;
  });
  if (saleId !== null) publishRealtime(input.businessId, null, { kind: "order.updated", saleId });
}

async function originalRefundAccount(tx: Tx, input: RefundAttempt, journalId: number, amountPoisha: number, entryDate: string) {
  const [journal] = await tx.select({ entryDate: journalEntries.entryDate }).from(journalEntries).where(and(
    eq(journalEntries.businessId, input.businessId), eq(journalEntries.id, journalId),
    eq(journalEntries.sourceType, "steadfast_cod_refund"), eq(journalEntries.sourceId, input.refundId), eq(journalEntries.status, "posted"),
  ));
  if (!journal) throw new ConflictError("The original customer refund journal could not be verified.");
  if (entryDate < journal.entryDate || entryDate > await todayForBusiness(tx, input.businessId)) {
    throw new ConflictError("Choose a reversal date between the original refund date and today.");
  }
  await ensureOpenPeriodInTx(tx, input.businessId, entryDate);
  const originalLines = await tx.select({
    accountId: journalEntryLines.accountId, credit: journalEntryLines.credit, locationId: journalEntryLines.locationId,
  }).from(journalEntryLines).where(and(eq(journalEntryLines.businessId, input.businessId), eq(journalEntryLines.entryId, journalId)));
  const credits = originalLines.filter(({ credit }) => Number(credit) > 0);
  const credit = credits[0];
  if (credits.length !== 1 || !credit || toPoisha(Number(credit.credit)) !== amountPoisha) {
    throw new ConflictError("The original refund account or amount could not be verified.");
  }
  return credit;
}

function recoveryScope(input: RefundAttempt) {
  return and(eq(recoveries.businessId, input.businessId), eq(recoveries.refundId, input.refundId));
}

export async function setSteadfastCodRefundReversalApproval(
  input: RefundAttempt, decision: { approval: ReversalApproval } | { recoveryId: number },
) {
  await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    if (!refund?.journalId) throw new ConflictError("Record the customer refund before reviewing a reversal.");
    const scope = recoveryScope(input);
    if ("recoveryId" in decision) {
      const [recovery] = await tx.select().from(recoveries).where(and(scope, eq(recoveries.id, decision.recoveryId)));
      if (!recovery) throw new NotFoundError("Refund reversal approval not found.");
      if (recovery.postedAt) throw new ConflictError("The refund reversal is already posted.");
      if (recovery.reopenedAt) return;
      await tx.update(recoveries).set({ reopenedAt: new Date() }).where(eq(recoveries.id, recovery.id));
      await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reversal_approval_reopened", {
        refundId: refund.id, recoveryId: recovery.id, amountPoisha: recovery.amountPoisha, entryDate: recovery.entryDate, reason: recovery.reason,
      });
      return;
    }
    const { approval } = decision;
    if (approval.amountPoisha <= 0 || approval.amountPoisha > refund.amountPoisha - refund.reversedPoisha) {
      throw new ConflictError("The reversal amount exceeds the remaining paid amount of this refund.");
    }
    const recoveryReference = approval.recoveryReference.replace(/\s+/g, " ").toUpperCase();
    const [pending] = await tx.select().from(recoveries).where(and(scope, isNull(recoveries.postedAt), isNull(recoveries.reopenedAt)));
    if (pending) {
      if (pending.amountPoisha === approval.amountPoisha && pending.entryDate === approval.entryDate
        && pending.reason === approval.reason && pending.recoveryReference === recoveryReference) return;
      throw new ConflictError("Reopen the existing refund reversal approval before changing its details.");
    }
    const { accountId } = await originalRefundAccount(tx, input, refund.journalId, refund.amountPoisha, approval.entryDate);
    const [duplicate] = await tx.select({ id: recoveries.id }).from(recoveries).where(and(
      eq(recoveries.businessId, input.businessId), eq(recoveries.accountId, accountId),
      eq(recoveries.recoveryReference, recoveryReference), isNull(recoveries.reopenedAt),
    ));
    if (duplicate) throw new ConflictError("This return reference is already used for a refund reversal on this account.");
    const [created] = await tx.insert(recoveries).values({
      ...approval, recoveryReference, accountId, businessId: input.businessId, refundId: refund.id, approvedBy: input.actorUserId,
    }).returning({ id: recoveries.id });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reversal_approved", {
      refundId: refund.id, recoveryId: created!.id, journalId: refund.journalId,
      amountPoisha: approval.amountPoisha, entryDate: approval.entryDate, reason: approval.reason,
    });
  });
}

export async function postSteadfastCodRefundReversal(input: RefundAttempt, recoveryId: number, method: Method, staffLocationId?: number) {
  const saleId = await db.transaction(async (tx) => {
    const { line, refund } = await loadRefundInTx(tx, input);
    const [recovery] = await tx.select().from(recoveries).where(and(recoveryScope(input), eq(recoveries.id, recoveryId)));
    if (!refund?.journalId || !recovery || recovery.reopenedAt || refund.method !== method) {
      throw new ConflictError("Approve the refund reversal and confirm the original refund method.");
    }
    if (recovery.postedAt) return null;
    if (!recovery.recoveryReference) throw new ConflictError("Reopen this approval and add a return reference before posting.");
    const reversedPoisha = refund.reversedPoisha + recovery.amountPoisha;
    if (reversedPoisha > refund.amountPoisha) throw new ConflictError("The reversal amount exceeds the remaining paid amount of this refund.");
    const original = await originalRefundAccount(tx, input, refund.journalId, refund.amountPoisha, recovery.entryDate);
    if (original.accountId !== recovery.accountId) throw new ConflictError("The original refund account changed after approval.");
    const amount = recovery.amountPoisha / 100;
    if (refund.method === "cash") {
      const { accountId, sessionId } = await resolveCashRefund(tx, input, line.locationId, staffLocationId);
      if (original.accountId !== accountId) {
        throw new ConflictError("Record the returned cash using the original refund's cash account.");
      }
      if (sessionId !== null) await recordSteadfastCodCashReturnInTx(tx, {
        businessId: input.businessId, userId: input.actorUserId, sessionId, recoveryId, amount,
      });
    }
    const journalInput = { businessId: input.businessId, actorUserId: input.actorUserId, entryDate: recovery.entryDate };
    const result = recovery.amountPoisha === refund.amountPoisha
      ? await reverseSteadfastCodRefundJournalInTx(tx, { ...journalInput, entryId: refund.journalId, reason: recovery.reason })
      : await postJournalEntry(tx, {
        ...journalInput, sourceType: "steadfast_cod_refund_reversal", sourceId: recoveryId,
        cashFlowCategory: "operating", memo: `Steadfast COD refund recovery for sale ${line.saleId}`,
        lines: [
          { accountId: original.accountId, debit: amount, locationId: original.locationId },
          { accountCode: STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT, credit: amount, locationId: original.locationId },
        ],
      });
    if ("reused" in result && result.reused) throw new ConflictError("A journal already exists for this refund reversal.");
    const { entry } = result;
    const postedAt = new Date();
    await tx.update(recoveries).set({ postedAt, postedBy: input.actorUserId, journalId: entry.id }).where(eq(recoveries.id, recoveryId));
    await tx.update(refunds).set({ reversedPoisha, reversalPostedAt: reversedPoisha === refund.amountPoisha ? postedAt : null })
      .where(eq(refunds.id, refund.id));
    await createDueSteadfastRefundRemindersInTx(tx, input.businessId, [input.lineId], postedAt);
    const metadata = {
      payoutId: input.payoutId, lineId: input.lineId, refundId: refund.id, originalJournalId: refund.journalId,
      recoveryId, reversalJournalId: entry.id, amountPoisha: recovery.amountPoisha, reversedPoisha, method: refund.method,
    };
    await recordOrderEventInTx(tx, {
      businessId: input.businessId, saleId: line.saleId, actorUserId: input.actorUserId,
      eventType: "courier_unexpected_cod_refund_reversed",
      note: reversedPoisha === refund.amountPoisha ? "Steadfast customer COD refund fully recovered" : "Partial Steadfast customer COD refund recovered",
      metadata,
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reversal_posted",
      { ...metadata, approvedBy: recovery.approvedBy, entryDate: recovery.entryDate, reason: recovery.reason });
    return line.saleId;
  });
  if (saleId !== null) publishRealtime(input.businessId, null, { kind: "order.updated", saleId });
}
