import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { resolveDisplayByToken } from "../modules/cfd/cfd.service.js";
import { mergeDemands } from "../modules/demandTracker/demandWorkflow.service.js";

type Context = {
  sql:pg.Client;businessId:number;locationId:number;token:string;terminal:number;
  api:(path:string,body?:unknown,token?:string,terminalId?:number)=>Promise<{status:number;data:any}>;
};

export async function qualifyDesk({sql,api,businessId:b,locationId:l,token,terminal}:Context){
  const call=(body:unknown)=>api("auth/device/desk",body,token,terminal);
  const status=async()=> (await call({action:"status"})).data;
  const first=await status();
  assert.equal(first.stock,true);
  assert.equal(first.demand,true);
  const name="Desk item "+randomUUID();
  const request={action:"request",key:randomUUID(),name,quantity:3};
  const receipts=await Promise.all([call(request),call(request)]);
  for(const r of receipts) assert.deepEqual(r.data,{saved:true});
  assert.equal((await call({...request,name:"Different product"})).status,409);
  assert.equal((await call({...request,quantity:2})).status,409);
  assert.equal((await call({...request,customerId:1})).status,400);
  assert.equal((await sql.query("SELECT FROM product_demand_requests WHERE location_id=$1 AND business_id=$2 AND client_token=$3 AND quantity=3",[l,b,request.key])).rowCount,1);
  // Merge twice, then retry the old key and submit a fresh request under
  // the original name. All receipts should resolve to the last survivor.
  const recorded=async(key:string)=>(await sql.query<{demand_id:number;recorded_by:number}>(
    "SELECT demand_id,recorded_by FROM product_demand_requests WHERE business_id=$1 AND client_token=$2",[b,key])).rows[0]!;
  const original=await recorded(request.key);
  let survivor=original.demand_id;
  for(let i=0;i<2;i++){
    const target={...request,key:randomUUID(),name:"Desk survivor "+randomUUID()};
    assert.deepEqual((await call(target)).data,{saved:true});
    const next=(await recorded(target.key)).demand_id;
    await mergeDemands(b,survivor,next,original.recorded_by);
    survivor=next;
  }
  assert.deepEqual((await call(request)).data,{saved:true});
  const fresh={...request,key:randomUUID()};
  assert.deepEqual((await call(fresh)).data,{saved:true});
  assert.deepEqual((await call(fresh)).data,{saved:true});
  assert.equal((await call({...fresh,name:"Unrelated item"})).status,409);
  assert.equal((await recorded(fresh.key)).demand_id,survivor);
  assert.equal((await sql.query("SELECT FROM product_demand_requests WHERE business_id=$1 AND demand_id=$2",[b,survivor])).rowCount,4);
  const alert=async(locationId:number)=>(await sql.query(
    "INSERT INTO notifications(business_id,kind,title,body,payload) VALUES($1,'low_stock','Tea','Private detail',$2) RETURNING id",
    [b,{locationId,private:"Private detail"}])).rows[0].id;
  const here=await alert(l), other=await alert(l+99999);
  const menu=await status();
  assert.deepEqual(menu.alerts.find((a:{id:number})=>a.id===here),{id:here,title:"Tea"});
  assert.ok(!menu.alerts.some((a:{id:number})=>a.id===other));
  assert.equal((await call({action:"read",id:other})).status,403);
  assert.equal((await call({action:"read",id:here})).status,200);
  assert.ok(!(await status()).alerts.some((a:{id:number})=>a.id===here));
  if(!first.display) {
    assert.equal((await call({action:"pair"})).status,403);
    return;
  }
  const {code}=(await call({action:"pair"})).data;
  const claimed=await api("cfd/claim",{code,name:"Public screen"});
  assert.equal(claimed.status,200);
  assert.notEqual((await api("cfd/claim",{code})).status,200);
  const id=claimed.data.displayId;
  const screens=(await status()).screens;
  assert.deepEqual(screens,[{id,name:"Public screen",connected:false}]);
  assert.equal((await call({action:"show",id,total:10,customer:"Private"})).status,400);
  assert.equal((await call({action:"show",id:id+99999,total:10})).status,403);
  assert.deepEqual((await call({action:"show",id,total:10})).data,{delivered:false});
  assert.equal((await resolveDisplayByToken(claimed.data.token))?.payload,null);
  assert.equal((await call({action:"revoke",id})).status,200);
  assert.equal(await resolveDisplayByToken(claimed.data.token),null);
  assert.equal((await call({action:"show",id,total:10})).status,403);
}
