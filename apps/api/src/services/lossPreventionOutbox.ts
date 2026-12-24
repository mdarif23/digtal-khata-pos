import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, gt, inArray, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import { lossPreventionOutbox as jobs } from "../db/schema/lossPreventionOutbox.js";
import { auditLog } from "../db/schema/auditLog.js";
import type { Tx } from "./audit.js";

const MAX_ATTEMPTS = 5;
const LEASE_SECONDS = 120;
const MAX_BATCH_SIZE = 100;
export const REFUND_PAYOUT_EVENT = "sale.refund_payout_queued";

export interface AuditEventClaim {
  id: number;
  businessId: number;
  auditEventId: number;
  attemptCount: number;
  leaseToken: string;
}

export async function claimAuditEvents(businessId: number, limit: number, action?: string | { actions: string[]; since: Date }): Promise<AuditEventClaim[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new RangeError("Invalid audit event claim limit.");
  }

  return db.transaction(async (tx) => {
    const now = sql`clock_timestamp()`;
    const expired = and(eq(jobs.status, "processing"), lte(jobs.leaseUntil, now));
    const events = tx.select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.businessId, businessId),
      typeof action === "string" ? eq(auditLog.action, action) : ne(auditLog.action, REFUND_PAYOUT_EVENT),
      typeof action === "object" ? and(inArray(auditLog.action, action.actions), gte(auditLog.createdAt, action.since)) : undefined,
    ));
    const scope = and(eq(jobs.businessId, businessId), inArray(jobs.auditEventId, events));
    await tx.update(jobs).set({ status: "failed", leaseUntil: null, leaseToken: null })
      .where(and(scope, expired, gte(jobs.attemptCount, MAX_ATTEMPTS)));

    const ready = await tx.select({ id: jobs.id }).from(jobs).where(and(
      scope,
      lt(jobs.attemptCount, MAX_ATTEMPTS),
      or(and(eq(jobs.status, "pending"), lte(jobs.nextAttemptAt, now)), expired),
    )).orderBy(asc(jobs.nextAttemptAt), asc(jobs.id)).limit(limit).for("update", { skipLocked: true });
    if (!ready.length) return [];

    const leaseToken = randomUUID();
    const claims = await tx.update(jobs).set({
      status: "processing",
      attemptCount: sql`${jobs.attemptCount} + 1`,
      leaseToken,
      leaseUntil: sql`${now} + (${LEASE_SECONDS} * interval '1 second')`,
    }).where(inArray(jobs.id, ready.map(({ id }) => id))).returning({
      id: jobs.id, businessId: jobs.businessId, auditEventId: jobs.auditEventId, attemptCount: jobs.attemptCount,
    });
    return claims.map((claim) => ({ ...claim, leaseToken }));
  });
}

function activeClaim(claim: AuditEventClaim) {
  return and(
    eq(jobs.id, claim.id),
    eq(jobs.businessId, claim.businessId),
    eq(jobs.status, "processing"),
    eq(jobs.leaseToken, claim.leaseToken),
    gt(jobs.leaseUntil, sql`clock_timestamp()`),
  );
}

/** Write the consumer's effect in the same transaction and roll it back if the lease was lost. */
export async function completeAuditEventInTx(tx: Tx, claim: AuditEventClaim) {
  const [updated] = await tx.update(jobs).set({
    status: "completed", leaseToken: null, leaseUntil: null,
  }).where(activeClaim(claim)).returning({ id: jobs.id });
  if (!updated) throw new Error("Audit event claim expired or was reassigned.");
}

export async function retryAuditEvent(claim: AuditEventClaim): Promise<boolean> {
  const delaySeconds = 30 * 2 ** (claim.attemptCount - 1);
  const [updated] = await db.update(jobs).set({
    status: claim.attemptCount >= MAX_ATTEMPTS ? "failed" : "pending",
    nextAttemptAt: sql`clock_timestamp() + (${delaySeconds} * interval '1 second')`,
    leaseToken: null,
    leaseUntil: null,
  }).where(activeClaim(claim)).returning({ id: jobs.id });
  return updated !== undefined;
}
