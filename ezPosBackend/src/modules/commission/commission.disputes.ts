import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { commissionDisputes, commissionEntries, commissionReviewHolds, type CommissionDisputeEvent, type CommissionDisputeState } from "../../db/schema/commission.js";
import { sales } from "../../db/schema/sales.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";

export async function assertCommissionNotDisputed(tx: Tx, businessId: number, entryId: number) {
  const [open] = await tx.select({ id: commissionDisputes.id }).from(commissionDisputes)
    .where(and(eq(commissionDisputes.businessId, businessId), eq(commissionDisputes.entryId, entryId),
      isNull(commissionDisputes.resolvedAt))).limit(1);
  if (open) throw new ConflictError("Resolve the open commission dispute first.");
}

export async function assertCommissionCanProgress(tx: Tx, businessId: number, entryId: number) {
  await assertCommissionNotDisputed(tx, businessId, entryId);
  const [hold] = await tx.select({ id: commissionReviewHolds.id }).from(commissionReviewHolds).where(and(
    eq(commissionReviewHolds.businessId, businessId), eq(commissionReviewHolds.entryId, entryId), isNull(commissionReviewHolds.resolvedAt),
  )).limit(1);
  if (hold) throw new ConflictError("Resolve the commission review hold first.");
}

export function updateCommissionReviewHold(businessId: number, actorUserId: number, entryId: number, scope: number[] | null,
  input: { action: "hold" | "release"; reason: string }) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ entry: commissionEntries, locationId: sales.locationId }).from(commissionEntries)
      .innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, entryId)))
      .for("update", { of: commissionEntries });
    if (!row) throw new NotFoundError("Commission entry not found.");
    assertLocationInScope(row.locationId, scope);
    if (row.entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot review a hold on your own commission.");
    if (input.action === "hold" && (row.entry.amount <= 0 || row.entry.status === "reversed" || row.entry.status === "paid")) {
      throw new ConflictError("Only a pending or unpaid earning can be held for review.");
    }
    const existing = await tx.select().from(commissionReviewHolds).where(and(eq(commissionReviewHolds.businessId, businessId),
      eq(commissionReviewHolds.entryId, entryId), isNull(commissionReviewHolds.resolvedAt))).limit(1);
    const [open] = existing;
    if (input.action === "hold" && open) {
      if (open.reason === input.reason && open.openedBy === actorUserId) return open;
      throw new ConflictError("This earning already has a review hold.");
    }
    if (input.action === "release" && !open) throw new ConflictError("This earning has no open review hold.");
    const [updated] = input.action === "hold"
      ? await tx.insert(commissionReviewHolds).values({ businessId, entryId, openedBy: actorUserId, reason: input.reason }).returning()
      : await tx.update(commissionReviewHolds).set({ resolvedBy: actorUserId, resolution: input.reason, resolvedAt: new Date() })
        .where(and(eq(commissionReviewHolds.businessId, businessId), eq(commissionReviewHolds.id, open!.id))).returning();
    if (!updated) throw new Error("The review hold could not be saved.");
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: row.locationId, entityType: "commission_entry", entityId: entryId,
      action: input.action === "hold" ? "commission.review_held" : "commission.review_released",
      afterState: { holdId: updated.id, reason: input.reason } });
    return updated;
  });
}

const disputeNote = z.string().trim().min(5).max(1000);
export const openDisputeSchema = z.object({
  description: disputeNote,
  reasonCode: z.enum(["attribution", "rate", "missing_earning", "refund", "target", "payment", "bonus", "split", "other"]).optional(),
  supportingInformation: z.string().trim().min(1).max(2000).optional(),
});
export const disputeResponseSchema = z.object({ note: disputeNote });
export const disputeReviewSchema = z.object({
  action: z.enum(["start_review", "request_information", "approve", "reject", "resolve"]),
  note: disputeNote,
  adjustmentEntryId: z.number().int().positive().max(2_147_483_647).optional(),
  awardAmount: z.number().positive().max(999_999_999).multipleOf(0.01).optional(),
}).refine((input) => (!input.adjustmentEntryId && !input.awardAmount) || input.action === "resolve",
  "Record or link an adjustment when resolving the dispute.")
  .refine((input) => !input.adjustmentEntryId || !input.awardAmount, "Select a new award or link an existing earning.");

export const missingEarningSchema = openDisputeSchema.pick({ description: true, supportingInformation: true }).extend({
  invoiceNumber: z.string().trim().min(1).max(120),
});

