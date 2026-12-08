import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { sslcommerzSettlementLines as settlementLines, type SettlementMatch } from "../../db/schema/sslcommerzPayouts.js";
import { type Tx } from "../../services/audit.js";
import { requireAccountByCode, STEADFAST_CLEARING_CODE, type JournalLineInput } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { emitWebhookEventInTx } from "../webhooks/webhookDelivery.service.js";
import { buildManualCodCredits, readManualCodEvidence, type ManualCodEvidence } from "./steadfastManualCod.js";

type Line = typeof settlementLines.$inferSelect;
const matchKey = (saleId: number) => `steadfast:${saleId}`;

async function readOrders(tx: Tx, businessId: number, lines: Line[]) {
  const invoices = lines.flatMap(({ relatedReference }) => relatedReference ? [relatedReference] : []);
  const orders = await tx.select({
    id: sales.id, invoiceNumber: sales.invoiceNumber, due: sales.dueAmount, status: sales.status,
    fulfillment: sales.fulfillmentStatus, customerId: sales.customerId, locationId: sales.locationId,
    total: sales.finalTotal, paymentStatus: sales.paymentStatus, consignmentId: saleShipments.courierConsignmentId,
    invoice: saleShipments.courierInvoice, bookedCod: saleShipments.courierCodAmount, shipmentStatus: saleShipments.status,
    courierStatus: saleShipments.courierStatus, returnStatus: saleShipments.courierReturnStatus,
  }).from(sales).innerJoin(saleShipments, and(eq(saleShipments.saleId, sales.id), eq(saleShipments.businessId, sales.businessId)))
    .where(and(eq(sales.businessId, businessId), eq(saleShipments.courierProvider, "steadfast"),
      eq(saleShipments.courierBookingState, "booked"), inArray(saleShipments.courierInvoice, invoices)))
    .orderBy(asc(sales.id)).for("update", { of: [sales, saleShipments] });
  return new Map(orders.map((order) => [order.invoice!, order]));
}

type Order = Awaited<ReturnType<typeof readOrders>> extends Map<string, infer Value> ? Value : never;

function matchOrder(line: Line, order: Order | undefined, manual?: ManualCodEvidence): SettlementMatch {
  if (!order || order.consignmentId !== line.reference) return "missing";
  if (order.status !== "completed" || order.fulfillment !== "delivered" || order.shipmentStatus !== "delivered"
    || order.returnStatus || order.courierStatus?.startsWith("partial_delivered") || order.courierStatus?.startsWith("cancelled")) {
    return "order_not_delivered";
  }
  const outstanding = toPoisha(Number(order.due));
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
  const evidence = await readManualCodEvidence(tx, businessId, Array.from(orders.values(), (order) => order.id));
  const keys = Array.from(orders.values(), (order) => matchKey(order.id));
  const reserved = keys.length ? await tx.select({ key: settlementLines.matchKey }).from(settlementLines)
    .where(and(eq(settlementLines.businessId, businessId), ne(settlementLines.payoutId, payoutId), inArray(settlementLines.matchKey, keys))) : [];
  const claimed = new Set(reserved.map(({ key }) => key));
  for (const line of lines) {
    const candidate = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    const order = candidate?.consignmentId === line.reference ? candidate : undefined;
    const manual = order ? evidence.get(order.id) : undefined;
    let matchStatus = matchOrder(line, order, manual);
    const key = order ? matchKey(order.id) : null;
    if (key && claimed.has(key)) matchStatus = "duplicate";
    await tx.update(settlementLines).set({
      matchStatus, matchKey: matchStatus === "matched" ? key : null, saleId: order?.id ?? null,
      localPoisha: order?.due == null ? null : toPoisha(Number(order.due)) + (manual?.grossPoisha ?? 0),
      steadfastManualCollections: matchStatus === "matched" ? manual?.collections ?? null : null,
    }).where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.id, line.id)));
  }
}

export async function requireCurrentSteadfastMatches(tx: Tx, businessId: number, lines: Line[]) {
  const orders = await readOrders(tx, businessId, lines);
  const evidence = await readManualCodEvidence(tx, businessId, Array.from(orders.values(), (order) => order.id));
  return lines.map((line) => {
    const order = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    const manual = order ? evidence.get(order.id) : undefined;
    if (!order || line.saleId !== order.id || line.matchKey !== matchKey(order.id) || matchOrder(line, order, manual) !== "matched"
      || sha256OfJson(manual?.collections ?? null) !== sha256OfJson(line.steadfastManualCollections)) {
      throw new ConflictError(`The delivery or payment evidence for consignment ${line.reference} changed. Reopen the approval and rematch.`);
    }
    return { line, order, outstandingPoisha: toPoisha(Number(order.due)), collections: manual?.collections ?? [] };
  });
}

type MatchedOrder = Awaited<ReturnType<typeof requireCurrentSteadfastMatches>>[number];

