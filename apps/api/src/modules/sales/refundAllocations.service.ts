import { and, asc, desc, eq, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { lossPreventionOutbox } from "../../db/schema/lossPreventionOutbox.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { saleRefundAllocations as allocations, type RefundAllocationKind } from "../../db/schema/saleRefundAllocations.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { claimAuditEvents, completeAuditEventInTx, REFUND_PAYOUT_EVENT, retryAuditEvent } from "../../services/lossPreventionOutbox.js";
import { resolveRefundProvider as resolveIntentProvider } from "./refundProvider.js";
import { ConflictError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";

export type RefundLeg = {
  kind: RefundAllocationKind;
  amount: number;
  sourcePaymentId?: number | null | undefined;
  paymentIntentId?: number | undefined;
  provider?: string | undefined;
  paymentMethod?: string | undefined;
};

export async function planOriginalTenderRefund(tx: Tx, businessId: number, saleId: number, amount: number): Promise<RefundLeg[]> {
  const [legacy] = await tx.select({ id: saleRefunds.id }).from(saleRefunds).where(and(
    eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId),
    sql`${saleRefunds.refundTotal} > ${saleRefunds.receivableReduction}`,
    notExists(tx.select({ id: allocations.id }).from(allocations)
      .where(and(eq(allocations.refundId, saleRefunds.id), eq(allocations.businessId, businessId)))),
  )).limit(1);
  if (legacy) throw new ConflictError("Previous payouts have no tender allocation. Reconcile the original payments before refunding them automatically.");
  const unlinked = await tx.select({
    kind: allocations.kind, amount: sql<string>`sum(${allocations.amount})`,
  }).from(allocations).innerJoin(saleRefunds, and(eq(saleRefunds.id, allocations.refundId), eq(saleRefunds.businessId, businessId)))
    .where(and(eq(allocations.businessId, businessId), eq(saleRefunds.saleId, saleId),
      isNull(allocations.sourcePaymentId), inArray(allocations.kind, ["cash", "store_credit", "electronic", "exchange_credit"])))
    .groupBy(allocations.kind);
  if (unlinked.some((row) => row.kind !== "cash")) {
    throw new ConflictError("A previous settlement changed the original tenders. Review its allocation before refunding automatically.");
  }
  let unlinkedCash = toPoisha(Number(unlinked[0]?.amount ?? 0));

  const tenders = await tx.select({
    id: salePayments.id, amount: salePayments.amount, method: salePayments.paymentMethod,
    intentId: salePaymentIntents.id, captureAmount: salePaymentIntents.amount,
    provider: salePaymentIntents.provider, transaction: salePaymentIntents.providerTxnId,
  }).from(salePayments).leftJoin(salePaymentIntents, and(
    eq(salePaymentIntents.businessId, businessId), eq(salePaymentIntents.saleId, saleId),
    eq(salePaymentIntents.capturedSalePaymentId, salePayments.id), eq(salePaymentIntents.status, "captured"),
    eq(salePaymentIntents.method, salePayments.paymentMethod), eq(salePaymentIntents.currency, "BDT"),
  )).where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, saleId)))
    .orderBy(asc(salePayments.id));
  const sourceIds = [...new Set(tenders.map((row) => row.id))];
  if (!sourceIds.length) throw new ConflictError("No recorded tender is available for this payout.");
  if (sourceIds.length !== tenders.length) {
    throw new ConflictError("A tender has multiple verified captures. Review the provider records before refunding it.");
  }
  const reserved = await tx.select({
    id: allocations.sourcePaymentId,
    amount: sql<string>`sum(${allocations.amount})`,
  }).from(allocations).where(and(eq(allocations.businessId, businessId), inArray(allocations.sourcePaymentId, sourceIds)))
    .groupBy(allocations.sourcePaymentId);
  const remainingByTender = new Map(reserved.map((row) => [row.id, toPoisha(Number(row.amount))]));
  const plan: RefundLeg[] = [];
  let remaining = toPoisha(amount);
  for (const row of tenders) {
    if (!remaining) break;
    const verifiedAmount = Math.min(row.amount, row.captureAmount ?? row.amount);
    let available = Math.max(0, toPoisha(verifiedAmount) - (remainingByTender.get(row.id) ?? 0));
    if (row.method === "cash" && unlinkedCash > 0) {
      const consumed = Math.min(available, unlinkedCash);
      available -= consumed;
      unlinkedCash -= consumed;
    }
    const part = Math.min(remaining, available);
    if (!part) continue;
    if (row.method === "cash") {
      plan.push({ kind: "cash", amount: part / 100, sourcePaymentId: row.id });
    } else if (row.method === "store_credit") {
      plan.push({ kind: "store_credit", amount: part / 100, sourcePaymentId: row.id });
    } else if (row.intentId && row.provider && row.transaction) {
      const resolved = await resolveIntentProvider(businessId, row.provider);
      if ("error" in resolved || !resolved.provider.supportsRefund || !resolved.provider.refundPayment) continue;
      plan.push({
        kind: "electronic", amount: part / 100, sourcePaymentId: row.id, paymentIntentId: row.intentId,
        provider: row.provider, paymentMethod: row.method,
      });
    } else {
      continue;
    }
    remaining -= part;
  }
  if (remaining > 0) throw new ConflictError("The original tenders cannot cover this automatic refund. Review unsupported tenders and balances.");
  return plan;
}

