import { db, pool } from "../../db/schema/index.js";
import { env } from "../../config/env.js";
import { getEntitlements } from "../../services/entitlements.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getLoyaltyBalance } from "../../services/loyalty.js";
import { businessLocalDate } from "../../utils/money.js";
import { getCustomerCreditSummary, getCustomerStoreCredit } from "../customers/customers.service.js";
import { getProfileCustomer } from "../customerIntelligence/customerAnalytics.js";
import { pricingEnabled } from "../pricing/registerPricing.js";
import { registerBundles } from "../pricing/registerBundles.js";
import { getBuyAgain, getMatchingBundles } from "../customerIntelligence/customerProducts.js";
import { hasPermission } from "../../middleware/permissions.js";

// Keyset pagination keeps newly posted sales from shifting older pages.
async function transactionHistory(businessId:number,locationId:number,id:number,before?:number) {
  const timezone = await getBusinessTimezone(db,businessId);
  const {rows} = await pool.query(`
    SELECT s.id, s.invoice_number AS invoice, s.status, s.counter_delivery AS delivery,
      to_char(s.created_at AT TIME ZONE $5,'YYYY-MM-DD HH24:MI') AS date,
      s.final_total::float8 AS total,
      CASE WHEN s.status='completed' THEN s.due_amount ELSE 0 END::float8 AS due,
      COALESCE((SELECT sum(r.refund_total) FROM sale_refunds r
        WHERE r.business_id=s.business_id AND r.sale_id=s.id),0)::float8 AS refunded,
      COALESCE((SELECT json_agg(json_build_object('method',p.payment_method,'amount',p.amount) ORDER BY p.id)
        FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id),'[]') AS payments
    FROM sales s
    WHERE s.business_id=$1 AND s.location_id=$2 AND s.customer_id=$3
      AND s.channel='pos' AND ($4::int IS NULL OR s.id<$4)
    ORDER BY s.id DESC LIMIT 11`, [businessId,locationId,id,before ?? null,timezone]);
  return {entries:rows.slice(0,10), more:rows.length>10};
}

export async function registerCustomer(businessId:number,locationId:number,id:number,permissions:string[],before?:number) {
  const customer=await getProfileCustomer(businessId,id);
  // Financial balances cover the whole business. Match the owner restriction
  // on the customer profile. Suggestions use the assigned branch only.
  const owner=permissions.includes("*");
  const ledger=owner && hasPermission(permissions,"customers.view_ledger");
  const advanced=(await getEntitlements(businessId)).plan?.features?.advancedReports===true;
  const [points,credit,storeCredit,products,history]=await Promise.all([
    owner && hasPermission(permissions,"loyalty.view") ? getLoyaltyBalance(businessId,id) : null,
    ledger ? getCustomerCreditSummary(businessId,id) : null,
    ledger ? getCustomerStoreCredit(businessId,id) : null,
    advanced ? getBuyAgain(businessId,locationId,businessLocalDate(new Date(),await getBusinessTimezone(db,businessId)),customer.canonicalId) : null,
    env.nativeCustomerHistory && ledger && hasPermission(permissions,"sales.view")
      ? transactionHistory(businessId,locationId,id,before) : undefined,
  ]);
  // Match prior purchases against this branch's currently eligible public offers.
  // The register performs its normal stock and price checks when an offer is used.
  let suggestedBundles:{id:number;name:string;matches:string[]}[]=[];
  if(products?.length && pricingEnabled() && !before) {
    const day=businessLocalDate(new Date(),await getBusinessTimezone(db,businessId));
    const [matches,offers]=await Promise.all([
      getMatchingBundles(businessId,locationId,day,customer.canonicalId),
      registerBundles(businessId,locationId),
    ]);
    const available=new Set(offers.map(o=>o.id));
    suggestedBundles=matches.filter(m=>available.has(m.id)).map(({id,name,matches})=>({id,name,matches}));
  }
  return {points,credit,storeCredit,products,...(history && {history}),...(suggestedBundles.length && {suggestedBundles})};
}
