import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { qualifyTenders } from "./qualifyTenders.js";

type Context=Omit<Parameters<typeof qualifyTenders>[0],"api"|"call"> & {
  token:string;terminal:number;userId:number;customerId?:number;variantId?:number;call?:unknown;
  api:(path:string,body?:unknown,token?:string,terminalId?:number)=>Promise<{status:number;data:any}>;
};
export async function qualifyCashierKeys({sql,api,reg,drawer,businessId:b,locationId:l,platform,env,token,terminal,userId}:Context){
  const flags={...env};
  try {
    Object.assign(env,{nativeAdvanced:true,nativePricing:true,nativeCash:true,nativeDue:true,
      windowsCustomers:true,androidCustomers:true});
    const shiftId=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
    assert.ok(shiftId);
    const android=platform==="android";
    const quick=(body:Record<string,unknown>)=>android ?
      api("auth/device/android/quick",{shiftId,...body},token,terminal):
      api("auth/device/register/lookup",body,token,terminal);
    const product=async(label:string)=>{
      const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status)
        VALUES($1,$2,'active') RETURNING id) INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,id,'quick-'||id,'active',20 FROM p RETURNING id`,[b,label])).rows[0].id;
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,5)",[b,l,variantId]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'quick-'||$3::int::text,3,5,5)`,[b,l,variantId]);
      return variantId as number;
    };
    const first=await product("Quick tea"),second=await product("Quick milk");
    const key={variantId:first,label:"চা",color:"teal",sortOrder:0};
    const command={action:"saveQuick",tiles:[key]};
    assert.equal((await quick({...command,scopeType:"business"})).status,400);
    assert.equal((await quick({...command,tiles:[key,key]})).status,400);
    assert.equal((await quick({...command,tiles:[{...key,variantId:2147483647}]})).status,400);
    const saved=await quick(command);
    assert.equal(saved.status,200,JSON.stringify(saved.data));
    assert.deepEqual(saved.data,[key]);
    assert.deepEqual((await sql.query("SELECT tiles FROM speed_key_layouts WHERE business_id=$1 AND scope_type='user' AND scope_id=$2",[b,userId])).rows,[{tiles:[key]}]);
    if(android){
      assert.deepEqual((await quick({action:"keys"})).data,[key]);
      assert.equal((await quick({action:"pick",variantId:first})).data.id,first);
      assert.equal((await quick({action:"pick",variantId:second})).status,409);
      assert.equal((await quick({action:"keys",shiftId:shiftId+1})).status,409);
    }else{
      assert.deepEqual((await api("speed-keys",undefined,token,terminal)).data,[key]);
    }
    Object.assign(env,{nativeAdvanced:false});
    assert.equal((await quick({...command,tiles:[]})).status,403);
    Object.assign(env,{nativeAdvanced:true});
    assert.deepEqual((await quick({...command,tiles:[]})).data,[]);

    const customerId=(await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Speed test',$2) RETURNING id",
      [b,android?"01700000963":"01700000962"])).rows[0].id;
    const sale=await api("auth/device/trade",{action:"due",shiftId,key:randomUUID(),cash:0,total:20,
      items:[{variantId:first,quantity:1,uomConversionId:null}],customerId},token,terminal);
    assert.equal(sale.status,200,JSON.stringify(sale.data));
    const offerName="Repeat "+platform;
    const offer=await api("promotions",{name:offerName,promoKind:"bundle",discountType:"fixed",discountValue:0,
      rule:{bundlePrice:35},isActive:true,components:[first,second].map(variantId=>({variantId,quantity:1}))});
    assert.equal(offer.status,201,JSON.stringify(offer.data));
    const lookup=()=>android?api("auth/device/android/customer",{customerId,shiftId},token,terminal):quick({action:"customer",customerId});
    const profile=await lookup();
    assert.equal(profile.status,200,JSON.stringify(profile.data));
    // Buy again requires the plan's advanced-reports entitlement.
    if(profile.data.products){
      assert.equal(profile.data.suggestedBundles?.[0]?.name,offerName,JSON.stringify(profile.data));
      await sql.query("UPDATE inventory_stock SET quantity=0 WHERE location_id=$1 AND variant_id=$2",[l,second]);
      assert.equal((await lookup()).data.suggestedBundles,undefined);
    } else assert.equal(profile.data.suggestedBundles,undefined);
    Object.assign(env,{windowsCustomers:false,androidCustomers:false});
    assert.equal((await lookup()).status,403);
    const closed=await reg({action:"close",shiftId,key:randomUUID(),amount:0});
    assert.equal(closed.data.difference,0,JSON.stringify(closed.data));
  }finally{Object.assign(env,flags);}
}
