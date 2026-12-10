import { and, eq } from "drizzle-orm";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { purchases } from "../../db/schema/purchases.js";
import { ConflictError } from "../../utils/handleError.js";
import { amountToMicros } from "../landed-cost/landed-cost.money.js";
import type { DbTransaction } from "./purchase.types.js";

/** An approved amount must survive the purchase writer's conversion to stored base-unit precision. */
export async function assertProcurementPurchaseTotals(
  tx: DbTransaction,
  scope: { businessId: number; locationId: number },
  purchaseId: number,
  total: number,
  expectedLines: ReadonlyMap<number, bigint>,
) {
  const [purchase] = await tx.select({ total: purchases.totalAmount }).from(purchases)
    .where(and(eq(purchases.id, purchaseId), eq(purchases.businessId, scope.businessId), eq(purchases.locationId, scope.locationId)));
  const lines = await tx.select({ variantId: purchaseItems.variantId, total: purchaseItems.total }).from(purchaseItems)
    .where(and(eq(purchaseItems.purchaseId, purchaseId), eq(purchaseItems.businessId, scope.businessId)));
  const remaining = new Map(expectedLines);
  const reconciled = lines.every(({ variantId, total }) =>
    remaining.get(variantId) === amountToMicros(total) && remaining.delete(variantId));
  if (!purchase || amountToMicros(purchase.total) !== amountToMicros(total) || !reconciled || remaining.size !== 0) {
    throw new ConflictError("Stored purchase quantities or prices would change the reviewed amounts. Review the purchase units and prices.");
  }
}
