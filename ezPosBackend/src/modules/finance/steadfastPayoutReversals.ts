import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { sales } from "../../db/schema/sales.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import {
  sslcommerzPayouts as payouts, sslcommerzPayoutDeposits as bankMovements, sslcommerzSettlementLines as lines,
  steadfastPayoutReversals as reversals, type SteadfastReversalResult,
  steadfastCodRefunds,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ensureOpenPeriodInTx, lockPayoutReconciliation, reverseSteadfastJournalInTx } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { clearSteadfastRefundRemindersInTx } from "./steadfastCodRefundReminders.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { steadfastMatchKey } from "./steadfastPayouts.js";

type Payout = typeof payouts.$inferSelect;
type Approval = { reason: string; entryDate: string };

async function loadReversal(tx: Tx, businessId: number, payoutId: number) {
  const scope = and(eq(payouts.businessId, businessId), eq(payouts.id, payoutId), eq(payouts.provider, "steadfast"));
  const [payout] = await tx.select().from(payouts).where(scope);
  if (!payout) throw new NotFoundError("Steadfast payout not found.");
  if (!payout.completedAt || !payout.postedJournalId) throw new ConflictError("Post the Steadfast remittance before reversing it.");
  const [reversal] = await tx.select().from(reversals)
    .where(and(eq(reversals.businessId, businessId), eq(reversals.payoutId, payoutId)));
  return { payout, reversal };
}

