import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { sslcommerzSettlementLines as settlementLines, type SettlementMatch } from "../../db/schema/sslcommerzPayouts.js";
import { type Tx } from "../../services/audit.js";
import { requireAccountByCode, STEADFAST_CLEARING_CODE, type JournalLineInput } from "../../services/ledger.js";
import { ConflictError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { emitWebhookEventInTx } from "../webhooks/webhookDelivery.service.js";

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

function matchOrder(line: Line, order: Order | undefined): SettlementMatch {
  if (!order || order.consignmentId !== line.reference) return "missing";
  if (order.status !== "completed" || order.fulfillment !== "delivered" || order.shipmentStatus !== "delivered"
    || order.returnStatus || order.courierStatus?.startsWith("partial_delivered") || order.courierStatus?.startsWith("cancelled")) {
    return "order_not_delivered";
  }
  if (order.paymentStatus === "paid" || Number(order.due) <= 0) return "already_collected";
  if (toPoisha(Number(order.due)) !== line.grossPoisha || toPoisha(Number(order.bookedCod)) !== line.grossPoisha) return "amount_mismatch";
  return "matched";
}

export async function matchSteadfastPayoutInTx(tx: Tx, businessId: number, payoutId: number) {
  const lines = await tx.select().from(settlementLines)
    .where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.payoutId, payoutId)));
  const orders = await readOrders(tx, businessId, lines);
  const keys = Array.from(orders.values(), (order) => matchKey(order.id));
  const reserved = keys.length ? await tx.select({ key: settlementLines.matchKey }).from(settlementLines)
    .where(and(eq(settlementLines.businessId, businessId), ne(settlementLines.payoutId, payoutId), inArray(settlementLines.matchKey, keys))) : [];
  const claimed = new Set(reserved.map(({ key }) => key));
  for (const line of lines) {
    const candidate = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    const order = candidate?.consignmentId === line.reference ? candidate : undefined;
    let matchStatus = matchOrder(line, order);
    const key = order ? matchKey(order.id) : null;
    if (key && claimed.has(key)) matchStatus = "duplicate";
    await tx.update(settlementLines).set({
      matchStatus, matchKey: matchStatus === "matched" ? key : null, saleId: order?.id ?? null,
      localPoisha: order?.due == null ? null : toPoisha(Number(order.due)),
    }).where(and(eq(settlementLines.businessId, businessId), eq(settlementLines.id, line.id)));
  }
}

export async function requireCurrentSteadfastMatches(tx: Tx, businessId: number, lines: Line[]) {
  const orders = await readOrders(tx, businessId, lines);
  return lines.map((line) => {
    const order = line.relatedReference ? orders.get(line.relatedReference) : undefined;
    if (!order || line.saleId !== order.id || line.matchKey !== matchKey(order.id) || matchOrder(line, order) !== "matched") {
      throw new ConflictError(`Consignment ${line.reference} no longer matches an outstanding delivered order. Reopen the approval and rematch.`);
    }
    return { line, order };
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
  return { clearingId: clearing.id, receivableId: receivable.id };
}

export function buildSteadfastPostingLines(input: {
  clearingId: number; receivableId: number; matches: MatchedOrder[]; expectedPoisha: number;
  bankGlId: number; depositPoisha: number; first: boolean;
}): JournalLineInput[] {
  const { clearingId, receivableId, matches, expectedPoisha, bankGlId, depositPoisha, first } = input;
  const lines: JournalLineInput[] = [{ accountId: bankGlId, debit: depositPoisha / 100, description: "Steadfast bank deposit" }];
  if (!first) return [...lines, { accountId: clearingId, credit: depositPoisha / 100, description: "Steadfast COD clearing" }];
  // Recognize each location's receivable and fees with the first deposit.
  // Later deposits clear the balance in transit on their own bank dates.
  const pendingPoisha = expectedPoisha - depositPoisha;
  if (pendingPoisha > 0) lines.push({ accountId: clearingId, debit: pendingPoisha / 100, description: "Steadfast remittance outstanding" });
  const totals = new Map<number | null, { gross: number; fee: number }>();
  for (const { line, order } of matches) {
    const total = totals.get(order.locationId) ?? { gross: 0, fee: 0 };
    total.gross += line.grossPoisha;
    total.fee += line.feePoisha;
    totals.set(order.locationId, total);
  }
  for (const [locationId, total] of totals) {
    lines.push({ accountId: receivableId, credit: total.gross / 100, locationId, description: "Steadfast COD receivables settled" });
    if (total.fee) lines.push({ accountCode: "5060", debit: total.fee / 100, locationId, description: "Steadfast courier fees" });
  }
  return lines;
}

export async function recordSteadfastRemittanceInTx(tx: Tx, input: {
  businessId: number; actorUserId: number; payoutId: number; reference: string; paymentDate: string; matches: MatchedOrder[];
}) {
  const { businessId, actorUserId, payoutId, reference, paymentDate, matches } = input;
  await tx.insert(salePayments).values(matches.map(({ line, order }) => ({
    businessId, saleId: order.id, customerId: order.customerId, amount: line.grossPoisha / 100,
    paymentMethod: "steadfast", reference: line.reference, paymentDate: `${paymentDate} 00:00:00`, notes: `Steadfast remittance ${reference}`,
  })));
  await tx.update(sales).set({ paymentStatus: "paid", dueAmount: 0 })
    .where(and(eq(sales.businessId, businessId), inArray(sales.id, matches.map(({ order }) => order.id))));
  // The payout journal recognizes these fees as transportation. Add them to
  // the shipment so order profitability uses the same reported expense.
  for (const { line, order } of matches) {
    await tx.update(saleShipments).set({ shippingCost: line.feePoisha / 100, updatedAt: new Date() })
      .where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, order.id)));
    await recordOrderEventInTx(tx, {
      businessId, saleId: order.id, eventType: "payment_recorded", actorUserId,
      note: `COD remitted by Steadfast · ${reference}`,
      metadata: { payoutId, consignmentId: line.reference, amount: line.grossPoisha / 100 },
    });
    await emitWebhookEventInTx(tx, businessId, "order.paid", {
      orderId: order.id, invoiceNumber: order.invoiceNumber, total: Number(order.total ?? 0),
    });
  }
}
