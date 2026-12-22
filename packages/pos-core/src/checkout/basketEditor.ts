import type { BasketDiscount, BasketPricing } from "../trade.js";

export type DiscountDraft = { type: BasketDiscount["type"]; value: string };
export type EditableLine = {
  quantity: number;
  discount?: BasketDiscount | null | undefined;
};
export type LineDraft = { quantity: string; reduction: DiscountDraft; remove: boolean };
export type BasketDraft = { lines: LineDraft[]; reduction: DiscountDraft; coupon: string };
export type BundleOffer = {
  id: number;
  name: string;
  rule: { bundlePrice?: number } | null;
  components: { variantId:number; quantity:number; productName:string|null; sku:string|null; unit:string }[];
};

function reduction(discount?: BasketDiscount | null): DiscountDraft {
  return {type:discount?.type ?? "percentage", value:discount?.value ? String(discount.value) : ""};
}

export function editBasket(rows: EditableLine[], discount?: BasketDiscount | null, coupon?: string | null): BasketDraft {
  return {
    lines: rows.map(row=>({quantity:String(row.quantity),reduction:reduction(row.discount),remove:false})),
    reduction: reduction(discount),
    coupon: coupon ?? "",
  };
}

const digits = (v:string) => v.trim().replace(/[০-৯]/g, c=>String(c.charCodeAt(0)-0x09e6));
function parseReduction(draft: DiscountDraft, allowed:boolean) {
  const value = digits(draft.value);
  if (!value) return undefined;
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(value) ||
      (draft.type==="percentage" && Number(value)>100))
    throw Error("Check the discount amount or percentage.");
  if (!Number(value)) return undefined;
  if (!allowed) throw Error("Discount permission required.");
  return {type:draft.type, value:Number(value)};
}

// Validate the entire draft before changing the basket or reserving stock.
// Each index identifies a specific selling unit, even for identical SKUs.
export function reviewBasket(draft:BasketDraft, allowed:boolean, weighted:readonly boolean[]=[]) {
  const discount = parseReduction(draft.reduction, allowed);
  const couponCode = draft.coupon.trim().toUpperCase();
  if (couponCode.length>60 || (discount && couponCode))
    throw Error("Use a coupon or a basket discount, not both.");
  const pricing:BasketPricing = {...(discount && {discount}), ...(couponCode && {couponCode})};
  const lines = draft.lines.map((line,index)=>{
    if (line.remove) return null;
    const quantity = digits(line.quantity);
    if (weighted[index]) {
      if (!/^\d{1,5}(\.\d{1,3})?$/.test(quantity) || Number(quantity)<=0 || Number(quantity)>99999)
        throw Error("Enter a positive weight up to 99999 with at most three decimals.");
    } else if (!/^[1-9]\d{0,4}$/.test(quantity)) throw Error("Enter 1 to 99999 whole units.");
    const discount = parseReduction(line.reduction, allowed);
    return {quantity:Number(quantity), ...(discount && {discount})};
  });
  if (!lines.some(Boolean)) throw Error("Use Clear basket to remove every item.");
  return {lines,pricing};
}
