import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { releaseEligibleInvoiceCommissionInTx } from "../commission/commission.service.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import {
  sslcommerzSettlementLines as settlementLines, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT,
  STEADFAST_SETTLEMENT_PAYABLE_ACCOUNT, type SettlementMatch,
} from "../../db/schema/sslcommerzPayouts.js";
import { type Tx } from "../../services/audit.js";
import { requireAccountByCode, STEADFAST_CLEARING_CODE, type JournalLineInput } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { emitWebhookEventInTx } from "../webhooks/webhookDelivery.service.js";
import { steadfastReturnStatus } from "../commerce/steadfast.client.js";
import { buildManualCodCredits, readManualCodEvidence, type ManualCodEvidence } from "./steadfastManualCod.js";
import { matchPayoutBalanceOffsets } from "./payoutBalanceOffsets.js";

type Line = typeof settlementLines.$inferSelect;
export const steadfastMatchKey = (saleId: number, kind: Line["kind"]) =>
  kind === "return_fee" ? `steadfast:return-fee:${saleId}` : `steadfast:${saleId}`;

async function readOrders(tx: Tx, businessId: number, lines: Line[]) {
  const invoices = lines.flatMap(({ kind, relatedReference }) => kind !== "balance_offset" && relatedReference ? [relatedReference] : []);
  const orders = await tx.select({
    id: sales.id, invoiceNumber: sales.invoiceNumber, due: sales.dueAmount, status: sales.status,
    fulfillment: sales.fulfillmentStatus, customerId: sales.customerId, locationId: sales.locationId,
    total: sales.finalTotal, paymentStatus: sales.paymentStatus, consignmentId: saleShipments.courierConsignmentId,
    invoice: saleShipments.courierInvoice, bookedCod: saleShipments.courierCodAmount, shipmentStatus: saleShipments.status,
    courierStatus: saleShipments.courierStatus, returnStatus: saleShipments.courierReturnStatus,
    shipmentDate: saleShipments.shipmentDate,
    shippingCost: saleShipments.shippingCost,
    returnShippingCost: saleShipments.returnShippingCost,
    remitted: sql<boolean>`exists (select 1 from ${salePayments}
      where ${salePayments.businessId} = ${sales.businessId} and ${salePayments.saleId} = ${sales.id}
      and ${salePayments.paymentMethod} = 'steadfast')`,
  }).from(sales).innerJoin(saleShipments, and(eq(saleShipments.saleId, sales.id), eq(saleShipments.businessId, sales.businessId)))
    .where(and(eq(sales.businessId, businessId), eq(saleShipments.courierProvider, "steadfast"),
      eq(saleShipments.courierBookingState, "booked"), inArray(saleShipments.courierInvoice, invoices)))
    .orderBy(asc(sales.id)).for("update", { of: [sales, saleShipments] });
  return new Map(orders.map((order) => [order.invoice!, order]));
}

type Order = Awaited<ReturnType<typeof readOrders>> extends Map<string, infer Value> ? Value : never;

function returnedToMerchant(order: Order) {
  return order.shipmentDate !== null && steadfastReturnStatus(order.returnStatus)?.endsWith("_received") === true;
}

function isUnexpectedReturnedCod(line: Line, order: Order, manual?: ManualCodEvidence) {
  return line.kind === "payment" && returnedToMerchant(order)
    && (order.fulfillment === "returned" || order.fulfillment === "partially_returned")
    && (order.status === "completed" || order.status === "refunded")
    && order.bookedCod !== null && !manual && !order.remitted;
}