export async function prepareSteadfastPosting(tx: Tx, businessId: number, matches: MatchedOrder[], firstBankDate: string) {
  const clearing = await requireAccountByCode(tx, businessId, STEADFAST_CLEARING_CODE);
  if (!clearing.isSystem || clearing.type !== "asset" || clearing.normalBalance !== "debit" || clearing.isCash || clearing.archivedAt) {
    throw new ConflictError("The Steadfast COD clearing account must be an active noncash asset.");
  }
  const receivable = await requireAccountByCode(tx, businessId, "1040");
  const original = await tx.select({
    saleId: journalEntries.sourceId,
    debit: sql<number>`sum(${journalEntryLines.debit})`.mapWith(Number),
  }).from(journalEntries).innerJoin(journalEntryLines, and(
    eq(journalEntryLines.entryId, journalEntries.id), eq(journalEntryLines.accountId, receivable.id),
  )).where(and(eq(journalEntries.businessId, businessId), eq(journalEntries.sourceType, "sale"),
    eq(journalEntries.status, "posted"), sql`${journalEntries.entryDate} <= ${firstBankDate}`,
    inArray(journalEntries.sourceId, matches.map(({ order }) => order.id)),
  )).groupBy(journalEntries.sourceId);
  const posted = new Map(original.map(({ saleId, debit }) => [saleId, toPoisha(debit)]));
  for (const { line, order } of matches) {
    if ((posted.get(order.id) ?? 0) < line.grossPoisha) {
      throw new ConflictError(`The original receivable for consignment ${line.reference} could not be verified on the deposit date.`);
    }
  }
  const collections = matches.flatMap((match) => match.collections);
  const deferred = collections.filter((collection) => collection.entryDate > firstBankDate);
  const deferredPoisha = deferred.reduce((sum, collection) => sum + collection.grossPoisha, 0);
  const reclassification = deferredPoisha ? {
    entryDate: deferred.reduce((latest, collection) => latest > collection.entryDate ? latest : collection.entryDate, firstBankDate),
    lines: [
      { accountId: clearing.id, debit: deferredPoisha / 100, description: "Clear previously recorded Steadfast COD" },
      ...buildManualCodCredits(deferred),
    ],
  } : null;
  return {
    clearingId: clearing.id, receivableId: receivable.id, deferredPoisha, reclassification,
    manualCredits: buildManualCodCredits(collections.filter((collection) => collection.entryDate <= firstBankDate)),
  };
}

export function buildSteadfastPostingLines(input: {
  clearingId: number; receivableId: number; matches: MatchedOrder[]; expectedPoisha: number;
  bankGlId: number; depositPoisha: number; first: boolean;
  deferredPoisha: number; manualCredits: JournalLineInput[];
}): JournalLineInput[] {
  const { clearingId, receivableId, matches, expectedPoisha, bankGlId, depositPoisha, first } = input;
  const lines: JournalLineInput[] = [{ accountId: bankGlId, debit: depositPoisha / 100, description: "Steadfast bank deposit" }];
  if (!first) return [...lines, { accountId: clearingId, credit: depositPoisha / 100, description: "Steadfast COD clearing" }];
  // Recognize each location's receivable and fees with the first deposit.
  // Later deposits clear the balance in transit on their own bank dates.
  const pendingPoisha = expectedPoisha - depositPoisha;
  if (pendingPoisha > 0) lines.push({ accountId: clearingId, debit: pendingPoisha / 100, description: "Steadfast remittance outstanding" });
  const totals = new Map<number | null, { gross: number; fee: number }>();
  for (const { line, order, outstandingPoisha } of matches) {
    const total = totals.get(order.locationId) ?? { gross: 0, fee: 0 };
    total.gross += outstandingPoisha;
    total.fee += line.feePoisha;
    totals.set(order.locationId, total);
  }
  for (const [locationId, total] of totals) {
    if (total.gross) lines.push({ accountId: receivableId, credit: total.gross / 100, locationId, description: "Steadfast COD receivables settled" });
    if (total.fee) lines.push({ accountCode: "5060", debit: total.fee / 100, locationId, description: "Steadfast courier fees" });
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
  for (const { line, order, outstandingPoisha, collections } of matches) {
    if (collections.length) {
      const linked = await tx.update(salePayments).set({ steadfastReconciledLineId: line.id })
        .where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, order.id),
          isNull(salePayments.steadfastReconciledLineId), inArray(salePayments.id, collections.map((collection) => collection.paymentId))))
        .returning({ id: salePayments.id });
      if (linked.length !== collections.length) throw new ConflictError(`The manual payment links for consignment ${line.reference} changed.`);
    }
    await tx.update(saleShipments).set({ shippingCost: line.feePoisha / 100, updatedAt: new Date() })
      .where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, order.id)));
    await recordOrderEventInTx(tx, {
      businessId, saleId: order.id, eventType: outstandingPoisha > 0 ? "payment_recorded" : "courier_cod_reconciled", actorUserId,
      note: outstandingPoisha > 0 ? `COD remitted by Steadfast · ${reference}` : `Existing COD collection reconciled · ${reference}`,
      metadata: {
        payoutId, consignmentId: line.reference, amount: outstandingPoisha / 100,
        manualPaymentIds: collections.map((collection) => collection.paymentId),
      },
    });
    if (outstandingPoisha > 0) await emitWebhookEventInTx(tx, businessId, "order.paid", {
      orderId: order.id, invoiceNumber: order.invoiceNumber, total: Number(order.total ?? 0),
    });
  }
}