export async function recordRefundAllocations(tx: Tx, context: {
  businessId: number; refundId: number; locationId: number | null; actorUserId: number | null;
}, legs: RefundLeg[]) {
  if (!legs.length) return;
  const rows = await tx.insert(allocations).values(legs.map((leg, sequence) => ({
    businessId: context.businessId, refundId: context.refundId, sequence,
    kind: leg.kind, amount: leg.amount, sourcePaymentId: leg.sourcePaymentId ?? null,
    paymentIntentId: leg.paymentIntentId ?? null,
    status: leg.kind === "electronic" ? "pending" as const : "completed" as const,
  }))).returning({ id: allocations.id, kind: allocations.kind });
  for (const row of rows) {
    if (row.kind !== "electronic") continue;
    await recordAuditInTx(tx, {
      ...context, action: REFUND_PAYOUT_EVENT, entityId: row.id, entityType: "sale_refund_allocation",
      metadata: { refundId: context.refundId },
    });
  }
}

async function submitPayout(businessId: number, id: number) {
  const [claimed] = await db.update(allocations).set({ status: "submitting", updatedAt: new Date() })
    .where(and(eq(allocations.businessId, businessId), eq(allocations.id, id), eq(allocations.status, "pending")))
    .returning();
  if (!claimed || claimed.paymentIntentId === null) return;
  let providerRefundId: string | null = null;
  let status: "completed" | "submitted" | "needs_review" = "needs_review";
  try {
    const [intent] = await db.select({
      provider: salePaymentIntents.provider, transaction: salePaymentIntents.providerTxnId,
    }).from(salePaymentIntents).where(and(
      eq(salePaymentIntents.businessId, businessId), eq(salePaymentIntents.id, claimed.paymentIntentId),
      eq(salePaymentIntents.status, "captured"),
    ));
    if (intent?.transaction) {
      const resolved = await resolveIntentProvider(businessId, intent.provider);
      if (!("error" in resolved) && resolved.provider.supportsRefund && resolved.provider.refundPayment) {
        const result = await resolved.provider.refundPayment({
          transactionId: intent.transaction, amount: claimed.amount, reason: `ezPos refund allocation ${id}`,
        });
        if (result.accepted && result.refundId && result.refundId.length <= 120) {
          providerRefundId = result.refundId;
          status = /processing|validation-created/i.test(result.status) ? "submitted" : "completed";
        }
      }
    }
  } catch {
    // The provider may have accepted the request before the connection failed.
  }
  await db.transaction(async (tx) => {
    const [finished] = await tx.update(allocations).set({ status, providerRefundId, updatedAt: new Date() })
      .where(and(eq(allocations.businessId, businessId), eq(allocations.id, id), eq(allocations.status, "submitting")))
      .returning({ refundId: allocations.refundId });
    if (!finished) return;
    const [refund] = await tx.select({ locationId: saleRefunds.locationId }).from(saleRefunds)
      .where(and(eq(saleRefunds.businessId, businessId), eq(saleRefunds.id, finished.refundId)));
    if (providerRefundId && status === "completed") {
      await tx.update(saleRefunds).set({ providerRefundId }).where(and(
        eq(saleRefunds.businessId, businessId), eq(saleRefunds.id, finished.refundId), isNull(saleRefunds.providerRefundId),
      ));
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId: null, locationId: refund?.locationId ?? null, action: `sale.refund_payout_${status}`,
      entityType: "sale_refund_allocation", entityId: id, metadata: { refundId: finished.refundId, amount: claimed.amount },
    });
  });
}

