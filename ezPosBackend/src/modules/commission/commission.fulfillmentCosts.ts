import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commissionEntries, type CommissionLineBasis } from "../../db/schema/commission.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { formatMinor } from "../../utils/money.js";
import { computeCommission, fractionOf, minor, ratio } from "./commission.calculations.js";
import { commissionBalanceInTx, reduceCommissionLiability } from "./commission.finance.js";

export async function recordedPaymentFees(tx: Tx, businessId: number, saleId: number, courierIncluded = false) {
  const payments = await tx.select({ method: salePayments.paymentMethod, fee: salePayments.gatewayFee }).from(salePayments)
    .where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, saleId)));
  const feeFree = new Set(["cash", "gift_card", "store_credit", "loyalty_points"]);
  if (courierIncluded) feeFree.add("steadfast");
  if (!payments.length || payments.some(({ method, fee }) => fee == null || fee < 0 || (fee === 0 && !feeFree.has(method)))) return null;
  return payments.reduce((total, row) => total + minor(row.fee!), 0n);
}

export function allocateByMerchandise(lines: { saleItemId: number; revenue: string | null }[], amount: bigint) {
  const revenue = lines.reduce((total, row) => total + minor(row.revenue ?? "0"), 0n);
  let cumulative = 0n;
  let allocated = 0n;
  return new Map(lines.map((row) => {
    cumulative += minor(row.revenue ?? "0");
    const next = ratio(amount * cumulative, revenue);
    const lineAmount = formatMinor(next - allocated);
    allocated = next;
    return [row.saleItemId, lineAmount];
  }));
}

