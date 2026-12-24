import { installedCommission } from "./registerAttribution.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { saleChargeSchema, saleInputV1 } from "@ezpos/contracts";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { readBusinessActor } from "../../middleware/business.js";
import { hasPermission } from "../../middleware/permissions.js";
import { canonicalJson, verifyPinAndMintApproval } from "../../services/managerApproval.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { getBatchSnapshots, quoteSaleTotals, type CreateSaleOptions, type ReservedPricing } from "../sales/sales.service.js";
import { DiscountLimitError } from "../sales/salesPolicies.js";
import type { CreateSalePayload } from "../sales/schemas/sales.schema.js";
import { basketLines } from "./advancedBaskets.js";
import { advancedEnabled, checkInstalledLines, checkPricing, nativeCoupon, nativeDiscount, pricingEnabled } from "../pricing/registerPricing.js";
import { ownShift, type registerAccess } from "./registerOperations.js";

const id=z.number().int().positive().max(2147483647);
const options={
  vatPercent:z.number().min(0).max(100).multipleOf(0.01).optional(),
  clearance:z.literal(true).optional(),
  markdownId:id.optional(),
};
export const installedPriceFields={
  ...options,
  pricingReview:z.string().regex(/^\d{13}\.[a-f0-9]{64}$/).optional(),
  pricingManagerId:id.optional(),
  pricingPin:z.string().regex(/^\d{4,8}$/).optional(),
  pricingReason:z.string().trim().min(3).max(180).optional(),
};
const choice=z.object(installedPriceFields);
export const pricePreviewSchema=z.object({
  action:z.literal("previewPricing"),shiftId:id,
  commission:installedCommission.optional(),
  items:z.array(basketLines.element.extend({uomConversionId:id.nullable(),trackedPackSize:id.optional(),batchScan:z.uuid().optional()})).min(1).max(100),
  customerId:id.nullable(),discount:nativeDiscount.optional(),couponCode:nativeCoupon.optional(),
  delivery:saleInputV1.shape.delivery.unwrap().extend({zoneId:id,quotedFee:z.number().nonnegative()}).strict().optional(),
  charges:z.array(saleChargeSchema).max(20).optional(),...options,
}).strict();
type Preview=z.infer<typeof pricePreviewSchema>;
type Actor=Awaited<ReturnType<typeof registerAccess>>;
const denied=()=>new ForbiddenError("Check the manager, branch and connected pricing permissions.");
const stale=()=>new ConflictError("Prices or policy changed. Review this basket again.");
export function installedPriceRights({can}:Actor){
  return {pricingReview:pricingEnabled() && advancedEnabled() && can("pos.create_sale") && can("products.view")};
}

async function assess(input:Preview, actor:Actor, expires:number) {
  const {b,l,can,platform}=actor;
  if(!installedPriceRights(actor).pricingReview || (input.customerId && !can("customers.view")) ||
     ((input.delivery || input.charges?.length) && !env.nativeDelivery)) throw denied();
  const tracked=input.items.some(i=>i.batchId || i.serialNumbers);
  if(tracked && (!can("inventory.view") || !(platform==="windows"?env.windowsTracking:env.androidTracking))) throw denied();
  checkInstalledLines(input.items,can("pricing.price_override"));
  checkPricing(input,can("pos.apply_discount"));
  await db.transaction(tx=>ownShift(tx,actor,input.shiftId));
  const batches=input.items.filter(i=>i.batchId);
  if(input.markdownId && batches.length!==1) throw new BadRequestError("Select one batch for a markdown.");
  if(input.clearance && !input.items.some(i=>i.priceOverride)) throw new BadRequestError("Select a price override for clearance.");
  const items=input.items.map(i=>({...i,
    ...(i.batchId && input.markdownId && {markdownId:input.markdownId}),
    ...(input.clearance && i.priceOverride && {priceOverride:{...i.priceOverride,clearance:true}}),
  }));
  const line=batches.length===1?batches[0]:undefined;
  const markdown=line?(await getBatchSnapshots(b,l,[line.variantId])).find(row=>row.id===line.batchId)?.markdown:null;
  if(input.markdownId && markdown?.id!==input.markdownId) throw stale();
  let rates:ReservedPricing|undefined;
  const quote=await quoteSaleTotals(b,l,{
    items,cartDiscount:input.discount,vatPercent:input.vatPercent??0,
    couponCode:input.couponCode,customerId:input.customerId,charges:input.charges,
    deliveryZoneId:input.delivery?.zoneId,
  },false,undefined,true,value=>{rates=value;});
  if(quote.couponError || (input.delivery && quote.deliveryFee!==input.delivery.quotedFee)) throw stale();
  const policy=await pool.query(
    "SELECT s.discount_policy, p.financial_loss_policy, c.credit_limit FROM businesses b "+
    "LEFT JOIN pricing_settings s ON s.business_id=b.id LEFT JOIN pos_settings p ON p.business_id=b.id "+
    "LEFT JOIN customers c ON c.business_id=b.id AND c.id=$2 WHERE b.id=$1",[b,input.customerId]);
  function snapshot(prices:ReservedPricing|undefined,vat:number|undefined,net:number[]|undefined) {
    const taxes=prices?.taxes.map(([id,list])=>[id,[...list].sort((a,b)=>a.taxRateId-b.taxRateId)] as const)
      .sort(([a],[b])=>a-b);
    return canonicalJson({...prices,taxes,vat,net});
  }
  const expected=snapshot(rates,quote.vat,quote.installedNet);
  const verify:NonNullable<CreateSaleOptions["installedReview"]>=(prices,vat,net)=>{
    if(Date.now()>=expires || (prices && snapshot(prices,vat,net)!==expected)) throw stale();
  };
  const digest=createHmac("sha256",env.jwtSecret).update("installed-pricing-v1").update(canonicalJson({
    expires,owner:actor.owner,input,expected,policy:policy.rows[0],total:quote.finalTotal,
    vat:quote.vat,margin:quote.marginProtection,net:quote.installedNet,
  })).digest("hex");
  return {review:expires+"."+digest,total:quote.finalTotal,vat:quote.vat,usesTaxRules:quote.usesTaxRules,
    belowMinimum:!!quote.marginProtection.reviewKey,
    ...(markdown && {markdown:{id:markdown.id,price:Number(markdown.price)}}),
    verify,marginKey:quote.marginProtection.reviewKey};
}
export async function previewInstalledPricing(input:Preview,actor:Actor){
  const {marginKey:_,verify:__,...safe}=await assess(input,actor,Date.now()+300000);
  return safe;
}