export function openDispute(businessId: number, userId: number, entryId: number, input: z.infer<typeof openDisputeSchema>) {
  return db.transaction(async (tx) => {
    const [entry] = await tx.select({ id: commissionEntries.id, saleId: commissionEntries.saleId }).from(commissionEntries).where(and(
      eq(commissionEntries.id, entryId), eq(commissionEntries.businessId, businessId),
      eq(commissionEntries.salespersonUserId, userId),
    )).for("update");
    if (!entry) throw new NotFoundError("Commission entry not found.");
    await assertCommissionNotDisputed(tx, businessId, entryId);
    const [dispute] = await tx.insert(commissionDisputes).values({ businessId, entryId, saleId: entry.saleId, userId,
      description: input.description, reasonCode: input.reasonCode ?? null, supportingInformation: input.supportingInformation ?? null }).returning();
    if (!dispute) throw new Error("Could not create commission dispute.");
    await recordAuditInTx(tx, { businessId, actorUserId: userId, entityType: "commission_dispute", entityId: dispute.id,
      action: "commission.dispute_opened", afterState: { entryId } });
    return dispute;
  });
}

export function openMissingEarningDispute(businessId: number, userId: number, input: z.infer<typeof missingEarningSchema>) {
  return db.transaction(async (tx) => {
    const [sale] = await tx.select({ id: sales.id, locationId: sales.locationId }).from(sales).where(and(
      eq(sales.businessId, businessId), eq(sales.invoiceNumber, input.invoiceNumber), inArray(sales.status, ["completed", "refunded"]),
      sql`(${sales.cashierUserId}=${userId} OR ${sales.salespersonUserId}=${userId}
        OR ${sales.commissionAttribution} @> jsonb_build_array(jsonb_build_object('userId',${userId}::int))
        OR EXISTS (SELECT 1 FROM sale_items i WHERE i.business_id=${businessId} AND i.sale_id=${sales.id} AND i.commission_user_id=${userId}))`,
    )).for("update");
    if (!sale) throw new NotFoundError("An eligible invoice was not found.");
    const [earning] = await tx.select({ id: commissionEntries.id }).from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, sale.id),
      eq(commissionEntries.salespersonUserId, userId), sql`${commissionEntries.amount}>0`,
    )).limit(1);
    if (earning) throw new ConflictError("This sale already has an earning. Open its ledger entry to dispute it.");
    const [dispute] = await tx.insert(commissionDisputes).values({ businessId, saleId: sale.id, userId, reasonCode: "missing_earning",
      description: input.description, supportingInformation: input.supportingInformation ?? null }).onConflictDoNothing().returning();
    if (!dispute) throw new ConflictError("An open missing-earning dispute already exists for this invoice.");
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId: sale.locationId, entityType: "commission_dispute", entityId: dispute.id,
      action: "commission.dispute_opened", afterState: { saleId: sale.id, reasonCode: "missing_earning" } });
    return dispute;
  });
}

export function listDisputes(businessId: number, scope: number[] | null, userId?: number) {
  return db.select({ dispute: commissionDisputes, saleId: sales.id, invoiceNumber: sales.invoiceNumber }).from(commissionDisputes)
    .innerJoin(sales, and(eq(sales.id, commissionDisputes.saleId), eq(sales.businessId, businessId)))
    .where(and(eq(commissionDisputes.businessId, businessId),
      userId === undefined ? undefined : eq(commissionDisputes.userId, userId), scope ? inArray(sales.locationId, scope) : undefined))
    .orderBy(desc(commissionDisputes.createdAt), desc(commissionDisputes.id)).limit(200);
}

const nextReviewState: Record<z.infer<typeof disputeReviewSchema>["action"], CommissionDisputeState> = {
  start_review: "under_review", request_information: "information_required", approve: "approved", reject: "rejected", resolve: "resolved",
};
const allowedReviewActions: Record<CommissionDisputeState, (keyof typeof nextReviewState)[]> = {
  submitted: ["start_review"], under_review: ["request_information", "approve", "reject"], information_required: [],
  approved: ["resolve"], rejected: ["resolve"], resolved: [],
};