async function prepareReversal(tx: Tx, payout: Payout, entryDate: string) {
  const { id: payoutId, businessId } = payout;
  const [refund] = await tx.select({ postedAt: steadfastCodRefunds.postedAt })
    .from(steadfastCodRefunds).innerJoin(lines, and(eq(lines.businessId, steadfastCodRefunds.businessId),
      eq(lines.id, steadfastCodRefunds.lineId)))
    .where(and(eq(lines.businessId, businessId), eq(lines.payoutId, payoutId), isNull(steadfastCodRefunds.reversalPostedAt)))
    .orderBy(sql`${steadfastCodRefunds.postedAt} DESC NULLS LAST`).limit(1);
  if (refund) {
    throw new ConflictError(refund.postedAt
      ? "This payout includes COD already refunded to a customer."
      : "Reopen the customer COD refund approval before reversing the payout.");
  }
  if (payout.nonBankDisposition === "carry_forward") {
    const [dependent] = await tx.select({ reference: payouts.reference }).from(lines)
      .innerJoin(payouts, eq(payouts.id, lines.payoutId))
      .innerJoin(journalEntries, eq(journalEntries.id, payouts.postedJournalId))
      .where(and(eq(lines.businessId, businessId), eq(lines.kind, "balance_offset"), eq(lines.matchStatus, "matched"),
        eq(lines.relatedReference, payout.reference), eq(payouts.provider, "steadfast"),
        ne(payouts.id, payoutId), eq(journalEntries.status, "posted"))).limit(1);
    if (dependent) throw new ConflictError(`Reverse Steadfast payout ${dependent.reference} before reversing the balance it used.`);
  }

  const movements = await tx.select({ id: bankMovements.id, journalId: bankMovements.journalId })
    .from(bankMovements).where(and(eq(bankMovements.businessId, businessId), eq(bankMovements.payoutId, payoutId)))
    .orderBy(asc(bankMovements.depositDate), asc(bankMovements.id));
  const journalIds = [...new Set([payout.postedJournalId!, ...movements.flatMap(({ journalId }) => journalId === null ? [] : [journalId])])];
  const journals = await tx.select({
    id: journalEntries.id, status: journalEntries.status, sourceType: journalEntries.sourceType,
    sourceId: journalEntries.sourceId, entryDate: journalEntries.entryDate,
  }).from(journalEntries).where(and(eq(journalEntries.businessId, businessId),
    or(inArray(journalEntries.id, journalIds), and(eq(journalEntries.sourceType, "steadfast_payout_reclassification"),
      eq(journalEntries.sourceId, payoutId))))).orderBy(asc(journalEntries.id));
  const journalsById = new Map(journals.map((journal) => [journal.id, journal]));
  const main = journalsById.get(payout.postedJournalId!);
  if (!main || main.sourceType !== "steadfast_payout" || main.sourceId !== payoutId
    || (payout.nonBankDisposition ? movements.length !== 0 : movements[0]?.journalId !== main.id)
    || movements.slice(1).some(({ id, journalId }) => {
      const journal = journalId === null ? undefined : journalsById.get(journalId);
      return journal?.sourceType !== "steadfast_payout_deposit" || journal.sourceId !== id;
    }) || journals.some((journal) => journal.status !== "posted")) {
    throw new ConflictError("The original remittance journals are incomplete or have already changed.");
  }
  if (journals.some((journal) => journal.entryDate > entryDate)) {
    throw new ConflictError("The reversal date must be on or after every original journal date.");
  }
  await ensureOpenPeriodInTx(tx, businessId, entryDate);

  const postedLines = await tx.select().from(lines)
    .where(and(eq(lines.businessId, businessId), eq(lines.payoutId, payoutId))).orderBy(asc(lines.id));
  const orderLines = postedLines.filter((line) => line.kind !== "balance_offset");
  const saleIds = orderLines.flatMap(({ saleId }) => saleId === null ? [] : [saleId]);
  const orders = await tx.select({
    id: sales.id, status: sales.status, paymentStatus: sales.paymentStatus, due: sales.dueAmount,
    finalTotal: sales.finalTotal, shipmentId: saleShipments.id,
    provider: saleShipments.courierProvider, invoice: saleShipments.courierInvoice,
    consignment: saleShipments.courierConsignmentId, shippingCost: saleShipments.shippingCost, returnShippingCost: saleShipments.returnShippingCost,
  }).from(sales).innerJoin(saleShipments, and(eq(saleShipments.saleId, sales.id), eq(saleShipments.businessId, sales.businessId)))
    .where(and(eq(sales.businessId, businessId), inArray(sales.id, saleIds)))
    .orderBy(asc(sales.id)).for("update", { of: [sales, saleShipments] });
  const orderById = new Map(orders.map((order) => [order.id, order]));
  const payments = await tx.select().from(salePayments)
    .where(and(eq(salePayments.businessId, businessId), inArray(salePayments.saleId, saleIds))).orderBy(asc(salePayments.id));
  const paymentsBySale = Map.groupBy(payments, (payment) => payment.saleId);
  const refunds = await tx.select({ saleId: saleRefunds.saleId }).from(saleRefunds)
    .where(and(eq(saleRefunds.businessId, businessId), inArray(saleRefunds.saleId,
      orderLines.flatMap((line) => line.kind === "payment" && line.saleId !== null ? [line.saleId] : []))));
  const refundedSales = new Set(refunds.map(({ saleId }) => saleId));

  type OrderEffect = {
    order: Omit<(typeof orders)[number], "returnShippingCost">;
    lineId: number;
    shippingCostPoisha: number;
    restoredDuePoisha: number;
    manualPaymentIds: number[];
    payment: typeof salePayments.$inferSelect | null;
    remainingPaidPoisha: number;
    returnShippingCostPoisha?: number;
    unexpectedCodPoisha?: number;
  };
  const orderEffects = orderLines.map<OrderEffect>((line) => {
    const matchedOrder = line.saleId === null ? undefined : orderById.get(line.saleId);
    const returnFee = line.kind === "return_fee";
    if (!matchedOrder || line.matchKey !== steadfastMatchKey(matchedOrder.id, line.kind) || matchedOrder.provider !== "steadfast"
      || matchedOrder.invoice !== line.relatedReference || matchedOrder.consignment !== line.reference
      || toPoisha(returnFee ? matchedOrder.returnShippingCost : Number(matchedOrder.shippingCost ?? 0)) !== line.feePoisha) {
      throw new ConflictError(`The shipment for consignment ${line.reference} changed after posting.`);
    }
    // Preserve the pre-existing reversal evidence shape for ordinary COD and courier fees.
    const { returnShippingCost: _returnShippingCost, ...order } = matchedOrder;
    const costBefore = line.steadfastShippingCostBeforePoisha ?? 0;
    const shippingCostPoisha = returnFee ? toPoisha(Number(order.shippingCost ?? 0)) : costBefore;
    if (line.kind === "fee" || returnFee || line.steadfastUnexpectedCod) {
      return {
        order, lineId: line.id, shippingCostPoisha, restoredDuePoisha: 0, manualPaymentIds: [], payment: null, remainingPaidPoisha: 0,
        ...(returnFee && { returnShippingCostPoisha: costBefore }),
        ...(line.steadfastUnexpectedCod && { unexpectedCodPoisha: line.grossPoisha }),
      };
    }
    const orderPayments = paymentsBySale.get(order.id) ?? [];
    const manual = line.steadfastManualCollections ?? [];
    const manualPaymentIds = manual.map(({ paymentId }) => paymentId);
    const linked = orderPayments.filter((payment) => payment.steadfastReconciledLineId === line.id);
    const restore = line.grossPoisha - manual.reduce((sum, receipt) => sum + receipt.grossPoisha, 0);
    const candidates = orderPayments.filter((payment) => payment.paymentMethod === "steadfast" && payment.reference === line.reference);
    const payment = candidates[0] ?? null;
    if (line.kind !== "payment" || order.status !== "completed" || order.paymentStatus !== "paid"
      || order.due !== 0 || refundedSales.has(order.id) || linked.length !== manual.length
      || manual.some((receipt) => !linked.some((row) => row.id === receipt.paymentId && toPoisha(row.amount) === receipt.grossPoisha))
      || restore < 0 || (restore === 0 ? candidates.length > 0 : candidates.length !== 1 || !payment
        || payment.notes !== `Steadfast remittance ${payout.reference}` || toPoisha(payment.amount) !== restore)) {
      throw new ConflictError(`The payment or refund history for consignment ${line.reference} changed after posting.`);
    }
    const remainingPaidPoisha = orderPayments.reduce((sum, row) => sum + (row.id === payment?.id ? 0 : toPoisha(row.amount)), 0);
    if (payment && remainingPaidPoisha + restore !== toPoisha(Number(order.finalTotal))) {
      throw new ConflictError(`The payment total for consignment ${line.reference} no longer matches the order.`);
    }
    return { order, lineId: line.id, shippingCostPoisha, restoredDuePoisha: restore, manualPaymentIds, payment, remainingPaidPoisha };
  });
  const generatedIds = orderEffects.flatMap(({ payment }) => payment ? [payment.id] : []);
  if (generatedIds.length) {
    const [intent] = await tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents)
      .where(and(eq(salePaymentIntents.businessId, businessId), inArray(salePaymentIntents.capturedSalePaymentId, generatedIds))).limit(1);
    if (intent) throw new ConflictError("An external payment intent is linked to a remittance payment.");
  }
  return { journals, orderEffects, generatedIds, evidenceHash: sha256OfJson({ journals, orderEffects, movements }) };
}

