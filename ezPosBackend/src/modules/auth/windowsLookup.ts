import { db } from "../../db/schema/index.js";
import type { Request } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { getEntitlements } from "../../services/entitlements.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getLoyaltyBalance } from "../../services/loyalty.js";
import { businessLocalDate } from "../../utils/money.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { getCustomerCreditSummary, getCustomerStoreCredit } from "../customers/customers.service.js";
import { getProfileCustomer } from "../customerIntelligence/customerAnalytics.js";
import { getBuyAgain } from "../customerIntelligence/customerProducts.js";
import { choices } from "./stockChoices.js";

const id=z.number().int().positive().max(2147483647);
const lookup=z.discriminatedUnion("action",[
  z.object({action:z.literal("stock"),kind:z.enum(["batch","serial"]),variantId:id,
    after:id.or(z.literal(0)),q:z.string().trim().max(100)}).strict(),
  z.object({action:z.literal("customer"),customerId:id}).strict(),
]);

export function windowsFeatures(req:Request) {
  const full=!!req.desktop && env.windowsPilot && !env.syncEnabled &&
    req.subscriptionAccess?.accessMode==="full" &&
    ["cash_register.view","pos.view","pos.create_sale","products.view"].every(p=>callerHasPermission(req,p));
  return {
    tracking:full && env.windowsTracking && callerHasPermission(req,"inventory.view"),
    customerLookup:full && env.windowsCustomers && callerHasPermission(req,"customers.view"),
  };
}

export async function windowsLookup(req:Request) {
  const features=windowsFeatures(req);
  const input=lookup.parse(req.body);
  const businessId=req.membership!.businessId;
  const locationId=req.location!.locationId;
  if(input.action==="stock"){
    if(!features.tracking) throw new ForbiddenError("Connected stock selection unavailable.");
    const rows=await choices({businessId,locationId},input.variantId,input.kind,input.q,input.after);
    return {items:rows.slice(0,20),more:rows.length>20};
  }
  if(!features.customerLookup) throw new ForbiddenError("Customer lookup unavailable.");
  const id=input.customerId;
  const customer=await getProfileCustomer(businessId,id);
  // Financial balances cover the whole business. Match the owner restriction
  // on the customer profile. Suggestions use the assigned branch only.
  const owner=req.membership!.permissions.includes("*");
  const ledger=owner && callerHasPermission(req,"customers.view_ledger");
  const advanced=(await getEntitlements(businessId)).plan?.features?.advancedReports===true;
  const [points,credit,storeCredit,products]=await Promise.all([
    owner && callerHasPermission(req,"loyalty.view") ? getLoyaltyBalance(businessId,id) : null,
    ledger ? getCustomerCreditSummary(businessId,id) : null,
    ledger ? getCustomerStoreCredit(businessId,id) : null,
    advanced ? getBuyAgain(businessId,locationId,businessLocalDate(new Date(),await getBusinessTimezone(db,businessId)),customer.canonicalId) : null,
  ]);
  return {points,credit,storeCredit,products};
}