function matchOrder(line: Line, order: Order | undefined, manual?: ManualCodEvidence): SettlementMatch {
  if (!order || order.consignmentId !== line.reference) return "missing";
  const returned = returnedToMerchant(order);
  const outstanding = toPoisha(Number(order.due));
  if (line.kind === "return_fee") return returned ? "matched" : "order_not_delivered";
  if (line.kind === "fee") {
    const cancelled = order.courierStatus === "cancelled" || order.returnStatus?.startsWith("cancelled_");
    const deliveredWithoutCod = (order.fulfillment === "delivered" || returned) && order.shipmentStatus === "delivered"
      && order.bookedCod === 0 && !order.courierStatus?.startsWith("partial_delivered");
    // A fee for a previously handed-over cancellation or prepaid parcel does not represent collected COD.
    return order.shipmentDate && (returned || cancelled || deliveredWithoutCod) ? "matched" : "order_not_delivered";
  }
  // A returned parcel can still have a historical COD receipt. Reclassify
  // that exact verified payment and never create a new collection for it.
  if (returned && (order.status === "completed" || order.status === "refunded") &&
    order.shipmentDate && order.shipmentStatus === "delivered" && order.due !== null && outstanding === 0
    && manual && manual.grossPoisha === line.grossPoisha && toPoisha(Number(order.bookedCod)) === line.grossPoisha) {
    return manual.verified ? "matched" : "unverified_collection";
  }
  if (isUnexpectedReturnedCod(line, order, manual)) return "matched";
  if (order.status !== "completed" || order.fulfillment !== "delivered" || order.shipmentStatus !== "delivered"
    || order.returnStatus || order.courierStatus?.startsWith("partial_delivered") || order.courierStatus?.startsWith("cancelled")) {
    return "order_not_delivered";
  }
  if (!manual && (order.paymentStatus === "paid" || outstanding <= 0)) return "already_collected";
  if (order.due === null || outstanding < 0 || (order.paymentStatus === "paid") !== (outstanding === 0)
    || outstanding + (manual?.grossPoisha ?? 0) !== line.grossPoisha
    || toPoisha(Number(order.bookedCod)) !== line.grossPoisha) return "amount_mismatch";
  if (manual && !manual.verified) return "unverified_collection";
  return "matched";
}

export async function matchSteadfastPayoutInTx(tx: Tx, businessId: number, payoutId: number) {
  const lines = await tx.select().from(settlementLines)
    .where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.payoutId, payoutId)));
  const orders = await readOrders(tx, businessId, lines);
  const offsets = await matchPayoutBalanceOffsets(tx, businessId, payoutId, "steadfast", lines);
  const evidence = await readManualCodEvidence(tx, businessId, Array.from(orders.values(), (order) => order.id));
  const keys = Array.from(orders.values(), (order) =>
    [steadfastMatchKey(order.id, "payment"), steadfastMatchKey(order.id, "return_fee")]).flat();
  const reserved = keys.length ? await tx.select({ key: settlementLines.matchKey }).from(settlementLines)
    .where(and(eq(settlementLines.businessId, businessId), ne(settlementLines.payoutId, payoutId), inArray(settlementLines.matchKey, keys))) : [];
  const claimed = new Set(reserved.map(({ key }) => key));
  for (const line of lines.sort((a, b) => a.id - b.id)) {
    const offset = offsets.get(line.id);
    if (offset) {
      await tx.update(settlementLines).set({ matchStatus: offset.status, localPoisha: offset.localPoisha })
        .where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.id, line.id)));
      continue;
    }
    const candidate = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    const order = candidate?.consignmentId === line.reference ? candidate : undefined;
    const manual = order ? evidence.get(order.id) : undefined;
    let matchStatus = matchOrder(line, order, manual);
    const key = order ? steadfastMatchKey(order.id, line.kind) : null;
    if (key && claimed.has(key)) matchStatus = "duplicate";
    if (key && matchStatus === "matched") claimed.add(key);
    const unexpectedCod = Boolean(matchStatus === "matched" && order && isUnexpectedReturnedCod(line, order, manual));
    await tx.update(settlementLines).set({
      matchStatus, matchKey: matchStatus === "matched" ? key : null, saleId: order?.id ?? null,
      localPoisha: order?.due == null ? null : toPoisha(Number(order.due)) + (manual?.grossPoisha ?? 0),
      steadfastManualCollections: matchStatus === "matched" && line.kind === "payment" ? manual?.collections ?? null : null,
      steadfastUnexpectedCod: unexpectedCod,
    }).where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.id, line.id)));
  }
}

