import { and, eq } from "drizzle-orm";
import { productDemands } from "../../db/schema/productDemands.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import { updateDemandStatusInTx } from "./demandWorkflow.service.js";

/**
 * Demand-tracker receive hook (Phase 3) — deliberately a LEAF module: the
 * purchases receive path and the outstanding-resolution path import this
 * without pulling in the rest of the demand bridge (which imports the
 * purchases service), so no import cycle exists.
 */

type Tx = AuditTx;

/**
 * Called INSIDE the purchase-receive transaction (and the outstanding-
 * resolution transaction) after the purchase status is persisted. No-op
 * unless a demand links this purchase. Map: purchase received → demand
 * available; partially_received → demand partially_received. Stock reality
 * was already written by the receive itself — this only reflects it.
 */
export async function updateDemandsOnPurchaseReceive(
  tx: Tx,
  businessId: number,
  purchaseId: number,
  purchaseStatus: "received" | "partially_received",
  changedBy: number | null,
  purchaseOrderNumber?: string | null,
): Promise<void> {
  const [demand] = await tx
    .select({
      id: productDemands.id,
      businessId: productDemands.businessId,
      status: productDemands.status,
      name: productDemands.name,
    })
    .from(productDemands)
    .where(
      and(
        eq(productDemands.businessId, businessId),
        eq(productDemands.linkedPurchaseId, purchaseId),
      ),
    )
    .limit(1);
  if (!demand) return;

  const toStatus =
    purchaseStatus === "received" ? "available" : "partially_received";
  const label =
    purchaseStatus === "received"
      ? "Goods fully received — product is available"
      : "Goods partially received";

  await updateDemandStatusInTx(tx, demand, {
    toStatus,
    changedBy,
    reason: purchaseOrderNumber
      ? `${label} (${purchaseOrderNumber})`
      : label,
    relatedPurchaseId: purchaseId,
  });
}
