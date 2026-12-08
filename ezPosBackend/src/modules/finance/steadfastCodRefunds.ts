import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { sales } from "../../db/schema/sales.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines, steadfastCodRefunds as refunds,
  steadfastPayoutReversals as reversals, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ensureOpenPeriodInTx, lockPayoutReconciliation, postJournalEntry, resolveCashAccountForMethod, todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { findOpenSessionForAttribution, recordCashRefundInTx } from "../cashRegisters/cashRegisters.service.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { getRequireOpenDrawer } from "../posSettings/posSettings.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { getPayoutPostingAccounts } from "./sslcommerzPayoutLedger.js";

type RefundScope = { businessId: number; payoutId: number; lineId: number; actorUserId: number };
type Method = typeof refunds.$inferSelect.method;
export type CodRefundApproval = { reason: string } & ({ method: "cash" } | { method: "bank"; bankAccountId: number });

async function loadRefundInTx(tx: Tx, input: RefundScope) {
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
  const scope = and(eq(refunds.businessId, businessId), eq(refunds.lineId, lineId));
  const [refund] = await tx.select().from(refunds).where(scope);
  if (refund && refund.amountPoisha !== line.grossPoisha) {
    throw new ConflictError("The held COD amount changed after approval.");
  }
  return { line, refund, scope };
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
    throw new ForbiddenError("Switch to the order's location to issue its cash refund, or use a bank refund.");
  }
  const drawer = await findOpenSessionForAttribution(tx, input.businessId, input.actorUserId, saleLocationId);
  if (!drawer && await getRequireOpenDrawer(input.businessId, tx)) {
    throw new ConflictError("Open your register before issuing the cash refund.");
  }
  const { account } = await resolveCashAccountForMethod(tx, input.businessId, "cash", { registerSessionId: drawer?.id ?? null });
  if (!account.isCash || account.type !== "asset" || account.archivedAt) {
    throw new ConflictError("Choose an active cash account before issuing the refund.");
  }
  return account.id;
}

export async function setSteadfastCodRefundApproval(input: RefundScope, approval: CodRefundApproval | null) {
  await db.transaction(async (tx) => {
    const { line, refund, scope } = await loadRefundInTx(tx, input);
    if (refund?.postedAt) throw new ConflictError("This customer refund is already recorded.");
    if (!approval) {
      if (!refund) return;
      if (refund.claimedBy !== null) throw new ConflictError("The staff member preparing the refund must release the unpaid claim first.");
      await tx.delete(refunds).where(scope);
      await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_reopened",
        { amountPoisha: refund.amountPoisha, approvedBy: refund.approvedBy });
      return;
    }
    const bankAccountId = approval.method === "bank" ? approval.bankAccountId : null;
    if (refund) {
      if (refund.method === approval.method && refund.bankAccountId === bankAccountId && refund.reason === approval.reason) return;
      throw new ConflictError("Reopen the approval before changing how the customer will be refunded.");
    }
    if (bankAccountId !== null) await activeBankAccount(tx, input.businessId, bankAccountId);
    await tx.insert(refunds).values({
      businessId: input.businessId, lineId: input.lineId, amountPoisha: line.grossPoisha,
      method: approval.method, bankAccountId, reason: approval.reason, approvedBy: input.actorUserId,
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_approved",
      { amountPoisha: line.grossPoisha, method: approval.method, bankAccountId, reason: approval.reason });
  });
}

export async function claimSteadfastCodRefund(input: RefundScope, method: Method, staffLocationId?: number) {
  await db.transaction(async (tx) => {
    const { line, refund, scope } = await loadRefundInTx(tx, input);
    if (!refund || refund.method !== method) throw new ConflictError("Approve the refund method before starting the refund.");
    if (refund.postedAt) throw new ConflictError("This customer refund is already recorded.");
    if (refund.claimedBy !== null && refund.claimedBy !== input.actorUserId) {
      throw new ConflictError("Another staff member is already preparing this refund.");
    }
    if (method === "bank") await activeBankAccount(tx, input.businessId, refund.bankAccountId!);
    else await resolveCashRefund(tx, input, line.locationId, staffLocationId);
    await ensureOpenPeriodInTx(tx, input.businessId, await todayForBusiness(tx, input.businessId));
    if (refund.claimedBy === input.actorUserId) return;
    await tx.update(refunds).set({ claimedBy: input.actorUserId, claimedAt: new Date() }).where(scope);
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_claimed", { amountPoisha: refund.amountPoisha });
  });
}

export async function releaseSteadfastCodRefund(input: RefundScope) {
  await db.transaction(async (tx) => {
    const { line, refund, scope } = await loadRefundInTx(tx, input);
    if (!refund || refund.postedAt) throw new ConflictError("Only a pending refund can be released.");
    if (refund.claimedBy === null) return;
    if (refund.claimedBy !== input.actorUserId) throw new ForbiddenError("Only the staff member preparing this refund can release the claim.");
    await tx.update(refunds).set({ claimedBy: null, claimedAt: null }).where(scope);
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_claim_released", { amountPoisha: refund.amountPoisha });
  });
}

export async function postSteadfastCodRefund(
  input: RefundScope,
  payment: { method: "cash"; staffLocationId: number } | { method: "bank"; bankReference: string },
) {
  const saleId = await db.transaction(async (tx) => {
    const { line, refund, scope } = await loadRefundInTx(tx, input);
    if (!refund || refund.method !== payment.method || refund.claimedBy !== input.actorUserId) {
      throw new ConflictError("Start the approved refund before recording the payment.");
    }
    const bankReference = payment.method === "bank" ? payment.bankReference.replace(/\s+/g, " ").toUpperCase() : null;
    if (refund.postedAt) {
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
      accountId = await resolveCashRefund(tx, input, line.locationId, payment.staffLocationId);
      await recordCashRefundInTx(tx, input.businessId, input.actorUserId, line.locationId, amount, input.lineId, null, "steadfast_cod_refund");
    }
    const { entry, reused } = await postJournalEntry(tx, {
      businessId: input.businessId, actorUserId: input.actorUserId, sourceType: "steadfast_cod_refund", sourceId: input.lineId,
      cashFlowCategory: "operating", memo: `Steadfast COD refund for sale ${line.saleId}`,
      lines: [
        { accountCode: STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT, debit: amount, locationId: line.locationId },
        { accountId, credit: amount, locationId: line.locationId },
      ],
    });
    if (reused) throw new ConflictError("A journal already exists for this customer COD refund.");
    await tx.update(refunds).set({ postedAt: new Date(), journalId: entry.id, bankReference }).where(scope);
    await recordOrderEventInTx(tx, {
      businessId: input.businessId, saleId: line.saleId, actorUserId: input.actorUserId,
      eventType: "courier_unexpected_cod_refunded", note: "Unexpected Steadfast COD refunded to the customer",
      metadata: { payoutId: input.payoutId, lineId: input.lineId, journalId: entry.id, amountPoisha: refund.amountPoisha, method: refund.method },
    });
    await auditRefund(tx, input, line.saleId, "finance.steadfast_cod_refund_posted",
      { amountPoisha: refund.amountPoisha, method: refund.method, approvedBy: refund.approvedBy, journalId: entry.id, accountId });
    return line.saleId;
  });
  if (saleId !== null) publishRealtime(input.businessId, null, { kind: "order.updated", saleId });
}
