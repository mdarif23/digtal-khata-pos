import { and, asc, desc, eq, gt, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines,
  steadfastCodRefunds as refunds, steadfastCodRefundRecoveries as recoveries, steadfastPayoutReversals as reversals,
  steadfastCodRefundFollowUps as followUps,
} from "../../db/schema/sslcommerzPayouts.js";
import { users } from "../../db/schema/users.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { businessLocalDate } from "../../utils/money.js";

const PAGE_SIZE = 25;
export const codRefundQueueStatuses = ["needs_approval", "approved", "in_progress", "payout_reversal_approved"] as const;
export const codRefundFollowUpWindows = ["due_today", "overdue", "completed"] as const;
type QueueStatus = (typeof codRefundQueueStatuses)[number];
type QueueFilters = {
  status?: QueueStatus | undefined; minAgeDays?: number | undefined;
  followUp?: (typeof codRefundFollowUpWindows)[number] | undefined;
};

export async function listSteadfastCodRefundQueue(businessId: number, page: number | null, filters: QueueFilters, assigneeUserId?: number) {
  return db.transaction(async (tx) => {
    const timezone = await getBusinessTimezone(tx, businessId);
    const asOfDate = businessLocalDate(new Date(), timezone);
    const refundTotals = tx.$with("cod_refund_totals").as(
      tx.select({
        lineId: refunds.lineId,
        latestRefundId: sql<number>`max(${refunds.id})`.mapWith(Number).as("latest_refund_id"),
        netPaidPoisha: sql<number>`coalesce(sum(${refunds.amountPoisha} - ${refunds.reversedPoisha}) filter (where ${refunds.postedAt} is not null), 0)`.as("net_paid_poisha"),
        recoveredPoisha: sql<number>`sum(${refunds.reversedPoisha})`.as("recovered_poisha"),
      }).from(refunds).where(eq(refunds.businessId, businessId)).groupBy(refunds.lineId),
    );
    const payable = sql<number>`${lines.grossPoisha} - coalesce(${refundTotals.netPaidPoisha}, 0)`.mapWith(Number);
    const recoveredRefund = alias(refunds, "recovered_refund");
    // Refund payments consume the oldest payable first. Walk liability credits
    // from newest to oldest and stop at the oldest date still represented in the balance.
    const outstandingSince = sql<string>`(
      select min(origin_date)::text
      from (
        select origin_date, sum(amount) over (
          order by origin_date desc groups between unbounded preceding and 1 preceding
        ) as newer_amount
        from (
          select (${payouts.completedAt} at time zone ${timezone})::date as origin_date, ${lines.grossPoisha} as amount
          union all
          select (${recoveries.postedAt} at time zone ${timezone})::date, ${recoveries.amountPoisha}
          from ${recoveries}
          join ${refunds} as ${sql.identifier("recovered_refund")} on ${recoveredRefund.id} = ${recoveries.refundId}
            and ${recoveredRefund.businessId} = ${recoveries.businessId}
          where ${recoveries.businessId} = ${businessId} and ${recoveredRefund.lineId} = ${lines.id}
            and ${recoveries.postedAt} is not null
        ) origins
      ) dated_origins
      where coalesce(newer_amount, 0) < (${payable})
    )`.as("outstanding_since");
    const completer = alias(users, "follow_up_completer");
    const latestCompletionActor = tx.select({ name: completer.fullName })
      .from(auditLog).leftJoin(completer, eq(completer.id, auditLog.actorUserId))
      .where(and(
        isNotNull(followUps.completedAt), eq(auditLog.businessId, lines.businessId),
        eq(auditLog.entityType, "steadfast_cod_refund"), eq(auditLog.entityId, lines.id),
        eq(auditLog.action, "finance.steadfast_cod_refund_follow_up_completed"),
      )).orderBy(desc(auditLog.id)).limit(1);
    const outstanding = tx.$with("outstanding_cod_refunds").as(
      tx.select({
        lineId: sql<number>`${lines.id}`.as("line_id"), saleId: lines.saleId,
        payoutId: sql<number>`${payouts.id}`.as("payout_id"),
        payoutReference: sql<string>`${payouts.reference}`.as("payout_reference"),
        consignment: lines.reference, invoice: lines.relatedReference, payoutPostedAt: payouts.completedAt,
        outstandingSince,
        payablePoisha: payable.as("payable_poisha"),
        restoredByReversal: sql<boolean>`coalesce(${refundTotals.recoveredPoisha}, 0) > 0`.as("restored_by_reversal"),
        approvedPoisha: refunds.amountPoisha, method: refunds.method,
        latestRefundId: refundTotals.latestRefundId, approvedRefundId: sql<number | null>`${refunds.id}`.as("approved_refund_id"),
        refundClaimedBy: refunds.claimedBy, refundBankAccountId: refunds.bankAccountId, refundBankAccountName: paymentAccounts.name,
        assigneeUserId: followUps.assigneeUserId, assigneeName: users.fullName, nextFollowUpDate: followUps.nextFollowUpDate,
        followUpCompletedAt: sql`${followUps.completedAt}`.mapWith(followUps.completedAt).as("follow_up_completed_at"),
        followUpCompletedBy: sql<string | null>`(${latestCompletionActor})`.as("follow_up_completed_by"),
        status: sql<QueueStatus>`case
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
        .leftJoin(paymentAccounts, and(eq(paymentAccounts.businessId, refunds.businessId), eq(paymentAccounts.id, refunds.bankAccountId)))
        .leftJoin(reversals, and(eq(reversals.businessId, payouts.businessId), eq(reversals.payoutId, payouts.id)))
        .leftJoin(followUps, and(eq(followUps.businessId, lines.businessId), eq(followUps.lineId, lines.id)))
        .leftJoin(users, eq(users.id, followUps.assigneeUserId))
        .where(and(eq(lines.businessId, businessId), eq(payouts.provider, "steadfast"), isNotNull(payouts.completedAt),
          eq(journalEntries.status, "posted"), eq(lines.kind, "payment"), eq(lines.matchStatus, "matched"),
          eq(lines.steadfastUnexpectedCod, true), isNotNull(lines.matchKey), isNotNull(lines.saleId), gt(payable, 0),
          assigneeUserId === undefined ? undefined : eq(followUps.assigneeUserId, assigneeUserId))),
    );
    const minAgeDays = filters.minAgeDays ?? 0;
    const ageDays = sql<number>`greatest(0, ${asOfDate}::date - ${outstanding.outstandingSince}::date)`;
    const followUpFilter = filters.followUp === "due_today" ? eq(outstanding.nextFollowUpDate, asOfDate)
      : filters.followUp === "overdue" ? lt(outstanding.nextFollowUpDate, asOfDate)
      : filters.followUp === "completed" ? isNotNull(outstanding.followUpCompletedAt) : undefined;
    const where = and(
      filters.status ? eq(outstanding.status, filters.status) : undefined,
      minAgeDays > 0 ? gte(ageDays, minAgeDays) : undefined,
      followUpFilter,
    );
    const [summary] = page === null ? [] : await tx.with(refundTotals, outstanding).select({
      count: sql<number>`count(*)`.mapWith(Number),
      payablePoisha: sql<number>`coalesce(sum(${outstanding.payablePoisha}), 0)`.mapWith(Number),
    }).from(outstanding).where(where);
    const query = tx.with(refundTotals, outstanding).select().from(outstanding).where(where)
      .orderBy(
        ...(filters.followUp === "completed" ? [asc(outstanding.followUpCompletedAt)]
          : assigneeUserId === undefined ? [] : [asc(outstanding.nextFollowUpDate)]),
        asc(outstanding.outstandingSince), asc(outstanding.lineId),
      );
    const rows = page === null ? await query : await query.limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE);
    return {
      rows: rows.map(({ latestRefundId, approvedRefundId, refundClaimedBy, refundBankAccountId, refundBankAccountName, ...row }) => ({
        ...row, ageDays: Math.max(0, (Date.parse(asOfDate) - Date.parse(row.outstandingSince)) / 86_400_000),
        ...(assigneeUserId === undefined && {
          latestRefundId: latestRefundId ?? null, approvedRefundId, refundClaimedBy, refundBankAccountId, refundBankAccountName,
        }),
      })),
      asOfDate, page, hasNext: page !== null && (summary?.count ?? 0) > page * PAGE_SIZE,
      count: summary?.count ?? rows.length,
      payablePoisha: summary?.payablePoisha ?? rows.reduce((total, row) => total + row.payablePoisha, 0),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
