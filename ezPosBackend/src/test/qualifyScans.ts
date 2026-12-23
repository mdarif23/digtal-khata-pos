import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { qualifyTenders } from "./qualifyTenders.js";

type Response = Promise<{ status:number; data:any }>;
type Context = Omit<Parameters<typeof qualifyTenders>[0],"api"|"call"> & {
  terminal:number;
  token:string;
  api:(path:string,body?:unknown,token?:string,terminal?:number,shiftId?:number)=>Response;
};

export async function qualifyScans({
  sql, api, reg, drawer, businessId, locationId, platform, env, terminal, token,
}:Context) {
  const flags={...env};
  const android=platform==="android";
  try {
    Object.assign(env,{nativeAdvanced:true,nativeCash:true,nativePricing:true,windowsTracking:true,androidTracking:true});
    const shiftId=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
    assert.ok(shiftId);
    const phone=(path:string,cmd?:unknown)=>api("auth/device/android/"+path,cmd,token);
    const lookup=(body:unknown)=>api("auth/device/register/lookup",body,token,terminal);
    const scan=(barcode:string)=>android
      ? phone("catalog?tracked=1&scan="+encodeURIComponent(barcode))
      : lookup({action:"barcode",barcode});
    const ok=async (response:Response)=>{
      const {status,data}=await response;
      assert.equal(status,200,JSON.stringify(data));
      return data;
    };
    const plu=android?"2012418":"2012419";
    const create=async (kind:string,code:string)=>(await sql.query(`WITH p AS (
        INSERT INTO products(business_id,name,status,tracking_type) VALUES($1,'Scan tea','active',$2) RETURNING id)
      INSERT INTO product_variants(business_id,product_id,sku,status,barcode,sold_by_weight,selling_price)
        SELECT $1,id,'scan-'||id,'active',$3,$4,10 FROM p RETURNING id,product_id`,
      [businessId,kind,code,kind==="none"])).rows[0];
    const weighed=await create("none",plu);
    const lot=await create("batch","LOT-"+platform);
    const variantId=lot.id;
    const raw=plu+"00375";
    const check=(10-[...raw].reverse().reduce((n,d,i)=>n+Number(d)*(i%2?1:3),0)%10)%10;
    const scale=await ok(scan(raw+check));
    assert.equal(android?scale.items[0].scan.quantity:scale.weight,0.375);
    assert.equal((await scan(raw+((check+1)%10))).status,400);
    // A shelf code that also parses as a valid scale label must never silently select the PLU.
    await sql.query("UPDATE product_variants SET sku=$1 WHERE id=$2",[raw+check,variantId]);
    const collision=await scan(raw+check);
    if(android) assert.equal(collision.status,409);
    else assert.equal(collision.data.matchType,"ambiguous");
    await sql.query("UPDATE product_variants SET sku='scan-'||product_id WHERE id=$1",[variantId]);
    const pack=(await sql.query(`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
       VALUES($1,$2,$3) RETURNING id)
       INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
       SELECT $1,$4,$5,id,2,18 FROM u RETURNING id`,
      [businessId,"Scan "+platform,android?"sca":"scw",lot.product_id,variantId])).rows[0].id;
    const barcode="PAIR-"+platform;
    await sql.query(`INSERT INTO variant_barcode_aliases(business_id,variant_id,barcode,uom_conversion_id)
       VALUES($1,$2,$3,$4)`,[businessId,variantId,barcode,pack]);
    const pair=await ok(scan(barcode));
    assert.equal(android?pair.items[0].scan.unitId:pair.unit.conversionId,pack);
    assert.equal(android?pair.items[0].scan.factor:pair.unit.conversionFactor,2);
    await sql.query("UPDATE product_variants SET sku=$1 WHERE id=$2",[barcode,weighed.id]);
    const ambiguous=await scan(barcode);
    if(android) assert.equal(ambiguous.status,409);
    else assert.equal(ambiguous.data.matchType,"ambiguous");
    await sql.query("UPDATE product_variants SET sku='scan-'||product_id WHERE id=$1",[weighed.id]);
    Object.assign(env,{windowsTracking:false,androidTracking:false});
    assert.equal((await scan(barcode)).status,403);
    Object.assign(env,{windowsTracking:true,androidTracking:true});
    await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,15)",
      [businessId,locationId,variantId]);
    const [late,soon,expired]=(await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,
      purchase_price,quantity_received,quantity_remaining,expiry_date)
      SELECT $1,$2,$3,'SCAN-'||$3::int::text||'-'||n,4,5,5,current_date+n
      FROM unnest(ARRAY[60,2,-2]) n RETURNING id,scan_code`,[businessId,locationId,variantId])).rows;
    const stock=async (q="",after=0)=>{
      const query={variantId,kind:"batch",q,after};
      return (await ok(android?phone("tracking",query):lookup({action:"stock",...query}))).items;
    };
    const page=await stock();
    assert.deepEqual(page.map((r:any)=>r.id),[soon.id,late.id]);
    assert.equal(page[0].expiringSoon,true);
    assert.equal(page[0].batchScan,undefined);
    assert.deepEqual(await stock("",soon.id),[page[1]]);
    await sql.query("INSERT INTO inventory_expiry_policies(business_id,product_id,require_exact_batch) VALUES($1,$2,true)",
      [businessId,lot.product_id]);
    const label=(row:any)=>"EZB:"+row.id+":"+row.scan_code;
    assert.deepEqual(await stock(),[]);
    assert.deepEqual(await stock(label(expired)),[]);
    assert.deepEqual(await stock(label({...soon,scan_code:late.scan_code})),[]);
    const [picked]=await stock(label(soon));
    assert.equal(picked.batchScan,soon.scan_code);
    const line={variantId,quantity:1,batchId:soon.id};
    const good={...line,batchScan:picked.batchScan};
    const wrong={...line,batchScan:late.scan_code};
    if(android) {
      const quote=(item:object)=>phone("quote",{shiftId,customerId:null,items:[{...item,uomConversionId:null}]});
      assert.equal((await quote(line)).status,409);
      assert.equal((await quote(wrong)).status,409);
      const {value,signature}=await ok(quote(good));
      const pay=()=>ok(phone("pay",{value,signature,cash:10}));
      const paid=await pay();
      assert.equal((await pay()).invoice,paid.invoice);
    } else {
      const order={customerId:null,saleDate:new Date().toISOString(),discount:null,vatPercent:0,
        payments:[{method:"cash",amount:10}],reviewedTotal:10,idempotencyKey:randomUUID()};
      const sell=(item:object)=>api("sales",{...order,items:[{...item,unitPrice:10,discount:null}]},token,terminal,shiftId);
      for(const bad of [line,wrong]) assert.ok([400,409].includes((await sell(bad)).status));
      const paid=await sell(good);
      assert.equal(paid.status,201,JSON.stringify(paid.data));
      assert.equal((await sell(good)).data.sale.id,paid.data.sale.id);
    }
    assert.equal((await sql.query("SELECT quantity_remaining::int AS n FROM inventory_batches WHERE id=$1",[soon.id])).rows[0].n,4);
    const close=await reg({action:"close",shiftId,key:randomUUID(),amount:10});
    assert.equal(close.data.difference,0,JSON.stringify(close.data));
  } finally {
    Object.assign(env,flags);
  }
}
