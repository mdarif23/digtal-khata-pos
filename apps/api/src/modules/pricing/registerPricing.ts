import { z } from "zod";
import { env } from "../../config/env.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";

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

export type InstalledLine = {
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
export type RegisterPricingInput = Adjustment & {
  items: readonly Adjustment[];
  couponCode?: string | null | undefined;
};
export function checkPricing(order: RegisterPricingInput, canDiscount: boolean) {
  const manual = !!order.discount?.value || order.items.some(i=>i.discount?.value);
  if (!manual && !order.couponCode) return;
  if (!pricingEnabled() || (manual && !canDiscount))
    throw new ForbiddenError("Check connected pricing and discount access.");
  if (order.couponCode && order.discount?.value)
    throw new BadRequestError("Choose a coupon or a basket discount.");
}