export async function getRefundPayoutStatus(businessId: number, refundId: number, submit = false) {
  const where = and(eq(allocations.businessId, businessId), eq(allocations.refundId, refundId), eq(allocations.kind, "electronic"));
  let rows = await db.select().from(allocations).where(where).orderBy(asc(allocations.sequence));
  if (!rows.length) return null;
  if (submit) {
    try {
      for (const row of rows) await submitPayout(businessId, row.id);
      rows = await db.select().from(allocations).where(where).orderBy(asc(allocations.sequence));
    } catch {
      // The committed allocation stays visible to the worker and finance.
    }
  }
  const paid = rows.every((row) => row.status === "completed");
  return {
    paid, providerRefundId: rows.length === 1 ? rows[0]?.providerRefundId ?? null : null,
    status: paid ? "REFUNDED" : "PROVIDER_REFUND_REVIEW",
    ...(paid ? {} : { reason: "The return was recorded. Review the provider settlement before sending another payout." }),
  };
}

export async function listOpenRefundPayouts(businessId: number, allowedLocations: number[] | null, page: number) {
  const pageSize = 25;
  if (allowedLocations?.length === 0) return { rows: [], hasNext: false };
  const rows = await db.select({
    id: allocations.id, refundId: allocations.refundId, saleId: saleRefunds.saleId, locationId: saleRefunds.locationId,
    amount: allocations.amount, status: allocations.status, providerRefundId: allocations.providerRefundId,
    provider: salePaymentIntents.provider, updatedAt: allocations.updatedAt,
  }).from(allocations).innerJoin(saleRefunds, and(
    eq(saleRefunds.id, allocations.refundId), eq(saleRefunds.businessId, allocations.businessId),
  )).leftJoin(salePaymentIntents, and(
    eq(salePaymentIntents.id, allocations.paymentIntentId), eq(salePaymentIntents.businessId, allocations.businessId),
  )).where(and(
    eq(allocations.businessId, businessId), eq(allocations.kind, "electronic"), ne(allocations.status, "completed"),
    allowedLocations ? inArray(saleRefunds.locationId, allowedLocations) : undefined,
  )).orderBy(desc(allocations.updatedAt), desc(allocations.id)).limit(pageSize + 1).offset((page - 1) * pageSize);
  return { rows: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
}

export async function runRefundPayoutSweep() {
  const now = new Date();
  const expired = new Date(now.getTime() - 600_000);
  await db.transaction(async (tx) => {
    const stale = await tx.select({
      id: allocations.id, refundId: allocations.refundId, businessId: allocations.businessId, locationId: saleRefunds.locationId,
    }).from(allocations).innerJoin(saleRefunds, and(eq(saleRefunds.id, allocations.refundId), eq(saleRefunds.businessId, allocations.businessId)))
      .where(and(eq(allocations.status, "submitting"), lte(allocations.updatedAt, expired)))
      .orderBy(asc(allocations.updatedAt), asc(allocations.id)).limit(100).for("update", { of: allocations, skipLocked: true });
    for (const { id, refundId, businessId, locationId } of stale) {
      await tx.update(allocations).set({ status: "needs_review", updatedAt: now })
        .where(and(eq(allocations.businessId, businessId), eq(allocations.id, id)));
      await recordAuditInTx(tx, {
        businessId, locationId, actorUserId: null, action: "sale.refund_payout_needs_review",
        entityType: "sale_refund_allocation", entityId: id, metadata: { refundId, reason: "submission_expired" },
      });
    }
  });
  const tenants = await db.selectDistinct({ businessId: lossPreventionOutbox.businessId }).from(lossPreventionOutbox)
    .innerJoin(auditLog, eq(auditLog.id, lossPreventionOutbox.auditEventId))
    .where(and(eq(auditLog.action, REFUND_PAYOUT_EVENT), or(
      and(eq(lossPreventionOutbox.status, "pending"), lte(lossPreventionOutbox.nextAttemptAt, now)),
      and(eq(lossPreventionOutbox.status, "processing"), lte(lossPreventionOutbox.leaseUntil, now)),
    )))
    .orderBy(asc(lossPreventionOutbox.businessId)).limit(100);
  for (const { businessId } of tenants) {
    const claims = await claimAuditEvents(businessId, 25, REFUND_PAYOUT_EVENT);
    for (const claim of claims) {
      try {
        const [event] = await db.select({ id: auditLog.entityId }).from(auditLog)
          .where(and(eq(auditLog.businessId, businessId), eq(auditLog.id, claim.auditEventId)));
        if (event?.id) await submitPayout(businessId, event.id);
        await db.transaction((tx) => completeAuditEventInTx(tx, claim));
      } catch {
        await retryAuditEvent(claim);
      }
    }
  }
}
