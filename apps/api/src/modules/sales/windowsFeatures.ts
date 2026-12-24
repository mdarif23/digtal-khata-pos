import type { Request } from "express";
import { env } from "../../config/env.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { pricingEnabled } from "../pricing/registerPricing.js";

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
