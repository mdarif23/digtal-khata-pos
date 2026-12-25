import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { db } from "../db/schema/index.js";
import { auditLog } from "../db/schema/auditLog.js";
import { businessMemberships } from "../db/schema/businessMemberships.js";
import { lossPreventionOutbox } from "../db/schema/lossPreventionOutbox.js";
import { and, eq, sql } from "drizzle-orm";

type RequestActor = { businessId: number; userId: number; membershipId: number; roleName: string };
const auditRequest = new AsyncLocalStorage<{ id: string; actor: () => RequestActor | null }>();

export function runAuditRequest(actor: () => RequestActor | null, next: () => void, id: string = randomUUID()) {
  auditRequest.run({ id, actor }, next);
}

/**
 * Audit recording for financial operations. The in-transaction variant is
 * preferred: the entry commits or rolls back together with the change it
 * describes. The standalone variant is for operations without a wrapping
 * transaction — best-effort by design so a failed audit write can never
 * break the business operation it observes.
 */

export interface AuditEntry {
  /** null = platform-level event. */
  businessId: number | null;
  /** null = performed by the system (jobs, gateway IPN callbacks). */
  actorUserId: number | null;
  /** Dot-namespaced verb, e.g. "sale.create", "sale.refund". */
  action: string;
  entityType: string;
  entityId?: number | null;
  /** Shallow, non-sensitive details — amounts, statuses, ids. Never references or secrets. */
  metadata?: Record<string, unknown>;
  /** Counter/location context when the event happened at a shop. */
  locationId?: number | null;
  /** The actor's role name at event time (denormalized — roles change). */
  actorRole?: string | null;
  /** Safe before snapshot — shallow fields only, never secrets. */
  beforeState?: Record<string, unknown> | null;
  /** Safe after snapshot — shallow fields only, never secrets. */
  afterState?: Record<string, unknown> | null;
  /** Correlation id for tracing one request across multiple audit rows. */
  requestId?: string | null;
  approvalId?: number | null;
  /** Mark the actual write time in long-lived transactions. */
  useWallClock?: boolean;
}

/** Transaction handle type for recordAuditInTx callers (shared). */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A root handle can atomically record an audit event and its queue entry. */
export type DbLike = typeof db | Tx;

export async function getAuditAttribution(tx: DbLike, businessId: number | null, actorUserId: number | null) {
  const request = auditRequest.getStore();
  const actor = request?.actor();
  let membershipId: number | null = null;
  let roleName: string | null = null;
  if (actor && actor.businessId === businessId && actor.userId === actorUserId) {
    membershipId = actor.membershipId;
    roleName = actor.roleName;
  } else if (businessId !== null && actorUserId !== null) {
    const [membership] = await tx.select({ id: businessMemberships.id }).from(businessMemberships)
      .where(and(eq(businessMemberships.businessId, businessId), eq(businessMemberships.userId, actorUserId)));
    membershipId = membership?.id ?? null;
  }
  return { membershipId, roleName, requestId: request?.id ?? null };
}

async function writeAudit(tx: DbLike, entry: AuditEntry, enqueue: boolean) {
  const attribution = await getAuditAttribution(tx, entry.businessId, entry.actorUserId);
  const roleName = entry.actorRole ?? (entry.action === "sale.create" ? attribution.roleName?.slice(0, 60) : null);
  const [event] = await tx.insert(auditLog).values({
    businessId: entry.businessId,
    actorUserId: entry.actorUserId,
    actorMembershipId: attribution.membershipId,
    eventSource: attribution.requestId ? "http" : "system",
    approvalId: entry.approvalId ?? null,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    metadata: entry.metadata ?? {},
    ...(entry.locationId != null ? { locationId: entry.locationId } : {}),
    ...(roleName != null ? { actorRole: roleName } : {}),
    ...(entry.beforeState != null ? { beforeState: entry.beforeState } : {}),
    ...(entry.afterState != null ? { afterState: entry.afterState } : {}),
    requestId: entry.requestId ?? attribution.requestId,
    ...(entry.useWallClock ? { createdAt: sql`clock_timestamp()` } : {}),
  }).returning({ id: auditLog.id });
  if (!event) throw new Error("Audit event insert returned no row.");
  if (enqueue && entry.businessId !== null && !entry.action.startsWith("loss_prevention.")) {
    await tx.insert(lossPreventionOutbox).values({ businessId: entry.businessId, auditEventId: event.id });
  }
}

export async function recordAuditInTx(tx: DbLike, entry: AuditEntry): Promise<void> {
  if (tx === db) {
    await db.transaction((transaction) => writeAudit(transaction, entry, true));
  } else {
    await writeAudit(tx, entry, true);
  }
}

export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    await writeAudit(db, entry, false);
  } catch {
    // Audit is observability, not a business rule — swallow. In-tx callers
    // are the reliable path; this variant covers non-transactional flows.
  }
}