export async function requireCurrentSteadfastMatches(tx: Tx, businessId: number, payoutId: number, lines: Line[], postingDate?: string) {
  const offsets = await matchPayoutBalanceOffsets(tx, businessId, payoutId, "steadfast", lines, postingDate);
  for (const line of lines) {
    if (offsets.has(line.id) && offsets.get(line.id)?.status !== "matched") {
      throw new ConflictError(`The carried balance for ${line.relatedReference} is unavailable on this settlement. Review the original payout and rematch.`);
    }
  }
  const orders = await readOrders(tx, businessId, lines);
  const evidence = await readManualCodEvidence(tx, businessId, Array.from(orders.values(), (order) => order.id));
  return lines.filter((line) => line.kind !== "balance_offset").map((line) => {
    const order = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    const manual = order && line.kind === "payment" ? evidence.get(order.id) : undefined;
    const unexpectedCod = Boolean(order && isUnexpectedReturnedCod(line, order, manual));
    if (!order || line.saleId !== order.id || line.matchKey !== steadfastMatchKey(order.id, line.kind)
      || matchOrder(line, order, manual) !== "matched" || unexpectedCod !== line.steadfastUnexpectedCod
      || sha256OfJson(manual?.collections ?? null) !== sha256OfJson(line.steadfastManualCollections)) {
      throw new ConflictError(`The delivery or payment evidence for consignment ${line.reference} changed. Reopen the approval and rematch.`);
    }
    return { line, order, outstandingPoisha: line.kind === "payment" && !unexpectedCod ? toPoisha(Number(order.due)) : 0,
      unexpectedPoisha: unexpectedCod ? line.grossPoisha : 0, collections: manual?.collections ?? [] };
  });
}

type MatchedOrder = Awaited<ReturnType<typeof requireCurrentSteadfastMatches>>[number];

export async function prepareSteadfastPosting(tx: Tx, businessId: number, matches: MatchedOrder[], settlementDate: string, payableNeeded: boolean) {
  const clearing = await requireAccountByCode(tx, businessId, STEADFAST_CLEARING_CODE);
  if (!clearing.isSystem || clearing.type !== "asset" || clearing.normalBalance !== "debit" || clearing.isCash || clearing.archivedAt) {
    throw new ConflictError("The Steadfast COD clearing account must be an active noncash asset.");
  }
  const receivable = await requireAccountByCode(tx, businessId, "1040");
  const payable = payableNeeded ? await requireAccountByCode(tx, businessId, STEADFAST_SETTLEMENT_PAYABLE_ACCOUNT) : null;
  if (payable && (!payable.isSystem || payable.type !== "liability" || payable.normalBalance !== "credit" || payable.isCash || payable.archivedAt)) {
    throw new ConflictError("The Steadfast settlement payable must be an active liability account.");
  }
  const customerPayable = matches.some(({ unexpectedPoisha }) => unexpectedPoisha > 0)
    ? await requireAccountByCode(tx, businessId, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT) : null;
  if (customerPayable && (!customerPayable.isSystem || customerPayable.type !== "liability"
    || customerPayable.normalBalance !== "credit" || customerPayable.isCash || customerPayable.archivedAt)) {
    throw new ConflictError("Steadfast Customer Refunds Payable must be an active liability account.");
  }
  const original = await tx.select({
    saleId: journalEntries.sourceId,
    debit: sql<number>`sum(${journalEntryLines.debit})`.mapWith(Number),
  }).from(journalEntries).innerJoin(journalEntryLines, and(
    eq(journalEntryLines.entryId, journalEntries.id), eq(journalEntryLines.accountId, receivable.id),
  )).where(and(eq(journalEntries.businessId, businessId), eq(journalEntries.sourceType, "sale"),
    eq(journalEntries.status, "posted"), sql`${journalEntries.entryDate} <= ${settlementDate}`,
    inArray(journalEntries.sourceId, matches.map(({ order }) => order.id)),
  )).groupBy(journalEntries.sourceId);
  const posted = new Map(original.map(({ saleId, debit }) => [saleId, toPoisha(debit)]));
  for (const { line, order, unexpectedPoisha } of matches) {
    if (!unexpectedPoisha && (posted.get(order.id) ?? 0) < line.grossPoisha) {
      throw new ConflictError(`The original receivable for consignment ${line.reference} could not be verified on the settlement date.`);
    }
  }
  const collections = matches.flatMap((match) => match.collections);
  const deferred = collections.filter((collection) => collection.entryDate > settlementDate);
  const deferredPoisha = deferred.reduce((sum, collection) => sum + collection.grossPoisha, 0);
  const reclassification = deferredPoisha ? {
    entryDate: deferred.reduce((latest, collection) => latest > collection.entryDate ? latest : collection.entryDate, settlementDate),
    lines: [
      { accountId: clearing.id, debit: deferredPoisha / 100, description: "Clear previously recorded Steadfast COD" },
      ...buildManualCodCredits(deferred),
    ],
  } : null;
  return {
    clearingId: clearing.id, receivableId: receivable.id, payableId: payable?.id ?? null,
    customerPayableId: customerPayable?.id ?? null, deferredPoisha, reclassification,
    manualCredits: buildManualCodCredits(collections.filter((collection) => collection.entryDate <= settlementDate)),
  };
}

