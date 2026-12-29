import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";

test("independent merchants share one API with concurrent tills, scoped stock and offline recovery", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, async t => {
  const db = new pg.Client({connectionString: process.env.DATABASE_URL});
  await db.connect();
  t.after(() => db.end());
  await ensureTestTrial(db); // also asserts current_database() is ezpos_test
  const {env} = await import("../config/env.js");
  const {buildApp} = await import("../app.js");
  const {ensureRbacSeed} = await import("../rbac/seed.js");
  await ensureRbacSeed();
  const flags = {nativeEnrollmentEnabled:true, windowsPilot:true, androidCheckout:true, androidReads:true,
    androidHardware:true, androidScanner:true, windowsOffline:true, androidOffline:true};
  const saved = {...env};
  t.after(() => { Object.assign(env, saved); });
  Object.assign(env, flags);
  const server = buildApp().listen(0,"127.0.0.1");
  t.after(() => {server.close();});
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/api/";
  async function merchant(initial: number) {
    const login = {email: randomUUID()+"@example.test", password: "fixture-password-123"};
    let web = "", businessId = 0, locationId = 0;
    async function call(path: string, body?: unknown, token = web, terminal?: number, shift?: number, expected?: number) {
      const r = await fetch(base+path, {
        method: path === "pos-settings" ? "PATCH" : body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type":"application/json",
          ...(token && {Authorization:"Bearer "+token}),
          ...(businessId && {"X-Business-Id":String(businessId)}),
          ...(locationId && {"X-Location-Id":String(locationId)}),
          ...(terminal && {"X-Terminal-Id":String(terminal)}),
          ...(shift && {"X-Register-Session-Id":String(shift)}),
        },
        ...(body === undefined ? {} : {body:JSON.stringify(body)}),
      });
      const response = await r.json() as any;
      assert.ok(expected ? r.status === expected : r.ok, path+" "+r.status+" "+(response.message ?? ""));
      return response.data ?? response;
    }
    await call("auth/register",{...login,fullName:"Fixture owner"});
    web = (await call("auth/login",login)).accessToken;
    businessId = (await call("businesses",{name:"Counter "+randomUUID().slice(0,8)})).business.id;
    locationId = (await call("locations",{name:"Main"})).id;
    await selectTestBillingPlan(db, businessId);
    const branches = await call("auth/device/android/branches",login,"");
    assert.deepEqual(branches.map((b: {businessId: number}) => b.businessId),[businessId]);
    assert.equal(branches[0].canSetup,true);
    // The same barcode and SKU exist in each merchant's catalog.
    const {rows: [variant]} = await db.query(`WITH p AS (
      INSERT INTO products(business_id,name,status) VALUES($1,'Tea box','active') RETURNING id
    ) INSERT INTO product_variants(business_id,product_id,sku,barcode,status,selling_price)
      SELECT $1,id,'TEA-1','50381241','active',100 FROM p RETURNING id`,[businessId]);
    const variantId = variant.id;
    await db.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,$4)",
      [businessId,locationId,variantId,initial]);
    await db.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
      VALUES($1,$2,$3,'B1',50,$4,$4)`,[businessId,locationId,variantId,initial]);
    function device(platform: string) {
      return {...login,platform,businessId,locationId,installationId:randomUUID(),installationKey:randomBytes(32).toString("base64url")};
    }
    const terminalId = (await call("terminals",{name:"Windows"})).id;
    const pcCode = await call("devices/issue",{kind:"station", terminalId});
    const pc = (await call("auth/device/login",{...device("windows"),terminalId,code:pcCode.code},"")).accessToken;
    const phone = device("android");
    const mobile = "auth/device/android/";
    const assigned = await call(mobile+"setup",phone,"");
    const android = (await call("auth/device/login",{...phone,...assigned},"")).accessToken;
    const drawer = (await call("registers",{name:"Windows"})).id;
    const pcShift = (await call("registers/"+drawer+"/open",{openingCash:0},pc,terminalId)).id;
    const till = await call(mobile+"till",undefined,android);
    const phoneDrawer = till.drawers.find((v:{name:string})=>v.name.startsWith("Android ")).id;
    await call(mobile+"open",{drawer:phoneDrawer,amount:0},android,undefined,undefined,409);
    await call("pos-settings",{allowMultipleDrawerSessions:true});
    const shiftId = (await call(mobile+"open",{drawer:phoneDrawer,amount:0},android)).id;
    const stock = async (expected: number) => {
      for (const [token,id] of [[web,undefined],[pc,terminalId]] as const) {
        const rows = await call("products?pageSize=20&search=TEA-1",undefined,token,id);
        assert.deepEqual(rows.items.flatMap((p:any)=>p.variants.map((v:any)=>[v.id,Number(v.quantity)])),[[variantId,expected]]);
      }
      const catalog = await call(mobile+"catalog?scan=50381241",undefined,android);
      assert.deepEqual(catalog.items.map((v:any)=>[v.id,v.onHand]),[[variantId,expected]]);
    };
    const sell = async () => {
      const quote = await call(mobile+"quote",{shiftId,customerId:null,items:[{variantId,quantity:1,uomConversionId:null}]},android);
      assert.equal(quote.total,100);
      const cash = {saleDate:new Date().toISOString(),customerId:null,idempotencyKey:randomUUID(),
        payments:[{method:"cash",amount:100,tendered:100}],discount:null,vatPercent:0,
        items:[{variantId,quantity:1,unitPrice:100,discount:null}]};
      await Promise.all([call("sales",cash,pc,terminalId,pcShift),
        call(mobile+"pay",{value:quote.value,signature:quote.signature,cash:100},android)]);
    };
    const offline = async (platform: "windows"|"android") => {
      const isPc = platform === "windows";
      const id = isPc ? terminalId : assigned.terminalId;
      const session = isPc ? pcShift : shiftId;
      const run = (path:string,data:unknown,status?:number) =>
        call("auth/device/"+platform+"/"+path,data,isPc ? pc : android,id,session,status);
      const request = {key:randomUUID(),pricingVersion:2,shiftId:session,items:[{variantId,quantity:1}]};
      await run("reserve",request,403);
      const permission = {terminalId:id,shiftId:session,action:"allow"};
      const info = await call("devices/offline-access",{action:"check",terminalId:id});
      assert.equal(info.shiftId,session);
      await call("devices/offline-access",{...permission,shiftId:session+1},web,undefined,undefined,409);
      assert.ok((await call("devices/offline-access",permission)).expires);
      const slot = await run("reserve",request);
      assert.equal((await run("recover",request)).priceRef,slot.priceRef);
      await call("devices/offline-access",{...permission,action:"stop"});
      await run("reserve",{...request,key:randomUUID()},403);
      const payment = {key:request.key,priceRef:slot.priceRef,total:slot.poisha,cash:slot.poisha,at:slot.issued};
      const receipt = await run("upload",payment);
      assert.equal((await run("upload",payment)).saleId,receipt.saleId);
      assert.equal((await run("resolve",{key:request.key,saleId:receipt.saleId})).state,"confirmed");
    };
    return {call,stock,sell,offline,terminalId,pcShift,web,pc,businessId};
  }

  const a = await merchant(7);
  const b = await merchant(11);
  await a.stock(7);
  await b.stock(11);
  await a.call("auth/device/register",undefined,b.pc,b.terminalId,undefined,403);
  await Promise.all([a.sell(),b.sell()]);
  await a.stock(5);
  await b.stock(9);
  const schema = await import("../modules/auth/androidCheckout.js");
  if (await schema.hasOfflineSchema()) {
    await a.call("devices/offline-access",{terminalId:b.terminalId,shiftId:b.pcShift,action:"allow"},a.web,undefined,undefined,409);
    await a.offline("windows");
    await a.offline("android");
    await a.stock(3);
    await b.stock(9);
  }
});
