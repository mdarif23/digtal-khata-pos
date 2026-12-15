import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productDemands } from "../../db/schema/productDemands.js";
import {
  productDemandRequests,
  productDemandStatusHistory,
} from "../../db/schema/productDemands.js";
import { recordAuditInTx } from "../../services/audit.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import type { DemandStatus, InterestStatus } from "./demand.schemas.js";
import { DEMAND_STATUSES } from "./demand.schemas.js";
import { recomputeDemandMetricsInTx as recomputeDemandMetrics } from "./demand.service.js";

/**
 * Demand workflow: the explicit status state machine (separate from demand
 * LEVEL, which is computed from thresholds at read time). Every change
 * appends product_demand_status_history with actor, reason and any related
 * purchase/product, and writes an audit row in the same transaction.
 *
 * Map (enforced here, never in the client):
 *   new          → under_review | rejected | dismissed
 *   under_review → approved | rejected | dismissed
 *   approved     → ordered (PO created) | rejected | dismissed | under_review
 *   ordered      → partially_received | available | dismissed
 *   partially_received → available | dismissed
 *   available    → dismissed
 *   rejected / dismissed → new (a new customer request re-opens the demand)
 *
 * `ordered`/`partially_received`/`available` are written by the purchase
 * bridge on receive (phase 3); clients reach them only through the map via
 * the generic PATCH endpoint for review states.
 */

type Tx = AuditTx | typeof db;

export const ALLOWED_TRANSITIONS: Record<DemandStatus, DemandStatus[]> = {
  new: ["under_review", "rejected", "dismissed"],
  under_review: ["approved", "rejected", "dismissed"],
  approved: ["ordered", "under_review", "rejected", "dismissed"],
  ordered: ["partially_received", "available", "dismissed"],
  partially_received: ["available", "dismissed"],
  available: ["dismissed"],
  rejected: ["new"],
  dismissed: ["new"],
};

export interface StatusChangeInput {
  businessId: number;
  demandId: number;
  toStatus: DemandStatus;
  changedBy: number | null;
  reason?: string | null;
  relatedPurchaseId?: number | null;
  relatedProductId?: number | null;
}

export function isTransitionAllowed(from: string, to: DemandStatus): boolean {
  const allowed = ALLOWED_TRANSITIONS[from as DemandStatus];
  return Array.isArray(allowed) && allowed.includes(to);
}

/** Core primitive: assert the map, persist status, append history. */
export async function updateDemandStatusInTx(
  tx: Tx,
  demand: { id: number; businessId: number; status: string },
  input: Omit<StatusChangeInput, "businessId" | "demandId">,
): Promise<void> {
  const toStatus = input.toStatus;
  if (!DEMAND_STATUSES.includes(toStatus)) {
    throw new BadRequestError(`Unknown demand status "${toStatus}".`);
  }
  if (demand.status === toStatus) {
    return; // idempotent no-op (history keeps the original change)
  }
  if (!isTransitionAllowed(demand.status, toStatus)) {
    throw new BadRequestError(
      `Cannot change demand status from "${demand.status}" to "${toStatus}".`,
    );
  }
  await tx
    .update(productDemands)
    .set({ status: toStatus, updatedAt: new Date() })
    .where(
      and(
        eq(productDemands.id, demand.id),
        eq(productDemands.businessId, demand.businessId),
      ),
    );
  await tx.insert(productDemandStatusHistory).values({
    businessId: demand.businessId,
    demandId: demand.id,
    fromStatus: demand.status,
    toStatus,
    changedBy: input.changedBy ?? null,
    reason: input.reason ?? null,
    relatedPurchaseId: input.relatedPurchaseId ?? null,
    relatedProductId: input.relatedProductId ?? null,
  });
}

/** Business-scoped demand loader; foreign ids read as missing (404). */
export async function getDemandForRow(
  businessId: number,
  demandId: number,
): Promise<{ id: number; businessId: number; status: string }> {
  const [demand] = await db
    .select({
      id: productDemands.id,
      businessId: productDemands.businessId,
      status: productDemands.status,
    })
    .from(productDemands)
    .where(
      and(
        eq(productDemands.id, demandId),
        eq(productDemands.businessId, businessId),
      ),
    )
    .limit(1);
  if (!demand) {
    throw new NotFoundError("Demand not found.");
  }
  return demand;
}

/** Public transition (PATCH /:id/status) — history + audit in one tx. */
export async function transitionDemandStatus(
  businessId: number,
  demandId: number,
  toStatus: DemandStatus,
  changedBy: number,
  reason?: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    const demand = await getDemandForRow(businessId, demandId);
    await updateDemandStatusInTx(tx, demand, {
      toStatus,
      changedBy,
      reason: reason ?? null,
    });
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: changedBy,
      action: "demand.status.changed",
      entityType: "product_demand",
      entityId: demandId,
      metadata: { from: demand.status, to: toStatus, reason: reason ?? null },
    });
  });
}