export function buildSteadfastPostingLines(input: {
  clearingId: number; receivableId: number; matches: MatchedOrder[]; expectedPoisha: number;
  bankMovement?: { accountId: number; amountPoisha: number }; first: boolean;
  payableId: number | null; carriedPoisha: number; appliedPoisha: number;
  customerPayableId: number | null;
  deferredPoisha: number; manualCredits: JournalLineInput[];
}): JournalLineInput[] {
  const { clearingId, receivableId, matches, expectedPoisha, bankMovement, first, payableId, carriedPoisha, appliedPoisha } = input;
  const signedLine = (accountId: number, amount: number, description: string): JournalLineInput => ({
    accountId, ...(amount > 0 ? { debit: amount / 100 } : { credit: -amount / 100 }), description,
  });
  const lines = bankMovement ? [signedLine(bankMovement.accountId, bankMovement.amountPoisha,
    bankMovement.amountPoisha > 0 ? "Steadfast bank deposit" : "Steadfast bank debit")] : [];
  if (bankMovement) {
    const clearingMovement = first ? expectedPoisha - bankMovement.amountPoisha : -bankMovement.amountPoisha;
    if (clearingMovement !== 0) lines.push(signedLine(clearingId, clearingMovement, "Steadfast COD clearing"));
  }
  if (!first) return lines;
  if (payableId !== null) {
    if (appliedPoisha > 0) lines.push(signedLine(payableId, appliedPoisha, "Apply prior Steadfast balance"));
    if (carriedPoisha > 0) lines.push(signedLine(payableId, -carriedPoisha, "Steadfast deficit carried forward"));
  }
  const totals = new Map<number | null, { gross: number; fee: number; returnFee: number; unexpected: number }>();
  for (const { line, order, outstandingPoisha, unexpectedPoisha } of matches) {
    const total = totals.get(order.locationId) ?? { gross: 0, fee: 0, returnFee: 0, unexpected: 0 };
    total.gross += outstandingPoisha;
    total.unexpected += unexpectedPoisha;
    if (line.kind === "return_fee") total.returnFee += line.feePoisha;
    else total.fee += line.feePoisha;
    totals.set(order.locationId, total);
  }
  for (const [locationId, total] of totals) {
    if (total.gross) lines.push({ accountId: receivableId, credit: total.gross / 100, locationId, description: "Steadfast COD receivables settled" });
    if (total.fee) lines.push({ accountCode: "5060", debit: total.fee / 100, locationId, description: "Steadfast courier fees" });
    if (total.returnFee) lines.push({ accountCode: "5060", debit: total.returnFee / 100, locationId, description: "Steadfast return fees" });
    if (total.unexpected && input.customerPayableId !== null) {
      lines.push({ accountId: input.customerPayableId, credit: total.unexpected / 100, locationId, description: "Unexpected COD held for customer refund" });
    }
  }
  if (input.deferredPoisha) lines.push({
    accountId: clearingId, credit: input.deferredPoisha / 100, description: "Steadfast COD awaiting reclassification",
  });
  return [...lines, ...input.manualCredits];
}