// Recreate the exact review from the sale. Never accept a policy key, role,
// margin, credit exposure or approval token supplied by the installed client.
export async function applyInstalledPricing(
  cmd:Omit<Preview,"action"> & z.infer<typeof choice> & {action:string;total:number},
  actor:Actor,data:CreateSalePayload,post:(verify?:CreateSaleOptions["installedReview"])=>Promise<unknown>,
){
  if(!Object.keys(installedPriceFields).some(field=>Object.hasOwn(cmd,field))) return post();
  const {pricingReview,pricingReason:reason,pricingPin:pin,pricingManagerId,action}=cmd;
  if(!pricingReview || (action!=="tenders" && action!=="due")) throw stale();
  const expires=Number(pricingReview.slice(0,13));
  if(expires<=Date.now() || expires>Date.now()+300000) throw stale();
  const input=pricePreviewSchema.strip().parse({...cmd,action:"previewPricing"});
  const quote=await assess(input,actor,expires);
  if(quote.total!==cmd.total || !timingSafeEqual(Buffer.from(quote.review),Buffer.from(pricingReview))) throw stale();
  data.vatPercent=quote.usesTaxRules?0:input.vatPercent??0;
  for(const item of data.items){
    if(item.batchId && input.markdownId) item.markdownId=input.markdownId;
    if(item.priceOverride && input.clearance) item.priceOverride.clearance=true;
  }
  const manager=pricingManagerId??actor.u;
  async function mint(opType:"pricing.below_minimum"|"pricing.discount_limit"|"sale.credit_override",reviewKey:string){
    if(!pin || !reason) throw new ForbiddenError("Enter a manager PIN and reason for this exception.");
    const member=await readBusinessActor(actor.b,manager);
    const permission=opType==="sale.credit_override"?"customers.manage_credit":"pricing.below_minimum_override";
    if(member?.status!=="active" || member.subscriptionAccess.accessMode!=="full" ||
       !["owner","manager"].includes(member.membership.roleSlug) ||
       !hasPermission(member.membership.permissions,permission) ||
       !(await listAccessibleLocationIds(actor.b,manager,member.membership.roleSlug==="owner")).includes(actor.l) ||
       !(await pool.query("SELECT 1 FROM users WHERE id=$1 AND is_active",[manager])).rowCount) throw denied();
    if(Date.now()>=expires) throw stale();
    return (await verifyPinAndMintApproval(actor.b,manager,{
      pin,opType,hasRequiredPermission:true,reason,locationId:actor.l,allowedLocationIds:[actor.l],
      payload:{reviewKey,locationId:actor.l,...(opType!=="sale.credit_override" && {reason})},
    })).token;
  }
  if(quote.marginKey){
    data.belowMinimumReason=reason;
    data.pricingApprovalToken=await mint("pricing.below_minimum",quote.marginKey);
  }
  // The sale engine computes discount and credit exceptions under its locks.
  // Only a rolled-back challenge can be retried, once per policy, on the same key.
  for(;;){
    if(Date.now()>=expires) throw stale();
    try{return await post(quote.verify);}
    catch(error){
      if(error instanceof DiscountLimitError && !data.discountApprovalToken){
        data.discountApprovalReason=reason;
        data.discountApprovalToken=await mint("pricing.discount_limit",error.reviewKey);
      }else if(error instanceof ForbiddenError && error.code==="FINANCIAL_APPROVAL_REQUIRED" &&
          error.details?.opType==="sale.credit_override" && typeof error.details.reviewKey==="string" &&
          !data.creditApprovalToken){
        data.creditApprovalToken=await mint("sale.credit_override",error.details.reviewKey);
      }else throw error;
    }
  }
}
