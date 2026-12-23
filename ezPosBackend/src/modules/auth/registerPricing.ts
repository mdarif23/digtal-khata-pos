import { z } from "zod";
import { env } from "../../config/env.js";
import { pool } from "../../db/schema/index.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { listActiveBundlePromotions } from "../pricing/promotions.service.js";

export const nativeDiscount = z.object({
  type: z.enum(["percentage","fixed"]),
  value: z.number().positive().max(99999999.99).multipleOf(0.01),
}).strict().refine(d => d.type === "fixed" || d.value <= 100);
export const nativeCoupon = z.string().trim().min(1).max(60);
export const pricingEnabled = () => env.nativePricing && !env.syncEnabled;

export const advancedEnabled = () => env.nativeAdvanced && !env.syncEnabled;
export const nativeQuantity = z.number().positive().max(99999)
  .refine(n=>Math.round(n*1000)/1000===n,"Use at most three decimal places.");
export const nativeOverride = z.object({
  unitPrice:z.number().positive().max(99999999.99).multipleOf(0.01),
  reason:z.string().trim().min(1).max(300),
}).strict();

type InstalledLine = {
  quantity:number;
  uomConversionId?:number|null|undefined;
  batchId?:number|null|undefined;
  serialNumbers?:string[]|undefined;
  priceOverride?:{unitPrice:number;reason?:string|undefined;clearance?:boolean|undefined}|null|undefined;
};
export function checkInstalledLines(items:readonly InstalledLine[], canOverride:boolean, reviewedClearance=false) {
  for(const i of items){
    if (!Number.isInteger(i.quantity)){
      if(!advancedEnabled() || i.batchId || i.serialNumbers?.length || i.uomConversionId ||
         !nativeQuantity.safeParse(i.quantity).success)
        throw new BadRequestError("Use a weighed base unit with up to three decimals.");
    }
    if(i.priceOverride){
      if(!advancedEnabled() || !pricingEnabled() || !canOverride)
        throw new ForbiddenError("Price override permission required.");
      if((i.priceOverride.clearance && !reviewedClearance) || !nativeOverride.safeParse({
        unitPrice:i.priceOverride.unitPrice,reason:i.priceOverride.reason,
      }).success) throw new BadRequestError("Enter a positive price and an override reason.");
    }
  }
}

type Adjustment = { discount?: {value:number} | null | undefined };
export function checkPricing(order: Adjustment & {
  items: Adjustment[];
  couponCode?: string | null | undefined;
}, canDiscount: boolean) {
  const manual = !!order.discount?.value || order.items.some(i=>i.discount?.value);
  if (!manual && !order.couponCode) return;
  if (!pricingEnabled() || (manual && !canDiscount))
    throw new ForbiddenError("Check connected pricing and discount access.");
  if (order.couponCode && order.discount?.value)
    throw new BadRequestError("Choose a coupon or a basket discount.");
}

// Only advertise public offers whose entire recipe can be sold in base units.
// Price, usage, audience and availability are checked again by the sale engine.
export async function registerBundles(businessId:number, locationId:number) {
  if (!pricingEnabled()) throw new ForbiddenError("Connected offers are unavailable.");
  const offers = await listActiveBundlePromotions(businessId,locationId);
  if (!offers.length) return [];
  const {rows} = await pool.query(`
    SELECT v.id, s.quantity-s.reserved_quantity AS available, coalesce(u.abbreviation,'pc') AS unit
    FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    JOIN inventory_stock s ON s.variant_id=v.id AND s.business_id=v.business_id AND s.location_id=$2
    LEFT JOIN units u ON u.id=p.unit_id AND u.business_id=p.business_id
    WHERE v.business_id=$1 AND v.id=ANY($3::int[]) AND v.status='active' AND p.status='active'
      AND NOT v.sold_by_weight AND coalesce(p.tracking_type,'none')='none'`,
    [businessId,locationId,offers.flatMap(o=>o.components.map(c=>c.variantId))]);
  const stock = new Map(rows.map(row=>[row.id,row]));
  const publicOffers = await pool.query(`
    SELECT p.id FROM pricing_promotions p WHERE p.business_id=$1 AND p.id=ANY($2::int[])
      AND NOT p.crm_audience_required AND NOT EXISTS (
        SELECT FROM promotion_customer_groups g WHERE g.business_id=p.business_id AND g.promotion_id=p.id)`,
    [businessId,offers.map(o=>o.id)]);
  const visible = new Set(publicOffers.rows.map(row=>row.id));
  return offers.filter(o=>visible.has(o.id) && o.components.length<=100 &&
    o.components.every(c=>Number.isSafeInteger(c.quantity) && c.quantity>0 && c.quantity<=99999 &&
      Number(stock.get(c.variantId)?.available)>=c.quantity))
    .map(o=>({...o, components:o.components.map(c=>({...c,unit:stock.get(c.variantId)!.unit}))}));
}