export async function setSteadfastReversalApproval(businessId: number, payoutId: number, actorUserId: number, approval: Approval | null) {
  await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const { payout, reversal } = await loadReversal(tx, businessId, payoutId);
    if (reversal?.postedAt) throw new ConflictError("This Steadfast remittance reversal is already posted.");
    if (reversal) {
      if (approval) {
        if (approval.reason === reversal.reason && approval.entryDate === reversal.entryDate) return;
        throw new ConflictError("Reopen the reversal approval to change its date or reason.");
      }
      await tx.delete(reversals).where(and(eq(reversals.businessId, businessId), eq(reversals.payoutId, payoutId)));
    } else {
      if (!approval) return;
      const { evidenceHash } = await prepareReversal(tx, payout, approval.entryDate);
      await tx.insert(reversals).values({ ...approval, payoutId, businessId, approvedBy: actorUserId, evidenceHash });
    }
    await tx.update(payouts).set({ updatedAt: new Date() }).where(eq(payouts.id, payoutId));
    await recordAuditInTx(tx, {
      businessId, actorUserId, entityType: "steadfast_payout", entityId: payoutId,
      action: approval ? "finance.steadfast_reversal_approved" : "finance.steadfast_reversal_approval_reopened",
      metadata: { entryDate: approval?.entryDate ?? reversal?.entryDate, reason: approval?.reason ?? reversal?.reason },
    });
  });
}

