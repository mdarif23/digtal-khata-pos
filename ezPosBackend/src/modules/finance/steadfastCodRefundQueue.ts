import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines,
  steadfastCodRefunds as refunds, steadfastPayoutReversals as reversals,
} from "../../db/schema/sslcommerzPayouts.js";

const PAGE_SIZE = 25;

export async function listSteadfastCodRefundQueue(businessId: number, page: number) {
  return db.transaction(async (tx) => {
    const refundTotals = tx.$with("cod_refund_totals").as(
      tx.select({
        lineId: refunds.lineId,
        netPaidPoisha: sql<number>`coalesce(sum(${refunds.amountPoisha} - ${refunds.reversedPoisha}) filter (where ${refunds.postedAt} is not null), 0)`.as("net_paid_poisha"),
        recoveredPoisha: sql<number>`sum(${refunds.reversedPoisha})`.as("recovered_poisha"),
      }).from(refunds).where(eq(refunds.businessId, businessId)).groupBy(refunds.lineId),
    );
    const payable = sql<number>`${lines.grossPoisha} - coalesce(${refundTotals.netPaidPoisha}, 0)`.mapWith(Number);
    const outstanding = tx.$with("outstanding_cod_refunds").as(
      tx.select({
        lineId: sql<number>`${lines.id}`.as("line_id"), saleId: lines.saleId,
        payoutId: sql<number>`${payouts.id}`.as("payout_id"),
        payoutReference: sql<string>`${payouts.reference}`.as("payout_reference"),
        consignment: lines.reference, invoice: lines.relatedReference, payoutPostedAt: payouts.completedAt,
        payablePoisha: payable.as("payable_poisha"),
        restoredByReversal: sql<boolean>`coalesce(${refundTotals.recoveredPoisha}, 0) > 0`.as("restored_by_reversal"),
        approvedPoisha: refunds.amountPoisha, method: refunds.method,
        status: sql<"needs_approval" | "approved" | "in_progress" | "payout_reversal_approved">`case
          when ${reversals.approvedAt} is not null then 'payout_reversal_approved'
          when ${refunds.claimedBy} is not null then 'in_progress'
          when ${refunds.id} is not null then 'approved'
          else 'needs_approval'
        end`.as("refund_status"),
      }).from(lines)
        .innerJoin(payouts, and(eq(payouts.businessId, lines.businessId), eq(payouts.id, lines.payoutId)))
        .innerJoin(journalEntries, and(eq(journalEntries.businessId, payouts.businessId), eq(journalEntries.id, payouts.postedJournalId)))
        .leftJoin(refundTotals, eq(refundTotals.lineId, lines.id))
        .leftJoin(refunds, and(eq(refunds.businessId, lines.businessId), eq(refunds.lineId, lines.id), isNull(refunds.postedAt)))
        .leftJoin(reversals, and(eq(reversals.businessId, payouts.businessId), eq(reversals.payoutId, payouts.id)))
        .where(and(eq(lines.businessId, businessId), eq(payouts.provider, "steadfast"), isNotNull(payouts.completedAt),
          eq(journalEntries.status, "posted"), eq(lines.kind, "payment"), eq(lines.matchStatus, "matched"),
          eq(lines.steadfastUnexpectedCod, true), isNotNull(lines.matchKey), isNotNull(lines.saleId), gt(payable, 0))),
    );
    const [summary] = await tx.with(refundTotals, outstanding).select({
      count: sql<number>`count(*)`.mapWith(Number),
      payablePoisha: sql<number>`coalesce(sum(${outstanding.payablePoisha}), 0)`.mapWith(Number),
    }).from(outstanding);
    const rows = await tx.with(refundTotals, outstanding).select().from(outstanding)
      .orderBy(asc(outstanding.payoutPostedAt), asc(outstanding.lineId)).limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE);
    return {
      rows, page, hasNext: (summary?.count ?? 0) > page * PAGE_SIZE,
      count: summary?.count ?? 0, payablePoisha: summary?.payablePoisha ?? 0,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
