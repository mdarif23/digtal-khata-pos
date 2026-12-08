import { and, asc, desc, eq, isNotNull, lt } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import {
  sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines,
  steadfastCodRefundFollowUps as followUps, steadfastCodRefundFollowUpNotes as notes,
} from "../../db/schema/sslcommerzPayouts.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { lockPayoutReconciliation } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { codRefundPayablePoisha, createDueSteadfastRefundRemindersInTx } from "./steadfastCodRefundReminders.js";

const NOTES_PAGE_SIZE = 20;
type FollowUpChange = { version: number; assigneeUserId: number | null; nextFollowUpDate: string | null; note?: string | undefined };

function eligibleStaff(businessId: number) {
  return and(eq(businessMemberships.businessId, businessId), eq(businessMemberships.status, "active"), eq(users.isActive, true));
}

export function listSteadfastRefundStaff(businessId: number) {
  return db.select({ id: users.id, name: users.fullName }).from(businessMemberships)
    .innerJoin(users, eq(users.id, businessMemberships.userId)).where(eligibleStaff(businessId))
    .orderBy(asc(users.fullName), asc(users.id));
}

async function readFollowUpInTx(tx: Tx, businessId: number, lineId: number) {
  const [row] = await tx.select({
    payoutId: payouts.id, saleId: lines.saleId, matchKey: lines.matchKey, matchStatus: lines.matchStatus, journalStatus: journalEntries.status,
    assigneeUserId: followUps.assigneeUserId, assigneeName: users.fullName,
    nextFollowUpDate: followUps.nextFollowUpDate, version: followUps.version,
    payablePoisha: codRefundPayablePoisha,
  }).from(lines)
    .innerJoin(payouts, and(eq(payouts.businessId, lines.businessId), eq(payouts.id, lines.payoutId)))
    .leftJoin(journalEntries, and(eq(journalEntries.businessId, payouts.businessId), eq(journalEntries.id, payouts.postedJournalId)))
    .leftJoin(followUps, and(eq(followUps.businessId, lines.businessId), eq(followUps.lineId, lines.id)))
    .leftJoin(users, eq(users.id, followUps.assigneeUserId))
    .where(and(eq(lines.businessId, businessId), eq(lines.id, lineId), eq(payouts.provider, "steadfast"),
      isNotNull(payouts.completedAt), eq(lines.kind, "payment"), eq(lines.steadfastUnexpectedCod, true)));
  if (!row) throw new NotFoundError("Steadfast COD refund follow-up not found.");
  const outstanding = row.journalStatus === "posted" && row.matchStatus === "matched" && row.matchKey !== null
    && row.saleId !== null && row.payablePoisha > 0;
  return {
    payoutId: row.payoutId, saleId: row.saleId, outstanding, version: row.version ?? 0,
    assigneeUserId: row.assigneeUserId, assigneeName: row.assigneeName, nextFollowUpDate: row.nextFollowUpDate,
  };
}

export async function getSteadfastRefundFollowUp(businessId: number, lineId: number, beforeNoteId?: number) {
  return db.transaction(async (tx) => {
    const followUp = await readFollowUpInTx(tx, businessId, lineId);
    const noteRows = await tx.select({ id: notes.id, authorName: users.fullName, note: notes.note, createdAt: notes.createdAt })
      .from(notes).leftJoin(users, eq(users.id, notes.authorUserId))
      .where(and(eq(notes.businessId, businessId), eq(notes.lineId, lineId), beforeNoteId ? lt(notes.id, beforeNoteId) : undefined))
      .orderBy(desc(notes.id)).limit(NOTES_PAGE_SIZE + 1);
    const visible = noteRows.slice(0, NOTES_PAGE_SIZE);
    return { ...followUp, notes: visible, nextNoteCursor: noteRows.length > NOTES_PAGE_SIZE ? visible.at(-1)!.id : null };
  }, { accessMode: "read only", isolationLevel: "repeatable read" });
}

export async function updateSteadfastRefundFollowUp(
  businessId: number, lineId: number, actorUserId: number, change: FollowUpChange,
) {
  await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const current = await readFollowUpInTx(tx, businessId, lineId);
    if (!current.outstanding) throw new ConflictError("This refund no longer has an outstanding balance.");
    if (current.version !== change.version) throw new ConflictError("This follow-up changed. Refresh its details before saving.");
    const before = { assigneeUserId: current.assigneeUserId, nextFollowUpDate: current.nextFollowUpDate };
    const after = { assigneeUserId: change.assigneeUserId, nextFollowUpDate: change.nextFollowUpDate };
    if (after.assigneeUserId !== null && after.assigneeUserId !== before.assigneeUserId) {
      const [member] = await tx.select({ id: users.id }).from(businessMemberships)
        .innerJoin(users, eq(users.id, businessMemberships.userId))
        .where(and(eligibleStaff(businessId), eq(users.id, after.assigneeUserId)));
      if (!member) throw new BadRequestError("Choose an active staff member from this business.");
    }
    const scheduleChanged = before.assigneeUserId !== after.assigneeUserId || before.nextFollowUpDate !== after.nextFollowUpDate;
    if (!scheduleChanged && !change.note) return;
    const values = { ...after, version: current.version + 1, ...(scheduleChanged && { reminderNotificationId: null }) };
    await tx.insert(followUps).values({ ...values, lineId, businessId })
      .onConflictDoUpdate({ target: followUps.lineId, set: values });
    let noteId: number | null = null;
    if (change.note) {
      const [added] = await tx.insert(notes).values({ businessId, lineId, authorUserId: actorUserId, note: change.note })
        .returning({ id: notes.id });
      noteId = added!.id;
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.steadfast_cod_refund_follow_up_updated",
      entityType: "steadfast_cod_refund", entityId: lineId,
      beforeState: before, afterState: after, metadata: { payoutId: current.payoutId, saleId: current.saleId, noteId },
    });
    if (scheduleChanged && after.assigneeUserId !== null && after.nextFollowUpDate !== null) {
      await createDueSteadfastRefundRemindersInTx(tx, businessId, [lineId]);
    }
  });
}