export async function postSteadfastReversal(businessId: number, payoutId: number, actorUserId: number) {
  const affected = await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const { payout, reversal } = await loadReversal(tx, businessId, payoutId);
    if (!reversal) throw new ConflictError("Approve the remittance reversal before posting it.");
    if (reversal.postedAt) return [];
    const { journals, generatedIds, orderEffects, evidenceHash } = await prepareReversal(tx, payout, reversal.entryDate);
    if (evidenceHash !== reversal.evidenceHash) throw new ConflictError("The reversal evidence changed. Reopen approval and review it again.");
    const result: SteadfastReversalResult = { journals: [], archivedPayments: [], restoredOrders: [] };
    for (const journal of journals) {
      const { entry } = await reverseSteadfastJournalInTx(tx, {
        businessId, entryId: journal.id, entryDate: reversal.entryDate, reason: reversal.reason, actorUserId,
      });
      result.journals.push({ originalJournalId: journal.id, reversalJournalId: entry.id, entryNo: entry.entryNo });
    }
    if (generatedIds.length) {
      // Preserve the exact payment rows in the reversal audit. Removing them from active payments
      // keeps every receipt, due, and profitability calculation on the same balances.
      result.archivedPayments = await tx.delete(salePayments).where(and(
        eq(salePayments.businessId, businessId), eq(salePayments.paymentMethod, "steadfast"), inArray(salePayments.id, generatedIds),
      )).returning();
      if (result.archivedPayments.length !== generatedIds.length) throw new ConflictError("A remittance payment could not be archived.");
    }
    for (const { order, lineId, restoredDuePoisha, manualPaymentIds, remainingPaidPoisha, shippingCostPoisha,
      returnShippingCostPoisha, unexpectedCodPoisha, payment } of orderEffects) {
      if (payment) await tx.update(sales).set({
        dueAmount: restoredDuePoisha / 100, paymentStatus: remainingPaidPoisha > 0 ? "partial" : "unpaid",
      }).where(and(eq(sales.businessId, businessId), eq(sales.id, order.id)));
      if (manualPaymentIds.length) await tx.update(salePayments).set({ steadfastReconciledLineId: null })
        .where(and(eq(salePayments.businessId, businessId), eq(salePayments.steadfastReconciledLineId, lineId),
          inArray(salePayments.id, manualPaymentIds)));
      await tx.update(saleShipments).set({
        ...(returnShippingCostPoisha !== undefined
          ? { returnShippingCost: returnShippingCostPoisha / 100 } : { shippingCost: shippingCostPoisha / 100 }),
        updatedAt: new Date(),
      })
        .where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.id, order.shipmentId)));
      await releaseEligibleInvoiceCommissionInTx(tx, businessId, order.id);
      const effect = { saleId: order.id, restoredDuePoisha, manualPaymentIds, shippingCostPoisha,
        ...(returnShippingCostPoisha !== undefined && { returnShippingCostPoisha }),
        ...(unexpectedCodPoisha !== undefined && { unexpectedCodPoisha }) };
      result.restoredOrders.push(effect);
      await recordOrderEventInTx(tx, {
        businessId, saleId: order.id, actorUserId, eventType: "courier_remittance_reversed",
        note: `Steadfast remittance reversed · ${payout.reference}`,
        metadata: { ...effect, payoutId, archivedPaymentId: payment?.id ?? null, reason: reversal.reason },
      });
    }
    await tx.update(lines).set({ matchKey: null })
      .where(and(eq(lines.businessId, businessId), eq(lines.payoutId, payoutId)));
    await clearSteadfastRefundRemindersInTx(tx, businessId, orderEffects.filter((effect) => effect.unexpectedCodPoisha !== undefined)
      .map(({ lineId }) => lineId));
    const postedAt = new Date();
    await tx.update(reversals).set({ postedAt, postedBy: actorUserId, result })
      .where(and(eq(reversals.businessId, businessId), eq(reversals.payoutId, payoutId)));
    await tx.update(payouts).set({ updatedAt: postedAt }).where(eq(payouts.id, payoutId));
    await recordAuditInTx(tx, {
      businessId, actorUserId, entityType: "steadfast_payout", entityId: payoutId, action: "finance.steadfast_reversal_posted",
      metadata: { approvedBy: reversal.approvedBy, reason: reversal.reason, entryDate: reversal.entryDate,
        journals: result.journals, paymentsArchived: generatedIds, restoredOrders: result.restoredOrders },
    });
    return result.restoredOrders.map(({ saleId }) => saleId);
  });
  affected.forEach((saleId) => publishRealtime(businessId, null, { kind: "order.updated", saleId }));
}
import { releaseEligibleInvoiceCommissionInTx } from "../commission/commission.service.js";
