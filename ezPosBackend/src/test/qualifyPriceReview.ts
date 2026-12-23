import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setManagerPin } from "../services/managerApproval.js";
import type { qualifyTenders } from "./qualifyTenders.js";

export async function qualifyPriceReview({
  sql, call, reg, drawer, businessId:b, locationId:l, env, userId,
}:Parameters<typeof qualifyTenders>[0] & {userId:number}){
  const flags={...env};
  const [policy]=(await sql.query("SELECT financial_loss_policy FROM pos_settings WHERE business_id=$1",[b])).rows;
  const [pricing]=(await sql.query("SELECT discount_policy FROM pricing_settings WHERE business_id=$1",[b])).rows;
  try{
    Object.assign(env,{nativePricing:true,nativeAdvanced:true,nativeDue:true,nativeCash:true});
    if(!(await call({action:"status"})).data.tenders) return;
    const pin="142857";
    await setManagerPin(b,userId,pin);
    const shiftId=(await reg({action:"open",drawer,key:randomUUID(),amount:0})).data.shiftId;
    assert.ok(shiftId);
    const customerId=(await sql.query("INSERT INTO customers(business_id,name,phone,credit_limit) VALUES($1,'Review',$2,5) RETURNING id",
      [b,"017"+String(Math.floor(Math.random()*100000000)).padStart(8,"0")])).rows[0].id;
    const variantId=(await sql.query("WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Manager review','active') RETURNING id) "+
      "INSERT INTO product_variants(business_id,product_id,sku,status,selling_price,min_selling_price) "+
      "SELECT $1,p.id,'review-'||p.id,'active',20,18 FROM p RETURNING id",[b])).rows[0].id;
    await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,4)",[b,l,variantId]);
    await sql.query("INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining) "+
      "VALUES($1,$2,$3,'review-'||$3::int::text,4,4,4)",[b,l,variantId]);
    await sql.query("INSERT INTO pricing_settings(business_id,discount_policy) VALUES($1,$2) ON CONFLICT(business_id) DO UPDATE SET discount_policy=excluded.discount_policy",
      [b,{version:1,defaultLimit:{percent:5}}]);
    await sql.query("INSERT INTO pos_settings(business_id,financial_loss_policy) VALUES($1,$2) ON CONFLICT(business_id) DO UPDATE SET financial_loss_policy=excluded.financial_loss_policy",
      [b,{creditOverrideEnabled:true}]);
    const basket={shiftId,customerId,items:[{variantId,quantity:1,uomConversionId:null,
      priceOverride:{unitPrice:15,reason:"End of line"}}],clearance:true,vatPercent:5};
    const preview=await call({...basket,action:"previewPricing"});
    assert.equal(preview.status,200,JSON.stringify(preview.data));
    assert.equal(preview.data.total,15.75);
    assert.equal(preview.data.belowMinimum,true);
    const pay={...basket,key:randomUUID(),action:"due",cash:2,total:15.75,pricingReview:preview.data.review};
    assert.equal((await call(pay)).status,403);
    const approved={...pay,pricingReason:"Reviewed credit and clearance "+variantId,pricingPin:pin,pricingManagerId:userId};
    assert.equal((await call({...approved,pricingManagerId:2147483647})).status,403);
    assert.equal((await call({...approved,pricingReview:"1000000000000"+pay.pricingReview.slice(13)})).status,409);
    assert.equal((await call({...approved,vatPercent:6})).status,409);
    await sql.query("UPDATE customers SET credit_limit=4 WHERE id=$1",[customerId]);
    assert.equal((await call(approved)).status,409);
    await sql.query("UPDATE customers SET credit_limit=5 WHERE id=$1",[customerId]);
    const sale=await call(approved);
    assert.equal(sale.status,200,JSON.stringify(sale.data));
    assert.equal(sale.data.due,13.75);
    assert.deepEqual((await call(approved)).data,sale.data);
    const approvals=await sql.query("SELECT op_type FROM manager_approvals WHERE business_id=$1 AND reason=$2 AND consumed_at IS NOT NULL ORDER BY op_type",
      [b,approved.pricingReason]);
    assert.deepEqual(approvals.rows.map(r=>r.op_type),["pricing.below_minimum","pricing.discount_limit","sale.credit_override"]);
    const closed=await reg({action:"close",shiftId,key:randomUUID(),amount:2});
    assert.equal(closed.data.difference,0,JSON.stringify(closed.data));
  }finally{
    Object.assign(env,flags);
    if(pricing) await sql.query("UPDATE pricing_settings SET discount_policy=$2 WHERE business_id=$1",[b,pricing.discount_policy]);
    else await sql.query("DELETE FROM pricing_settings WHERE business_id=$1",[b]);
    if(policy) await sql.query("UPDATE pos_settings SET financial_loss_policy=$2 WHERE business_id=$1",[b,policy.financial_loss_policy]);
    else await sql.query("DELETE FROM pos_settings WHERE business_id=$1",[b]);
  }
}
