import { db } from "../../db/schema/index.js";
import { getEntitlements } from "../../services/entitlements.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getLoyaltyBalance } from "../../services/loyalty.js";
import { businessLocalDate } from "../../utils/money.js";
import { getCustomerCreditSummary, getCustomerStoreCredit } from "../customers/customers.service.js";
import { getProfileCustomer } from "../customerIntelligence/customerAnalytics.js";
import { getBuyAgain } from "../customerIntelligence/customerProducts.js";
import { hasPermission } from "../../middleware/permissions.js";

export async function registerCustomer(businessId:number,locationId:number,id:number,permissions:string[]) {
  const customer=await getProfileCustomer(businessId,id);
  // Financial balances cover the whole business. Match the owner restriction
  // on the customer profile. Suggestions use the assigned branch only.
  const owner=permissions.includes("*");
  const ledger=owner && hasPermission(permissions,"customers.view_ledger");
  const advanced=(await getEntitlements(businessId)).plan?.features?.advancedReports===true;
  const [points,credit,storeCredit,products]=await Promise.all([
    owner && hasPermission(permissions,"loyalty.view") ? getLoyaltyBalance(businessId,id) : null,
    ledger ? getCustomerCreditSummary(businessId,id) : null,
    ledger ? getCustomerStoreCredit(businessId,id) : null,
    advanced ? getBuyAgain(businessId,locationId,businessLocalDate(new Date(),await getBusinessTimezone(db,businessId)),customer.canonicalId) : null,
  ]);
  return {points,credit,storeCredit,products};
}
