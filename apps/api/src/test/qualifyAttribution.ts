import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { qualifyTenders } from "./qualifyTenders.js";

export async function qualifyAttribution({
  sql, call, reg, drawer, businessId:b, locationId:l, env, userId, platform,
}: Parameters<typeof qualifyTenders>[0] & {userId:number}) {
  const flags={...env};
  const mode=(await sql.query("SELECT commission_attribution_mode FROM businesses WHERE id=$1",[b])).rows[0].commission_attribution_mode;
  try {
    Object.assign(env,{nativePricing:true,nativeAdvanced:true,nativeCash:true});
    if(!(await call({action:"status"})).data.tenders) return;
    const shiftId=(await reg({action:"open",drawer,key:randomUUID(),amount:0})).data.shiftId;
    assert.ok(shiftId);
    const employee=(await sql.query("INSERT INTO users(email,password_hash,full_name) VALUES($1,'disabled',$2) RETURNING id",
      [randomUUID()+"@example.test","Commission "+platform])).rows[0].id;
    await sql.query("INSERT INTO business_memberships(business_id,user_id,role_id) SELECT $1,$2,id FROM roles WHERE business_id=$1 AND slug='cashier'",[b,employee]);
    await sql.query("UPDATE businesses SET commission_attribution_mode='selected_required' WHERE id=$1",[b]);
    const choices=async()=> (await call({action:"status"})).data.commission;
    assert.equal((await choices()).required,true);
    const visible=async()=> (await choices()).people.find((p:{userId:number})=>p.userId===employee);
    assert.equal(await visible(),undefined);
    await sql.query("INSERT INTO user_location_assignments(business_id,user_id,location_id) VALUES($1,$2,$3)",[b,employee,l]);
    assert.deepEqual(await visible(),{userId:employee,fullName:"Commission "+platform});
    const variant=(await sql.query("WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Commission','active') RETURNING id) "+
      "INSERT INTO product_variants(business_id,product_id,sku,status,selling_price) "+
      "SELECT $1,p.id,'commission-'||p.id,'active',100 FROM p RETURNING id,product_id",[b])).rows[0];
    await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,4)",[b,l,variant.id]);
    await sql.query("INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining) "+
      "VALUES($1,$2,$3,'commission-'||$3::int::text,4,4,4)",[b,l,variant.id]);
    await sql.query("INSERT INTO commission_rules(business_id,name,calc_method,rate,product_id) VALUES($1,'Commission test','percentage_of_sales',10,$2)",[b,variant.product_id]);
    const basket={shiftId,customerId:null,items:[{variantId:variant.id,quantity:1,uomConversionId:null}]};
    const commission={shares:[{userId,shareBps:6250},{userId:employee,shareBps:3750}]};
    const order=async(choice?:object)=>{
      const input={...basket,...(choice && {commission:choice})};
      const preview=await call({...input,action:"previewPricing"});
      assert.equal(preview.status,200,JSON.stringify(preview.data));
      return {...input,action:"tenders",total:100,cash:100,tenders:[],key:randomUUID(),pricingReview:preview.data.review};
    };
    assert.equal((await call(await order())).status,400);
    const sale=await order(commission);
    for(const shares of [[{userId,shareBps:9999}],[{userId,shareBps:5000},{userId,shareBps:5000}]]){
      assert.equal((await call({...sale,commission:{shares}})).status,400);
    }
    await sql.query("UPDATE business_memberships SET commission_eligible=false WHERE business_id=$1 AND user_id=$2",[b,employee]);
    assert.equal(await visible(),undefined);
    assert.equal((await call(sale)).status,400);
    await sql.query("UPDATE business_memberships SET commission_eligible=true WHERE business_id=$1 AND user_id=$2",[b,employee]);
    await sql.query("UPDATE businesses SET commission_attribution_mode='disabled' WHERE id=$1",[b]);
    assert.equal(await choices(),undefined);
    assert.equal((await call(sale)).status,403);
    await sql.query("UPDATE businesses SET commission_attribution_mode='selected_required' WHERE id=$1",[b]);
    const paid=await call(sale);
    assert.equal(paid.status,200,JSON.stringify(paid.data));
    assert.deepEqual(paid.data.commission,commission);
    assert.deepEqual((await call(sale)).data,paid.data);
    assert.deepEqual((await call({action:"recover",key:sale.key,tenders:true,commission:true})).data,paid.data);
    assert.equal((await call({action:"recover",key:sale.key,tenders:true})).status,409);
    assert.equal((await call({...sale,commission:{lines:[userId]}})).status,409);
    const ledger=async(id:number)=>(await sql.query("SELECT salesperson_user_id,amount::float8 AS amount FROM commission_entries WHERE sale_id=$1 ORDER BY salesperson_user_id",[id])).rows;
    assert.deepEqual(await ledger(paid.data.saleId),[{salesperson_user_id:userId,amount:6.25},{salesperson_user_id:employee,amount:3.75}]);
    const item=await call(await order({lines:[employee]}));
    assert.equal(item.status,200,JSON.stringify(item.data));
    assert.deepEqual(await ledger(item.data.saleId),[{salesperson_user_id:employee,amount:10}]);
    const close=await reg({action:"close",shiftId,key:randomUUID(),amount:200});
    assert.equal(close.data.difference,0,JSON.stringify(close.data));
  } finally {
    await sql.query("UPDATE businesses SET commission_attribution_mode=$2 WHERE id=$1",[b,mode]);
    Object.assign(env,flags);
  }
}
