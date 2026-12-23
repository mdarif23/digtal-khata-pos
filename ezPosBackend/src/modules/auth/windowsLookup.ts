import { pricingEnabled, registerBundles } from "./registerPricing.js";
import { registerCustomer } from "./registerCustomer.js";
import { savePersonalKeys, saveQuick } from "./quickProducts.js";
import type { Request } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { installedBarcode } from "./installedBarcode.js";
import { choices } from "./stockChoices.js";

const id=z.number().int().positive().max(2147483647);
const lookup=z.discriminatedUnion("action",[
  saveQuick,
  z.object({action:z.literal("bundles")}).strict(),
  z.object({action:z.literal("barcode"),barcode:z.string().trim().min(1).max(120)}).strict(),
  z.object({action:z.literal("stock"),kind:z.enum(["batch","serial"]),variantId:id,
    after:id.or(z.literal(0)),q:z.string().trim().max(100)}).strict(),
  z.object({action:z.literal("customer"),customerId:id,before:id.optional()}).strict(),
]);

export function windowsFeatures(req:Request) {
  const full=!!req.desktop && env.windowsPilot && !env.syncEnabled &&
    req.subscriptionAccess?.accessMode==="full" &&
    ["cash_register.view","pos.view","pos.create_sale","products.view"].every(p=>callerHasPermission(req,p));
  return {
    advanced:full && env.nativeAdvanced,
    delivery:full && env.nativeDelivery,
    pricing:full && pricingEnabled(),
    tracking:full && env.windowsTracking && callerHasPermission(req,"inventory.view"),
    customerLookup:full && env.windowsCustomers && callerHasPermission(req,"customers.view"),
  };
}

export async function windowsLookup(req:Request) {
  const features=windowsFeatures(req);
  const input=lookup.parse(req.body);
  const businessId=req.membership!.businessId;
  const locationId=req.location!.locationId;
  if(input.action==="saveQuick"){
    if(!features.advanced) throw new ForbiddenError("Connected speed keys unavailable.");
    return savePersonalKeys(businessId,req.user!.id,input.tiles);
  }
  if(input.action==="bundles"){
    if(!features.pricing) throw new ForbiddenError("Connected offers unavailable.");
    return registerBundles(businessId,locationId);
  }
  if(input.action==="barcode"){
    if(!features.advanced) throw new ForbiddenError("Connected scanning unavailable.");
    return installedBarcode(businessId,input.barcode,features.tracking);
  }
  if(input.action==="stock"){
    if(!features.tracking) throw new ForbiddenError("Connected stock selection unavailable.");
    const rows=await choices({businessId,locationId},input.variantId,input.kind,input.q,input.after);
    return {items:rows.slice(0,20),more:rows.length>20};
  }
  if(!features.customerLookup) throw new ForbiddenError("Customer lookup unavailable.");
  return registerCustomer(businessId,locationId,input.customerId,req.membership!.permissions,input.before);
}
