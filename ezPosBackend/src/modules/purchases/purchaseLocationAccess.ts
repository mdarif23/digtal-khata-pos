import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { purchases } from "../../db/schema/purchases.js";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";

export async function requirePurchaseLocation(req: Request, purchaseId: number) {
  const businessId = getBusinessId(req);
  const [purchase] = await db.select({ locationId: purchases.locationId }).from(purchases)
    .where(and(eq(purchases.businessId, businessId), eq(purchases.id, purchaseId)));
  if (!purchase) throw new NotFoundError("Purchase order not found.");
  if (purchase.locationId === null) return null;
  const allowed = await listAccessibleLocationIds(businessId, req.user!.id, callerHasPermission(req, "*"));
  if (!allowed.includes(purchase.locationId)) throw new ForbiddenError("You do not have access to the receiving location.");
  return purchase.locationId;
}

/** Bind an access check to the same receiving location used by the operation. */
export function assertPurchaseLocationUnchanged(actual: number | null, checked?: number | null) {
  if (checked !== undefined && actual !== checked) {
    throw new ForbiddenError("The purchase receiving location changed. Refresh and try again.");
  }
}
