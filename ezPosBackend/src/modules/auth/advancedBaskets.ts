import { saleChargeSchema, saleInputV1 } from "@ezpos/contracts";
import { z } from "zod";
import { env } from "../../config/env.js";
import type { Tx } from "../../services/audit.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { advancedEnabled, checkInstalledLines, nativeDiscount, nativeOverride, nativeQuantity, pricingEnabled } from "../pricing/registerPricing.js";
import type { registerAccess } from "./registerOperations.js";
import { resolveSelection as resolveStock } from "../sales/stockChoices.js";

const id=z.number().int().positive().max(2147483647);
export const basketLines=z.array(z.object({
  variantId:id,quantity:nativeQuantity,discount:nativeDiscount.optional(),
  priceOverride:nativeOverride.optional(),batchId:id.optional(),
  serialNumbers:z.array(z.string().trim().min(1).max(100)).min(1).max(100).optional(),
}).strict()).min(1).max(100);
// Holds and quotation drafts use the same entered-unit restrictions.
export const basketEntries=z.array(basketLines.element.extend({
  uomConversionId:id.optional(),conversionFactor:id.optional(),
}).strict().refine(i=>!!i.uomConversionId===!!i.conversionFactor &&
  (!i.uomConversionId || Number.isInteger(i.quantity)),
  "Use a whole package with its reviewed size.")).min(1).max(100);

// Keep the old entry point while register adapters migrate.
export { resolvePack } from "../uom/resolvePack.js";

export const extrasSchema=z.object({
  delivery:saleInputV1.shape.delivery.unwrap().omit({quotedFee:true}).extend({zoneId:id}).strict().optional(),
  charges:z.array(saleChargeSchema.extend({amount:z.number().positive().max(99999999.99).multipleOf(0.01)}).strict()).min(1).max(20).optional(),
}).strict();

type Actor=Awaited<ReturnType<typeof registerAccess>>;
type Line=z.infer<typeof basketEntries>[number];
type Extras=z.infer<typeof extrasSchema>;
export function advancedBasket(items:Line[], extras:Extras) {
  return !!(extras.delivery || extras.charges?.length ||
    items.some(i=>i.uomConversionId || i.priceOverride || i.batchId || i.serialNumbers));
}

export function checkBasketAccess(actor:Actor, items:Line[], extras:Extras) {
  checkInstalledLines(items,actor.can("pricing.price_override"));
  if(!advancedBasket(items,extras)) return;
  if(!advancedEnabled() || !pricingEnabled())
    throw new ForbiddenError("Advanced connected baskets are paused.");
  if((extras.delivery || extras.charges?.length) && !env.nativeDelivery)
    throw new ForbiddenError("Delivery and charges are paused.");
  if(items.some(i=>i.batchId || i.serialNumbers) &&
    (!actor.can("inventory.view") || !(actor.platform==="windows"?env.windowsTracking:env.androidTracking)))
    throw new ForbiddenError("Check connected stock selection permissions.");
}

// Only the verified branch identifiers cross into the selection policy.
export function resolveSelection(actor: Actor, line: Line, kind: unknown, tx: Tx) {
  return resolveStock({ businessId: actor.b, locationId: actor.l }, line, kind, tx);
}