/**
 * Update one request's interest status (and optionally correct its typed
 * contact details) — PATCH /:id/requests/:requestId. The demand's
 * confirmed-interest metric recomputes in the same transaction. Requests
 * are never deleted; edits are audited.
 */
export async function updateRequestInterest(
  businessId: number,
  demandId: number,
  requestId: number,
  patch: {
    interestStatus: InterestStatus;
    contactPhone?: string | null | undefined;
    contactEmail?: string | null | undefined;
  },
  changedBy: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [demand] = await tx
      .select({ id: productDemands.id, mergedIntoId: productDemands.mergedIntoId })
      .from(productDemands)
      .where(
        and(
          eq(productDemands.id, demandId),
          eq(productDemands.businessId, businessId),
        ),
      )
      .limit(1);
    if (!demand) throw new NotFoundError("Demand not found.");
    if (demand.mergedIntoId) {
      throw new BadRequestError("This demand is already merged.");
    }
    const [request] = await tx
      .select({ id: productDemandRequests.id })
      .from(productDemandRequests)
      .where(
        and(
          eq(productDemandRequests.id, requestId),
          eq(productDemandRequests.businessId, businessId),
          eq(productDemandRequests.demandId, demandId),
        ),
      )
      .limit(1);
    if (!request) throw new NotFoundError("Request not found.");

    await tx
      .update(productDemandRequests)
      .set({
        interestStatus: patch.interestStatus,
        contactPhone: patch.contactPhone !== undefined ? patch.contactPhone : undefined,
        contactEmail: patch.contactEmail !== undefined ? patch.contactEmail : undefined,
      })
      .where(eq(productDemandRequests.id, requestId));

    await recomputeDemandMetrics(tx, businessId, demandId);

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: changedBy,
      action: "demand.request.interest_changed",
      entityType: "product_demand",
      entityId: demandId,
      metadata: { requestId, interestStatus: patch.interestStatus },
    });
  });
}

/**
 * Merge a duplicate demand into a surviving target (POST /:id/merge).
 * Requests MOVE (demand_id repointed) — they are never deleted and keep
 * their original requester, timestamps and location. The source row stays
 * forever with merged_into_id set (lists exclude it); its history records
 * the merge. Only the target's metrics are recomputed — the source keeps
 * its last metrics as a historical snapshot.
 */
export async function mergeDemands(
  businessId: number,
  sourceId: number,
  targetId: number,
  changedBy: number,
  reason?: string | null,
): Promise<{ targetId: number }> {
  if (sourceId === targetId) {
    throw new BadRequestError("Cannot merge a demand into itself.");
  }
  await db.transaction(async (tx) => {
    const [source] = await tx
      .select({
        id: productDemands.id,
        businessId: productDemands.businessId,
        status: productDemands.status,
        name: productDemands.name,
        mergedIntoId: productDemands.mergedIntoId,
      })
      .from(productDemands)
      .where(
        and(
          eq(productDemands.id, sourceId),
          eq(productDemands.businessId, businessId),
        ),
      )
      .limit(1);
    if (!source) throw new NotFoundError("Demand not found.");
    if (source.mergedIntoId) {
      throw new BadRequestError("This demand is already merged.");
    }

    const [target] = await tx
      .select({
        id: productDemands.id,
        businessId: productDemands.businessId,
        status: productDemands.status,
        name: productDemands.name,
        mergedIntoId: productDemands.mergedIntoId,
      })
      .from(productDemands)
      .where(
        and(
          eq(productDemands.id, targetId),
          eq(productDemands.businessId, businessId),
        ),
      )
      .limit(1);
    if (!target) throw new NotFoundError("Target demand not found.");
    if (target.mergedIntoId) {
      throw new BadRequestError("The target demand is already merged.");
    }

    await tx
      .update(productDemandRequests)
      .set({ demandId: targetId })
      .where(
        and(
          eq(productDemandRequests.businessId, businessId),
          eq(productDemandRequests.demandId, sourceId),
        ),
      );

    await tx
      .update(productDemands)
      .set({ mergedIntoId: targetId, updatedAt: new Date() })
      .where(
        and(
          eq(productDemands.id, sourceId),
          eq(productDemands.businessId, businessId),
        ),
      );

    await tx.insert(productDemandStatusHistory).values({
      businessId,
      demandId: sourceId,
      fromStatus: source.status,
      toStatus: "merged",
      changedBy,
      reason: reason
        ? `Merged into "${target.name}" (#${targetId}): ${reason}`
        : `Merged into "${target.name}" (#${targetId})`,
    });

    await recomputeDemandMetrics(tx, businessId, targetId);

    await recordAuditInTx(tx, {
      businessId,
      actorUserId: changedBy,
      action: "demand.merged",
      entityType: "product_demand",
      entityId: targetId,
      metadata: {
        sourceId,
        sourceName: source.name,
        targetId,
        targetName: target.name,
        reason: reason ?? null,
      },
    });
  });
  return { targetId };
}
