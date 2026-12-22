import { saleChargeSchema, saleInputV1 } from "@ezpos/contracts";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { env } from "../../config/env.js";
import type { DbTransaction } from "../purchases/purchase.types.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { advancedEnabled, checkInstalledLines, nativeDiscount, nativeOverride, nativeQuantity, pricingEnabled } from "./registerPricing.js";
import type { registerAccess } from "./registerOperations.js";
import { choices } from "./stockChoices.js";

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

export async function resolvePack(tx:DbTransaction,businessId:number,line:{variantId:number;uomConversionId?:number|undefined;conversionFactor?:number|undefined}){
  if(!line.uomConversionId) return;
  const [pack]=(await tx.execute(sql`
    SELECT u.abbreviation FROM product_unit_conversions c
      JOIN product_variants v ON v.business_id=c.business_id AND v.product_id=c.product_id
      JOIN units u ON u.business_id=c.business_id AND u.id=c.unit_id
    WHERE c.business_id=${businessId} AND c.id=${line.uomConversionId} AND v.id=${line.variantId}
      AND (c.variant_id IS NULL OR c.variant_id=v.id)
      AND c.status='active' AND c.is_sale_enabled AND c.conversion_factor=${line.conversionFactor}
      AND NOT EXISTS (SELECT 1 FROM product_unit_conversions other WHERE other.business_id=c.business_id
        AND other.product_id=c.product_id AND other.unit_id=c.unit_id AND other.variant_id=v.id
        AND other.status='active' AND other.is_sale_enabled AND c.variant_id IS NULL)
    FOR SHARE OF c,u`)).rows;
  if(!pack) throw new ConflictError("Package or size changed. Check the selling unit before resuming.");
  return String(pack.abbreviation);
}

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

// A hold does not reserve stock. Resolve identifiers again at each handoff.
export async function resolveSelection(actor:Actor,line:Line,kind:unknown,tx:DbTransaction) {
  if(kind==="none" && !line.batchId && !line.serialNumbers) return {};
  const pieces=line.quantity*(line.conversionFactor??1);
  if(!Number.isInteger(line.quantity) || !Number.isSafeInteger(pieces) || !(
    kind==="batch" && line.batchId && !line.serialNumbers ||
    kind==="serial" && !line.batchId && line.serialNumbers?.length===pieces &&
    new Set(line.serialNumbers).size===pieces
  )) throw new BadRequestError("Choose the exact batch or distinct serial numbers.");
  const rows=await choices({businessId:actor.b,locationId:actor.l},line.variantId,kind,"",0,line,tx);
  if(rows.length!==(line.serialNumbers?.length??1) ||
    rows.some(r=>Number(r.available)<(kind==="batch"?pieces:rows.filter(x=>x.batchId===r.batchId).length)))
    throw new ConflictError("Selected stock is unavailable. Check the batch or serial numbers.");
  return kind==="batch"?{batch:String(rows[0]!.batch)}:{};
}