export async function reconcileFulfillmentCostAwards(tx: Tx, businessId: number, saleId: number) {
  const entries = await tx.select().from(commissionEntries).where(and(eq(commissionEntries.businessId, businessId),
    eq(commissionEntries.saleId, saleId), sql`(${commissionEntries.evidence}->>'fulfillmentCostBasis' = 'true'
      OR ${commissionEntries.eventKey} LIKE 'fulfillment-award:%')`)).orderBy(commissionEntries.id).for("update");
  if (!entries.length) return;
  const { rows: [invoice] } = await tx.execute<{ status: string; fulfillment: string; paid: boolean; delivery: string | null; packaging: string }>(sql`
    SELECT s.status::text AS status, s.fulfillment_status::text AS fulfillment, s.payment_status='paid' AND NOT EXISTS (
      SELECT 1 FROM receivable_write_offs w WHERE w.business_id=s.business_id AND w.sale_id=s.id AND w.reversal_journal_id IS NULL
    ) AS paid, coalesce(cost.delivery_amount,ship.shipping_cost+ship.return_shipping_cost)::text AS delivery,
    cost.packaging_amount::text AS packaging
    FROM commission_fulfillment_costs cost JOIN sales s ON s.id=cost.sale_id AND s.business_id=cost.business_id
    LEFT JOIN sale_shipments ship ON ship.business_id=s.business_id AND ship.sale_id=s.id
    WHERE s.business_id=${businessId} AND s.id=${saleId}
  `);
  if (!invoice) return;
  const deliveredAndPaid = invoice.paid && invoice.status === "completed" && ["delivered", "picked_up", "partially_returned"].includes(invoice.fulfillment);
  const paymentCost = deliveredAndPaid ? await recordedPaymentFees(tx, businessId, saleId, true) : null;
  const hasBasis = paymentCost !== null && invoice.delivery !== null;
  const allLines = hasBasis ? await tx.select({ saleItemId: saleItems.id, revenue: saleItems.commissionRevenue }).from(saleItems)
    .where(and(eq(saleItems.businessId, businessId), eq(saleItems.saleId, saleId))).orderBy(saleItems.id) : [];
  const costs = hasBasis ? allocateByMerchandise(allLines, paymentCost + minor(invoice.delivery!) + minor(invoice.packaging)) : new Map<number, string>();
  const { rows: refunded } = await tx.execute<{ lineId: number; quantity: string }>(sql`
    SELECT i.sale_item_id AS "lineId", sum(i.quantity)::text AS quantity FROM sale_refund_items i
    JOIN sale_refunds r ON r.id=i.refund_id AND r.business_id=i.business_id
    WHERE r.business_id=${businessId} AND r.sale_id=${saleId} GROUP BY i.sale_item_id
  `);
  const returns = new Map(refunded.map((row) => [row.lineId, Number(row.quantity)]));
  for (const root of entries.filter((entry) => entry.evidence?.fulfillmentCostBasis)) {
    const evidence = root.evidence!;
    if (!hasBasis && !evidence.fulfillmentCostConfirmed) continue;
    const retained: CommissionLineBasis[] = evidence.lines.map((line) => {
      const quantity = Math.max(0, line.quantity - (returns.get(line.saleItemId) ?? 0));
      return { ...line, quantity, revenue: formatMinor(fractionOf(minor(line.revenue), quantity, line.quantity)),
        cost: formatMinor(fractionOf(minor(line.cost ?? "0"), quantity, line.quantity)), directCost: costs.get(line.saleItemId) ?? "0.00" };
    });
    const result = hasBasis ? computeCommission("percentage_of_contribution", root.rate, retained,
      evidence.shareBps, evidence.calculationLimits, evidence.precedingShareBps) : { amount: 0n, base: 0n };
    const awards = entries.filter((entry) => entry.correctionOfEntryId === root.id);
    const balances = [];
    for (const award of awards) balances.push({ award, balance: await commissionBalanceInTx(tx, award) });
    const previous = balances.reduce((sum, { balance }) => sum + balance.net, 0n);
    if (result.amount > previous) {
      await tx.insert(commissionEntries).values({ businessId, saleId, salespersonUserId: root.salespersonUserId, ruleId: root.ruleId,
        ruleNameSnapshot: root.ruleNameSnapshot, calcMethod: root.calcMethod, rate: root.rate, baseAmount: Number(formatMinor(result.base)),
        amount: Number(formatMinor(result.amount - previous)), status: "pending", correctionOfEntryId: root.id,
        eventKey: `fulfillment-award:${root.id}:${awards.length}`, reason: "Commission calculated from retained sales and recorded fulfillment costs" });
    } else if (previous > result.amount) {
      let left = previous - result.amount;
      for (const { award, balance } of balances.toReversed()) {
        if (left === 0n) break;
        if (balance.net <= 0n) continue;
        const decrease = left < balance.net ? left : balance.net;
        const [adjustment] = await tx.insert(commissionEntries).values({ businessId, saleId, salespersonUserId: award.salespersonUserId,
          ruleId: award.ruleId, ruleNameSnapshot: award.ruleNameSnapshot, calcMethod: award.calcMethod, rate: award.rate,
          baseAmount: award.baseAmount, amount: -Number(formatMinor(decrease)), status: "reversed", originalEntryId: award.id,
          reason: "Contribution commission adjusted for fulfillment costs, returns or collections" }).returning();
        if (adjustment && award.recognizedAmount !== null) await reduceCommissionLiability(tx, award, adjustment);
        left -= decrease;
      }
    }
    if (!evidence.fulfillmentCostConfirmed) await tx.update(commissionEntries).set({ evidence: { ...evidence, fulfillmentCostConfirmed: true } })
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, root.id)));
  }
}

export function recordCommissionFulfillmentCosts(businessId: number, saleId: number, actorUserId: number, scope: number[] | null,
  input: { deliveryAmount: number | null; packagingAmount: number; reference: string }) {
  return db.transaction(async (tx) => {
    const [invoice] = await tx.select({ locationId: sales.locationId, channel: sales.channel }).from(sales)
      .where(and(eq(sales.businessId, businessId), eq(sales.id, saleId))).for("update");
    if (!invoice) throw new NotFoundError("Order not found.");
    assertLocationInScope(invoice.locationId, scope);
    if (!["custom_storefront", "woocommerce"].includes(invoice.channel)) throw new BadRequestError("Fulfillment costs require an online order.");
    await tx.execute(sql`INSERT INTO commission_fulfillment_costs (business_id,sale_id,delivery_amount,packaging_amount,reference,recorded_by)
      VALUES (${businessId},${saleId},${input.deliveryAmount},${input.packagingAmount},${input.reference},${actorUserId})
      ON CONFLICT (business_id,sale_id) DO UPDATE SET delivery_amount=excluded.delivery_amount,
        packaging_amount=excluded.packaging_amount, reference=excluded.reference, recorded_by=excluded.recorded_by, updated_at=now()`);
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: invoice.locationId, entityType: "sale", entityId: saleId,
      action: "commission.fulfillment_costs_recorded", afterState: input });
    await reconcileFulfillmentCostAwards(tx, businessId, saleId);
    return input;
  });
}
