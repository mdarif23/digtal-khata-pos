import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productDemands } from "../../db/schema/productDemands.js";
import { productDemandStatusHistory } from "../../db/schema/productDemands.js";
import { recordAuditInTx } from "../../services/audit.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import type { DemandStatus } from "./demand.schemas.js";
import { DEMAND_STATUSES } from "./demand.schemas.js";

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
