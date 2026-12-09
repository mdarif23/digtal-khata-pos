import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { businesses } from "../../db/schema/businesses.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines, steadfastCodRefunds as refunds,
  steadfastCodRefundFollowUps as followUps,
} from "../../db/schema/sslcommerzPayouts.js";
import { users } from "../../db/schema/users.js";
import type { DbLike, Tx } from "../../services/audit.js";
import { lockPayoutReconciliation } from "../../services/ledger.js";
import { notifyInTx } from "../../services/notifications.js";

export const codRefundPayablePoisha = sql<number>`${lines.grossPoisha} - coalesce((
  select sum(${refunds.amountPoisha} - ${refunds.reversedPoisha}) from ${refunds}
  where ${refunds.businessId} = ${lines.businessId} and ${refunds.lineId} = ${lines.id} and ${refunds.postedAt} is not null
), 0)`.mapWith(Number);

function dueFollowUps(tx: DbLike, now: Date, businessId?: number, lineIds?: number[]) {
  const today = sql<string>`(${now.toISOString()}::timestamptz at time zone ${businesses.timezone})::date`;
  return tx.select({
    lineId: lines.id, businessId: lines.businessId, payoutId: payouts.id, saleId: lines.saleId,
    reference: lines.reference, recipientUserId: followUps.assigneeUserId, dueDate: followUps.nextFollowUpDate,
  }).from(followUps)
    .innerJoin(lines, and(eq(lines.id, followUps.lineId), eq(lines.businessId, followUps.businessId)))
    .innerJoin(payouts, and(eq(payouts.id, lines.payoutId), eq(payouts.businessId, lines.businessId)))
    .innerJoin(journalEntries, and(eq(journalEntries.id, payouts.postedJournalId), eq(journalEntries.businessId, payouts.businessId)))
    .innerJoin(businesses, eq(businesses.id, followUps.businessId))
    .innerJoin(users, eq(users.id, followUps.assigneeUserId))
    .innerJoin(businessMemberships, and(eq(businessMemberships.businessId, followUps.businessId), eq(businessMemberships.userId, users.id)))
    .where(and(
      businessId === undefined ? undefined : eq(followUps.businessId, businessId),
      lineIds === undefined ? undefined : inArray(followUps.lineId, lineIds),
      isNull(followUps.reminderNotificationId), isNotNull(followUps.nextFollowUpDate), lte(followUps.nextFollowUpDate, today),
      isNotNull(followUps.assigneeUserId), eq(users.isActive, true), eq(businessMemberships.status, "active"),
      eq(payouts.provider, "steadfast"), isNotNull(payouts.completedAt), eq(journalEntries.status, "posted"),
      eq(lines.kind, "payment"), eq(lines.steadfastUnexpectedCod, true), eq(lines.matchStatus, "matched"),
      isNotNull(lines.matchKey), isNotNull(lines.saleId), gt(codRefundPayablePoisha, 0),
    )).orderBy(asc(followUps.nextFollowUpDate), asc(followUps.lineId));
}

/** The caller holds the business reconciliation lock, as do refund and follow-up writes. */
export async function createDueSteadfastRefundRemindersInTx(tx: Tx, businessId: number, lineIds: number[], now = new Date()) {
  const due = await dueFollowUps(tx, now, businessId, lineIds);
  let count = 0;
  for (const item of due) {
    if (item.recipientUserId === null || item.dueDate === null) continue;
    const id = await notifyInTx(tx, {
      businessId, recipientUserId: item.recipientUserId, kind: "steadfast_cod_refund_follow_up", severity: "warning",
      title: "Steadfast COD refund follow-up",
      body: `Consignment ${item.reference} · Follow-up scheduled for ${item.dueDate}`,
      payload: { lineId: item.lineId, payoutId: item.payoutId, saleId: item.saleId, dueDate: item.dueDate },
    });
    if (id !== null) {
      await tx.update(followUps).set({ reminderNotificationId: id })
        .where(and(eq(followUps.businessId, businessId), eq(followUps.lineId, item.lineId)));
      count += 1;
    }
  }
  return count;
}

export async function clearSteadfastRefundRemindersInTx(tx: Tx, businessId: number, lineIds: number[]) {
  await tx.update(followUps).set({ reminderNotificationId: null }).where(and(
    eq(followUps.businessId, businessId), inArray(followUps.lineId, lineIds), isNotNull(followUps.reminderNotificationId),
  ));
}

export async function clearSettledSteadfastRefundReminderInTx(tx: Tx, businessId: number, lineId: number) {
  const [settled] = await tx.select({ id: lines.id }).from(lines)
    .where(and(eq(lines.businessId, businessId), eq(lines.id, lineId), eq(codRefundPayablePoisha, 0)));
  if (settled) await clearSteadfastRefundRemindersInTx(tx, businessId, [lineId]);
}

export async function runSteadfastRefundReminderSweep(now = new Date()) {
  const candidates = await dueFollowUps(db, now).limit(250);
  let notified = 0;
  for (const [businessId, items] of Map.groupBy(candidates, ({ businessId }) => businessId)) {
    notified += await db.transaction(async (tx) => {
      await lockPayoutReconciliation(tx, businessId);
      return createDueSteadfastRefundRemindersInTx(tx, businessId, items.map(({ lineId }) => lineId), now);
    });
  }
  return { notified };
}