export async function recordSteadfastRemittanceInTx(tx: Tx, input: {
  businessId: number; actorUserId: number; payoutId: number; reference: string; paymentDate: string; matches: MatchedOrder[];
}) {
  const { businessId, actorUserId, payoutId, reference, paymentDate, matches } = input;
  const newCollections = matches.filter(({ outstandingPoisha }) => outstandingPoisha > 0);
  if (newCollections.length) {
    await tx.insert(salePayments).values(newCollections.map(({ line, order, outstandingPoisha }) => ({
      businessId, saleId: order.id, customerId: order.customerId, amount: outstandingPoisha / 100,
      paymentMethod: "steadfast", reference: line.reference, paymentDate: `${paymentDate} 00:00:00`, notes: `Steadfast remittance ${reference}`,
    })));
    await tx.update(sales).set({ paymentStatus: "paid", dueAmount: 0 })
      .where(and(eq(sales.businessId, businessId), inArray(sales.id, newCollections.map(({ order }) => order.id))));
  }
  // The payout journal recognizes these fees as transportation. Add them to
  // the shipment so order profitability uses the same reported expense.
  for (const { line, order, outstandingPoisha, unexpectedPoisha, collections } of matches) {
    const returnFee = line.kind === "return_fee";
    if (collections.length) {
      const linked = await tx.update(salePayments).set({ steadfastReconciledLineId: line.id })
        .where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, order.id),
          isNull(salePayments.steadfastReconciledLineId), inArray(salePayments.id, collections.map((collection) => collection.paymentId))))
        .returning({ id: salePayments.id });
      if (linked.length !== collections.length) throw new ConflictError(`The manual payment links for consignment ${line.reference} changed.`);
    }
    await tx.update(settlementLines).set({
      steadfastShippingCostBeforePoisha: toPoisha(returnFee ? order.returnShippingCost : Number(order.shippingCost ?? 0)),
    })
      .where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.id, line.id)));
    await tx.update(saleShipments).set({
      ...(returnFee ? { returnShippingCost: line.feePoisha / 100 } : { shippingCost: line.feePoisha / 100 }),
      updatedAt: new Date(),
    })
      .where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, order.id)));
    await releaseEligibleInvoiceCommissionInTx(tx, businessId, order.id);
    await recordOrderEventInTx(tx, {
      businessId, saleId: order.id, actorUserId,
      eventType: unexpectedPoisha ? "courier_unexpected_cod_held" : returnFee ? "courier_return_fee_reconciled"
        : line.kind === "fee" ? "courier_fee_reconciled" : outstandingPoisha > 0 ? "payment_recorded" : "courier_cod_reconciled",
      note: unexpectedPoisha ? `Unexpected COD held for customer refund · ${reference}`
        : returnFee ? `Steadfast return fee reconciled · ${reference}`
        : line.kind === "fee" ? `Steadfast courier fee reconciled · ${reference}`
        : outstandingPoisha > 0 ? `COD remitted by Steadfast · ${reference}` : `Existing COD collection reconciled · ${reference}`,
      metadata: {
        payoutId, consignmentId: line.reference, amount: outstandingPoisha / 100,
        manualPaymentIds: collections.map((collection) => collection.paymentId),
        ...(unexpectedPoisha > 0 && { unexpectedCodPoisha: unexpectedPoisha }),
        ...(returnFee && { returnFeePoisha: line.feePoisha }),
      },
    });
    if (outstandingPoisha > 0) await emitWebhookEventInTx(tx, businessId, "order.paid", {
      orderId: order.id, invoiceNumber: order.invoiceNumber, total: Number(order.total ?? 0),
    });
  }
}
