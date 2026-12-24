import { createHash } from "node:crypto";
import type { Request } from "express";
import { callerHasPermission } from "../../middleware/permissions.js";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";

export interface CounterLine {
  variantId: number;
  quantity: number;
  uomConversionId: number | null;
  label: string;
  factor: number;
}

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const stale = () =>
  new ConflictError("Basket changed or expired. Refresh this counter.");
export const denied = () =>
  new ForbiddenError("Verify the original till, operator and branch.");

export function items(lines: readonly CounterLine[]) {
  return lines.map(({ variantId, quantity, uomConversionId }) => ({
    variantId,
    quantity,
    uomConversionId,
  }));
}

// Derive the same receiver key for review and replay from the verified session.
export function receiver(req: Request) {
  if (
    !req.desktop ||
    !req.user ||
    !req.membership ||
    !req.location ||
    req.subscriptionAccess?.accessMode !== "full" ||
    ![
      "pos.view",
      "pos.create_sale",
      "products.view",
      "cash_register.view",
    ].every((p) => callerHasPermission(req, p))
  )
    throw denied();
  const b = req.membership.businessId,
    l = req.location.locationId,
    t = req.desktop.terminalId,
    u = req.user.id;
  return {
    b,
    l,
    t,
    u,
    owner: hash(JSON.stringify([b, l, t, u, req.desktop.station])),
  };
}