export function updateDisputeReview(businessId: number, actorUserId: number, disputeId: number, scope: number[] | null,
  input: z.infer<typeof disputeReviewSchema> | { action: "respond" | "legacy_resolve"; note: string; adjustmentEntryId?: never; awardAmount?: never }) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ dispute: commissionDisputes, locationId: sales.locationId }).from(commissionDisputes)
      .innerJoin(sales, and(eq(sales.id, commissionDisputes.saleId), eq(sales.businessId, businessId)))
      .where(and(eq(commissionDisputes.id, disputeId), eq(commissionDisputes.businessId, businessId)))
      .for("update", { of: commissionDisputes });
    if (!row) throw new NotFoundError("Commission dispute not found.");
    const responding = input.action === "respond";
    const { dispute } = row;
    if (dispute.entryId !== null) await tx.select({ id: commissionEntries.id }).from(commissionEntries)
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, dispute.entryId))).for("update");
    if (responding) {
      if (dispute.userId !== actorUserId) throw new NotFoundError("Commission dispute not found.");
      if (dispute.state !== "information_required") throw new ConflictError("The reviewer has not requested information.");
    } else {
      assertLocationInScope(row.locationId, scope);
      if (dispute.userId === actorUserId) throw new ForbiddenError("You cannot review your own dispute.");
      if (dispute.reviewerUserId !== null && dispute.reviewerUserId !== actorUserId && scope !== null) {
        throw new ForbiddenError("Only the assigned reviewer or business owner can update this dispute.");
      }
      if (input.action === "legacy_resolve" ? dispute.state !== "submitted"
        : !allowedReviewActions[dispute.state].some((action) => action === input.action)) {
        throw new ConflictError("This action is unavailable in the current dispute state.");
      }
    }
    let adjustmentEntryId = input.adjustmentEntryId ?? null;
    if (input.awardAmount !== undefined) {
      if (dispute.entryId !== null || dispute.state !== "approved") throw new ConflictError("Approve a missing earning before recording its award.");
      const [sale] = await tx.select({ status: sales.status, locationId: sales.locationId, paymentStatus: sales.paymentStatus }).from(sales)
        .where(and(eq(sales.businessId, businessId), eq(sales.id, dispute.saleId))).for("update");
      if (!sale || sale.status !== "completed") throw new ConflictError("Record a missing award for a completed sale.");
      if (sale.paymentStatus !== "paid") throw new ConflictError("The sale must be fully paid before recording a missing award.");
      assertLocationInScope(sale.locationId, scope);
      const [existing] = await tx.select({ id: commissionEntries.id }).from(commissionEntries).where(and(
        eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, dispute.saleId),
        eq(commissionEntries.salespersonUserId, dispute.userId), sql`${commissionEntries.amount}>0`,
      )).limit(1);
      if (existing) throw new ConflictError("An earning already exists. Link it to the resolution.");
      const [award] = await tx.insert(commissionEntries).values({
        businessId, saleId: dispute.saleId, salespersonUserId: dispute.userId, ruleId: 0,
        ruleNameSnapshot: "Missing earning review", calcMethod: "fixed_per_sale", rate: input.awardAmount,
        baseAmount: 0, amount: input.awardAmount, status: "pending",
        eventKey: `missing-earning:${dispute.id}`, reason: input.note,
      }).returning({ id: commissionEntries.id });
      if (!award) throw new Error("Missing earning award could not be recorded.");
      adjustmentEntryId = award.id;
    } else if (input.adjustmentEntryId !== undefined) {
      if (dispute.state !== "approved") throw new ConflictError("Only an approved dispute can link a financial adjustment.");
      const [adjustment] = await tx.select({ id: commissionEntries.id }).from(commissionEntries).where(and(
        eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, input.adjustmentEntryId),
        eq(commissionEntries.salespersonUserId, dispute.userId),
        dispute.entryId === null
          ? and(eq(commissionEntries.saleId, dispute.saleId), sql`${commissionEntries.amount}>0`)
          : or(eq(commissionEntries.originalEntryId, dispute.entryId), eq(commissionEntries.correctionOfEntryId, dispute.entryId)),
        sql`${commissionEntries.amount}<>0 AND ${commissionEntries.status}<>'calculated'`,
      ));
      if (!adjustment) throw new NotFoundError("A financial adjustment linked to this earning was not found.");
    }
    const now = new Date();
    const state = input.action === "respond" ? "under_review" : input.action === "legacy_resolve" ? "resolved" : nextReviewState[input.action];
    const event: CommissionDisputeEvent = { state, author: responding ? "employee" : "reviewer", note: input.note, at: now.toISOString() };
    const [updated] = await tx.update(commissionDisputes).set({
      state, reviewerUserId: responding ? dispute.reviewerUserId : actorUserId,
      adjustmentEntryId,
      reviewHistory: [...dispute.reviewHistory, event].slice(-100),
      ...(state === "resolved" ? { resolution: input.note, resolvedAt: now, resolvedBy: actorUserId } : {}),
    }).where(and(eq(commissionDisputes.businessId, businessId), eq(commissionDisputes.id, disputeId))).returning();
    if (!updated) throw new Error("Commission dispute could not be updated.");
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: row.locationId, entityType: "commission_dispute", entityId: disputeId,
      action: state === "resolved" ? "commission.dispute_resolved" : "commission.dispute_reviewed",
      beforeState: { state: dispute.state, reviewerUserId: dispute.reviewerUserId },
      afterState: { state, reviewerUserId: updated.reviewerUserId, entryId: dispute.entryId, note: input.note, adjustmentEntryId: updated.adjustmentEntryId } });
    if (state === "resolved" || state === "information_required") {
      await notifyInTx(tx, { businessId, recipientUserId: dispute.userId, kind: "system",
        title: state === "resolved" ? "Commission dispute resolved" : "Commission dispute needs more information",
        body: "Open My commission to view your dispute.", dedupeKey: `commission-dispute:${disputeId}:${event.at}`,
        dedupeWindow: "exact",
      }, false);
    }
    return updated;
  });
}
