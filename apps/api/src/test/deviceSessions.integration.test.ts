import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { before, after, describe, it } from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { exerciseBatchCollection } from "./batchCollections.js";
import { qualifyPriceReview } from "./qualifyPriceReview.js";
import { qualifyAttribution } from "./qualifyAttribution.js";
import { qualifyRegisterCounts } from "./qualifyRegisterCounts.js";
import { qualifyCashierKeys } from "./qualifyCashierKeys.js";
import { qualifyScans } from "./qualifyScans.js";
import { qualifyDesk } from "./qualifyDesk.js";
import { qualifyMarkdown } from "./qualifyMarkdown.js";
import { qualifyTenders } from "./qualifyTenders.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && !!process.env.DATABASE_URL;
describe("Installed sessions and existing web access", { skip: !enabled }, () => {
  const sql = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const login = { email: "device-" + randomUUID() + "@example.test", password: "test-password-123" };
  let server: Server, base: string, web: string, userId: number, businessId: number, locationId: number;
  let env: typeof import("../config/env.js").env;
  let original: boolean;
  const api = async (path: string, body?: unknown, token = web, terminalId?: number,shiftId?:number) => {
    const res = await fetch(base + "/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(businessId ? { "X-Business-Id": String(businessId) } : {}),
        ...(locationId ? { "X-Location-Id": String(locationId) } : {}),
        ...(shiftId?{"X-Register-Session-Id":String(shiftId)}:{}),
        ...(terminalId ? { "X-Terminal-Id": String(terminalId) } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await res.json() as any;
    return { status: res.status, data: value.data ?? value, cookie: res.headers.has("set-cookie") };
  };
  const device = (terminalId: number | null = null) => ({
    businessId, locationId, terminalId, platform: "windows", installationId: randomUUID(),
    installationKey: randomBytes(32).toString("base64url"),
  });
  const status = (token: string) => api("auth/device/status", undefined, token);
  const claim = (terminalId: number, confirmed = false) =>
    api("devices/issue", { kind: "station", terminalId, confirmed });
  const setCap = async (cap: number) => sql.query(`UPDATE subscription_plans SET limits=jsonb_build_object('maxTerminals',$2::int)
    WHERE id=(SELECT plan_id FROM subscriptions WHERE business_id=$1)`, [businessId, cap]);

  before(async () => {
    await sql.connect();
    await ensureTestTrial(sql);
    const { buildApp } = await import("../app.js");
    env = (await import("../config/env.js")).env;
    original = env.nativeEnrollmentEnabled;
    Object.assign(env, { nativeEnrollmentEnabled: true });
    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();
    server = buildApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    assert.equal((await api("auth/register", { ...login, fullName: "Device Owner" })).status, 201);
    const browser = await api("auth/login", login);
    assert.equal(browser.cookie, true);
    web = browser.data.accessToken;
    userId = browser.data.user.id;
    businessId = (await api("businesses", { name: "Session shop" })).data.business.id;
    locationId = (await api("locations", { name: "Main" })).data.id;
    await selectTestBillingPlan(sql, businessId);
  });
  after(async () => {
    if (env) Object.assign(env, { nativeEnrollmentEnabled: original });
    server?.close();
    await sql.end();
  });

  it("keeps browser login available when installed sign-in is paused", async () => {
    Object.assign(env, { nativeEnrollmentEnabled: false });
    assert.equal((await api("auth/device/login", { ...login, ...device() })).status, 403);
    assert.equal((await api("auth/login", login)).status, 200);
    Object.assign(env, { nativeEnrollmentEnabled: true });
  });

  it("isolates owner reports, rotates once under contention and revokes a single installation", async () => {
    const d = device();
    const first = await api("auth/device/login", { ...login, ...d });
    assert.equal(first.status, 200);
    assert.equal(first.cookie, false);
    const { accessToken, refreshToken, snapshot, sessionId } = first.data;
    assert.equal(snapshot.subscription, "trialing");
    assert.equal(snapshot.canSell, false);
    assert.equal(snapshot.userId, userId);
    assert.ok(snapshot.expiresAt > snapshot.issuedAt && snapshot.expiresAt - snapshot.issuedAt <= 14400000);
    assert.equal((await api("auth/device/report", undefined, accessToken)).data.completedSales, 0);
    assert.equal((await api("auth/me", undefined, accessToken)).status, 401);
    assert.equal((await status(web)).status, 401);
    assert.equal((await api("offline/sync", { ops: [] }, accessToken)).status, 401);
    const rotate = (change = {}) => api("auth/device/refresh", { ...d, refreshToken, ...change });
    for (const change of [{ locationId: locationId + 1 }, { installationId: randomUUID() },
      { installationKey: device().installationKey }, { platform: "ios" }]) assert.equal((await rotate(change)).status, 401);
    const responses = await Promise.all([rotate(), rotate()]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
    const next = responses.find(r => r.status === 200)!.data;
    assert.equal((await status(accessToken)).status, 401);
    assert.equal((await status(next.accessToken)).status, 200);
    assert.equal((await api("auth/device/sessions")).data[0].id, sessionId);
    const other = (await api("auth/device/login", { ...login, ...device(), platform: "android" })).data;
    await api("auth/device/revoke", { sessionId });
    assert.equal((await status(next.accessToken)).status, 401);
    assert.equal((await rotate({ refreshToken: next.refreshToken })).status, 401);
    assert.equal((await status(other.accessToken)).status, 200);
  });

  it("serializes concurrent terminal creation and rechecks the limit on reactivation", async () => {
    await setCap(1);
    const created = await Promise.all(["A","B"].map(name => api("terminals", { name })));
    assert.deepEqual(created.map(r => r.status).sort(), [201,403]);
    const terminalId = created.find(r => r.status === 201)!.data.id;
    const { updateTerminal } = await import("../modules/hardware/terminals.service.js");
    const unusedCode = (await claim(terminalId)).data.code;
    await updateTerminal(businessId, terminalId, null, { status: "inactive" }, userId);
    assert.equal((await api("terminals", { name: "Second" })).status, 201);
    await assert.rejects(updateTerminal(businessId, terminalId, null, { status: "active" }, userId), /plan allows/);
    const pair = await api("terminals/pairing-code", {});
    assert.equal(pair.status, 201);
    assert.equal((await api("bridge/pair", { code:pair.data.code, deviceName:"Third" })).status, 403);
    await setCap(3);
    await updateTerminal(businessId, terminalId, null, { status: "active" }, userId);
    assert.equal((await api("auth/device/login", { ...login, ...device(terminalId), code:unusedCode })).status, 409);
  });

  it("checks mode, subscription, pairing and revocation on every operation without opening cash", async () => {
    const terminalId = (await api("terminals", { name: "Till" })).data.id;
    const d = device(terminalId);
    const { code } = (await claim(terminalId)).data;
    const input = { ...login, ...d, code };
    const item = (await sql.query("INSERT INTO products (business_id,name) VALUES ($1,'Shared item') RETURNING id", [businessId])).rows[0].id;
    const mode = async (mode: string, devicesSynced = true) => {
      const state = await api("businesses/" + businessId + "/operations");
      const result = await fetch(base + "/api/businesses/" + businessId + "/mode", {
        method:"PATCH",headers:{ Authorization:"Bearer " + web, "Content-Type":"application/json" },
        body:JSON.stringify({ mode, devicesSynced, revision:state.data.operations.channels.impact.revision }),
      });
      assert.equal(result.status, devicesSynced ? 200 : 409);
      if (!devicesSynced) assert.equal((await result.json() as any).code, "TERMINAL_REVIEW_REQUIRED");
    };
    await mode("online_only", false);
    await mode("online_only");
    assert.equal((await api("auth/device/login", input)).status, 403);
    await mode("omnichannel");
    const products = await sql.query("SELECT id FROM products WHERE business_id=$1 AND name='Shared item'", [businessId]);
    assert.deepEqual(products.rows, [{id:item}]);
    const paired = await api("auth/device/login", input);
    assert.equal(paired.status, 200);
    const { accessToken, refreshToken } = paired.data;
    const pilot = env.windowsPilot;
    try {
      Object.assign(env,{windowsPilot:false});
      assert.equal((await api("auth/device/register",undefined,accessToken,terminalId)).status,401);
      Object.assign(env,{windowsPilot:true});
      const register = await api("auth/device/register",undefined,accessToken,terminalId);
      assert.equal(register.status,200);
      assert.equal(register.data.terminalId,terminalId);
      assert.ok(register.data.businesses[0].permissions.includes("products.print_labels"));
      assert.equal((await api("auth/device/register",undefined,accessToken,terminalId+1)).status,403);
      assert.equal((await api("auth/me",undefined,accessToken,terminalId)).status,401);
      assert.equal((await api("offline/sync",{ops:[]},accessToken,terminalId)).status,401);
      assert.equal((await api("terminals",{name:"Unapproved"},accessToken,terminalId)).status,401);
      assert.equal((await api("hardware/commands",{terminalId,type:"drawer_open"},accessToken,terminalId)).status,401);
      assert.equal((await api("sales",{saleDate:new Date().toISOString(),customerId:null,
        payments:[{method:"card",amount:100}],discount:null,vatPercent:0,idempotencyKey:randomUUID(),
        items:[{variantId:1,quantity:1,unitPrice:100,discount:null}]},accessToken,terminalId)).status,400);
    } finally {
      Object.assign(env,{windowsPilot:pilot});
    }
    assert.equal((await api("auth/device/login", input)).status, 409);
    assert.equal((await api("auth/device/report", undefined, accessToken)).status, 403);
    assert.equal((await claim(terminalId)).status, 409);
    const replacement = await claim(terminalId, true);
    await sql.query(`INSERT INTO sync_conflicts (business_id,terminal_id,op_id,op_type,reason,message)
      VALUES ($1,$2,$3,'sale.create','stock','Pending receipt')`, [businessId,terminalId,randomUUID()]);
    assert.equal((await api("auth/device/login", { ...input, code: replacement.data.code })).status, 409);
    assert.equal((await claim(terminalId, true)).status, 409);
    assert.equal((await api("auth/device/login", { ...login, ...device(terminalId) })).status, 401);
    assert.equal((await api("sync/operations", undefined, web, terminalId)).status, 403);
    assert.equal((await status(accessToken)).data.accessMode, "full");
    const mobile = await api("auth/device/login", { ...login, ...device(), platform:"ios" });
    assert.equal(mobile.status, 200);
    await sql.query("UPDATE subscriptions SET current_period_end=now()-interval '1 minute' WHERE business_id=$1", [businessId]);
    assert.equal((await status(accessToken)).data.accessMode, "read_only");
    assert.equal((await status(mobile.data.accessToken)).data.accessMode, "read_only");
    assert.equal((await api("terminals", {name:"During lapse"})).status, 403);
    assert.equal((await api("offline/sync", { ops: [] },web,terminalId)).status, 403);
    await sql.query("UPDATE subscriptions SET status='active',current_period_end=now()+interval '1 month' WHERE business_id=$1", [businessId]);
    assert.equal((await status(accessToken)).data.accessMode, "full");
    assert.equal((await status(mobile.data.accessToken)).data.accessMode, "full");
    assert.equal((await api("devices/revoke", { kind: "station", terminalId })).status, 200);
    assert.equal((await status(accessToken)).status, 401);
    assert.equal((await api("auth/device/refresh", { ...d, refreshToken })).status, 401);
    const { updateTerminal } = await import("../modules/hardware/terminals.service.js");
    await assert.rejects(updateTerminal(businessId, terminalId, null, { locationId:locationId+1 }, userId), /conflicts/);
    assert.equal((await sql.query("SELECT FROM register_sessions WHERE business_id=$1",[businessId])).rowCount, 0);
  });

  it("rechecks a cashier's current role and branch and denies inventory-only staff at the till", async () => {
    await setCap(4);
    const terminalId = (await api("terminals", { name:"Staff" })).data.id;
    const d = device(terminalId);
    const { code } = (await claim(terminalId)).data;
    const cashier = (await sql.query("SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'",[businessId])).rows[0].id;
    const credentials = { email: "cashier-"+randomUUID()+"@example.test", password:login.password };
    const created = await api("users", { ...credentials, fullName:"Staff member", roleIds:[cashier], locationIds:[locationId] });
    assert.equal(created.status, 201);
    const staffId = created.data.userId;
    const signed = await api("auth/device/login", { ...credentials, ...d, code });
    assert.equal(signed.status, 200);
    assert.ok(signed.data.snapshot.permissions.includes("pos.view"));
    const previous={windowsPilot:env.windowsPilot,windowsCustomers:env.windowsCustomers,windowsTracking:env.windowsTracking};
    try {
      Object.assign(env,{windowsPilot:true,windowsCustomers:true,windowsTracking:true});
      const lookup=(body:unknown)=>api("auth/device/register/lookup",body,signed.data.accessToken,terminalId);
      const customerId=(await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Private ledger','01700000092') RETURNING id",[businessId])).rows[0].id;
      const limited=(await sql.query("INSERT INTO roles(business_id,name,slug) VALUES($1,'Limited register','limited-register') RETURNING id",[businessId])).rows[0].id;
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('customers.view','pos.create_sale','pos.view','products.view','cash_register.view')",[limited]);
      for(const table of ["user_roles","business_memberships"]){
        await sql.query("UPDATE "+table+" SET role_id=$1 WHERE business_id=$2 AND user_id=$3",[limited,businessId,staffId]);
      }
      const result=await lookup({action:"customer",customerId});
      assert.equal(result.status,200,JSON.stringify(result.data));
      assert.equal(result.data.credit,null);
      assert.equal(result.data.points,null);
      assert.equal(result.data.storeCredit,null);
      assert.equal((await lookup({action:"stock",kind:"serial",variantId:1,q:"",after:0})).status,403);
      await sql.query("DELETE FROM role_permissions WHERE role_id=$1 AND permission_id IN (SELECT id FROM permissions WHERE key='customers.view')",[limited]);
      assert.equal((await lookup({action:"customer",customerId})).status,403);
    }finally{Object.assign(env,previous);}
    const cashierWeb=(await api("auth/login",credentials)).data.accessToken;
    assert.equal((await api("sync/recovery",undefined,cashierWeb)).status,403);
    assert.equal((await api("sync/recovery",{reference:randomUUID(),request:randomUUID(),decision:"inspect"},cashierWeb)).status,403);
    assert.equal((await api("auth/device/login", { ...credentials,...device() })).status, 403);
    const stock = (await sql.query(`INSERT INTO roles(business_id,name,slug) VALUES ($1,'Stock only','stock-only') RETURNING id`,
      [businessId])).rows[0].id;
    await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='inventory.view'", [stock]);
    for (const table of ["user_roles","business_memberships"]) {
      await sql.query("UPDATE " + table + " SET role_id=$1 WHERE business_id=$2 AND user_id=$3", [stock,businessId,staffId]);
    }
    assert.equal((await status(signed.data.accessToken)).status, 403);
    assert.equal((await api("auth/device/refresh", { ...d, refreshToken: signed.data.refreshToken })).status, 403);
  });

  it("isolates Android reads by live assignment, permission and branch, including online-only shops", async () => {
    const flag=env.androidReads;
    const basePath="auth/device/android/";
    const call=(path:string,token:string)=>api(basePath+path,undefined,token);
    try {
      Object.assign(env,{androidReads:false});
      assert.equal((await api(basePath+"branches",login)).status,403);
      Object.assign(env,{androidReads:true});
      const other=(await api("locations",{name:"East"})).data.id;
      assert.ok(other);
      const choices=await api(basePath+"branches",login);
      assert.equal(choices.cookie,false);
      assert.equal(choices.data.filter((r:any)=>r.businessId===businessId).length,2);
      assert.equal((await call("overview",web)).status,401);
      const win=(await api("auth/device/login",{...login,...device()})).data;
      assert.equal((await call("overview",win.accessToken)).status,403);
      const android={...device(),platform:"android"};
      const owner=(await api("auth/device/login",{...login,...android})).data.accessToken;
      assert.equal((await api("sales",{},owner)).status,401);
      const sku=randomUUID();
      const {rows:[v]}=await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status)
        VALUES($1,'Tea','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,barcode,status,selling_price,alert_quantity)
        SELECT $1,p.id,$2,'810041','active',40,5 FROM p RETURNING id`,[businessId,sku]);
      await sql.query(`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity)
        VALUES($1,$2,$3,3),($1,$4,$3,99)`,[businessId,locationId,v.id,other]);
      // Direct fixtures must not take INV numbers from the legacy global default.
      // On a fresh database those collide with the first real checkout in this business.
      await sql.query(`INSERT INTO sales(business_id,location_id,channel,final_total,due_amount,payment_status,invoice_number)
        VALUES($1,$2,'custom_storefront',40,10,'partial','FIX-STORE'),($1,$3,'woocommerce',120,0,'paid','FIX-WOO')`,[businessId,locationId,other]);
      await sql.query("UPDATE businesses SET mode='online_only' WHERE id=$1",[businessId]);
      const summary=await call("overview",owner);
      assert.equal(summary.status,200);
      assert.equal(Number(summary.data.sales),40);
      assert.equal(Number(summary.data.dues),10);
      assert.equal(Number(summary.data.low),1);
      assert.equal(summary.data.orders.length,1);
      assert.equal(summary.data.orders[0].channel,"custom_storefront");
      assert.equal((await call("products?locationId="+other,owner)).status,400);
      for(const query of ["barcode=810041","q="+sku]) {
        const products=await call("products?"+query,owner);
        assert.equal(products.status,200);
        assert.equal(products.data.items.length,1);
        assert.equal(Number(products.data.items[0].quantity),3);
        assert.equal(products.data.items[0].cost,undefined);
      }
      const staff=(await sql.query("INSERT INTO roles(business_id,name,slug) VALUES($1,'Android stock','android-stock') RETURNING id",[businessId])).rows[0].id;
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='inventory.view'",[staff]);
      const credentials={ email:"stock-"+randomUUID()+"@example.test",password:login.password };
      const member=await api("users",{...credentials,fullName:"Reader",roleIds:[staff],locationIds:[locationId]});
      assert.equal(member.status,201);
      assert.equal((await api(basePath+"branches",credentials)).data.length,1);
      const request={...credentials,...device(),platform:"android"};
      assert.equal((await api("auth/device/login",request)).status,403);
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='products.view'",[staff]);
      assert.equal((await api("auth/device/login",{...request,locationId:other})).status,403);
      const stock=(await api("auth/device/login",request)).data.accessToken;
      const view=await call("overview",stock);
      assert.equal(view.status,200);
      for(const key of ["sales","profit","dues","orders"]) assert.equal(view.data[key],null);
      assert.equal((await api("auth/device/report",undefined,stock)).status,403);
      assert.equal((await call("products",stock)).status,200);
      await sql.query("DELETE FROM user_location_assignments WHERE business_id=$1 AND user_id=$2",[businessId,member.data.userId]);
      assert.equal((await call("products",stock)).status,403);
      Object.assign(env,{androidReads:false});
      assert.equal((await call("overview",owner)).status,403);
    } finally {
      Object.assign(env,{androidReads:flag});
      await sql.query("UPDATE businesses SET mode='omnichannel' WHERE id=$1",[businessId]);
    }
  });

  it("routes Android hardware to the paired counter once after a connected cash sale",async t=>{
    const flags={...env};
    const { updateTerminal } = await import("../modules/hardware/terminals.service.js");
    // Other scenarios exercise the same shop with smaller terminal limits.
    const addCounter=async(name:string)=>{
      const created=await api("terminals",{name:name+" "+randomUUID()});
      assert.equal(created.status,201);
      const id=created.data.id as number;
      t.after(async()=>{await updateTerminal(businessId,id,null,{status:"inactive"},userId);});
      return id;
    };
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,nativeCash:true,androidHardware:false,drawerPaused:false});
      await setCap(64);
      const terminal=await addCounter("Android bridge");
      const code=(await claim(terminal)).data.code;
      const token=(await api("auth/device/login",{...device(terminal),code,...login,platform:"android"})).data.accessToken;
      assert.ok(token);
      const call=(path:string,body?:unknown)=>api("auth/device/android/"+path,body,token);
      const hardware=(body:unknown)=>call("hardware",body);
      assert.equal((await hardware({action:"status",id:1})).status,403);
      Object.assign(env,{androidHardware:true});
      assert.deepEqual((await call("till")).data.hardware,{receipt:true,label:true,drawer:true});
      const drawer=(await api("registers",{name:"Android hardware shift"})).data.id;
      const shiftId=(await call("open",{drawer,amount:0})).data.id;
      assert.ok(shiftId);
      const barcode="50381241";
      const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'H09 <Tea>','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,barcode,status,selling_price)
        SELECT $1,p.id,'android-'||p.id,$2,'active',100 FROM p RETURNING id`,[businessId,barcode])).rows[0].id;
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",[businessId,locationId,variantId]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'H09',5,10,10)`,[businessId,locationId,variantId]);
      const label={action:"label",variantId,barcode,requestId:randomUUID()};
      assert.equal((await hardware(label)).status,409);
      const ticket=await api("terminals/"+terminal+"/pairing-code",{});
      const pairing=await api("bridge/pair",{code:ticket.data.code,deviceName:"Lab bridge"},"");
      assert.equal(pairing.data.terminalId,terminal);
      const bridge=(path:string,body:unknown={})=>api("bridge/commands/"+path,body,pairing.data.secret,terminal);
      assert.equal((await hardware(label)).status,409);
      assert.deepEqual((await bridge("claim")).data,[]);
      // Recent browser traffic must not make a disconnected bridge look live.
      await sql.query(`UPDATE pos_terminals SET last_seen_at=now(), device_info=jsonb_build_object(
        'bridgeContact',to_char((clock_timestamp()-interval '2 minutes') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        WHERE id=$1`,[terminal]);
      assert.equal((await hardware(label)).status,409);
      assert.deepEqual((await bridge("claim")).data,[]);
      assert.ok([401,403].includes((await api("auth/device/android/hardware",label,web,terminal)).status));
      assert.equal((await hardware({...label,terminalId:terminal+1})).status,400);
      assert.equal((await hardware({...label,bitmap:"AAAA"})).status,400);
      assert.equal((await hardware({...label,barcode:"wrong"})).status,409);
      const queued=await hardware(label);
      assert.equal(queued.status,200,JSON.stringify(queued));
      assert.equal((await hardware(label)).data.id,queued.data.id);
      const other=await addCounter("Other Android");
      const otherToken=(await api("auth/device/login",{...device(other),code:(await claim(other)).data.code,...login,platform:"android"})).data.accessToken;
      assert.ok(otherToken);
      assert.equal((await api("auth/device/android/hardware",{action:"status",id:queued.data.id},otherToken,terminal)).status,404);
      const quote=await call("quote",{shiftId,customerId:null,items:[{variantId,quantity:1,uomConversionId:null}]});
      const proof={value:quote.data.value,signature:quote.data.signature,cash:110};
      const paid=await call("pay",proof);
      assert.equal(paid.status,200,JSON.stringify(paid));
      const key=paid.data.key;
      const pulse={action:"drawer",key};
      assert.equal((await hardware({...pulse,key:randomUUID()})).status,404);
      Object.assign(env,{drawerPaused:true});
      assert.equal((await hardware(pulse)).status,409);
      Object.assign(env,{drawerPaused:false});
      const [first,second]=await Promise.all([hardware(pulse),hardware(pulse)]);
      assert.equal(first.status,200,JSON.stringify(first));
      assert.equal(second.data.id,first.data.id);
      const original={action:"receipt",key,requestId:randomUUID(),copy:false};
      const print=await hardware(original);
      assert.equal(print.status,200,JSON.stringify(print));
      assert.equal((await hardware({...original,requestId:randomUUID()})).data.id,print.data.id);
      assert.equal((await call("pay",proof)).data.invoice,paid.data.invoice);
      const jobs=(await bridge("claim")).data;
      assert.deepEqual(jobs.map((j:any)=>j.type),["print_label","drawer_open","print_receipt"]);
      assert.equal(Buffer.from(jobs[0].print.bitmap,"base64").length,49*296);
      assert.ok(Buffer.from(jobs[2].print.bitmap,"base64").length>0);
      assert.equal(Buffer.from(jobs[2].print.bitmap,"base64").length%72,0);
      assert.equal(jobs[1].saleId,jobs[2].saleId);
      for(const j of jobs) {
        for(const status of ["validated","executing","completed"])
          assert.equal((await bridge(j.id+"/ack",{status})).data.status,status);
        const check=await hardware({action:"status",id:j.id});
        assert.deepEqual(check.data,{id:j.id,type:j.type,terminalId:terminal,status:"completed"});
      }
      assert.equal((await hardware(pulse)).data.id,first.data.id);
      assert.deepEqual((await bridge("claim")).data,[]);
      const copy=await hardware({...original,requestId:randomUUID(),copy:true});
      assert.equal(copy.status,200);
      assert.deepEqual((await bridge("claim")).data.map((j:any)=>j.type),["print_receipt"]);
      await bridge(copy.data.id+"/ack",{status:"failed",detail:{queue:"paper_out"}});
      assert.equal((await hardware({action:"status",id:copy.data.id})).data.queue,"paper_out");
      assert.equal((await call("close",{shiftId,counted:100,key:randomUUID()})).data.difference,0);
    } finally { Object.assign(env,flags); }
  });

  it("prices native edits, coupons and eligible bundles and recovers one adjusted receipt",async()=>{
    const flags={...env};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,nativeCash:true,nativePricing:true});
      await setCap(64);
      const terminal=(await api("terminals",{name:"Pricing "+randomUUID()})).data.id;
      const code=(await claim(terminal)).data.code;
      const token=(await api("auth/device/login",{...device(terminal),code,...login,platform:"android"})).data.accessToken;
      assert.ok(token);
      const call=(path:string,body?:unknown)=>api("auth/device/android/"+path,body,token,terminal);
      const drawer=(await api("registers",{name:"Pricing shift"})).data.id;
      const shiftId=(await call("open",{drawer,amount:0})).data.id;
      assert.ok(shiftId);
      const item=async(price:number)=>{
        const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Offers','active') RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
          SELECT $1,p.id,'promo-'||p.id,'active',$2 FROM p RETURNING id`,[businessId,price])).rows[0].id;
        await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",[businessId,locationId,variantId]);
        await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
          VALUES($1,$2,$3,'PROMO-'||$3::int::text,5,10,10)`,[businessId,locationId,variantId]);
        return {variantId,quantity:1,uomConversionId:null};
      };
      const a=await item(100), b=await item(30);
      const offer=await api("promotions",{name:"Lunch pair",promoKind:"bundle",discountType:"fixed",discountValue:0,
        rule:{bundlePrice:110},isActive:true,components:[a,b].map(({variantId})=>({variantId,quantity:1}))});
      assert.equal(offer.status,201,JSON.stringify(offer));
      const menu=await call("bundles",{shiftId});
      assert.equal(menu.status,200,JSON.stringify(menu));
      assert.equal(menu.data[0].name,"Lunch pair");
      assert.equal((await call("bundles",{shiftId,locationId})).status,400);
      assert.equal((await call("bundles",{shiftId:shiftId+1})).status,409);
      const pair={shiftId,customerId:null,items:[a,b]};
      const q=await call("quote",pair);
      assert.equal(q.data.total,110,JSON.stringify(q));
      assert.equal(q.data.promotions[0].name,"Lunch pair");
      Object.assign(env,{nativeAdvanced:true});
      await sql.query("UPDATE product_variants SET sold_by_weight=true WHERE id=$1",[a.variantId]);
      const part=await call("quote",{...pair,items:[{...a,quantity:0.375},b]});
      assert.equal(part.status,200,JSON.stringify(part));
      assert.match(part.data.nearMisses[0].reason,/0\.625/);
      await sql.query("UPDATE product_variants SET sold_by_weight=false WHERE id=$1",[a.variantId]);
      await sql.query("UPDATE inventory_stock SET reserved_quantity=10 WHERE variant_id=$1",[b.variantId]);
      assert.deepEqual((await call("bundles",{shiftId})).data,[]);
      await sql.query("UPDATE inventory_stock SET reserved_quantity=0 WHERE variant_id=$1",[b.variantId]);
      const single={...pair,items:[{...a,discount:{type:"percentage",value:10}}]};
      const edited={...single,discount:{type:"fixed",value:5}};
      assert.equal((await call("quote",{...edited,discount:{type:"percentage",value:101}})).status,400);
      assert.equal((await call("quote",{...edited,couponCode:"SPRING"})).status,400);
      assert.equal((await call("quote",{...single,couponCode:"UNKNOWN"})).status,400);
      const quote=await call("quote",edited);
      assert.equal(quote.data.total,85,JSON.stringify(quote));
      const payment={value:quote.data.value,signature:quote.data.signature,cash:90};
      Object.assign(env,{nativePricing:false});
      assert.equal((await call("bundles",{shiftId})).status,403);
      assert.equal((await call("quote",edited)).status,403);
      assert.equal((await call("pay",payment)).status,403);
      Object.assign(env,{nativePricing:true});
      await sql.query("UPDATE product_variants SET selling_price=105 WHERE id=$1",[a.variantId]);
      assert.equal((await call("pay",payment)).status,409);
      await sql.query("UPDATE product_variants SET selling_price=100 WHERE id=$1",[a.variantId]);
      const paid=await call("pay",payment);
      assert.equal(paid.status,200,JSON.stringify(paid));
      assert.equal(paid.data.change,5);
      Object.assign(env,{nativePricing:false});
      assert.equal((await call("pay",payment)).data.invoice,paid.data.invoice);
      Object.assign(env,{nativePricing:true});
      assert.equal((await api("coupons",{code:"SPRING",discountType:"fixed",value:7})).status,201);
      const coupon=await call("quote",{...single,couponCode:"SPRING"});
      assert.equal(coupon.data.total,83,JSON.stringify(coupon));
      assert.equal(coupon.data.discount,17);
      const cash={value:coupon.data.value,signature:coupon.data.signature,cash:83};
      const redeemed = await call("pay",cash);
      assert.equal(redeemed.status,200);
      assert.equal(redeemed.data.discount,17);
      assert.equal((await call("pay",cash)).data.discount,17);
      assert.equal((await sql.query("SELECT used_count FROM coupons WHERE business_id=$1 AND code='SPRING'",[businessId])).rows[0].used_count,1);
      assert.equal((await call("pay",{value:q.data.value,signature:q.data.signature,cash:110})).status,200);
      assert.equal((await sql.query("SELECT count(*)::int AS n FROM promotion_usage WHERE business_id=$1 AND promotion_id=$2",[businessId,offer.data.id])).rows[0].n,1);
      const close=await call("close",{shiftId,counted:278,key:randomUUID()});
      assert.equal(close.data.difference,0,JSON.stringify(close));
    } finally { Object.assign(env,flags); }
  });

  it("reviews delivery and charges, rejects stale fees and recovers one private receipt",async t=>{
    if(!(await sql.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name)
      return t.skip("Requires native-baskets-pilot.sql");
    const flags={...env};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,nativeCash:true,nativePricing:true,nativeDelivery:true,nativeBaskets:true,nativeReceipts:true});
      await setCap(64);
      const terminal=(await api("terminals",{name:"Pricing "+randomUUID()})).data.id;
      const code=(await claim(terminal)).data.code;
      const token=(await api("auth/device/login",{...device(terminal),code,...login,platform:"android"})).data.accessToken;
      assert.ok(token);
      const call=(path:string,body?:unknown)=>api("auth/device/android/"+path,body,token,terminal);
      const drawer=(await api("registers",{name:"Delivery shift"})).data.id;
      const shiftId=(await call("open",{drawer,amount:0})).data.id;
      assert.ok(shiftId);
      const item=async(price:number)=>{
        const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Offers','active') RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
          SELECT $1,p.id,'promo-'||p.id,'active',$2 FROM p RETURNING id`,[businessId,price])).rows[0].id;
        await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",[businessId,locationId,variantId]);
        await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
          VALUES($1,$2,$3,'PROMO-'||$3::int::text,5,10,10)`,[businessId,locationId,variantId]);
        return {variantId,quantity:1,uomConversionId:null};
      };
      const product=await item(100);
      const zoneId=(await sql.query(`WITH shop AS (
        INSERT INTO storefronts(business_id,name,subdomain,theme_id)
        VALUES($1,'Delivery test',$2,'fashion-aura') RETURNING id)
        INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate,free_threshold)
        SELECT id,'Dhaka','{Dhaka}',30,200 FROM shop RETURNING id`,
        [businessId,"zone-"+randomUUID().slice(0,10)])).rows[0].id;
      const zones=await call("delivery-zones",{shiftId});
      assert.equal(zones.status,200,JSON.stringify(zones));
      assert.ok(zones.data.some((z:any)=>z.id===zoneId && z.rate===30));
      assert.equal((await call("delivery-zones",{shiftId:shiftId+1})).status,403);
      const delivery={zoneId,name:"Pilot recipient",phone:"01700000000",address:"Lab address",instructions:"Front desk"};
      const order={shiftId,customerId:null,items:[product],delivery,
        discount:{type:"fixed",value:10},charges:[{label:"Packing",amount:5}]};
      const quote=await call("quote",order);
      assert.equal(quote.data.total,125,JSON.stringify(quote));
      assert.equal(quote.data.deliveryFee,30);
      assert.deepEqual(quote.data.charges,order.charges);
      assert.equal((await call("quote",{...order,delivery:{...delivery,quotedFee:0}})).status,400);
      assert.equal((await call("quote",{...order,delivery:{...delivery,zoneId:2147483647}})).status,400);
      assert.equal((await call("quote",{...order,charges:[{label:"Packing",amount:-2}]})).status,400);
      const free=await call("quote",{...order,items:[{...product,quantity:2}]});
      assert.deepEqual([free.data.deliveryFee,free.data.total],[0,195]);
      const pay=(q:{value:string;signature:string;total:number})=>call("pay",{value:q.value,signature:q.signature,cash:Math.max(q.total,150)});
      await sql.query("UPDATE storefront_delivery_zones SET rate=35 WHERE id=$1",[zoneId]);
      assert.equal((await pay(quote.data)).status,409);
      const updated=(await call("quote",order)).data;
      assert.equal(updated.total,130);
      const result=await pay(updated);
      assert.equal(result.status,200,JSON.stringify(result));
      assert.equal(result.data.change,20);
      assert.deepEqual(result.data.charges,order.charges);
      Object.assign(env,{nativeDelivery:false});
      assert.equal((await call("quote",order)).status,403);
      assert.equal((await pay(free.data)).status,409);
      assert.deepEqual((await pay(updated)).data,result.data);
      const history=async(body:unknown)=>api("auth/device/baskets",body,token,terminal);
      const page=await history({action:"receipts",search:result.data.invoice});
      assert.equal(page.data.items.length,1,JSON.stringify(page));
      const detail=await history({action:"receipt",id:page.data.items[0].id});
      assert.equal(page.data.items[0].date,detail.data.date);
      assert.equal(detail.data.date,result.data.date);
      assert.equal(detail.data.deliveryFee,35);
      assert.deepEqual(detail.data.chargeLines,order.charges);
      assert.doesNotMatch(JSON.stringify([detail.data,page.data,result.data]),/01700000000|Lab address|Pilot recipient|Front desk/);
      const close=await call("close",{shiftId,counted:130,key:randomUUID()});
      assert.equal(close.data.difference,0,JSON.stringify(close));
    } finally {Object.assign(env,flags);}
  });

  it("runs a phone-only shift, checks the reviewed pack and recovers one cash receipt",async(t)=>{
    const flags={androidReads:env.androidReads,androidCheckout:env.androidCheckout,androidCustomers:env.androidCustomers,
      nativeCustomerHistory:env.nativeCustomerHistory,nativeCustomerPayments:env.nativeCustomerPayments};
    // Standard migrations support the phone shift without the optional
    // native pilots. Verify the disabled endpoints reject requests there.
    const {rows:[pilot]}=await sql.query(`SELECT
      to_regclass('native_basket_operations') IS NOT NULL AS baskets,
      to_regclass('native_trade_operations') IS NOT NULL AS trade`);
    const path="auth/device/android/";
    const {terminalId:_,...install}={...device(),platform:"android",...login};
    try{
      Object.assign(env,{androidReads:true,androidCheckout:false});
      assert.equal((await api(path+"setup",install)).status,403);
      Object.assign(env,{androidCheckout:true});
      await setCap(10);
      const setup=await api(path+"setup",install);
      assert.equal(setup.status,200);
      const {terminalId,code}=setup.data;
      const first=await api("auth/device/login",{...install,terminalId,code});
      assert.equal(first.status,200);
      const token=first.data.accessToken;
      const call=(route:string,data?:unknown)=>api(path+route,data,token);
      assert.deepEqual((await api(path+"setup",install)).data,{terminalId});
      assert.equal((await api("sales",{},token)).status,401);
      const reader=await api("auth/device/login",{...install,terminalId:null});
      assert.equal((await api(path+"till",undefined,reader.data.accessToken)).status,403);
      const {rows:[customer]}=await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Anika','01711112222') RETURNING id",[businessId]);
      const {rows:[pack]}=await sql.query(`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
         VALUES($1,'Box','box') RETURNING id),
         p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Tea packets','active') RETURNING id),
         v AS (INSERT INTO product_variants(business_id,product_id,sku,barcode,status,selling_price)
         SELECT $1,p.id,'pack-'||p.id,'871555','active',10 FROM p RETURNING id,product_id)
         INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
         SELECT $1,v.product_id,v.id,u.id,6,55 FROM v,u RETURNING id,variant_id`,[businessId]);
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,30)",[businessId,locationId,pack.variant_id]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'PACK-1',5,30,30)`,[businessId,locationId,pack.variant_id]);
      const secondBranch=(await api("locations",{name:"Pack warehouse"})).data.id;
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,90)",[businessId,secondBranch,pack.variant_id]);
      const search=await call("catalog?barcode=871555");
      assert.equal(search.status,200);
      assert.equal(search.data.items.length,1);
      assert.equal((await call("catalog?locationId="+secondBranch)).status,400);
      assert.equal(search.data.items[0].packs[0].factor,6);
      assert.equal(search.data.items[0].onHand,30);
      assert.equal((await call("customers?q=Anika")).data[0].id,customer.id);
      const original=await call("overview");
      const till=await call("till");
      assert.equal(till.status,200);
      const drawer=till.data.drawers.find((d:any)=>d.name.startsWith("Android ")).id;
      const order={shiftId:1,customerId:customer.id,items:[{variantId:pack.variant_id,uomConversionId:pack.id,quantity:1},
        {variantId:pack.variant_id,uomConversionId:null,quantity:1}]};
      assert.equal((await call("quote",order)).status,409);
      const opened=await call("open",{drawer,amount:100});
      assert.equal(opened.status,200);
      order.shiftId=opened.data.id;
      const review=await call("quote",order);
      assert.equal(review.status,200);
      assert.equal(review.data.total,65);
      assert.equal(review.data.subtotal,65);
      assert.equal(review.data.discount,0);
      const payment={value:review.data.value,signature:review.data.signature,cash:70};
      assert.equal((await call("pay",{...payment,value:payment.value+" "})).status,400);
      assert.equal((await call("pay",{...payment,cash:64})).status,400);
      const second=(await call("quote",order)).data;
      const otherInstall={...device(),platform:"android",...login};
      const otherSetup=await api(path+"setup",{...install,installationId:otherInstall.installationId,installationKey:otherInstall.installationKey});
      const otherLogin=await api("auth/device/login",{...otherInstall,...otherSetup.data});
      assert.equal(otherLogin.status,200);
      assert.equal((await api(path+"pay",payment,otherLogin.data.accessToken)).status,403);
      assert.equal((await api(path+"close",{shiftId:order.shiftId,counted:100,key:randomUUID()},otherLogin.data.accessToken)).status,403);
      await sql.query("UPDATE product_variants SET selling_price=12 WHERE id=$1",[pack.variant_id]);
      assert.equal((await call("pay",payment)).status,409);
      await sql.query("UPDATE product_variants SET selling_price=10 WHERE id=$1",[pack.variant_id]);
      await sql.query("UPDATE product_unit_conversions SET conversion_factor=7 WHERE id=$1",[pack.id]);
      assert.equal((await call("pay",payment)).status,409);
      await sql.query("UPDATE product_unit_conversions SET conversion_factor=6 WHERE id=$1",[pack.id]);
      const [a,b]=await Promise.all([call("pay",payment),call("pay",payment)]);
      assert.equal(a.status,200);assert.equal(b.status,200);
      assert.equal(a.data.invoice,b.data.invoice);
      assert.equal(a.data.change,5);
      assert.equal(a.data.items.length,2);
      const after=await call("overview");
      assert.equal(Number(after.data.sales)-Number(original.data.sales),65);
      const identity={customerId:customer.id,shiftId:order.shiftId};
      const again={...identity,variantId:pack.variant_id};
      Object.assign(env,{androidCustomers:false});
      assert.equal((await call("customer",identity)).status,403);
      Object.assign(env,{androidCustomers:true});
      assert.equal((await call("till")).data.customerLookup,true);
      assert.equal((await call("customer",{...identity,locationId:secondBranch})).status,400);
      assert.equal((await call("customer",{...identity,customerId:2147483647})).status,404);
      assert.equal((await call("customer",{...identity,shiftId:order.shiftId+1})).status,409);
      await sql.query("UPDATE customers SET credit_limit=120 WHERE business_id=$1 AND id=$2",[businessId,customer.id]);
      await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,20.50,'manual')",[businessId,customer.id]);
      await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,35,'manual')",[businessId,customer.id]);
      const balances=await call("customer",identity);
      assert.equal(balances.status,200,JSON.stringify(balances.data));
      assert.equal(balances.data.points,35);
      assert.equal(balances.data.storeCredit,20.5);
      assert.deepEqual(balances.data.credit,{creditLimit:120,outstanding:0,available:120});
      assert.equal(balances.data.phone,undefined);
      assert.equal(balances.data.products,null);
      assert.equal((await call("customer",again)).status,403);
      await sql.query("UPDATE subscription_plans SET features=$1 WHERE id=(SELECT plan_id FROM subscriptions WHERE business_id=$2)",[{advancedReports:true},businessId]);
      const suggestions=(await call("customer",identity)).data.products;
      assert.equal(suggestions.length,1);
      assert.equal(suggestions[0].purchases,1);
      assert.equal((await call("customer",{...again,variantId:2147483647})).status,409);
      await sql.query("UPDATE product_variants SET selling_price=12 WHERE id=$1",[pack.variant_id]);
      const fresh=await call("customer",again);
      assert.equal(fresh.data.id,pack.variant_id);
      assert.equal(Number(fresh.data.price),12);
      await sql.query("UPDATE inventory_stock SET reserved_quantity=quantity WHERE location_id=$1 AND variant_id=$2",[locationId,pack.variant_id]);
      assert.equal((await call("customer",again)).status,409);
      await sql.query("UPDATE inventory_stock SET reserved_quantity=0 WHERE location_id=$1 AND variant_id=$2",[locationId,pack.variant_id]);
      await sql.query("UPDATE product_variants SET selling_price=10 WHERE id=$1",[pack.variant_id]);
      await sql.query("UPDATE subscription_plans SET features=NULL WHERE id=(SELECT plan_id FROM subscriptions WHERE business_id=$1)",[businessId]);
      const closing={shiftId:order.shiftId,counted:165,key:randomUUID()};
      assert.equal((await call("close",{...closing,shiftId:order.shiftId+1})).status,403);
      const done=await call("close",closing);
      assert.equal(done.status,200);
      assert.equal((await call("customer",identity)).status,409);
      assert.equal(done.data.difference,0);
      assert.equal((await call("pay",payment)).data.invoice,a.data.invoice);
      const unpaid={value:second.value,signature:second.signature,cash:70};
      assert.equal((await call("pay",unpaid)).status,409);
      t.mock.timers.enable({apis:["Date"],now:Date.now()+301000});
      try {
        assert.equal((await call("pay",payment)).data.invoice,a.data.invoice);
        assert.equal((await call("pay",unpaid)).data.code,"ANDROID_QUOTE_EXPIRED");
      } finally {t.mock.timers.reset();}
      assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1 AND location_id=$2",[pack.variant_id,locationId])).rows[0].quantity),23);
      assert.equal((await call("catalog?barcode=871555")).data.items[0].onHand,23);
      const role=(await sql.query("INSERT INTO roles(business_id,name,slug) VALUES($1,'Till only','till-only') RETURNING id",[businessId])).rows[0].id;
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('pos.view','pos.create_sale','products.view','cash_register.view')",[role]);
      const cashier={email:randomUUID()+"@example.test",password:login.password};
      assert.equal((await api("users",{...cashier,fullName:"Till only",roleIds:[role],locationIds:[locationId]})).status,201);
      const limited=(await api("terminals",{name:"Limited stock visibility"})).data.id;
      const staffLogin=await api("auth/device/login",{...device(limited),code:(await claim(limited)).data.code,...cashier,platform:"android"});
      assert.equal(staffLogin.status,200);
      const hidden=await api(path+"catalog?barcode=871555",undefined,staffLogin.data.accessToken);
      assert.equal((await api(path+"customer",identity,staffLogin.data.accessToken)).status,403);
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('customers.view','cash_register.open','cash_register.close')",[role]);
      const staff=(route:string,body:unknown)=>api(path+route,body,staffLogin.data.accessToken);
      const staffShift=(await staff("open",{drawer,amount:0})).data.id;
      const priorPricing={nativePricing:env.nativePricing,nativeAdvanced:env.nativeAdvanced,nativeBaskets:env.nativeBaskets,
        androidTracking:env.androidTracking,nativeCard:env.nativeCard};
      try {
        Object.assign(env,{nativeAdvanced:true,nativePricing:true});
        const request={shiftId:staffShift,customerId:null,items:[{variantId:pack.variant_id,quantity:1,uomConversionId:null,priceOverride:{unitPrice:9,reason:"Test reason"}}]};
        assert.equal((await staff("quote",request)).status,403);
        Object.assign(env,{nativeBaskets:true});
        const hold={action:"hold",name:"Limited",key:randomUUID(),
          items:[{variantId:pack.variant_id,quantity:1,priceOverride:request.items[0]!.priceOverride}]};
        assert.equal((await api("auth/device/baskets",hold,staffLogin.data.accessToken,limited)).status,403);
        await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='pricing.price_override'",[role]);
        const parked=await api("auth/device/baskets",hold,staffLogin.data.accessToken,limited);
        assert.equal(parked.status,pilot.baskets ? 200 : 403,JSON.stringify(parked));
        if (pilot.baskets) await api("auth/device/baskets",{action:"ack",key:hold.key},staffLogin.data.accessToken,limited);
        const priced=await staff("quote",request);
        assert.equal(priced.status,200,JSON.stringify(priced));
        Object.assign(env,{androidTracking:true,nativeCard:true});
        await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='inventory.view'",[role]);
        const tillTrade=(cmd:unknown)=>api("auth/device/trade",cmd,staffLogin.data.accessToken,limited);
        const allowed=await tillTrade({action:"status"});
        if (pilot.trade) assert.equal(allowed.data.trackedPriceOverride,true);
        else assert.equal(allowed.status,403);
        await sql.query("DELETE FROM role_permissions WHERE role_id=$1 AND permission_id IN (SELECT id FROM permissions WHERE key='pricing.price_override')",[role]);
        const revoked=await tillTrade({action:"status"});
        if (pilot.trade) {
          assert.equal(revoked.data.trackedVerifiedPayment,true);
          assert.equal(revoked.data.trackedPriceOverride,false);
        } else assert.equal(revoked.status,403);
        assert.equal((await tillTrade({...request,action:"card",key:randomUUID(),total:9,cash:0,
          items:[{...request.items[0],batchId:1}]})).status,403);
        assert.equal((await staff("pay",{value:priced.data.value,signature:priced.data.signature,cash:10})).status,403);
        if (pilot.baskets) {
          const retrieve={action:"retrieve",id:parked.data.id,advanced:true,key:randomUUID()};
          assert.equal((await api("auth/device/baskets",retrieve,staffLogin.data.accessToken,limited)).status,403);
          assert.equal((await sql.query("SELECT id FROM held_sales WHERE id=$1",[parked.data.id])).rowCount,1);
        }
      } finally {Object.assign(env,priorPricing);}
      Object.assign(env,{nativeCustomerHistory:true,nativeCustomerPayments:true});
      const restricted=await staff("customer",{...identity,shiftId:staffShift});
      assert.equal(restricted.data.history,undefined);
      assert.equal(restricted.status,200,JSON.stringify(restricted.data));
      assert.equal(restricted.data.points,null);
      assert.equal(restricted.data.storeCredit,null);
      assert.equal(restricted.data.credit,null);
      assert.equal((await staff("close",{shiftId:staffShift,counted:0,key:randomUUID()})).status,200);
      assert.equal(hidden.status,200);
      assert.equal(hidden.data.items[0].onHand,null);
      assert.equal((await sql.query("SELECT FROM sales WHERE business_id=$1 AND customer_id=$2",[businessId,customer.id])).rowCount,1);
      Object.assign(env,{androidCheckout:false});
      assert.equal((await call("till")).status,403);
    }finally{Object.assign(env,flags);}
  });

  it("reserves exact Android stock and value, survives a lost reply and never reclaims on expiry",async(t)=>{
    if(!(await sql.query("SELECT to_regclass('android_offline_grants') AS name")).rows[0].name)
      return t.skip("Requires the optional Android pilot draft on ezpos_test.");
    const flags={androidReads:env.androidReads,androidCheckout:env.androidCheckout,androidOffline:env.androidOffline};
    const path="auth/device/android/";
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,androidOffline:true});
      await setCap(25);
      const {rows:[variant]}=await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Mobile allowance','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,p.id,'allow-'||p.id,'active',1000 FROM p RETURNING id`,[businessId]);
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,22)",[businessId,locationId,variant.id]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'OFF-1',500,22,22)`,[businessId,locationId,variant.id]);
      const cashier=(await sql.query("SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'",[businessId])).rows[0].id;
      async function phone(n:number){
        const credentials={email:randomUUID()+"@example.test",password:login.password};
        const uid=(await api("users",{...credentials,fullName:"Mobile "+n,roleIds:[cashier],locationIds:[locationId]})).data.userId;
        const d=device();
        const terminalId=(await api("terminals",{name:"Android "+n})).data.id;
        const drawer=(await api("registers",{name:"Android drawer "+n})).data.id;
        const code=(await claim(terminalId)).data.code;
        const token=(await api("auth/device/login",{...d,terminalId,code,...credentials,platform:"android"})).data.accessToken;
        const call=(route:string,data?:unknown)=>api(path+route,data,token);
        const shiftId=(await call("open",{drawer,amount:0})).data.id;
        assert.ok(shiftId);
        const request=(quantity=2,key=randomUUID())=>({key,shiftId,items:[{variantId:variant.id,quantity}]});
        assert.equal((await call("reserve",request())).status,403);
        assert.equal((await call("till")).data.offline,false);
        await sql.query(`INSERT INTO android_offline_approvals(business_id,location_id,terminal_id,user_id,installation_id,approved_by,valid_until)
          VALUES($1,$2,$3,$4,$5,$6,now()+interval '4 minutes')`,[businessId,locationId,terminalId,uid,d.installationId,userId]);
        assert.equal((await call("till")).data.offline,true);
        return {call,request,shiftId,terminalId,drawer,credentials};
      }
      const a=await phone(1),b=await phone(2),c=await phone(3);
      // A separate one-poisha item lets us challenge each ceiling without
      // changing the price of any product already reserved by a register.
      const {rows:[penny]}=await sql.query(`INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT business_id,product_id,'limit-'||id,'active',0.01 FROM product_variants
        WHERE business_id=$1 AND id=$2 RETURNING id`,[businessId,variant.id]);
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,3)",[businessId,locationId,penny.id]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'LIMIT-1',0.01,3,3)`,[businessId,locationId,penny.id]);
      const extra={variantId:penny.id,quantity:1};
      const overBasket=await a.call("reserve",{...a.request(),items:[...a.request().items,extra]});
      assert.equal(overBasket.status,400);
      assert.match(overBasket.data.message,/Limit each basket/);
      assert.equal((await a.call("reserve",a.request(3))).status,400);
      assert.equal((await a.call("reserve",a.request(0.5))).status,400);
      const missing=a.request();
      for(let n=0;n<2;n++)assert.equal((await a.call("recover",missing)).data.state,"cancelled");
      assert.equal((await a.call("reserve",missing)).status,409);
      const req=a.request();
      const first=await a.call("reserve",req);
      assert.equal(first.status,200,JSON.stringify(first.data));
      assert.equal(first.data.poisha,200000);
      assert.ok(first.data.expires-first.data.issued<=241000);
      assert.equal((await a.call("reserve",req)).data.key,req.key);
      await assert.rejects(sql.query("UPDATE offline_allocations SET consumed_qty=allocated_qty WHERE terminal_id=$1 AND variant_id=$2",
        [a.terminalId,variant.id]),/Reconcile outstanding Android stock/);
      const grants=[req.key];
      for(let n=0;n<4;n++)grants.push((await a.call("reserve",a.request())).data.key);
      const overDevice=await a.call("reserve",{...a.request(),items:[extra]});
      assert.equal(overDevice.status,409);
      assert.match(overDevice.data.message,/allowance is fully reserved/);
      assert.equal((await a.call("reserve",a.request(1))).status,409);
      assert.deepEqual((await a.call("till")).data.blockers,{offline:5,payments:0});
      assert.deepEqual((await b.call("till")).data.blockers,{offline:0,payments:0});
      assert.equal((await a.call("close",{shiftId:a.shiftId,counted:0,key:randomUUID()})).status,409);
      // Even an owner closing from web must not strand ready phone stock.
      assert.equal((await api("sessions/"+a.shiftId+"/close",{countedCash:0,countRequestId:randomUUID()})).status,409);
      for(let n=0;n<4;n++)assert.equal((await b.call("reserve",b.request())).status,200);
      const race=await Promise.all([b.call("reserve",b.request()),c.call("reserve",c.request())]);
      assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
      // C has at most BDT 2,000 reserved, so only the branch limit can reject this.
      const overBranch=await c.call("reserve",{...c.request(),items:[extra]});
      assert.equal(overBranch.status,409);
      assert.match(overBranch.data.message,/allowance is fully reserved/);
      const stock=async()=>Number((await sql.query("SELECT browser_held_quantity(id) AS held FROM inventory_stock WHERE variant_id=$1",[variant.id])).rows[0].held);
      assert.equal(await stock(),20);
      const op={key:req.key,at:first.data.issued+10,cash:200000};
      const review=()=>api("sync/recovery",{reference:req.key,request:randomUUID(),decision:"inspect"});
      assert.equal((await review()).data.state,"device_pending");
      // Optional cross-platform fixture runs with both workspaces present.
      const copy = process.env.EZPOS_SQLITE_DRILL === "1"
        ? await (await import(new URL("../../../mobile/test/recovery-fixture.mjs",import.meta.url).href))
            .snapshotPending(t,req,first.data,op)
        : null;
      assert.equal((await b.call("upload",op)).status,409);
      assert.equal((await a.call("upload",{...op,at:first.data.expires})).status,400);
      assert.equal((await a.call("upload",{...op,cash:199999})).status,400);
      await sql.query("UPDATE product_variants SET selling_price=1100 WHERE id=$1",[variant.id]);
      assert.equal((await a.call("upload",op)).status,409);
      assert.equal(await stock(),20);
      await sql.query("UPDATE product_variants SET selling_price=1000 WHERE id=$1",[variant.id]);
      Object.assign(env,{androidOffline:false});
      assert.equal((await a.call("reserve",a.request())).status,403);
      const recovered=await a.call("recover",req);
      assert.equal(recovered.data.expires,first.data.expires);
      assert.equal(recovered.data.poisha,200000);
      assert.equal((await b.call("recover",req)).status,409);
      t.mock.timers.enable({apis:["Date"],now:first.data.expires+100});
      let result;
      try{
        // A reconnect obtains a fresh access token in the app. Keep the
        // integration access JWT valid by limiting the permit to a few seconds.
        result=await a.call("upload",op);
      }finally{t.mock.timers.reset();}
      assert.equal(result.status,200,JSON.stringify(result.data));
      assert.equal((await a.call("upload",op)).data.invoice,result.data.invoice);
      assert.equal(await stock(),18);
      assert.equal((await a.call("resolve",{key:req.key,saleId:null})).status,409);
      assert.equal((await review()).data.state,"device_ack");
      assert.deepEqual((await a.call("till")).data.blockers,{offline:5,payments:0});
      if(process.env.EZPOS_QA_EMULATOR){
        const {runRecoveryEmulator}=await import(new URL("../../../mobile/test/run-recovery-emulator.mjs",import.meta.url).href);
        await runRecoveryEmulator({ticket:first.data,request:req,payment:op,accepted:result.data,call:a.call});
        assert.equal((await review()).data.state,"confirmed");
        assert.equal(await stock(),18);
      }
      const ack={key:req.key,saleId:result.data.saleId};
      for(let n=0;n<2;n++)assert.equal((await a.call("resolve",ack)).data.state,"confirmed");
      assert.equal((await review()).data.state,"confirmed");
      const reviewStarted = performance.now();
      if(copy){
        // A reply was lost after the server committed. Compare to the
        // confirmed operation, then retry the immutable original key once.
        const [pending]=copy.list();
        const accepted=await sql.query("SELECT sale_id FROM android_offline_grants WHERE op=$1 AND state='confirmed'",[pending.key]);
        assert.equal(accepted.rows[0].sale_id,result.data.saleId);
        const retry=await a.call("upload",pending.payment);
        assert.equal(retry.data.invoice,result.data.invoice);
        copy.posted(retry.data);
        copy.finish((await a.call("resolve",ack)).data);
        assert.equal(copy.list()[0].state,"confirmed");
        assert.equal(await stock(),18);
      }
      for(const key of grants.slice(1))assert.equal((await a.call("resolve",{key,saleId:null})).data.state,"released");
      assert.deepEqual((await a.call("till")).data.blockers,{offline:0,payments:0});
      assert.equal(await stock(),10);
      // Missing phone, no local evidence. Its outstanding grants survive
      // revocation and cannot be adopted by a replacement counter.
      assert.equal((await claim(b.terminalId,true)).status,409);
      assert.equal((await api("devices/revoke",{kind:"station",terminalId:b.terminalId})).status,200);
      assert.ok([401,403].includes((await b.call("till")).status));
      assert.equal((await claim(b.terminalId,true)).status,409);
      assert.equal(await stock(),10);
      assert.equal((await a.call("upload",{...op,key:grants[1]})).status,409);
      assert.equal((await a.call("close",{shiftId:a.shiftId,counted:2000,key:randomUUID()})).data.difference,0);
      assert.equal((await sql.query("SELECT FROM sales WHERE business_id=$1 AND idempotency_key=$2",[businessId,req.key])).rowCount,1);
      if (copy) {
        // Start the replacement clock only after the original receipt, grants
        // and shift balance are reconciled. The missing phone stays fenced.
        const reconciled = performance.now();
        Object.assign(env, { androidOffline: true });
        const terminalId = a.terminalId;
        assert.equal((await api("devices/revoke", { kind: "station", terminalId })).status, 200);
        assert.ok([401, 403].includes((await a.call("till")).status));
        const issued = await claim(terminalId, true);
        assert.ok(issued.data.code);
        const replacement = await api("auth/device/login", {
          ...device(terminalId), ...a.credentials, platform: "android", code: issued.data.code,
        });
        assert.equal(replacement.status, 200);
        const next = (route: string, data?: unknown) =>
          api(path + route, data, replacement.data.accessToken);
        const till = await next("till");
        assert.equal(till.status, 200);
        assert.equal(till.data.offline, false, "A fresh installation needs its own offline approval");
        const shift = await next("open", { drawer: a.drawer, amount: 0 });
        assert.equal(shift.status, 200);
        const shiftId = shift.data.id;
        assert.equal((await next("reserve", { ...a.request(1), shiftId })).status, 403);
        const quote = await next("quote", {
          shiftId, customerId: null,
          items: [{ variantId: variant.id, uomConversionId: null, quantity: 1 }],
        });
        assert.equal(quote.status, 200);
        const tender = { value: quote.data.value, signature: quote.data.signature, cash: 1000 };
        const paid = await next("pay", tender);
        assert.equal(paid.status, 200);
        const replacementMs = Math.ceil(performance.now() - reconciled);
        assert.ok(paid.data.invoice && paid.data.invoice !== result.data.invoice);
        assert.equal((await next("pay", tender)).data.invoice, paid.data.invoice);
        assert.equal((await next("close", { shiftId, counted: 1000, key: randomUUID() })).data.difference, 0);
        assert.ok([401, 403].includes((await a.call("upload", op)).status));
        assert.equal((await claim(b.terminalId, true)).status, 409);
        assert.equal(await stock(), 10);
        const balance = await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1", [variant.id]);
        assert.equal(Number(balance.rows[0].quantity), 19);
        assert.equal((await review()).data.state, "confirmed");
        assert.ok(replacementMs <= 60 * 60000);
        t.diagnostic("ANDROID_REPLACEMENT " + JSON.stringify({
          reconciliationMs: Math.ceil(reconciled - reviewStarted), replacementMs,
          unitsRemaining: 19, unitsHeld: 10,
        }));
      }
    } finally {Object.assign(env,flags);}
  });

  it("allows one Windows claim and one sale per review and acknowledges a scan exactly once",async(t)=>{
    if(!(await sql.query("SELECT to_regclass('counter_baskets') AS name")).rows[0].name)
      return t.skip("Requires optional android-counter-pilot.sql on ezpos_test.");
    const flags={androidReads:env.androidReads,androidCheckout:env.androidCheckout,windowsPilot:env.windowsPilot,
      androidHandoff:env.androidHandoff,androidScanner:env.androidScanner};
    try{
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,androidHandoff:true,androidScanner:true});
      await setCap(40);
      const barcode=randomUUID();
      const {rows:[variant]}=await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Scanned tea','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,barcode,status,selling_price)
        SELECT $1,p.id,'scan-'||p.id,$2,'active',100 FROM p RETURNING id`,[businessId,barcode]);
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,20)",[businessId,locationId,variant.id]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'SCAN-1',50,20,20)`,[businessId,locationId,variant.id]);
      const role=(await sql.query("SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'",[businessId])).rows[0].id;
      async function station(n:number,platform="windows"){
        const credentials={email:randomUUID()+"@example.test",password:login.password};
        await api("users",{...credentials,fullName:"Counter "+n,roleIds:[role],locationIds:[locationId]});
        const terminal=(await api("terminals",{name:"Counter "+n})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...credentials,platform})).data.accessToken;
        assert.ok(token);
        const call=(data:unknown)=>api("auth/device/"+(platform==="windows"?"register":"android")+"/assist",data,token,terminal);
        let shift:number|undefined;
        if(platform==="windows"){
          const drawer=(await api("registers",{name:"Counter "+n})).data.id;
          const res=await api("registers/"+drawer+"/open",{openingCash:0},token,terminal);
          assert.equal(res.status,201,JSON.stringify(res.data));
          shift=res.data.id;
        }
        return {call,terminal,pay:(data:unknown)=>api("sales",data,token,terminal,shift)};
      }
      const a=await station(1),b=await station(2),phone=await station(3,"android"),other=await station(4,"android");
      const hold={action:"hold",id:randomUUID(),items:[{variantId:variant.id,uomConversionId:null,quantity:2}]};
      assert.equal((await phone.call({...hold,cash:100})).status,400);
      for(let i=0;i<2;i++)assert.equal((await phone.call(hold)).data.id,hold.id);
      assert.equal((await phone.call({...hold,items:[{...hold.items[0],quantity:1}]})).status,409);
      assert.equal((await other.call(hold)).status,409);
      const cmd={action:"claim",id:hold.id,revision:1};
      assert.equal((await phone.call(cmd)).status,400);
      assert.equal((await a.call({...cmd,revision:2})).status,409);
      const race=await Promise.all([a.call(cmd),b.call(cmd)]);
      assert.deepEqual(race.map(r=>r.status).sort(),[200,409],JSON.stringify(race));
      const [winner,loser]=race[0]!.status===200?[a,b]:[b,a];
      assert.equal((await loser.call({action:"list"})).data.length,0);
      const review={...cmd,action:"review",revision:2};
      assert.equal((await loser.call(review)).status,409);
      await sql.query("UPDATE product_variants SET selling_price=110 WHERE id=$1",[variant.id]);
      const q=await winner.call(review);
      assert.equal(q.data.total,220,JSON.stringify(q));
      assert.equal((await winner.call(review)).status,409);
      function order(q:any,quantity:number){
        return {saleDate:q.saleDate,customerId:null,items:[{variantId:variant.id,quantity,uomConversionId:null,unitPrice:0,discount:null}],
         reviewedTotal:q.total,vatPercent:0,discount:null,idempotencyKey:q.key,payments:[{method:"cash",amount:q.total,tendered:q.total}]};
      }
      const payment=order(q.data,2);
      assert.equal((await loser.pay(payment)).status,409);
      assert.equal((await winner.pay(order(q.data,1))).status,409);
      await sql.query("UPDATE product_variants SET selling_price=120 WHERE id=$1",[variant.id]);
      assert.equal((await winner.pay(payment)).status,409);
      const fresh=await winner.call({...review,revision:3});
      assert.equal(fresh.data.total,240);
      assert.equal((await winner.pay(payment)).status,409);
      const paid=await Promise.all([winner.pay(order(fresh.data,2)),winner.pay(order(fresh.data,2))]);
      assert.equal(paid[0]!.status,201,JSON.stringify(paid[0]!.data).slice(0,250));
      assert.equal(paid[0]!.data.sale.id,paid[1]!.data.sale.id);
      assert.equal((await winner.call({...review,revision:5})).status,409);
      const pair=(await a.call({action:"invite"})).data;
      const second=(await b.call({action:"invite"})).data;
      assert.equal((await phone.call({action:"pair",code:pair.code})).data.terminal,a.terminal);
      assert.equal((await other.call({action:"pair",code:pair.code})).status,409);
      assert.equal((await phone.call({action:"pair",code:second.code})).status,409);
      const scan={action:"scan",id:pair.id,event:randomUUID(),barcode};
      assert.equal((await other.call(scan)).status,403);
      const twice=await Promise.all([phone.call(scan),phone.call(scan)]);
      assert.equal(twice[0]!.data.quantity,1,JSON.stringify(twice));
      assert.deepEqual(twice[0],twice[1]);
      assert.equal((await phone.call({...scan,barcode:"000"})).status,409);
      assert.equal((await a.call({action:"list"})).data[0].lines[0].quantity,1);
      const scanQuote=await a.call({action:"review",id:pair.id,revision:twice[0]!.data.revision});
      assert.equal(scanQuote.data.total,120);
      assert.equal((await phone.call({...scan,event:randomUUID()})).status,409);
      assert.equal((await a.pay(order(scanQuote.data,1))).status,201);
      assert.deepEqual(await phone.call(scan),twice[0]);
      assert.equal((await phone.call({...scan,event:randomUUID()})).status,409);
      assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variant.id])).rows[0].quantity),17);
      assert.equal((await sql.query("SELECT FROM counter_baskets WHERE business_id=$1 AND state='paid'",[businessId])).rowCount,2);
      Object.assign(env,{androidHandoff:false,androidScanner:false});
      assert.equal((await phone.call({...hold,id:randomUUID()})).status,403);
      assert.equal((await a.call({action:"invite"})).status,403);
      assert.deepEqual(await phone.call(scan),twice[0]);
      assert.equal((await phone.call({action:"disconnect",id:pair.id})).data.disconnected,true);
      assert.equal((await phone.call(hold)).data.accepted,true);
      assert.equal((await a.pay(order(scanQuote.data,1))).status,201);
    }finally{Object.assign(env,flags)}
  });

  it("shares holds and reviewed draft quotations across web, Windows and Android without ringing a sale",async(t)=>{
    if(!(await sql.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name)
      return t.skip("Requires native-baskets-pilot.sql");
    const flags={androidReads:env.androidReads,androidCheckout:env.androidCheckout,windowsPilot:env.windowsPilot,nativeBaskets:env.nativeBaskets};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,nativeBaskets:true});
      await setCap(80);
      const route="auth/device/baskets";
      async function station(platform:string,credentials=login){
        const terminal=(await api("terminals",{name:"Basket "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...credentials,platform})).data.accessToken;
        assert.ok(token);
        return (body:unknown)=>api(route,body,token,terminal);
      }
      const win=await station("windows"),phone=await station("android");
      const v=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Basket tea','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,id,'hold-'||id,'active',12 FROM p RETURNING id`,[businessId])).rows[0].id;
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,12)",[businessId,locationId,v]);
      const items=[{variantId:v,quantity:2}];
      const menu={action:"menu"};
      const hold={action:"hold",key:randomUUID(),name:"Blue table",items};
      assert.equal((await phone({...hold,locationId:locationId+1})).status,400);
      assert.equal((await phone({...hold,items:[{...items[0],unitPrice:1}]})).status,400);
      const [first,replay]=await Promise.all([phone(hold),phone(hold)]);
      assert.equal(first.status,200,JSON.stringify(first.data));
      assert.deepEqual(first.data,replay.data);
      assert.equal((await phone({...hold,name:"Changed"})).status,409);
      assert.equal((await win(hold)).status,409);
      assert.deepEqual((await phone(menu)).data.waiting,first.data);
      assert.equal((await win({action:"ack",key:hold.key})).status,409);
      assert.equal((await phone({action:"ack",key:hold.key})).status,200);
      assert.equal((await phone(hold)).status,409);
      const id=first.data.id;
      assert.ok((await api("held-sales")).data.some((r:any)=>r.id===id));
      assert.equal((await win(menu)).data.holds.find((r:any)=>r.id===id).compatibility,"shared");
      const take={action:"retrieve",id,key:randomUUID()};
      const [one,two]=await Promise.all([win(take),phone({...take,key:randomUUID()})]);
      assert.deepEqual([one.status,two.status].sort(),[200,409]);
      const winner=one.status===200?win:phone;
      const result=(await winner(menu)).data.waiting;
      assert.equal(result.items[0].quantity,2);
      assert.deepEqual((await winner({...take,key:result.key})).data,result);
      await winner({action:"ack",key:result.key});
      assert.equal((await api("held-sales")).data.some((r:any)=>r.id===id),false);
      const webHold=await api("held-sales",{name:"From browser",items:[{...items[0],productName:"Browser tea"}]});
      assert.equal(webHold.status,201,JSON.stringify(webHold.data));
      const browserPack=await api("held-sales",{name:"Web pack",items:[{...items[0],productName:"Browser pack",uomConversionId:1,enteredQuantity:2}]});
      assert.equal(browserPack.status,201,JSON.stringify(browserPack));
      for(const client of [win,phone]){
        assert.equal((await client(menu)).data.holds.find((r:any)=>r.id===browserPack.data.id).compatibility,"web");
        assert.equal((await client({...take,id:browserPack.data.id,key:randomUUID()})).status,409);
      }
      assert.ok((await api("held-sales")).data.some((r:any)=>r.id===browserPack.data.id));
      const restored=await phone({...take,id:webHold.data.id,key:randomUUID()});
      assert.equal(restored.data.items[0].productName,"Basket tea");
      await phone({action:"ack",key:restored.data.key});
      const protectedHold=await api("held-sales",{name:"Adjusted",items:[{...items[0],productName:"Adjusted",discount:{type:"fixed",value:1}}]});
      assert.equal((await win({...take,id:protectedHold.data.id,key:randomUUID()})).status,400);
      assert.ok((await api("held-sales")).data.some((r:any)=>r.id===protectedHold.data.id));
      await sql.query("UPDATE held_sales SET expires_at=now()-interval '1 minute' WHERE id=$1",[protectedHold.data.id]);
      assert.equal((await win({...take,id:protectedHold.data.id,key:randomUUID()})).status,409);
      const input={items,customerId:null,notes:"Valid at this branch"};
      const preview=await win({action:"review",...input});
      assert.equal(preview.status,200,JSON.stringify(preview.data));
      assert.equal(preview.data.total,24);
      const quote={action:"quote",key:randomUUID(),...input,review:preview.data.review};
      assert.equal((await phone(quote)).status,409);
      await sql.query("UPDATE product_variants SET selling_price=13 WHERE id=$1",[v]);
      assert.equal((await win(quote)).status,409);
      quote.review=(await win({action:"review",...input})).data.review;
      const saved=await win(quote);
      assert.equal(saved.status,200,JSON.stringify(saved.data));
      assert.deepEqual((await win(quote)).data,saved.data);
      await win({action:"ack",key:quote.key});
      await sql.query("UPDATE quotations SET terms='Payment within seven days' WHERE id=$1",[saved.data.id]);
      const detail=await phone({action:"detail",id:saved.data.id});
      assert.equal(detail.status,200,JSON.stringify(detail.data));
      assert.equal(detail.data.notes,"Payment within seven days\nNotes · Valid at this branch");
      assert.equal(detail.data.status,"draft");
      assert.equal(detail.data.total,26);
      assert.equal(detail.data.items[0].quantity,2);
      const send={action:"transition",key:randomUUID(),id:saved.data.id,version:detail.data.version,to:"sent"};
      assert.equal((await phone({...send,to:"converted"})).status,400);
      assert.equal((await phone(send)).data.status,"sent");
      assert.equal((await phone(send)).data.status,"sent");
      await phone({action:"ack",key:send.key});
      assert.equal((await win({...send,key:randomUUID(),to:"accepted"})).status,409);
      const current=(await win({action:"detail",id:saved.data.id})).data;
      const accept={...send,key:randomUUID(),version:current.version,to:"accepted"};
      assert.equal((await win(accept)).data.status,"accepted");
      await win({action:"ack",key:accept.key});
      const role=(await sql.query("INSERT INTO roles(business_id,name,slug) VALUES($1,'Basket cashier','basket-cashier') RETURNING id",[businessId])).rows[0].id;
      await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('pos.view','pos.create_sale','products.view','cash_register.view')",[role]);
      const staff={email:randomUUID()+"@example.test",password:login.password};
      assert.equal((await api("users",{...staff,fullName:"Basket cashier",roleIds:[role],locationIds:[locationId]})).status,201);
      const limited=await station("android",staff);
      assert.deepEqual((await limited(menu)).data.quotes,[]);
      assert.equal((await limited({action:"detail",id:saved.data.id})).status,403);
      assert.equal((await limited({action:"review",...input})).status,403);
      assert.equal((await limited(accept)).status,403);
      assert.equal((await api("quotations/"+saved.data.id)).status,200);
      const other=(await api("locations",{name:"Basket east"})).data.id;
      await sql.query("UPDATE quotations SET location_id=$1 WHERE id=$2",[other,saved.data.id]);
      assert.equal((await phone({action:"detail",id:saved.data.id})).status,404);
      assert.ok(!(await phone(menu)).data.quotes.some((r:any)=>r.id===saved.data.id));
      assert.equal((await sql.query("SELECT quantity::int AS n FROM inventory_stock WHERE variant_id=$1",[v])).rows[0].n,12);
      assert.equal((await sql.query("SELECT FROM sale_items WHERE variant_id=$1",[v])).rowCount,0);
      Object.assign(env,{nativeBaskets:false});
      assert.equal((await phone(menu)).status,403);
      assert.equal((await win(menu)).status,403);
    }finally{Object.assign(env,flags);}
  });

  for(const platform of ["windows","android"]) {
    it("honors reserved pricing through lost replies and catalog changes on "+platform,async t=>{
      if(!(await sql.query("SELECT to_regclass('android_offline_grants') AS name")).rows[0].name)
        return t.skip("Requires optional offline draft");
      const flags={...env};
      try {
        Object.assign(env,{windowsPilot:true,windowsOffline:true,androidReads:true,androidCheckout:true,
          androidOffline:true,nativeCash:true,nativePricing:true});
        await setCap(85);
        const terminal=(await api("terminals",{name:"Offline "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const d=device(terminal);
        const token=(await api("auth/device/login",{...d,code,...login,platform})).data.accessToken;
        const reg=(body:unknown)=>api("auth/device/operations",body,token,terminal);
        const drawer=(await api("registers",{name:"Offline "+platform})).data.id;
        const shiftId=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
        assert.ok(shiftId);
        const call=(path:string,body:unknown)=>api("auth/device/"+platform+"/"+path,body,token,terminal);
        const item=async(price:number)=>{
          const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Offers','active') RETURNING id)
            INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
            SELECT $1,p.id,'promo-'||p.id,'active',$2 FROM p RETURNING id`,[businessId,price])).rows[0].id;
          await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",[businessId,locationId,variantId]);
          await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
            VALUES($1,$2,$3,'PROMO-'||$3::int::text,5,10,10)`,[businessId,locationId,variantId]);
          return {variantId,quantity:1,uomConversionId:null};
        };
        const a=await item(100), b=await item(30);
        const offer=await api("promotions",{name:"Reserved pair "+platform,promoKind:"bundle",discountType:"fixed",discountValue:0,
          rule:{bundlePrice:110},isActive:true,components:[a,b].map(({variantId})=>({variantId,quantity:1}))});
        assert.equal(offer.status,201,JSON.stringify(offer));
        const key=randomUUID();
        const req={key,shiftId,pricingVersion:2,items:[a,b].map(({variantId,quantity})=>({variantId,quantity}))};
        assert.equal((await call("reserve",req)).status,403);
        await sql.query(`INSERT INTO android_offline_approvals(business_id,location_id,terminal_id,user_id,installation_id,approved_by,valid_until)
          VALUES($1,$2,$3,$4,$5,$4,now()+interval '4 minutes')`,[businessId,locationId,terminal,userId,d.installationId]);
        assert.equal((await call("reserve",{...req,discount:5})).status,400);
        const wrong=platform==="windows"?"android":"windows";
        assert.equal((await api("auth/device/"+wrong+"/reserve",req,token,terminal)).status,403);
        await sql.query("UPDATE pricing_promotions SET usage_limit=2 WHERE id=$1",[offer.data.id]);
        assert.equal((await call("reserve",req)).status,400);
        await sql.query("UPDATE pricing_promotions SET usage_limit=NULL WHERE id=$1",[offer.data.id]);
        const reserved=await call("reserve",req);
        assert.equal(reserved.status,200,JSON.stringify(reserved));
        const {priceRef,issued,poisha,savings,subtotal,offers}=reserved.data;
        assert.ok(priceRef);
        assert.equal(reserved.data.frozen,undefined);
        assert.deepEqual([subtotal,savings,poisha,offers[0].amount],[13000,2000,11000,2000]);
        await sql.query("UPDATE product_variants SET selling_price=175 WHERE id=$1",[a.variantId]);
        await sql.query(`WITH t AS (INSERT INTO tax_rates(business_id,name,rate,is_inclusive,is_active)
          VALUES($2,'After reservation '||$3,10,false,true) RETURNING id)
          INSERT INTO product_taxes(product_id,tax_rate_id)
          SELECT v.product_id,t.id FROM product_variants v,t WHERE v.id=$1`,[a.variantId,businessId,platform]);
        await sql.query("UPDATE pricing_promotions SET is_active=false WHERE business_id=$1 AND name=$2",[businessId,"Reserved pair "+platform]);
        const recovered=(await call("recover",req)).data;
        assert.equal(recovered.priceRef,priceRef);
        assert.equal(recovered.poisha,poisha);
        assert.equal(recovered.frozen,undefined);
        const payment={key,priceRef,total:poisha,cash:12000,at:issued};
        assert.equal((await call("upload",{...payment,priceRef:randomUUID()})).status,400);
        assert.equal((await call("upload",{...payment,total:1})).status,400);
        Object.assign(env,{androidOffline:false,windowsOffline:false,nativePricing:false});
        const first=await call("upload",payment);
        assert.equal(first.status,200,JSON.stringify(first));
        assert.equal(first.data.total,11000);
        assert.equal(first.data.change,1000);
        assert.deepEqual((await call("upload",payment)).data,first.data);
        const ack={key,saleId:first.data.saleId};
        for(let i=0;i<2;i++)assert.equal((await call("resolve",ack)).data.state,"confirmed");
        assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[a.variantId])).rows[0].quantity),9);
        const closed=await reg({action:"close",shiftId,amount:110,key:randomUUID()});
        assert.equal(closed.status,200,JSON.stringify(closed));
      } finally {Object.assign(env,flags);}
    });
  }

  it("preserves adjusted holds and converts discounted quotations once across both platforms",async t=>{
    if(!(await sql.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name)
      return t.skip("Requires native-baskets-pilot.sql");
    const flags={...env};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,nativeBaskets:true,
        nativeConversion:true,nativeReceipts:true,nativeCash:true,nativePricing:true});
      await setCap(85);
      const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Draft tea','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,p.id,'draft-'||p.id,'active',100 FROM p RETURNING id`,[businessId])).rows[0].id;
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",[businessId,locationId,variantId]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'RC14-DRAFT',5,10,10)`,[businessId,locationId,variantId]);
      const register=async(platform:string)=>{
        const terminal=(await api("terminals",{name:"Draft "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...login,platform})).data.accessToken;
        const call=(body:unknown)=>api("auth/device/baskets",body,token,terminal);
        const reg=(body:unknown)=>api("auth/device/operations",body,token,terminal);
        const drawer=(await api("registers",{name:"Draft "+platform})).data.id;
        return {call,reg,drawer};
      };
      const windows=await register("windows"),android=await register("android");
      const items=[{variantId,quantity:1,discount:{type:"percentage",value:10}}];
      const couponCode="DRAFT14";
      assert.equal((await api("coupons",{code:couponCode,discountType:"fixed",value:7})).status,201);
      for(const [from,to,useCoupon] of [[windows,android,true],[android,windows,false]] as const){
        const pricing=useCoupon?{couponCode}:{discount:{type:"fixed",value:5}};
        const total=useCoupon?83:85;
        const hold={action:"hold",key:randomUUID(),name:"Window",items,...pricing};
        const created=await from.call(hold);
        assert.equal(created.status,200,JSON.stringify(created));
        assert.deepEqual((await from.call(hold)).data,created.data);
        await from.call({action:"ack",key:hold.key});
        const take={action:"retrieve",key:randomUUID(),id:created.data.id};
        Object.assign(env,{nativePricing:false});
        assert.ok([400,403].includes((await to.call(take)).status));
        Object.assign(env,{nativePricing:true});
        const restored=await to.call(take);
        assert.equal(restored.data.items[0].discount.value,10);
        assert.equal(useCoupon?restored.data.couponCode:restored.data.discount.value,useCoupon?couponCode:5);
        assert.deepEqual((await to.call({action:"menu"})).data.waiting,restored.data);
        await to.call({action:"ack",key:take.key});
        const draft={items,customerId:null,notes:"Review",...pricing};
        const preview=await to.call({action:"review",...draft});
        assert.equal(preview.status,200,JSON.stringify(preview));
        assert.equal(preview.data.total,total);
        assert.equal(preview.data.savings,100-total);
        const quote={action:"quote",...draft,review:preview.data.review,key:randomUUID()};
        assert.equal((await to.call({...quote,items:[{...items[0],quantity:2}]})).status,409);
        const saved=await to.call(quote);
        assert.equal(saved.status,200,JSON.stringify(saved));
        const id=saved.data.id;
        assert.equal(saved.data.pricingSnapshot,undefined);
        assert.deepEqual((await to.call(quote)).data,saved.data);
        assert.deepEqual((await to.call({action:"menu"})).data.waiting,saved.data);
        await to.call({action:"ack",key:quote.key});
        const detail=async()=>(await from.call({action:"detail",id})).data;
        assert.equal((await detail()).discount,100-total);
        const accepted=await from.call({action:"transition",key:randomUUID(),id,version:(await detail()).version,to:"accepted"});
        await from.call({action:"ack",key:accepted.data.key});
        assert.equal((await api("quotations/"+id+"/convert",{payments:[{method:"cash",amount:total}]})).status,409);
        const shiftId=(await from.reg({action:"open",drawer:from.drawer,amount:0,key:randomUUID()})).data.shiftId;
        const payment={action:"convert",id,version:(await detail()).version,total,key:randomUUID(),shiftId};
        if(useCoupon){
          await sql.query("UPDATE coupons SET is_active=false WHERE business_id=$1 AND code=$2",[businessId,couponCode]);
          assert.equal((await from.call(payment)).status,400);
          assert.equal((await detail()).status,"accepted");
          await sql.query("UPDATE coupons SET is_active=true WHERE business_id=$1 AND code=$2",[businessId,couponCode]);
        }
        const paid=await from.call(payment);
        assert.equal(paid.status,200,JSON.stringify(paid));
        assert.deepEqual((await from.call(payment)).data,paid.data);
        const receipt=await from.call({action:"receipt",id:paid.data.saleId});
        assert.equal(receipt.data.discount,100-total);
        await from.call({action:"ack",key:payment.key});
        const close=await from.reg({action:"close",shiftId,amount:total,key:randomUUID()});
        assert.equal(close.data.difference,0,JSON.stringify(close));
      }
      assert.equal((await sql.query("SELECT used_count FROM coupons WHERE business_id=$1 AND code=$2",[businessId,couponCode])).rows[0].used_count,1);
      assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variantId])).rows[0].quantity),8);
      const stock=async()=>Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variantId])).rows[0].quantity);
      const weighed=[{variantId,quantity:0.375}];
      const firstHold={action:"hold",name:"Tea by weight",key:randomUUID(),items:weighed};
      Object.assign(env,{nativeAdvanced:true});
      assert.equal((await windows.call(firstHold)).status,400);
      await sql.query("UPDATE product_variants SET sold_by_weight=true,selling_price=99.99 WHERE id=$1",[variantId]);
      Object.assign(env,{nativeAdvanced:false});
      assert.equal((await windows.call(firstHold)).status,400);
      Object.assign(env,{nativeAdvanced:true});
      assert.equal((await windows.call({...firstHold,items:[{variantId,quantity:0.3751}]})).status,400);
      for(const [from,to,discount] of [[windows,android,0],[android,windows,5]] as const){
        const key=randomUUID();
        const held=await from.call({...firstHold,key});
        assert.equal(held.status,200,JSON.stringify(held));
        await from.call({action:"ack",key});
        const take={action:"retrieve",id:held.data.id,key:randomUUID()};
        Object.assign(env,{nativeAdvanced:false});
        assert.equal((await to.call(take)).status,400);
        Object.assign(env,{nativeAdvanced:true});
        const restored=await to.call(take);
        assert.equal(restored.data.items[0].quantity,0.375);
        assert.equal(restored.data.items[0].soldByWeight,true);
        assert.deepEqual((await to.call(take)).data,restored.data);
        await to.call({action:"ack",key:take.key});
        const draft={items:weighed,customerId:null,notes:"Weighed",...(discount && {discount:{type:"fixed",value:discount}})};
        const preview=await to.call({action:"review",...draft});
        assert.equal(preview.status,200,JSON.stringify(preview));
        const total=37.5-discount;
        assert.equal(preview.data.total,total);
        const quote={action:"quote",key:randomUUID(),...draft,review:preview.data.review};
        assert.equal((await to.call({...quote,items:[{variantId,quantity:0.5}]})).status,409);
        const saved=await to.call(quote);
        assert.equal(saved.status,200,JSON.stringify(saved));
        const id=saved.data.id;
        await to.call({action:"ack",key:quote.key});
        const detail=async()=>(await from.call({action:"detail",id})).data;
        assert.equal((await detail()).items[0].quantity,0.375);
        const accepted=await from.call({action:"transition",key:randomUUID(),id,version:(await detail()).version,to:"accepted"});
        await from.call({action:"ack",key:accepted.data.key});
        const shiftId=(await from.reg({action:"open",drawer:from.drawer,amount:0,key:randomUUID()})).data.shiftId;
        const pay={action:"convert",shiftId,id,key:randomUUID(),version:(await detail()).version,total};
        Object.assign(env,{nativeAdvanced:false});
        assert.equal((await from.call(pay)).status,400);
        Object.assign(env,{nativeAdvanced:true});
        assert.equal(await stock(),discount?7.625:8);
        const paid=await from.call(pay);
        assert.equal(paid.status,200,JSON.stringify(paid));
        assert.deepEqual((await from.call(pay)).data,paid.data);
        const receipt=await from.call({action:"receipt",id:paid.data.saleId});
        assert.equal(receipt.data.items[0].unitPrice,99.99);
        assert.equal(receipt.data.items[0].quantity,0.375);
        assert.equal(receipt.data.total,total);
        await from.call({action:"ack",key:pay.key});
        assert.equal((await from.reg({action:"close",shiftId,amount:total,key:randomUUID()})).data.difference,0);
      }
      assert.equal(await stock(),7.25);
    } finally {Object.assign(env,flags)}
  });

  it("round trips advanced holds and delivery quotations with verified stock across both registers",async t=>{
    if(!(await sql.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name)
      return t.skip("Requires native-baskets-pilot.sql");
    const flags={...env};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,nativeBaskets:true,
        nativeConversion:true,nativeReceipts:true,nativeCash:true,nativePricing:true,nativeAdvanced:true,
        nativeDelivery:true,androidTracking:true,windowsTracking:true});
      await setCap(85);
      const station=async(platform:string)=>{
        const terminal=(await api("terminals",{name:"Advanced "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...login,platform})).data.accessToken;
        const call=(body:unknown)=>api("auth/device/baskets",body,token,terminal);
        const reg=(body:unknown)=>api("auth/device/operations",body,token,terminal);
        const drawer=(await api("registers",{name:"Advanced "+platform})).data.id;
        return {call,reg,drawer,read:(path:string)=>api(path,undefined,token,terminal)};
      };
      const windows=await station("windows"),phone=await station("android");
      const product=async(kind:string)=>{
        const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status,tracking_type)
            VALUES($1,'Selected '||$2::text,'active',$3) RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
            SELECT $1,id,'adv-'||id,'active',10 FROM p RETURNING id`,[businessId,kind,kind])).rows[0].id;
        await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,4)",[businessId,locationId,variantId]);
        const lot=(await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
          VALUES($1,$2,$3,'Lot-'||$3::int,3,4,4,current_date+90) RETURNING id`,[businessId,locationId,variantId])).rows[0].id;
        return {variantId,lot};
      };
      const ordinary=await product("none");
      const pack=(await sql.query(`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
        VALUES($1,'Gift carton','ct21') RETURNING id)
        INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
        SELECT $1,v.product_id,v.id,u.id,3,27 FROM product_variants v,u WHERE v.id=$2 RETURNING id`,
        [businessId,ordinary.variantId])).rows[0].id;
      const unitPath="variant/"+ordinary.variantId+"/sell-units";
      assert.equal((await windows.read(unitPath)).status,200);
      assert.equal((await phone.read(unitPath)).status,403);
      assert.equal((await windows.read(unitPath.replace("sell-units","purchase-units"))).status,401);
      Object.assign(env,{nativeAdvanced:false});
      assert.equal((await windows.read(unitPath)).status,401);
      Object.assign(env,{nativeAdvanced:true});
      for(const [from,to] of [[windows,phone],[phone,windows]] as const){
        const unit={variantId:ordinary.variantId,quantity:1,uomConversionId:pack,conversionFactor:3,
          priceOverride:{unitPrice:25.55,reason:"Carton price"}};
        const hold={action:"hold",key:randomUUID(),packs:true,name:"Carton",items:[unit,{variantId:unit.variantId,quantity:1}]};
        assert.equal((await from.call({...hold,items:[{...unit,quantity:1.5}]})).status,400);
        assert.equal((await from.call({...hold,items:[{...unit,conversionFactor:4}]})).status,409);
        const saved=await from.call(hold);
        assert.equal(saved.status,200,JSON.stringify(saved));
        await from.call({action:"ack",key:hold.key});
        const old={action:"menu",advanced:true,handoff:true};
        const compatible=await to.call({...old,packs:true});
        assert.equal(compatible.data.holds.find((r:any)=>r.id===saved.data.id).compatibility,"installed");
        assert.ok(!(await to.call(old)).data.holds.some((h:any)=>h.id===saved.data.id));
        const get={action:"retrieve",key:randomUUID(),id:saved.data.id,advanced:true};
        assert.equal((await to.call(get)).status,403);
        const resume={...get,packs:true};
        await sql.query("UPDATE product_unit_conversions SET conversion_factor=4 WHERE id=$1",[pack]);
        assert.equal((await to.call(resume)).status,409);
        await sql.query("UPDATE product_unit_conversions SET conversion_factor=3 WHERE id=$1",[pack]);
        const opened=await to.call(resume);
        assert.equal(opened.status,200,JSON.stringify(opened));
        assert.equal(opened.data.items[0].unit,"ct21");
        assert.deepEqual(opened.data.items[0].priceOverride,unit.priceOverride);
        assert.equal(opened.data.items[1].priceOverride,undefined);
        assert.equal(opened.data.items[0].conversionFactor,3);
        assert.equal(opened.data.items[1].uomConversionId,undefined);
        assert.equal((await to.call(old)).status,403);
        assert.deepEqual((await to.call(resume)).data,opened.data);
        await sql.query("UPDATE product_unit_conversions SET is_sale_enabled=false WHERE id=$1",[pack]);
        assert.equal((await to.call({action:"ack",key:get.key})).status,409);
        await sql.query("UPDATE product_unit_conversions SET is_sale_enabled=true WHERE id=$1",[pack]);
        assert.equal((await to.call({action:"ack",key:get.key})).status,200);
      }
      // One product, two selling units. A non-divisible carton price must
      // remain the entered price on the quotation, invoice and stock ledger.
      const resize=async(factor:number,price:number)=>sql.query(
        "UPDATE product_unit_conversions SET conversion_factor=$2,sale_price=$3 WHERE id=$1",[pack,factor,price]);
      await resize(3,26.99);
      const carton={variantId:ordinary.variantId,quantity:1,uomConversionId:pack,conversionFactor:3};
      const mixed={packs:true,customerId:null,notes:"RC22",items:[carton,{variantId:ordinary.variantId,quantity:1}]};
      const review={action:"review",...mixed};
      const overridden={...carton,priceOverride:{unitPrice:25.55,reason:"Approved pack price"}};
      assert.equal((await phone.call({...review,items:[{...overridden,priceOverride:{unitPrice:25,reason:" "}}]})).status,400);
      const manualPreview=await phone.call({...review,items:[overridden,mixed.items[1]]});
      assert.equal(manualPreview.data.total,35.55,JSON.stringify(manualPreview));
      assert.equal(manualPreview.data.packages[0].price,25.55);
      assert.equal((await windows.call({...review,packs:undefined})).status,403);
      assert.equal((await windows.call({...review,items:[carton,carton]})).status,400);
      assert.equal((await windows.call({...review,items:[{...carton,quantity:0.5}]})).status,400);
      const preview=await windows.call(review);
      assert.equal(preview.status,200,JSON.stringify(preview));
      assert.equal(preview.data.total,36.99);
      assert.equal(preview.data.packages[0].factor,3);
      const save={action:"quote",...mixed,key:randomUUID(),review:preview.data.review};
      await resize(3,28);
      assert.equal((await windows.call(save)).status,409);
      await resize(3,26.99);
      const draftPack=await windows.call(save);
      assert.equal(draftPack.status,200,JSON.stringify(draftPack));
      await windows.call({action:"ack",key:save.key});
      const packId=draftPack.data.id;
      const openPack=async()=>(await phone.call({action:"detail",id:packId})).data;
      const doc=await openPack();
      assert.equal(doc.packaged,true);
      assert.match(doc.items[0].name,/ct21 × 3/);
      assert.deepEqual(doc.items.map((i:any)=>[i.quantity,i.price]),[[1,26.99],[1,10]]);
      const sentPack=await phone.call({action:"transition",id:packId,key:randomUUID(),version:doc.version,to:"sent"});
      await phone.call({action:"ack",key:sentPack.data.key});
      const till=(await phone.reg({action:"open",drawer:phone.drawer,amount:0,key:randomUUID()})).data.shiftId;
      const settle={action:"convert",advanced:true,packs:true,id:packId,shiftId:till,total:36.99,
        version:(await openPack()).version,key:randomUUID()};
      assert.equal((await api("quotations/"+packId+"/convert",{payments:[{method:"cash",amount:36.99}]})).status,409);
      assert.equal((await phone.call({...settle,packs:undefined})).status,409);
      await resize(4,26.99);
      assert.equal((await phone.call(settle)).status,409);
      await resize(3,26.99);
      const paidPack=await phone.call(settle);
      assert.equal(paidPack.status,200,JSON.stringify(paidPack));
      assert.deepEqual((await phone.call(settle)).data,paidPack.data);
      await phone.call({action:"ack",key:settle.key});
      const receiptPack=(await phone.call({action:"receipt",id:paidPack.data.saleId})).data;
      assert.ok(receiptPack.items.some((i:any)=>i.unit==="ct21" && i.quantity===1 && i.unitPrice===26.99));
      assert.equal(Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE id=$1",[ordinary.lot])).rows[0].quantity_remaining),0);
      assert.equal((await phone.reg({action:"close",shiftId:till,key:randomUUID(),amount:36.99})).data.difference,0);
      const batch=await product("batch"),serial=await product("serial");
      await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT $1,$2,$3,$4,'ADV-'||i,'in_stock' FROM generate_series(1,2) i`,[businessId,locationId,serial.variantId,serial.lot]);
      const zoneId=(await sql.query(`WITH shop AS (
        INSERT INTO storefronts(business_id,name,subdomain,theme_id)
        VALUES($1,'Delivery test',$2,'fashion-aura') RETURNING id)
        INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate)
        SELECT id,'Local','{Local}',10 FROM shop RETURNING id`,
        [businessId,"advanced-"+randomUUID().slice(0,10)])).rows[0].id;
      const rate=(n:number)=>sql.query("UPDATE storefront_delivery_zones SET rate=$2 WHERE id=$1",[zoneId,n]);
      Object.assign(env,{nativeSplit:true,nativeDue:true,nativeCustomerPayments:true});
      const customerId=(await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Split buyer','01700000202') RETURNING id",[businessId])).rows[0].id;
      await sql.query("INSERT INTO loyalty_programs(business_id,is_active,earn_rate,redeem_value,min_redemption_points) VALUES($1,true,0,2,1)",[businessId]);
      t.after(async()=>{await sql.query("DELETE FROM loyalty_programs WHERE business_id=$1",[businessId]);});
      await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,10,'manual')",[businessId,customerId]);
      await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,5,'manual')",[businessId,customerId]);
      await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,5,5)",[businessId,customerId]);
      for(const [from,to,sn] of [[windows,phone,"ADV-1"],[phone,windows,"ADV-2"]] as const){
        const change=(status:string)=>sql.query("UPDATE serial_numbers SET status=$1 WHERE variant_id=$2 AND serial_number=$3",[status,serial.variantId,sn]);
        const selected={variantId:batch.variantId,quantity:1,batchId:batch.lot,priceOverride:{unitPrice:8,reason:"Price match"}};
        const numbered={variantId:serial.variantId,quantity:1,serialNumbers:[sn]};
        const items=[numbered,selected];
        const hold={action:"hold",key:randomUUID(),name:"Stock",items};
        assert.equal((await from.call({...hold,items:[{...selected,batchId:serial.lot}]})).status,409);
        assert.equal((await from.call({...hold,items:[{...numbered,quantity:2,serialNumbers:[sn,sn]}]})).status,400);
        const saved=await from.call(hold);
        assert.equal(saved.status,200,JSON.stringify(saved));
        await from.call({action:"ack",key:hold.key});
        assert.equal((await api("held-sales")).data.some((x:any)=>x.id===saved.data.id),false);
        const request={action:"retrieve",key:randomUUID(),id:saved.data.id};
        assert.equal((await to.call(request)).status,400);
        const take={...request,advanced:true};
        await change("reserved");
        assert.equal((await to.call(take)).status,409);
        await change("in_stock");
        const result=await to.call(take);
        assert.equal(result.status,200,JSON.stringify(result));
        assert.deepEqual(result.data.items[0].serialNumbers,[sn]);
        assert.equal(result.data.items[1].batchId,batch.lot);
        assert.deepEqual(result.data.items[1].priceOverride,selected.priceOverride);
        assert.deepEqual((await to.call(take)).data,result.data);
        await to.call({action:"ack",key:take.key});
        const draft={items,customerId,notes:"Deliver",charges:[{label:"Packing",amount:5}],
          delivery:{zoneId,phone:"01700000000",name:"Test buyer",address:"Lab street"}};
        const deliveryHold={...hold,handoff:true,key:randomUUID(),customerId,delivery:draft.delivery,charges:draft.charges};
        const held=await from.call(deliveryHold);
        assert.equal(held.status,200,JSON.stringify(held));
        await from.call({action:"ack",key:deliveryHold.key});
        const menu={action:"menu",advanced:true,handoff:true};
        assert.equal((await to.call({action:"menu",advanced:true})).data.holds.some((h:any)=>h.id===held.data.id),false);
        assert.ok(!JSON.stringify((await to.call(menu)).data).includes("Lab street"));
        const resume={...take,id:held.data.id,key:randomUUID()};
        assert.equal((await to.call(resume)).status,403);
        const capable={...resume,handoff:true};
        await sql.query("UPDATE storefront_delivery_zones SET is_active=false WHERE id=$1",[zoneId]);
        assert.equal((await to.call(capable)).status,409);
        await sql.query("UPDATE storefront_delivery_zones SET is_active=true WHERE id=$1",[zoneId]);
        const handoff=await to.call(capable);
        assert.equal(handoff.status,200,JSON.stringify(handoff));
        assert.deepEqual(handoff.data.delivery,draft.delivery);
        assert.equal(handoff.data.customer.id,customerId);
        assert.deepEqual(handoff.data.charges,draft.charges);
        assert.deepEqual((await to.call(menu)).data.waiting,handoff.data);
        Object.assign(env,{nativeDelivery:false});
        assert.equal((await to.call(menu)).status,403);
        assert.equal((await to.call(capable)).status,403);
        Object.assign(env,{nativeDelivery:true});
        await to.call({action:"ack",key:capable.key});
        const review=await to.call({action:"review",...draft});
        assert.equal(review.status,200,JSON.stringify(review));
        assert.equal(review.data.deliveryFee,10);
        assert.equal(review.data.total,33);
        const quote={action:"quote",...draft,key:randomUUID(),review:review.data.review};
        assert.equal((await to.call({...quote,delivery:{...draft.delivery,address:"Other address"}})).status,409);
        const savedQuote=await to.call(quote);
        assert.equal(savedQuote.status,200,JSON.stringify(savedQuote));
        await to.call({action:"ack",key:quote.key});
        const id=savedQuote.data.id;
        const detail=async()=>(await from.call({action:"detail",id})).data;
        const info=await detail();
        assert.equal(info.total,33);
        assert.equal(info.deliveryFee,10);
        assert.deepEqual(info.charges,draft.charges);
        assert.equal(info.notes,draft.notes);
        assert.ok(!JSON.stringify(info).includes("Lab street"));
        const accepted=await from.call({action:"transition",key:randomUUID(),id,version:info.version,to:"accepted"});
        await from.call({action:"ack",key:accepted.data.key});
        const shiftId=(await from.reg({action:"open",drawer:from.drawer,amount:0,key:randomUUID()})).data.shiftId;
        const payment=from===windows?{method:"store_credit",cash:23}:{method:"loyalty_points",cash:23,points:5};
        const pay={action:"convert",advanced:true,id,version:(await detail()).version,total:33,key:randomUUID(),shiftId,payment};
        assert.equal(info.linkedCustomer,true);
        assert.equal((await from.call({...pay,payment:{method:"card",cash:23}})).status,400);
        assert.equal((await from.call({...pay,payment:{...payment,cash:33}})).status,403);
        Object.assign(env,{nativeSplit:false});
        assert.equal((await from.call(pay)).status,403);
        Object.assign(env,{nativeSplit:true});
        if(from===phone) assert.equal((await from.call({...pay,payment:{...payment,points:4}})).status,409);
        await rate(20);
        assert.equal((await from.call(pay)).status,409);
        await rate(10);
        await change("reserved");
        assert.equal((await from.call(pay)).status,409);
        await change("in_stock");
        assert.equal((await detail()).status,"accepted");
        const paid=await from.call(pay);
        assert.equal(paid.status,200,JSON.stringify(paid));
        assert.deepEqual((await from.call(pay)).data,paid.data);
        const receipt=(await from.call({action:"receipt",id:paid.data.saleId})).data;
        assert.deepEqual(paid.data.payment,payment);
        assert.equal((await from.call({...pay,payment:{...payment,cash:20}})).status,409);
        assert.ok(receipt.payments.some((p:any)=>p.method===payment.method && p.amount===10));
        assert.equal(receipt.deliveryFee,10);
        assert.equal(receipt.charges,5);
        assert.ok(receipt.items.some((i:any)=>i.overridden && i.unitPrice===8));
        assert.ok(receipt.items.some((i:any)=>i.serials.includes(sn)));
        await from.call({action:"ack",key:pay.key});
        const dueDraft={...draft,items:[selected]};
        const check=await to.call({action:"review",...dueDraft});
        const second=await to.call({action:"quote",...dueDraft,key:randomUUID(),review:check.data.review});
        await to.call({action:"ack",key:second.data.key});
        const dueDetail=async()=>(await from.call({action:"detail",id:second.data.id})).data;
        const sent=await from.call({action:"transition",key:randomUUID(),id:second.data.id,version:(await dueDetail()).version,to:"sent"});
        await from.call({action:"ack",key:sent.data.key});
        const due={...pay,id:second.data.id,key:randomUUID(),version:(await dueDetail()).version,total:23,payment:{method:"due",cash:3}};
        const attempts=await Promise.all([from.call(due),from.call(due)]);
        assert.equal(attempts[0].status,200,JSON.stringify(attempts));
        assert.deepEqual(attempts[0].data,attempts[1].data);
        const invoice=(await from.call({action:"receipt",id:attempts[0].data.saleId})).data;
        assert.equal(invoice.due,20);
        await from.call({action:"ack",key:due.key});
        assert.equal((await from.reg({action:"close",shiftId,amount:26,key:randomUUID()})).data.difference,0);
      }
      for(const v of [batch,serial])
        assert.equal(Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE id=$1",[v.lot])).rows[0].quantity_remaining),v===batch?0:2);
    } finally {Object.assign(env,flags)}
  });

  it("converts exactly once on both registers and validates installed stock selections and receipt history",async(t)=>{
    if(!(await sql.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name)
      return t.skip("Requires native-baskets-pilot.sql");
    const flags={receiptWebOrigin:env.receiptWebOrigin,androidReads:env.androidReads,androidCheckout:env.androidCheckout,windowsPilot:env.windowsPilot,
      nativeBaskets:env.nativeBaskets,nativeConversion:env.nativeConversion,nativeReceipts:env.nativeReceipts,
      nativeCash:env.nativeCash,androidTracking:env.androidTracking,windowsTracking:env.windowsTracking,windowsCustomers:env.windowsCustomers};
    try {
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,nativeBaskets:true,
        nativeConversion:true,nativeReceipts:true,nativeCash:true,androidTracking:true});
      await setCap(85);
      async function product(kind:string){
        const v=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status,tracking_type)
            VALUES($1,'Pilot '||$2::text,'active',$3) RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
            SELECT $1,id,'pilot9-'||id,'active',10 FROM p RETURNING id`,[businessId,kind,kind])).rows[0].id;
        await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,8)",[businessId,locationId,v]);
        const lots=(await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
          SELECT $1,$2,$3,'Lot-'||i,3,4,4,current_date+CASE WHEN i=1 THEN -3 ELSE 90 END FROM generate_series(1,2) i RETURNING id`,[businessId,locationId,v])).rows;
        return {v,expired:lots[0].id,lot:lots[1].id};
      }
      const regular=await product("none"),batch=await product("batch"),serial=await product("serial");
      await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT $1,$2,$3,$4,'RC9-SN-'||i,'in_stock' FROM generate_series(1,2) i`,[businessId,locationId,serial.v,serial.lot]);
      for(const platform of ["windows","android"]){
        const terminal=(await api("terminals",{name:"Conversion "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...login,platform})).data.accessToken;
        assert.ok(token);
        const call=(cmd:unknown)=>api("auth/device/baskets",cmd,token,terminal);
        const reg=(cmd:unknown)=>api("auth/device/operations",cmd,token,terminal);
        const drawer=(await api("registers",{name:"Conversion "+platform})).data.id;
        const shiftId=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
        assert.ok(shiftId);
        const draft=await api("quotations",{customerId:null,items:[{quantity:1,unitPrice:10,variantId:regular.v}],vatPercent:0});
        const id=draft.data.id;
        assert.ok(id,JSON.stringify(draft));
        const detail=async()=>(await call({action:"detail",id})).data;
        const pay={action:"convert",id,version:(await detail()).version,total:10,key:randomUUID(),shiftId};
        assert.equal((await call(pay)).status,409);
        await sql.query("UPDATE quotations SET status='accepted' WHERE id=$1",[id]);
        pay.version=(await detail()).version;
        Object.assign(env,{nativeConversion:false});
        assert.equal((await call(pay)).status,403);
        Object.assign(env,{nativeConversion:true});
        await sql.query("UPDATE quotations SET valid_until=current_date-1 WHERE id=$1",[id]);
        assert.equal((await call(pay)).status,409);
        await sql.query("UPDATE quotations SET valid_until=NULL WHERE id=$1",[id]);
        await sql.query("UPDATE product_variants SET selling_price=12 WHERE id=$1",[regular.v]);
        assert.ok([400,409].includes((await call(pay)).status));
        await sql.query("UPDATE product_variants SET selling_price=10 WHERE id=$1",[regular.v]);
        assert.equal((await call({...pay,total:9})).status,409);
        assert.equal((await call({...pay,shiftId:shiftId+100})).status,409);
        assert.equal((await detail()).status,"accepted");
        const [sale,retry]=await Promise.all([call(pay),call(pay)]);
        assert.equal(sale.status,200,JSON.stringify(sale.data));
        assert.deepEqual(sale.data,retry.data);
        assert.equal((await detail()).saleId,sale.data.saleId);
        assert.equal((await call({action:"menu"})).data.waiting.invoice,sale.data.invoice);
        await call({action:"ack",key:pay.key});
        assert.equal((await call({...pay,key:randomUUID()})).status,409);
        assert.equal((await api("quotations/"+id+"/convert",{payments:[{method:"cash",amount:10}]})).status,409);
        const history=await call({action:"receipts",search:sale.data.invoice});
        assert.equal(history.data.items.length,1);
        assert.equal((await call({action:"receipts",search:sale.data.invoice,before:sale.data.saleId})).data.items.length,0);
        const copy=await call({action:"receipt",id:sale.data.saleId});
        assert.equal(copy.status,200,JSON.stringify(copy.data));
        assert.equal(copy.data.items.length,1);
        assert.equal(copy.data.customer,undefined);
        assert.equal((await call({action:"receipt",id:sale.data.saleId,locationId})).status,400);
        const branch=(await api("locations",{name:platform+" receipt isolation"})).data.id;
        const foreignId=(await sql.query(`INSERT INTO sales(business_id,location_id,cashier_user_id,invoice_number,
          subtotal,final_total) VALUES($1,$2,$3,$4,10,10) RETURNING id`,[businessId,branch,userId,"RC9-"+randomUUID()])).rows[0].id;
        assert.equal((await call({action:"receipt",id:foreignId})).status,404);
        assert.equal((await call({action:"receipts",search:"RC9-"})).data.items.length,0);
        // Calendar days use the shop timezone, not the phone or PostgreSQL host.
        const dateFilter={action:"receipts",search:sale.data.invoice,refund:"completed"};
        const day=(await sql.query(`SELECT to_char((purchase_date AT TIME ZONE 'UTC') AT TIME ZONE b.timezone,'YYYY-MM-DD') AS day
          FROM sales s JOIN businesses b ON s.business_id=b.id WHERE s.id=$1`,[sale.data.saleId])).rows[0].day;
        assert.equal((await call({...dateFilter,from:day,to:day})).data.items.length,1);
        assert.equal((await call({...dateFilter,to:"1999-01-01"})).data.items.length,0);
        assert.equal((await call({...dateFilter,refund:"partial"})).data.items.length,0);
        assert.equal((await call({...dateFilter,from:"2025-02-29"})).status,400);
        assert.equal((await call({...dateFilter,from:"2026-03-13",to:"2026-03-12"})).status,400);
        const link={action:"receiptLink",id:sale.data.saleId};
        Object.assign(env,{receiptWebOrigin:"http://localhost:5173"});
        assert.equal((await call(link)).status,403);
        Object.assign(env,{receiptWebOrigin:"https://pos.example.test"});
        assert.equal((await call({...link,id:foreignId})).status,404);
        assert.equal((await call({...link,url:"https://other.example.test"})).status,400);
        const shared=await call(link);
        assert.equal(shared.status,200);
        assert.match(shared.data.url,/^https:\/\/pos\.example\.test\/receipt\/t\/[a-f0-9]{48}$/);
        const ttl=Date.parse(shared.data.expiresAt)-Date.now();
        assert.ok(ttl>23*3600000 && ttl<=24*3600000);
        const {getPublicReceiptByToken,revokeReceiptShareLink}=await import("../services/receiptShare.js");
        const linkToken=shared.data.url.split("/").at(-1);
        assert.equal((await getPublicReceiptByToken(linkToken)).invoiceNumber,sale.data.invoice);
        await revokeReceiptShareLink(businessId,sale.data.saleId,null,userId,[locationId]);
        await assert.rejects(()=>getPublicReceiptByToken(linkToken));
        assert.equal(copy.data.total,10);
        Object.assign(env,{nativeReceipts:false});
        assert.equal((await call(link)).status,403);
        assert.equal((await call({action:"receipt",id:sale.data.saleId})).status,403);
        Object.assign(env,{nativeReceipts:true});
        if(platform==="android"){
          const phone=(path:string,cmd?:unknown)=>api("auth/device/android/"+path,cmd,token);
          const options={variantId:batch.v,kind:"batch",q:"",after:0};
          const pick=await phone("tracking",options);
          assert.equal((await phone("tracking",{...options,locationId:branch})).status,400);
          assert.ok(!(await phone("catalog?q=Pilot")).data.items.some((i:any)=>i.id===batch.v));
          assert.ok((await phone("catalog?q=Pilot&tracked=1")).data.items.some((i:any)=>i.id===batch.v && i.tracking==="batch"));
          assert.equal(pick.status,200,JSON.stringify(pick.data));
          assert.deepEqual(pick.data.items.map((r:any)=>r.id),[batch.lot]);
          const serials=await phone("tracking",{...options,variantId:serial.v,kind:"serial"});
          assert.equal(serials.data.items.length,2);
          const serialLine={variantId:serial.v,uomConversionId:null,quantity:2,serialNumbers:["RC9-SN-1","RC9-SN-2"]};
          const lotLine={variantId:batch.v,uomConversionId:null,quantity:1,batchId:batch.lot};
          const review=(items:unknown[])=>phone("quote",{shiftId,customerId:null,items});
          assert.equal((await review([{...lotLine,batchId:batch.expired}])).status,409);
          assert.equal((await review([{...lotLine,batchId:serial.lot}])).status,409);
          assert.equal((await review([{...serialLine,serialNumbers:["RC9-SN-1","RC9-SN-1"]}])).status,400);
          assert.equal((await review([{...serialLine,serialNumbers:["RC9-SN-1","bogus"]}])).status,409);
          const q=await review([lotLine,serialLine]);
          assert.equal(q.status,200,JSON.stringify(q.data));
          const proof={value:q.data.value,signature:q.data.signature,cash:30};
          await sql.query("UPDATE serial_numbers SET status='reserved' WHERE variant_id=$1 AND serial_number='RC9-SN-2'",[serial.v]);
          assert.ok([400,409].includes((await phone("pay",proof)).status));
          assert.equal((await sql.query("SELECT quantity_remaining::int AS n FROM inventory_batches WHERE id=$1",[batch.lot])).rows[0].n,4);
          await sql.query("UPDATE serial_numbers SET status='in_stock' WHERE variant_id=$1 AND serial_number='RC9-SN-2'",[serial.v]);
          const paid=await phone("pay",proof);
          assert.equal(paid.status,200,JSON.stringify(paid.data));
          assert.equal((await phone("pay",proof)).data.invoice,paid.data.invoice);
          assert.equal((await sql.query("SELECT FROM serial_numbers WHERE variant_id=$1 AND status='sold'",[serial.v])).rowCount,2);
          assert.equal((await sql.query("SELECT quantity_remaining::int AS n FROM inventory_batches WHERE id=$1",[batch.lot])).rows[0].n,3);
          Object.assign(env,{androidTracking:false});
          assert.equal((await phone("tracking",options)).status,403);
        }
        if(platform==="windows"){
          const lookup=(body:unknown)=>api("auth/device/register/lookup",body,token,terminal);
          const stock={action:"stock",kind:"batch",variantId:batch.v,q:"",after:0};
          Object.assign(env,{windowsTracking:false,windowsCustomers:false});
          assert.equal((await lookup(stock)).status,403);
          Object.assign(env,{windowsTracking:true,windowsCustomers:true});
          const page=await lookup(stock);
          assert.equal(page.status,200,JSON.stringify(page.data));
          assert.deepEqual(page.data.items.map((r:any)=>r.id),[batch.lot]);
          assert.equal((await lookup({...stock,locationId:branch})).status,400);
          assert.equal((await lookup({...stock,after:batch.lot})).data.items.length,0);
          assert.equal((await lookup({...stock,kind:"serial",variantId:serial.v,q:"sn-2"})).data.items.length,1);
          assert.equal((await api("auth/device/register/lookup",stock,token,terminal+1)).status,403);
          const customerId=(await sql.query("INSERT INTO customers (business_id,name,phone) VALUES($1,'RC10 Buyer','01700000093') RETURNING id",[businessId])).rows[0].id;
          const customer={action:"customer",customerId};
          const summary=await lookup(customer);
          assert.equal(summary.status,200,JSON.stringify(summary.data));
          assert.equal(summary.data.points,0);
          assert.equal(summary.data.storeCredit,0);
          assert.equal(summary.data.credit.outstanding,0);
          assert.equal(summary.data.phone,undefined);
          assert.equal((await lookup({...customer,customerId:2147483647})).status,404);
          const lot=await product("batch"),sn=await product("serial");
          await sql.query("INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status) VALUES($1,$2,$3,$4,'WIN-10','in_stock')",[businessId,locationId,sn.v,sn.lot]);
          const line={variantId:lot.v,quantity:1,unitPrice:10,discount:null,batchId:lot.lot};
          const tracked={variantId:sn.v,quantity:1,unitPrice:10,discount:null,serialNumbers:["WIN-10"]};
          const order={customerId,saleDate:new Date().toISOString(),discount:null,vatPercent:0,
            payments:[{method:"cash",amount:20}],reviewedTotal:20,idempotencyKey:randomUUID(),items:[line,tracked]};
          const sell=(body:unknown)=>api("sales",body,token,terminal,shiftId);
          const bad=async(items:unknown[])=>assert.ok([400,409].includes((await sell({...order,items})).status));
          await bad([{...line,batchId:lot.expired},tracked]);
          await bad([{...line,batchId:null},tracked]);
          await bad([{...line,batchId:batch.lot},tracked]);
          await bad([line,{...tracked,serialNumbers:["WIN-10","WIN-10"],quantity:2}]);
          await bad([line,{...tracked,serialNumbers:["unknown"]}]);
          Object.assign(env,{windowsTracking:false,windowsCustomers:false});
          assert.equal((await lookup(customer)).status,403);
          await bad(order.items);
          Object.assign(env,{windowsTracking:true,windowsCustomers:true});
          await sql.query("UPDATE serial_numbers SET status='reserved' WHERE variant_id=$1",[sn.v]);
          await bad(order.items);
          assert.equal((await sql.query("SELECT quantity_remaining::int AS n FROM inventory_batches WHERE id=$1",[lot.lot])).rows[0].n,4);
          await sql.query("UPDATE serial_numbers SET status='in_stock' WHERE variant_id=$1",[sn.v]);
          const paid=await sell(order);
          assert.equal(paid.status,201,JSON.stringify(paid.data));
          assert.equal((await sell(order)).data.sale.id,paid.data.sale.id);
          assert.equal((await lookup({...stock,kind:"serial",variantId:sn.v})).data.items.length,0);
          assert.equal((await sql.query("SELECT quantity_remaining::int AS n FROM inventory_batches WHERE id=$1",[lot.lot])).rows[0].n,3);
        }
        const close=await reg({action:"close",shiftId,amount:platform==="android"?40:30,key:randomUUID()});
        assert.equal(close.status,200,JSON.stringify(close.data));
        assert.equal(close.data.difference,0);
      }
    }finally{Object.assign(env,flags);}
  });

  it("reconciles connected register activity once on Android and Windows and fences missing operations",async(t)=>{
    if(!(await sql.query("SELECT to_regclass('native_register_operations') AS name")).rows[0].name)
      return t.skip("Requires optional native-register-pilot.sql on ezpos_test.");
    const flags={androidReads:env.androidReads,androidCheckout:env.androidCheckout,windowsPilot:env.windowsPilot,
      nativeCash:env.nativeCash,nativeCustomers:env.nativeCustomers,nativeCollections:env.nativeCollections};
    try{
      Object.assign(env,{androidReads:true,androidCheckout:true,windowsPilot:true,nativeCash:true,nativeCustomers:true,nativeCollections:true});
      await setCap(55);
      const path="auth/device/operations";
      async function station(platform:string,credentials=login){
        const terminal=(await api("terminals",{name:"Wave A "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...credentials,platform})).data.accessToken;
        assert.ok(token);
        return Object.assign((cmd:unknown)=>api(path,cmd,token,terminal),{terminal,token});
      }
      const cashier=(await sql.query("SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'",[businessId])).rows[0].id;
      const staff={email:randomUUID()+"@example.test",password:login.password};
      await api("users",{...staff,fullName:"Assistant",roleIds:[cashier],locationIds:[locationId]});
      const other=await station("android",staff);
      assert.equal((await api(path,{action:"status"})).status,401);
      for(const platform of ["android","windows"]){
        const call=await station(platform);
        const drawer=(await api("registers",{name:"Wave "+platform})).data.id;
        const open={action:"open",drawer,amount:100,key:randomUUID()};
        const first=await call(open);
        assert.equal(first.status,200,JSON.stringify(first));
        const shiftId=first.data.shiftId;
        assert.deepEqual(await call(open),first);
        const late={action:"cash_in",amount:10,note:"Float",shiftId,key:randomUUID()};
        assert.equal((await call({action:"recover",key:late.key})).data.action,"cancelled");
        assert.equal((await call(late)).status,409);
        const incoming={...late,key:randomUUID()};
        const twice=await Promise.all([call(incoming),call(incoming)]);
        assert.equal(twice[0]!.status,200,JSON.stringify(twice[0]));
        assert.deepEqual(twice[0],twice[1]);
        assert.equal((await call({...incoming,amount:70})).status,409);
        assert.equal((await other({action:"recover",key:incoming.key})).status,409);
        assert.equal((await other({...late,key:randomUUID()})).status,409);
        assert.equal((await call({...late,key:randomUUID(),amount:0.001})).status,400);
        assert.equal((await call({...late,key:randomUUID(),action:"cash_out",note:"Courier",amount:5})).status,200);
        const make={action:"customer",name:"Test "+platform,phone:platform==="android"?"01712345677":"01712345678",shiftId,key:randomUUID()};
        const created=await call(make);
        assert.equal(created.status,200,JSON.stringify(created));
        assert.deepEqual(await call(make),created);
        assert.equal((await call({...make,key:randomUUID()})).status,409);
        const customerId=created.data.customerId;
        const {rows:[sale]}=await sql.query(`INSERT INTO sales(business_id,location_id,customer_id,status,invoice_number,purchase_date,
          subtotal,final_total,due_amount,payment_status) VALUES($1,$2,$3,'completed',$4,now(),60,60,60,'unpaid') RETURNING id`,
          [businessId,locationId,customerId,"WAVE-"+platform]);
        const found=await call({action:"invoices",query:"WAVE-"+platform});
        assert.equal(found.data[0]?.balance,60,JSON.stringify(found));
        const collect={action:"collect",saleId:sale.id,customerId,shiftId,amount:40,balance:60,key:randomUUID()};
        assert.equal((await call({...collect,customerId:customerId+1})).status,409);
        assert.equal((await call({...collect,amount:61})).status,400);
        assert.equal((await other(collect)).status,409);
        const ops=[collect,{...collect,key:randomUUID()}];
        const results=await Promise.all(ops.map(call));
        assert.deepEqual(results.map(r=>r.status).sort(),[200,409],JSON.stringify(results));
        const i=results[0]!.status===200?0:1;
        assert.equal(results[i]!.data.remaining,20);
        assert.deepEqual(await call(ops[i]),results[i]);
        const receipt={action:"recover",key:ops[i]!.key};
        Object.assign(env,{nativeCollections:false});
        assert.deepEqual(await call(receipt),results[i]);
        assert.equal((await call({...collect,key:randomUUID(),balance:20,amount:20})).status,403);
        Object.assign(env,{nativeCollections:true});
        assert.equal((await sql.query("SELECT FROM sale_payments WHERE sale_id=$1",[sale.id])).rowCount,1);
        assert.equal((await sql.query("SELECT FROM register_transactions WHERE session_id=$1 AND reference_type='sale_payment'",[shiftId])).rowCount,1);
        assert.equal((await call({action:"status"})).data.shift.expectedCash,145);
        // Read back through the regular web endpoints with the owner's browser token.
        assert.equal((await api("sessions/current")).data.expectedCash,145);
        const ledger=await api("due-management/customers");
        assert.equal(ledger.status,200);
        assert.equal(ledger.data.find((row:{saleId:number})=>row.saleId===sale.id)?.outstandingAmount,20);
        await exerciseBatchCollection({call,other,api,sql,businessId,locationId,customerId,shiftId,platform,saleId:sale.id});
        const before=(await sql.query("SELECT approval_required,register_reconciliation_policy FROM pos_settings WHERE business_id=$1",[businessId])).rows[0];
        try{
          await sql.query(`INSERT INTO pos_settings(business_id,approval_required,register_reconciliation_policy)
            VALUES($1,'{"cash_movement":true}','{"blindClose":true}')
            ON CONFLICT(business_id) DO UPDATE SET approval_required=excluded.approval_required,
              register_reconciliation_policy=excluded.register_reconciliation_policy`,[businessId]);
          const restricted=(await call({action:"status"})).data;
          assert.equal(restricted.shift.expectedCash,null);
          assert.equal(restricted.approval,true);
          assert.equal(restricted.rights.cash,false);
          assert.equal((await call({...incoming,key:randomUUID()})).status,403);
        }finally{
          if(before) await sql.query("UPDATE pos_settings SET approval_required=$2,register_reconciliation_policy=$3 WHERE business_id=$1",
            [businessId,before.approval_required,before.register_reconciliation_policy]);
          else await sql.query("DELETE FROM pos_settings WHERE business_id=$1",[businessId]);
        }
        const close={action:"close",key:randomUUID(),shiftId,amount:169};
        const closed=await call(close);
        assert.equal(closed.data.difference,-1,JSON.stringify(closed));
        assert.deepEqual(await call(close),closed);
        const audit=await sql.query(`SELECT o.action FROM native_register_operations o JOIN audit_log a
          ON a.business_id=o.business_id AND a.request_id=o.op::text AND a.actor_user_id=o.user_id
          AND a.entity_id=o.shift_id AND a.action='register.native_'||o.action
          WHERE o.business_id=$1 AND o.shift_id=$2 ORDER BY o.action`,[businessId,shiftId]);
        assert.deepEqual(audit.rows.map(row=>row.action),["cash_in","cash_out","close","collect","collect","customer","open"]);
        assert.equal((await call({...late,key:randomUUID()})).status,409);
        Object.assign(env,{nativeCash:false,nativeCustomers:false,nativeCollections:false});
        assert.deepEqual(await call(receipt),results[i]);
        assert.equal((await call({...open,key:randomUUID()})).status,403);
        Object.assign(env,{nativeCash:true,nativeCustomers:true,nativeCollections:true});
        await qualifyRegisterCounts({sql,api,call,other,drawer,platform,businessId});
      }
    }finally{Object.assign(env,flags)}
  });

  for (const platform of ["windows","android"]) {
    it("redeems once and pages branch transaction history on "+platform,async t=>{
      if (!(await sql.query("SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('native_trade_operations') AND conname='native_trade_customer_action_check'")).rowCount)
        return t.skip("Requires native-customer-payments-pilot.sql");
      const flags={...env};
      try {
        Object.assign(env,{windowsPilot:true,androidReads:true,androidCheckout:true,nativeCash:true,
          nativeSplit:true,androidCustomers:true,windowsCustomers:true,nativeCustomerHistory:true,nativeCustomerPayments:true});
        await setCap(64);
        const terminal=(await api("terminals",{name:"Rewards "+randomUUID()})).data.id;
        const code=(await claim(terminal)).data.code;
        const token=(await api("auth/device/login",{...device(terminal),code,...login,platform})).data.accessToken;
        assert.ok(token);
        const call=(cmd:unknown)=>api("auth/device/trade",cmd,token,terminal);
        const reg=(cmd:unknown)=>api("auth/device/operations",cmd,token,terminal);
        const drawer=(await api("registers",{name:"Rewards "+platform})).data.id;
        const shiftId=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
        assert.ok(shiftId);
        const customerId=(await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Rewards',$2) RETURNING id",
          [businessId,platform==="android"?"01700000801":"01700000802"])).rows[0].id;
        const lookup=(before?:number)=>platform==="android"
          ? api("auth/device/android/customer",{customerId,shiftId,before},token,terminal)
          : api("auth/device/register/lookup",{action:"customer",customerId,before},token,terminal);
        const variantId=(await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Tea','active') RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
          SELECT $1,p.id,'reward-'||p.id,'active',20 FROM p RETURNING id`,[businessId])).rows[0].id;
        await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,20)",[businessId,locationId,variantId]);
        await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
          VALUES($1,$2,$3,'TEST-'||$3::int::text,5,20,20)`,[businessId,locationId,variantId]);
        await sql.query("INSERT INTO loyalty_programs(business_id,is_active,earn_rate,redeem_value,min_redemption_points,max_redemption_points_per_sale) VALUES($1,true,0,2,2,9)",[businessId]);
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,20,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,8,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining,expires_at) VALUES($1,$2,8,8,now()-interval '1 day')",[businessId,customerId]);
        const credit={key:randomUUID(),action:"store_credit",shiftId,items:[{variantId,quantity:1,uomConversionId:null}],customerId,total:20,cash:0};
        const points={...credit,key:randomUUID(),action:"loyalty_points",points:8,cash:4};
        const rights=await call({action:"status"});
        assert.equal(rights.data.store_credit,true,JSON.stringify(rights));
        assert.deepEqual(rights.data.redemption,{rate:2,min:2,max:9});
        assert.equal((await call({...credit,customerId:null})).status,400);
        assert.equal((await call({...points,shiftId:shiftId+1})).status,409);
        assert.equal((await call({...points,points:7})).status,409);
        assert.equal((await call({...points,cash:0,points:10})).status,409);
        assert.equal((await call(points)).status,409);
        await sql.query("UPDATE loyalty_points_batches SET expires_at=null WHERE customer_id=$1",[customerId]);
        assert.equal((await call({...points,cash:3.98,points:8.01})).status,409);
        const [paid,repeat]=await Promise.all([call(points),call(points)]);
        assert.equal(paid.status,200,JSON.stringify(paid));
        assert.deepEqual(repeat.data,paid.data);
        assert.equal(paid.data.points,8);
        assert.equal(paid.data.redeemed,16);
        assert.equal((await call({...points,cash:8,points:6})).status,409);
        const race=await Promise.all([call(credit),call({...credit,key:randomUUID()})]);
        assert.deepEqual(race.map(r=>r.status).sort(),[200,409],JSON.stringify(race));
        const posted=race.find(r=>r.status===200)!.data;
        assert.equal(posted.redeemed,20);
        assert.equal((await call({...credit,key:randomUUID(),cash:19.99})).status,409);
        const details=await lookup();
        assert.equal(details.status,200,JSON.stringify(details));
        assert.equal(details.data.points,0);
        assert.equal(details.data.storeCredit,0);
        const entries=details.data.history.entries;
        assert.deepEqual(entries.map((r:any)=>r.invoice),[posted.invoice,paid.data.invoice]);
        assert.deepEqual(entries[0].payments,[{method:"store_credit",amount:20}]);
        assert.deepEqual(entries[1].payments.map((p:any)=>p.method).sort(),["cash","loyalty_points"]);
        assert.equal((await lookup(posted.saleId)).data.history.entries.length,1);
        assert.equal((await lookup(paid.data.saleId)).data.history.entries.length,0);
        Object.assign(env,{nativeCustomerPayments:false,nativeCustomerHistory:false});
        assert.equal((await lookup()).data.history,undefined);
        assert.equal((await call({...credit,key:randomUUID()})).status,403);
        assert.deepEqual((await call({action:"recover",key:points.key})).data,paid.data);
        assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1 AND location_id=$2",[variantId,locationId])).rows[0].quantity),18);
        // A web till and an installed client compete for one remaining payment.
        Object.assign(env,{nativeCustomerPayments:true,nativeCustomerHistory:true});
        await sql.query("UPDATE loyalty_programs SET max_redemption_points_per_sale=10 WHERE business_id=$1",[businessId]);
        await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,10,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,10,10)",[businessId,customerId]);
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,20,'manual')",[businessId,customerId]);
        const webSale=(method:string)=>api("sales",{saleDate:new Date().toISOString(),idempotencyKey:randomUUID(),
          customerId,discount:null,vatPercent:0,payments:[{method,amount:20}],items:[{variantId,quantity:1,unitPrice:20,discount:null}]});
        for(const cmd of [credit,{...points,points:10,cash:0}]) {
          const responses=await Promise.all([webSale(cmd.action),call({...cmd,key:randomUUID()})]);
          assert.equal(responses.filter(r=>r.status===409).length,1,JSON.stringify(responses));
          assert.equal(responses.filter(r=>r.status===201 || r.status===200).length,1,JSON.stringify(responses));
        }
        const final=(await lookup()).data;
        assert.equal(final.history.entries.length,4);
        assert.equal(final.points,0);
        assert.equal(final.storeCredit,0);
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,140,'manual')",[businessId,customerId]);
        for(let i=0;i<7;i++) assert.equal((await webSale("store_credit")).status,201);
        const page=(await lookup()).data.history;
        assert.equal(page.entries.length,10);
        assert.equal(page.more,true);
        const older=(await lookup(page.entries[9].id)).data.history;
        assert.equal(older.more,false);
        assert.deepEqual(older.entries.map((r:any)=>r.invoice),[paid.data.invoice]);
        assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1 AND location_id=$2",[variantId,locationId])).rows[0].quantity),9);
        // A half unit at 20 plus 10 delivery can be covered by either balance.
        Object.assign(env,{nativeAdvanced:true,nativeDelivery:true});
        await sql.query("UPDATE product_variants SET sold_by_weight=true WHERE id=$1",[variantId]);
        const zoneId=(await sql.query(`WITH shop AS (
          INSERT INTO storefronts(business_id,name,subdomain,theme_id)
          VALUES($1,'Rewards delivery',$2,'fashion-aura') RETURNING id)
          INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate)
          SELECT id,'Local','{Local}',10 FROM shop RETURNING id`,
          [businessId,"rewards-"+randomUUID().slice(0,10)])).rows[0].id;
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,20,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,10,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,10,10)",[businessId,customerId]);
        for(const cmd of [credit,{...points,points:10,cash:0}]){
          const request={...cmd,key:randomUUID(),items:[{variantId,quantity:0.5,uomConversionId:null}],
            delivery:{zoneId,quotedFee:10,name:"Test recipient",address:"Test address",phone:"01700000000"}};
          const receipt=await call(request);
          assert.equal(receipt.status,200,JSON.stringify(receipt));
          assert.equal(receipt.data.redeemed,20);
          assert.deepEqual((await call({action:"recover",key:request.key})).data,receipt.data);
        }
        const balances=(await lookup()).data;
        assert.deepEqual(balances.history.entries.slice(0,2).map((r:any)=>r.delivery),[true,true]);
        assert.ok(!JSON.stringify(balances.history).includes("Test recipient"));
        assert.ok(!JSON.stringify(balances.history).includes("Test address"));
        assert.equal(balances.points,0);
        assert.equal(balances.storeCredit,0);
        assert.equal(Number((await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1 AND location_id=$2",[variantId,locationId])).rows[0].quantity),8);
        // Select the second lot and one exact serial for customer payments.
        const trackedProduct=async(kind:string)=>{
          const {rows:[v]}=await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status,tracking_type)
            VALUES($1,'Rewards stock','active',$2) RETURNING id)
            INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
            SELECT $1,id,'reward-stock-'||id,'active',20 FROM p RETURNING id`,[businessId,kind]);
          await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,4)",[businessId,locationId,v.id]);
          const lots=await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
            SELECT $1,$2,$3,'REWARD-'||$3::int::text||'-'||n,5,2,2 FROM generate_series(1,2) n RETURNING id`,[businessId,locationId,v.id]);
          return {variantId:v.id,quantity:1,uomConversionId:null,batchId:lots.rows[1].id};
        };
        const batch=await trackedProduct("batch"), serial=await trackedProduct("serial");
        const sn="REDEEM-"+platform;
        await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
          VALUES($1,$2,$3,$4,$5,'in_stock')`,[businessId,locationId,serial.variantId,serial.batchId,sn]);
        const pick={variantId:serial.variantId,quantity:1,uomConversionId:null,serialNumbers:[sn]};
        const tracked={...credit,key:randomUUID(),items:[batch,pick],total:40,cash:5};
        const remaining=async()=>Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE id=$1",[batch.batchId])).rows[0].quantity_remaining);
        Object.assign(env,{nativeDue:true,windowsTracking:false,androidTracking:false});
        assert.equal((await call({action:"status"})).data.trackedCustomerPayment,false);
        assert.equal((await call(tracked)).status,403);
        Object.assign(env,{windowsTracking:platform==="windows",androidTracking:platform==="android"});
        assert.equal((await call({action:"status"})).data.trackedCustomerPayment,true);
        assert.notEqual((await call(tracked)).status,200); // insufficient credit
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,35,'manual')",[businessId,customerId]);
        for(const patch of [
          {items:[batch,{...pick,serialNumbers:["MISSING"]}]},{items:[batch,batch]},
          {items:[{...batch,batchId:serial.batchId},pick]},{items:[batch,{...pick,serialNumbers:undefined}]},
          {action:"bangla_qr"},{action:"card"},{total:39},{customerId:null},
          {charges:[{label:"Extra",amount:0}],total:40},
        ]) assert.ok([400,403,409].includes((await call({...tracked,...patch})).status));
        assert.equal(await remaining(),2);
        assert.equal((await lookup()).data.storeCredit,35);
        const [first,again]=await Promise.all([call(tracked),call(tracked)]);
        assert.equal(first.status,200,JSON.stringify(first));
        assert.deepEqual(again.data,first.data);
        assert.equal(first.data.redeemed,35);
        assert.equal((await lookup()).data.storeCredit,0);
        assert.equal(await remaining(),1);
        const sold=(await sql.query(`SELECT s.invoice_number FROM serial_numbers n JOIN sale_items i ON i.id=n.sale_item_id
          JOIN sales s ON s.id=i.sale_id WHERE n.business_id=$1 AND n.serial_number=$2 AND n.status='sold'`,[businessId,sn])).rows;
        assert.deepEqual(sold,[{invoice_number:first.data.invoice}]);
        assert.notEqual((await call({...tracked,key:randomUUID(),action:"due"})).status,200);
        assert.equal(await remaining(),1);
        await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,8,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,8,8)",[businessId,customerId]);
        const redemption=await call({...points,key:randomUUID(),items:[batch]});
        assert.equal(redemption.status,200,JSON.stringify(redemption));
        assert.equal(redemption.data.points,8);
        assert.equal(await remaining(),0);
        const due=await call({...credit,key:randomUUID(),items:[{...batch,batchId:(await sql.query("SELECT min(id) AS id FROM inventory_batches WHERE variant_id=$1",[batch.variantId])).rows[0].id}],action:"due",cash:5});
        assert.equal(due.status,200,JSON.stringify(due));
        assert.equal(due.data.due,15);
        const lot29=await trackedProduct("batch"), unit29=await trackedProduct("serial");
        const serial29="DELIVERY-"+platform;
        await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
          VALUES($1,$2,$3,$4,$5,'in_stock')`,[businessId,locationId,unit29.variantId,unit29.batchId,serial29]);
        const ship={zoneId,quotedFee:10,name:"Recipient",phone:"01700000000",address:"Test lane"};
        const fees=[{label:"Packing",amount:3.5},{label:"Handling",amount:1.5}];
        const chargeSale={...credit,key:randomUUID(),items:[lot29],delivery:ship,charges:fees,cash:15,total:35};
        await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,20,'manual')",[businessId,customerId]);
        Object.assign(env,{nativeDelivery:false});
        assert.equal((await call({action:"status"})).data.trackedExtras,false);
        assert.equal((await call(chargeSale)).status,403);
        Object.assign(env,{nativeDelivery:true});
        assert.equal((await call({action:"status"})).data.trackedExtras,true);
        for(const patch of [{delivery:{...ship,quotedFee:9}},{delivery:{...ship,phone:"123"}},
          {charges:[{label:"",amount:5}]},{total:34},{items:[{...lot29,priceOverride:{unitPrice:20,reason:" "}}]}])
          assert.ok([400,409].includes((await call({...chargeSale,...patch})).status));
        assert.equal((await lookup()).data.storeCredit,20);
        const shipped=await call(chargeSale);
        assert.equal(shipped.status,200,JSON.stringify(shipped));
        assert.equal(shipped.data.redeemed,20);
        assert.equal((await lookup()).data.storeCredit,0);
        assert.deepEqual((await call({action:"recover",key:chargeSale.key})).data,shipped.data);
        await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,8,'manual')",[businessId,customerId]);
        await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,8,8)",[businessId,customerId]);
        const pickup=await call({...points,key:randomUUID(),items:[lot29],charges:fees,cash:9,total:25});
        assert.equal(pickup.status,200,JSON.stringify(pickup));
        assert.equal(pickup.data.points,8);
        const dueOrder={...chargeSale,action:"due",key:randomUUID(),total:37,items:[
          {variantId:unit29.variantId,quantity:1,uomConversionId:null,serialNumbers:[serial29],
            priceOverride:{unitPrice:22,reason:"Serial order"}}]};
        Object.assign(env,{nativePricing:false});
        assert.equal((await call({action:"status"})).data.trackedPriceOverride,false);
        assert.equal((await call(dueOrder)).status,403);
        Object.assign(env,{nativePricing:true});
        assert.equal((await call({action:"status"})).data.trackedPriceOverride,true);
        const onAccount=await call(dueOrder);
        assert.equal(onAccount.status,200,JSON.stringify(onAccount));
        assert.equal(onAccount.data.due,22);
        assert.deepEqual((await call({action:"recover",key:dueOrder.key})).data,onAccount.data);
        for(const receipt of [shipped.data,pickup.data,onAccount.data]){
          const saved=await sql.query(`SELECT counter_delivery,delivery_fee::float8 fee,final_total::float8 total
            FROM sales WHERE id=$1 AND business_id=$2`,[receipt.saleId,businessId]);
          const isDelivery=receipt!==pickup.data;
          assert.deepEqual(saved.rows,[{counter_delivery:isDelivery,fee:isDelivery?10:0,total:receipt===onAccount.data?37:isDelivery?35:25}]);
          assert.deepEqual((await sql.query("SELECT label,amount::float8 amount FROM sale_charges WHERE sale_id=$1 ORDER BY sort_order",[receipt.saleId])).rows,fees);
        }
        Object.assign(env,{windowsTracking:false,androidTracking:false});
        assert.deepEqual((await call({action:"recover",key:tracked.key})).data,first.data);
        const close=await reg({action:"close",shiftId,key:randomUUID(),amount:57});
        assert.equal(close.data.difference,0,JSON.stringify(close));
        await qualifyTenders({sql,api,reg,call,drawer,businessId,locationId,platform,env});
        await qualifyPriceReview({sql,api,reg,call,drawer,businessId,locationId,platform,env,userId});
        await qualifyMarkdown({sql,api,reg,call,drawer,businessId,locationId,platform,env});
        await qualifyDesk({sql,api,businessId,locationId,token,terminal});
        await qualifyScans({sql,api,reg,drawer,businessId,locationId,platform,env,terminal,token});
        await qualifyCashierKeys({sql,api,reg,drawer,businessId,locationId,platform,env,token,terminal,userId});
        await qualifyAttribution({sql,api,reg,call,drawer,businessId,locationId,platform,env,userId});
      } finally {
        await sql.query("DELETE FROM loyalty_programs WHERE business_id=$1",[businessId]);
        Object.assign(env,flags);
      }
    });
  }

  it("settles native splits and verifies electronic tenders, approvals, stock and reversals on both platforms",async t=>{
    if(!(await sql.query("SELECT to_regclass('native_trade_operations') AS name")).rows[0].name)
      return t.skip("Requires optional native-trade-pilot.sql on ezpos_test.");
    const flags={...env};
    try{
    Object.assign(env,{windowsPilot:true,androidReads:true,androidCheckout:true,nativeCash:true,nativeCollections:true,nativeSplit:true,nativeDue:true,nativeCard:true,
      nativeQr:true,nativeReturns:true,nativeExchanges:true,nativeVoids:true,nativePricing:true});
    await setCap(64);
    const {setManagerPin}=await import("../services/managerApproval.js");
    const pin="142857";
    await setManagerPin(businessId,userId,pin);
    const {rows:[customer]}=await sql.query("INSERT INTO customers(business_id,name,phone) VALUES($1,'Wave B','01710000123') RETURNING id",[businessId]);
    async function product(price:number){
      const {rows:[v]}=await sql.query(`WITH p AS (INSERT INTO products(business_id,name,status) VALUES($1,'Coffee','active') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,p.id,'cup-'||p.id,'active',$2 FROM p RETURNING id`,[businessId,price]);
      await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,60)",[businessId,locationId,v.id]);
      await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'CUP-'||$3::int::text,5,60,60)`,[businessId,locationId,v.id]);
      return v.id;
    }
    const variantId=await product(20),replacement=await product(45);
    async function stock(v:number){return Number((await sql.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND location_id=$2 AND variant_id=$3",[businessId,locationId,v])).rows[0].quantity)}
    const {encryptSecret}=await import("../utils/encryption.js");
    const config={storeId:"test",storePassword:"test",posHostedCard:"true",posBanglaQrEnabled:"true",
      posBanglaQrInvoiceRefer:"TEST-BANGLA-QR",posCheckoutPhone:"01700000000",posCheckoutEmail:"qr@example.test"};
    await sql.query("INSERT INTO payment_provider_configs(business_id,provider,credentials_encrypted) VALUES($1,'sslcommerz',$2)",[businessId,encryptSecret(JSON.stringify(config))]);
    const real=globalThis.fetch;
    let starts=0,refunds=0,tran="",qr=false,amount="",valid=false,failed=false;
    let failPayout=false;
    t.mock.method(globalThis,"fetch",async(input:string|URL|Request,init?:RequestInit)=>{
      const url=new URL(input instanceof Request?input.url:input);
      if(url.hostname==="127.0.0.1")return real(input,init);
      assert.equal(url.hostname,"sandbox.sslcommerz.com");
      const form=new URLSearchParams(String(init?.body));
      if(url.pathname.endsWith("/merchantRefundAPI.php")){
        refunds++;
        assert.equal(form.get("bank_tran_id"),"BANK"+tran);
        assert.equal(form.get("refund_amount"),"30.00");
        if(failPayout) return Response.json({status:"failed"});
        return Response.json({status:"refunded",refund_ref:"R"+tran,refund_amount:"30.00",bank_tran_id:"BANK"+tran});
      }
      if(url.pathname.startsWith("/gwprocess/")){
        starts++;tran=form.get("tran_id")!;amount=form.get("total_amount")!;qr=url.pathname.endsWith("invoice.php");
        return Response.json(qr?{status:"success",invoice_refer:config.posBanglaQrInvoiceRefer,invoice_id:"TEST-"+starts,
          bangla_qr_code:"000201010212530305054"+String(amount.length).padStart(2,"0")+amount+"5802BD63049D32"}:{status:"SUCCESS",GatewayPageURL:"https://sandbox.sslcommerz.com/checkout"});
      }
      const found=failed?[{tran_id:tran,status:"FAILED"}]:valid?[{tran_id:tran,status:"VALID",val_id:"TEST-VALID"}]:[];
      if(url.pathname==="/validator/api/v4/")return Response.json({APIConnect:"DONE",status:"success",refer:config.posBanglaQrInvoiceRefer,invoice_id:"TEST-"+starts,
        payment_status:valid?"VALID":"PENDING",transaction:found});
      if(url.pathname.includes("merchantTransID"))return Response.json({APIConnect:"DONE",element:found});
      assert.equal(url.pathname,"/validator/api/validationserverAPI.php");
      return Response.json({status:"VALID",tran_id:tran,val_id:"TEST-VALID",amount,currency:"BDT",risk_level:"0",card_brand:qr?"MOBILE BANKING":"VISA",bank_tran_id:"BANK"+tran});
    });
    const path="auth/device/trade";
    assert.equal((await api(path,{action:"status"})).status,401);
    for(const platform of ["windows","android"]){
      const terminal=(await api("terminals",{name:"Trade "+randomUUID()})).data.id;
      const code=(await claim(terminal)).data.code;
      const token=(await api("auth/device/login",{...device(terminal),code,...login,platform})).data.accessToken;
      assert.ok(token);
      const call=(cmd:unknown)=>api(path,cmd,token,terminal);
      async function ok(cmd:unknown){
        const r=await call(cmd);
        assert.equal(r.status,200,JSON.stringify(r));
        return r.data;
      }
      const drawer=(await api("registers",{name:"Trade "+platform})).data.id;
      const reg=(cmd:unknown)=>api("auth/device/operations",cmd,token,terminal);
      const shiftId=(await reg({action:"open",drawer,amount:100,key:randomUUID()})).data.shiftId;
      assert.ok(shiftId);
      const initial=await stock(variantId),other=await stock(replacement);
      const order={key:randomUUID(),action:"due",shiftId,items:[{variantId,quantity:2,uomConversionId:null}],customerId:customer.id,total:40,cash:15};
      assert.equal((await call({...order,customerId:null})).status,400);
      assert.equal((await call({...order,total:41})).status,409);
      const recover=(key:string)=>ok({action:"recover",key});
      const late={...order,key:randomUUID()};
      assert.equal((await recover(late.key)).status,"cancelled");
      assert.equal((await call(late)).status,409);
      const [first,again]=await Promise.all([ok(order),ok(order)]);
      assert.deepEqual(first,again);
      assert.equal(first.due,25);
      assert.equal(await stock(variantId),initial-2);
      const invoice=await ok({action:"lookup",invoice:first.invoice});
      assert.equal(invoice.due,25);
      const reversal={action:"return",key:randomUUID(),shiftId,invoice:first.invoice,saleId:first.saleId,saleItemId:invoice.lines[0].saleItemId,quantity:1,pin,reason:"Unopened"};
      assert.equal((await call({...reversal,pin:"5555"})).status,403);
      Object.assign(env,{nativeAdvanced:true});
      assert.equal((await call({...reversal,quantity:0.5})).status,400);
      assert.equal((await call({...reversal,packFactor:1})).status,400);
      const partial=await ok(reversal);
      assert.equal(partial.receivableReduction,20);
      assert.equal(partial.cashOut,0);
      assert.deepEqual(await recover(reversal.key),partial);
      assert.equal((await call({...reversal,key:randomUUID(),quantity:2})).status,409);
      const rest=await ok({...reversal,key:randomUUID()});
      assert.equal(rest.cashOut,15);
      assert.equal(rest.receivableReduction,5);
      assert.equal(await stock(variantId),initial);
      const credit=await ok({...order,key:randomUUID(),cash:0});
      assert.equal(credit.due,40);
      const cancel={action:"void",key:randomUUID(),shiftId,invoice:credit.invoice,saleId:credit.saleId,pin,reason:"Incorrect sale"};
      assert.equal((await ok({action:"status"})).reversalOptions,true);
      assert.equal((await ok({action:"lookup",invoice:credit.invoice})).canVoid,true);
      const {verifyPinAndMintApproval,consumeApprovalInTx}=await import("../services/managerApproval.js");
      const {db}=await import("../db/schema/index.js");
      const scope={opType:"sale.cancel" as const,entityType:"sale",entityId:credit.saleId,locationId};
      const expired=await verifyPinAndMintApproval(businessId,userId,{...scope,pin,hasRequiredPermission:true,
        reason:"Expired lab approval",allowedLocationIds:[locationId]});
      await sql.query("UPDATE manager_approvals SET expires_at=now()-interval '1 minute' WHERE business_id=$1 AND entity_id=$2 AND op_type='sale.cancel' AND consumed_at IS NULL",[businessId,credit.saleId]);
      await assert.rejects(db.transaction(tx=>consumeApprovalInTx(tx,businessId,{...scope,token:expired.token,actorUserId:userId})),/expir/i);
      assert.equal((await ok({action:"lookup",invoice:credit.invoice})).canVoid,true);
      const cancelled=await ok(cancel);
      assert.equal(cancelled.receivableReduction,40);
      assert.equal(cancelled.cashOut,0);
      const ledger=await api("due-management/customers");
      assert.equal(ledger.status,200);
      assert.equal(ledger.data.some((entry:{saleId:number})=>entry.saleId===credit.saleId),false);
      assert.deepEqual(await ok(cancel),cancelled);
      assert.equal((await call({...cancel,key:randomUUID()})).status,409);
      assert.equal(await stock(variantId),initial);
      const splitVoid=await ok({...order,key:randomUUID()});
      const reversed=await ok({...cancel,key:randomUUID(),invoice:splitVoid.invoice,saleId:splitVoid.saleId});
      assert.equal(reversed.cashOut,15);
      assert.equal(reversed.receivableReduction,25);
      assert.equal(await stock(variantId),initial);
      const settled=await ok({...order,key:randomUUID()});
      const payment=await reg({action:"collect",key:randomUUID(),shiftId,saleId:settled.saleId,customerId:customer.id,amount:25,balance:25});
      assert.equal(payment.status,200,JSON.stringify(payment));
      const original=await ok({action:"lookup",invoice:settled.invoice});
      const exchange={action:"exchange",key:randomUUID(),invoice:settled.invoice,saleId:settled.saleId,shiftId,pin,reason:"Change item",
        saleItemId:original.lines[0].saleItemId,replacements:[{variantId:replacement,quantity:1,uomConversionId:null}],difference:5};
      const preview={action:"previewExchange",invoice:settled.invoice,saleId:settled.saleId,shiftId,
        saleItemId:exchange.saleItemId,replacements:exchange.replacements};
      const effects=async()=>(await sql.query(`SELECT
        (SELECT count(*) FROM manager_approvals WHERE business_id=$1) approvals,
        (SELECT count(*) FROM sale_refunds WHERE sale_id=$2) refunds,
        (SELECT count(*) FROM sales WHERE exchange_of_sale_id=$2) replacements,
        (SELECT count(*) FROM native_trade_operations WHERE business_id=$1) operations`,[businessId,settled.saleId])).rows[0];
      const beforePreview=await effects();
      assert.deepEqual(await ok(preview),{difference:5,replacementTotal:45,returnTotal:40});
      assert.equal((await call({...preview,pin})).status,400);
      assert.deepEqual(await effects(),beforePreview);
      assert.equal(await stock(variantId),initial-2);
      assert.equal(await stock(replacement),other);
      assert.notEqual((await call({...exchange,difference:4})).status,200);
      const swapped=await ok(exchange);
      assert.equal(swapped.difference,5);
      assert.deepEqual(await ok(exchange),swapped);
      assert.equal(await stock(replacement),other-1);
      assert.equal(await stock(variantId),initial);
      let refundedInvoice="";
      for(const action of ["card","bangla_qr"]){
        valid=false;
        const before=starts;
        const pay={...order,action,key:randomUUID(),customerId:null,cash:action==="card"?10:0};
        const pending=await ok(pay);
        assert.equal(pending.status,"pending",JSON.stringify(pending));
        assert.ok(pending.code);
        assert.equal(amount,(40-pay.cash).toFixed(2));
        assert.equal((await recover(pay.key)).status,"pending");
        assert.deepEqual((await reg({action:"status"})).data.blockers,{offline:0,payments:1});
        assert.equal((await reg({action:"close",shiftId,key:randomUUID(),amount:145})).status,409);
        assert.equal((await call({...pay,key:randomUUID()})).status,409);
        assert.equal(starts,before+1);
        assert.equal((await call({...pay,cash:1})).status,409);
        valid=true;
        const done=await recover(pay.key);
        assert.equal(done.status,"completed",JSON.stringify(done));
        assert.deepEqual((await reg({action:"status"})).data.blockers,{offline:0,payments:0});
        assert.ok(done.invoice);
        assert.deepEqual(await recover(pay.key),done);
        assert.equal(starts,before+1);
        const capture=await sql.query(`SELECT p.amount::float8 amount,p.payment_method FROM sale_payment_intents i JOIN sale_payments p
          ON p.id=i.captured_sale_payment_id WHERE i.business_id=$1 AND i.sale_id=$2 AND i.status='captured'`,[businessId,done.saleId]);
        assert.deepEqual(capture.rows,[{amount:40-pay.cash,payment_method:action}]);
        assert.equal((await call({...cancel,key:randomUUID(),saleId:done.saleId,invoice:done.invoice})).status,409);
        if(action==="card"){
          const line=(await ok({action:"lookup",invoice:done.invoice})).lines[0];
          const refund={...reversal,key:randomUUID(),saleId:done.saleId,invoice:done.invoice,saleItemId:line.saleItemId,quantity:2};
          const beforeRefunds=refunds;
          const returned=await ok(refund);
          refundedInvoice=done.invoice;
          assert.equal(returned.cashOut,10);
          assert.equal(returned.electronic,30);
          assert.equal(returned.status,"completed",JSON.stringify(returned));
          assert.deepEqual(await recover(refund.key),returned);
          assert.equal(refunds,beforeRefunds+1);
        }
      }
      assert.equal(await stock(variantId),initial-2);
      Object.assign(env,{nativeDue:false});
      assert.deepEqual(await recover(order.key),first);
      assert.equal((await call({...order,key:randomUUID()})).status,403);
      Object.assign(env,{nativeDue:true});
      const couponCode="RC14"+platform.toUpperCase();
      assert.equal((await api("coupons",{code:couponCode,discountType:"fixed",value:2})).status,201);
      const uses=async()=>Number((await sql.query("SELECT used_count FROM coupons WHERE business_id=$1 AND code=$2",[businessId,couponCode])).rows[0].used_count);
      const discounted={...order,customerId:null,items:order.items.map(i=>({...i,discount:{type:"percentage",value:10}}))};
      for (const action of ["card","bangla_qr"]) {
        const before=starts;
        valid=false;
        const pay={...discounted,key:randomUUID(),action,total:34,cash:action==="card"?4:0,
          ...(action==="card"?{discount:{type:"fixed",value:2}}:{couponCode})};
        Object.assign(env,{nativePricing:false});
        assert.equal((await call(pay)).status,403);
        Object.assign(env,{nativePricing:true});
        assert.equal((await call({...pay,total:35})).status,409);
        assert.equal(starts,before);
        assert.equal((await ok(pay)).status,"pending");
        assert.equal((await recover(pay.key)).status,"pending");
        assert.equal(amount,(34-pay.cash).toFixed(2));
        assert.equal(await uses(),0);
        valid=true;
        const done=await recover(pay.key);
        assert.equal(done.status,"completed",JSON.stringify(done));
        assert.deepEqual(await recover(pay.key),done);
        assert.equal(starts,before+1);
        const sale=(await sql.query("SELECT final_total::float8 AS total FROM sales WHERE business_id=$1 AND id=$2",[businessId,done.saleId])).rows[0];
        assert.equal(sale.total,34);
      }
      assert.equal(await uses(),1);
      const another=await ok({...order,key:randomUUID()});
      assert.equal((await reg({action:"collect",key:randomUUID(),shiftId,saleId:another.saleId,customerId:customer.id,amount:25,balance:25})).status,200);
      const line=(await ok({action:"lookup",invoice:another.invoice})).lines[0];
      const swap={...exchange,key:randomUUID(),saleId:another.saleId,invoice:another.invoice,saleItemId:line.saleItemId,
        replacements:exchange.replacements.map(i=>({...i,discount:{type:"percentage",value:10}})),
        couponCode,customerId:customer.id,reviewedTotal:38.5,difference:-1.5};
      const before=await stock(variantId);
      assert.equal((await call({...swap,customerId:null})).status,409);
      assert.equal((await call({...swap,reviewedTotal:39})).status,409);
      assert.equal((await call({...swap,difference:-2})).status,409);
      assert.equal(await stock(variantId),before);
      assert.equal(await stock(replacement),other-1);
      assert.equal(await uses(),1);
      const doneSwap=await ok(swap);
      assert.equal(doneSwap.difference,-1.5);
      assert.deepEqual(await recover(swap.key),doneSwap);
      assert.equal(await uses(),2);
      assert.equal(await stock(replacement),other-2);
      assert.equal(await stock(variantId),before+2);
      // Automatic offers have no discount field on the replacement command.
      const source=await ok({...order,key:randomUUID()});
      assert.equal((await reg({action:"collect",key:randomUUID(),shiftId,saleId:source.saleId,customerId:customer.id,amount:25,balance:25})).status,200);
      const sourceLine=(await ok({action:"lookup",invoice:source.invoice})).lines[0];
      const bundle=await api("promotions",{name:"Swap "+platform,promoKind:"bundle",discountType:"fixed",discountValue:0,
        rule:{bundlePrice:55},isActive:true,components:[{variantId,quantity:1},{variantId:replacement,quantity:1}]});
      assert.equal(bundle.status,201,JSON.stringify(bundle));
      const bundleSwap={...exchange,key:randomUUID(),saleId:source.saleId,invoice:source.invoice,saleItemId:sourceLine.saleItemId,
        replacements:[...exchange.replacements,{variantId,quantity:1,uomConversionId:null}],difference:15};
      const offerSale=await ok(bundleSwap);
      assert.equal(offerSale.difference,15);
      assert.deepEqual(await recover(bundleSwap.key),offerSale);
      assert.equal((await sql.query("SELECT count(*)::int AS n FROM promotion_usage WHERE business_id=$1 AND promotion_id=$2",[businessId,bundle.data.id])).rows[0].n,1);
      await sql.query("UPDATE pricing_promotions SET is_active=false WHERE id=$1 AND business_id=$2",[bundle.data.id,businessId]);
      Object.assign(env,{nativeAdvanced:true,nativeDelivery:true});
      const zoneId=(await sql.query(`WITH shop AS (
        INSERT INTO storefronts(business_id,name,subdomain,theme_id)
        VALUES($1,'Weighed delivery',$2,'fashion-aura') RETURNING id)
        INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate)
        SELECT id,'Local','{Local}',10 FROM shop RETURNING id`,
        [businessId,"weighted-"+randomUUID().slice(0,10)])).rows[0].id;
      const weighed=await product(100);
      const delivery={zoneId,quotedFee:10,name:"Test recipient",address:"Test address",phone:"01700000000"};
      const line17={variantId:weighed,quantity:0.375,uomConversionId:null,
        priceOverride:{unitPrice:80,reason:"Approved counter price"}};
      const delivered={...order,key:randomUUID(),items:[line17],delivery,
        charges:[{label:"Packing",amount:5}],total:45,cash:5};
      assert.equal((await call(delivered)).status,400);
      await sql.query("UPDATE product_variants SET sold_by_weight=true WHERE id=$1",[weighed]);
      assert.equal((await call({...delivered,items:[{...line17,quantity:0.3755}]})).status,400);
      assert.equal((await call({...delivered,items:[{...line17,priceOverride:{unitPrice:80,reason:" "}}]})).status,400);
      assert.equal((await call({...delivered,delivery:{...delivery,quotedFee:0}})).status,409);
      Object.assign(env,{nativeAdvanced:false});
      assert.ok([400,403].includes((await call(delivered)).status));
      Object.assign(env,{nativeAdvanced:true});
      assert.equal(await stock(weighed),60);
      const paid=await ok(delivered);
      assert.equal(paid.due,40);
      assert.deepEqual(await recover(delivered.key),paid);
      for(const action of ["card","bangla_qr"]){
        const request={...delivered,action,key:randomUUID(),customerId:null};
        const count=starts;
        valid=false;
        assert.equal((await call({...request,total:44})).status,409);
        assert.equal(starts,count);
        assert.equal((await ok(request)).status,"pending");
        assert.equal(amount,"40.00");
        await sql.query("UPDATE storefront_delivery_zones SET rate=20 WHERE id=$1",[zoneId]);
        valid=true;
        const captured=await recover(request.key);
        assert.equal(captured.status,"completed",JSON.stringify(captured));
        const dispatch=await ok({action:"lookup",invoice:captured.invoice});
        assert.equal(dispatch.review,"delivery");
        assert.equal(dispatch.deliveryFee,10);
        assert.equal(dispatch.fulfillmentStatus,"confirmed");
        assert.deepEqual(dispatch.lines,[]);
        assert.equal(dispatch.canVoid,false);
        assert.equal((await call({...cancel,invoice:captured.invoice,saleId:captured.saleId,key:randomUUID()})).status,409);
        assert.deepEqual(await recover(request.key),captured);
        assert.equal(starts,count+1);
        await sql.query("UPDATE storefront_delivery_zones SET rate=10 WHERE id=$1",[zoneId]);
      }
      assert.equal(await stock(weighed),58.875);
      // Native returns must follow the original weight, refund the receivable
      // first and preserve a single receipt through retries.
      const weighedSale=await ok({...order,key:randomUUID(),items:[line17],total:30,cash:5});
      const weightedLine=async()=>(await ok({action:"lookup",invoice:weighedSale.invoice})).lines[0];
      const sold=await weightedLine();
      assert.equal(sold.weighted,true);
      assert.equal(sold.remaining,0.375);
      const weighReturn={...reversal,key:randomUUID(),saleId:weighedSale.saleId,invoice:weighedSale.invoice,
        saleItemId:sold.saleItemId,quantity:0.125};
      assert.equal((await call({...weighReturn,quantity:0.0001})).status,400);
      Object.assign(env,{nativeAdvanced:false});
      assert.equal((await call(weighReturn)).status,403);
      Object.assign(env,{nativeAdvanced:true});
      const part=await ok(weighReturn);
      assert.equal(part.receivableReduction,10);
      assert.deepEqual(await recover(weighReturn.key),part);
      assert.equal((await weightedLine()).remaining,0.25);
      assert.equal((await call({...weighReturn,key:randomUUID(),quantity:0.251})).status,409);
      const lastWeight=await ok({...weighReturn,key:randomUUID(),quantity:0.25});
      assert.equal(lastWeight.receivableReduction,15);
      assert.equal(lastWeight.cashOut,5);
      assert.equal(await stock(weighed),58.875);
      const matching=await sql.query(`SELECT count(*)::int AS n FROM sales s JOIN sale_items i ON s.id=i.sale_id
        WHERE s.business_id=$1 AND i.variant_id=$2 AND s.counter_delivery AND s.delivery_fee=10
        AND s.final_total=45 AND i.quantity=0.375 AND i.selling_price=80 AND i.price_adjustments::text LIKE '%Approved counter price%'`,[businessId,weighed]);
      assert.equal(matching.rows[0].n,3);
      assert.equal((await api("sessions/current")).data.expectedCash,257.5);
      Object.assign(env,{nativeBaskets:true,nativeConversion:true,nativeReceipts:true});
      const basket=(body:unknown)=>api("auth/device/baskets",body,token,terminal);
      assert.ok(refundedInvoice);
      const fullReturn={action:"receipts",search:refundedInvoice};
      const returnedRows=(await basket({...fullReturn,refund:"refunded"})).data.items;
      assert.equal(returnedRows.length,1);
      assert.equal(returnedRows[0].refunded,40);
      assert.equal((await basket({...fullReturn,refund:"partial"})).data.items.length,0);
      const menu={action:"menu",verified:true};
      const gateways=(await basket(menu)).data.gateways;
      assert.ok(gateways.card && gateways.bangla_qr);
      const pair=(await sql.query(`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
        VALUES($1,'Pair '||$3::text,$3) RETURNING id)
        INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
        SELECT $1,v.product_id,v.id,u.id,2,40 FROM product_variants v,u WHERE v.id=$2 RETURNING id`,
        [businessId,variantId,"p"+terminal])).rows[0].id;
      {
        const before=await stock(variantId);
        const pairs=await ok({...order,key:randomUUID(),items:[{variantId,uomConversionId:pair,quantity:2}],total:80,cash:5});
        await sql.query("UPDATE product_unit_conversions SET conversion_factor=3 WHERE id=$1",[pair]);
        const originalPair=(await ok({action:"lookup",invoice:pairs.invoice})).lines[0];
        assert.equal(originalPair.packFactor,2);
        assert.equal(originalPair.remaining,4);
        const packReturn={...reversal,key:randomUUID(),invoice:pairs.invoice,saleId:pairs.saleId,
          saleItemId:originalPair.saleItemId,packFactor:2,quantity:2};
        assert.equal((await call({...packReturn,packFactor:3,quantity:3})).status,400);
        assert.equal((await call({...packReturn,quantity:1})).status,400);
        const returned=await ok(packReturn);
        assert.equal(returned.receivableReduction,40);
        assert.deepEqual(await ok(packReturn),returned);
        assert.equal(await stock(variantId),before-2);
        assert.equal((await ok({...packReturn,key:randomUUID()})).cashOut,5);
        assert.equal(await stock(variantId),before);
        await sql.query("UPDATE product_unit_conversions SET conversion_factor=2 WHERE id=$1",[pair]);
      }
      for(const method of ["card","bangla_qr"]){
        valid=false;
        const oldStarts=starts,oldStock=await stock(variantId);
        const offer={customerId:null,notes:"",packs:true,items:[{quantity:1,variantId,uomConversionId:pair,conversionFactor:2,
          ...(method==="card" && {priceOverride:{unitPrice:40,reason:"Agreed pair price"}})}]};
        const preview=await basket({action:"review",...offer});
        assert.equal(preview.status,200,JSON.stringify(preview));
        const draft=await basket({action:"quote",key:randomUUID(),...offer,review:preview.data.review});
        await basket({action:"ack",key:draft.data.key});
        const id=draft.data.id;
        await sql.query("UPDATE quotations SET status='accepted' WHERE id=$1",[id]);
        const detail=async()=>(await basket({action:"detail",id})).data;
        const version=(await detail()).version;
        const cash=method==="card"?10:0;
        const pay={action:"verified",advanced:true,packs:true,method,id,shiftId,cash,version,total:40,key:randomUUID()};
        const refresh={action:"checkPayment",key:pay.key};
        assert.equal((await basket({...pay,reference:"fake"})).status,400);
        const result=await basket(pay);
        assert.equal(result.status,200,JSON.stringify(result));
        assert.equal(result.data.status,"pending");
        assert.ok(result.data.code);
        assert.equal(result.data.balance,40-cash);
        assert.equal((await basket({...pay,cash:5})).status,409);
        assert.equal((await basket({action:"ack",key:pay.key})).status,409);
        assert.equal((await basket({action:"menu"})).status,409);
        assert.equal((await basket(menu)).data.waiting.transactionId,result.data.transactionId);
        assert.equal((await basket(refresh)).data.status,"pending");
        assert.equal((await detail()).status,"converting");
        assert.equal((await api("quotations/"+id+"/convert",{payments:[{method:"cash",amount:40}]})).status,409);
        assert.equal(await stock(variantId),oldStock);
        valid=true;
        const paid=await basket(refresh);
        assert.equal(paid.data.status,"completed",JSON.stringify(paid));
        assert.equal((await detail()).saleId,paid.data.saleId);
        assert.equal((await detail()).status,"converted");
        assert.deepEqual((await basket(pay)).data,paid.data);
        assert.deepEqual((await basket(refresh)).data,paid.data);
        assert.equal(starts,oldStarts+1);
        assert.equal(await stock(variantId),oldStock-2);
        assert.equal((await basket({action:"ack",key:pay.key})).status,200);
      }
      // The gateway can confirm after a manager resizes a carton. Never
      // post a different stock movement or silently issue another checkout.
      {
        valid=false;
        const before=await stock(variantId);
        const offer={customerId:null,notes:"",packs:true,items:[{quantity:1,variantId,uomConversionId:pair,conversionFactor:2}]};
        const preview=await basket({action:"review",...offer});
        const draft=await basket({action:"quote",key:randomUUID(),...offer,review:preview.data.review});
        await basket({action:"ack",key:draft.data.key});
        const id=draft.data.id;
        await sql.query("UPDATE quotations SET status='sent' WHERE id=$1",[id]);
        const detail=async()=>(await basket({action:"detail",id})).data;
        const key=randomUUID();
        const pending=await basket({action:"verified",advanced:true,packs:true,method:"card",id,shiftId,
          cash:0,version:(await detail()).version,total:40,key});
        assert.equal(pending.data.status,"pending",JSON.stringify(pending));
        await sql.query("UPDATE product_unit_conversions SET conversion_factor=3 WHERE id=$1",[pair]);
        valid=true;
        const check=await basket({action:"checkPayment",key});
        assert.equal(check.data.status,"review",JSON.stringify(check));
        assert.equal((await detail()).status,"converting");
        assert.equal((await basket({action:"ack",key})).status,409);
        const refund=await api("finance/card-checkout-reviews/"+key+"/external-refund",
          {reference:"LAB-"+randomUUID(),note:"Simulated refund after a package change"});
        assert.equal(refund.status,200,JSON.stringify(refund));
        assert.equal((await detail()).status,"sent");
        assert.equal((await basket({action:"ack",key})).status,200);
        assert.equal(await stock(variantId),before);
      }
      // A provider failure releases the draft, but a mismatched confirmed
      // amount stays in finance review until an external refund is recorded.
      const oldStock=await stock(variantId);
      const id=(await api("quotations",{customerId:null,items:[{quantity:1,unitPrice:20,variantId}],vatPercent:0})).data.id;
      await sql.query("UPDATE quotations SET status='sent' WHERE id=$1",[id]);
      const detail=async()=>(await basket({action:"detail",id})).data;
      for(const mismatch of [false,true]) {
        valid=false;
        const pay={action:"verified",method:"card",id,shiftId,cash:0,version:(await detail()).version,total:20,key:randomUUID()};
        const pending=await basket(pay);
        assert.equal(pending.data.status,"pending",JSON.stringify(pending));
        failed=!mismatch;valid=mismatch;
        if(mismatch) amount="19.00";
        const check=await basket({action:"checkPayment",key:pay.key});
        failed=false;
        assert.equal(check.data.status,mismatch?"review":"failed",JSON.stringify(check));
        assert.ok(!check.data.code && !check.data.saleId);
        if(mismatch){
          assert.equal((await detail()).status,"converting");
          assert.equal((await basket({action:"ack",key:pay.key})).status,409);
          const refund=await api("finance/card-checkout-reviews/"+pay.key+"/external-refund",
            {reference:"LAB-"+randomUUID(),note:"Simulated provider refund confirmation"});
          assert.equal(refund.status,200,JSON.stringify(refund));
        }
        assert.equal((await basket({action:"ack",key:pay.key})).status,200);
        assert.equal((await detail()).status,"sent");
        assert.notEqual((await detail()).version,pay.version);
        assert.equal(await stock(variantId),oldStock);
      }
      // Mixed returns and exchanges must settle once or roll back every line.
      await sql.query("UPDATE product_unit_conversions SET conversion_factor=2 WHERE id=$1",[pair]);
      const beforePack=await stock(variantId), beforeWeight=await stock(weighed);
      const mixedSale=async()=>{
        const sale=await ok({...order,key:randomUUID(),items:[
          {variantId,uomConversionId:pair,quantity:1},line17],total:70,cash:65});
        const lookup=await ok({action:"lookup",invoice:sale.invoice});
        assert.equal(lookup.multiLine,true);
        const box=lookup.lines.find((l:{packFactor?:number})=>l.packFactor===2);
        const scale=lookup.lines.find((l:{weighted?:boolean})=>l.weighted);
        return {sale,box:box.saleItemId,scale:scale.saleItemId};
      };
      const firstMixed=await mixedSale();
      const mixedReturn={...reversal,key:randomUUID(),saleId:firstMixed.sale.saleId,invoice:firstMixed.sale.invoice,
        saleItemId:firstMixed.scale,quantity:0.375,additional:[{saleItemId:firstMixed.box,quantity:2,packFactor:2}]};
      for(const invalid of [
        {saleItemId:firstMixed.scale,quantity:0.125},
        {saleItemId:firstMixed.box,quantity:2,packFactor:3},
        {saleItemId:firstMixed.box,quantity:0.5},
        {saleItemId:sold.saleItemId,quantity:1},
      ]) assert.equal((await call({...mixedReturn,key:randomUUID(),additional:[invalid]})).status,400);
      Object.assign(env,{nativeAdvanced:false});
      assert.equal((await call(mixedReturn)).status,403);
      Object.assign(env,{nativeAdvanced:true});
      assert.equal(await stock(weighed),beforeWeight-0.375);
      assert.equal(await stock(variantId),beforePack-2);
      const refund=await ok(mixedReturn);
      assert.equal(refund.cashOut,65);
      assert.equal(refund.receivableReduction,5);
      assert.deepEqual(await ok(mixedReturn),refund);
      assert.equal(await stock(weighed),beforeWeight);
      assert.equal(await stock(variantId),beforePack);
      const secondMixed=await mixedSale();
      const collected=await reg({action:"collect",key:randomUUID(),shiftId,saleId:secondMixed.sale.saleId,
        customerId:customer.id,amount:5,balance:5});
      assert.equal(collected.status,200,JSON.stringify(collected));
      const mixedSwap={...exchange,key:randomUUID(),saleId:secondMixed.sale.saleId,invoice:secondMixed.sale.invoice,
        saleItemId:secondMixed.box,additional:[secondMixed.scale],reviewedTotal:75,customerId:customer.id,
        replacements:[{variantId:weighed,quantity:0.75,uomConversionId:null}],difference:5};
      assert.equal((await call({...mixedSwap,additional:[secondMixed.box]})).status,400);
      assert.equal((await call({...mixedSwap,reviewedTotal:76})).status,409);
      assert.equal((await call({...mixedSwap,replacements:[{variantId,quantity:0.75,uomConversionId:null}]})).status,400);
      assert.equal(await stock(variantId),beforePack-2);
      assert.equal(await stock(weighed),beforeWeight-0.375);
      const received=await ok(mixedSwap);
      assert.equal(received.difference,5);
      assert.deepEqual(await recover(mixedSwap.key),received);
      assert.equal(await stock(weighed),beforeWeight-0.75);
      assert.equal(await stock(variantId),beforePack);
      // Exchange one box and part of the weight, then settle the remainder.
      const splitSale=await ok({...order,key:randomUUID(),items:[
        {variantId,uomConversionId:pair,quantity:2},line17],total:110,cash:105});
      const splitInvoice=async()=>ok({action:"lookup",invoice:splitSale.invoice});
      const splitLines=(await splitInvoice()).lines;
      const cartonId=splitLines.find((l:{packFactor?:number})=>l.packFactor===2).saleItemId;
      const teaId=splitLines.find((l:{weighted?:boolean})=>l.weighted).saleItemId;
      assert.ok(splitLines.every((l:{canExchangePart:boolean})=>l.canExchangePart));
      const boxPart={saleItemId:cartonId,quantity:2,packFactor:2};
      const teaPart={saleItemId:teaId,quantity:0.125};
      const partSwap={...mixedSwap,key:randomUUID(),invoice:splitSale.invoice,saleId:splitSale.saleId,
        saleItemId:cartonId,additional:[teaId],partial:[boxPart,teaPart],reviewedTotal:45,
        replacements:[{variantId:weighed,quantity:0.45,uomConversionId:null}],difference:-5};
      assert.equal((await call(partSwap)).status,409);
      const payBalance=await reg({action:"collect",key:randomUUID(),shiftId,saleId:splitSale.saleId,
        customerId:customer.id,amount:5,balance:5});
      assert.equal(payBalance.status,200,JSON.stringify(payBalance));
      for(const partial of [[boxPart,boxPart],[{...teaPart,saleItemId:secondMixed.scale}],
          [{...boxPart,packFactor:3}],[{...teaPart,quantity:0.0001}],[{saleItemId:cartonId,quantity:1.5}]]) {
        assert.equal((await call({...partSwap,partial})).status,400);
      }
      Object.assign(env,{nativeAdvanced:false});
      assert.equal((await call({...partSwap,additional:undefined,partial:[boxPart],replacements:[{variantId:replacement,quantity:1,uomConversionId:null}]})).status,403);
      Object.assign(env,{nativeAdvanced:true});
      assert.equal((await call({...partSwap,difference:-6})).status,409);
      assert.equal(await stock(variantId),beforePack-4);
      const firstPart=await ok(partSwap);
      assert.equal(firstPart.difference,-5);
      assert.deepEqual(await ok(partSwap),firstPart);
      const left=(await splitInvoice()).lines;
      assert.equal(left.find((l:{saleItemId:number})=>l.saleItemId===cartonId).remaining,2);
      assert.equal(left.find((l:{saleItemId:number})=>l.saleItemId===teaId).remaining,0.25);
      const restSwap={...partSwap,key:randomUUID(),partial:[boxPart,{...teaPart,quantity:0.25}],
        replacements:[{variantId:weighed,quantity:0.65,uomConversionId:null}],reviewedTotal:65,difference:5};
      assert.equal((await call({...restSwap,partial:undefined})).status,409);
      assert.equal((await call({...restSwap,partial:[boxPart,{...teaPart,quantity:0.251}]})).status,409);
      assert.equal(await stock(variantId),beforePack-2);
      const lastPart=await ok(restSwap);
      assert.equal(lastPart.difference,5);
      assert.notEqual(firstPart.refundId,lastPart.refundId);
      assert.deepEqual(await recover(firstPart.key),firstPart);
      assert.deepEqual(await recover(lastPart.key),lastPart);
      assert.equal(await stock(variantId),beforePack);
      assert.equal(await stock(weighed),Number((beforeWeight-1.85).toFixed(3)));
      // Two batches have stock. The operator deliberately selects the second.
      const batchV=await product(20), serialV=await product(25);
      await sql.query(`UPDATE products p SET tracking_type=CASE WHEN v.id=$2 THEN 'batch' ELSE 'serial' END
        FROM product_variants v WHERE p.business_id=$1 AND p.id=v.product_id AND v.id IN ($2,$3)`,
        [businessId,batchV,serialV]);
      const lot=(await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
        VALUES($1,$2,$3,'SWAP-'||$3::int::text,6,2,2) RETURNING id`,[businessId,locationId,batchV])).rows[0].id;
      await sql.query("UPDATE inventory_stock SET quantity=62 WHERE variant_id=$1",[batchV]);
      const code26="EX-"+terminal;
      await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT $1,$2,$3,id,$4,'in_stock' FROM inventory_batches WHERE business_id=$1 AND variant_id=$3`,
        [businessId,locationId,serialV,code26]);
      const available=async()=>Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE id=$1",[lot])).rows[0].quantity_remaining);
      const snState=async()=>(await sql.query("SELECT status,sale_item_id FROM serial_numbers WHERE business_id=$1 AND serial_number=$2",[businessId,code26])).rows[0];
      const toSwap=await ok({...order,key:randomUUID()});
      assert.equal((await reg({action:"collect",key:randomUUID(),shiftId,saleId:toSwap.saleId,customerId:customer.id,amount:25,balance:25})).status,200);
      const startLine=(await ok({action:"lookup",invoice:toSwap.invoice})).lines[0];
      const batchPick={variantId:batchV,quantity:1,uomConversionId:null,batchId:lot};
      const snPick={variantId:serialV,quantity:1,uomConversionId:null,serialNumbers:[code26]};
      const packagePick={variantId,quantity:1,uomConversionId:pair};
      const packFor=async(v:number)=>(await sql.query(`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
        VALUES($1,'Twin '||$3::text,$3) RETURNING id)
        INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
        SELECT $1,v.product_id,v.id,u.id,2,40 FROM product_variants v,u WHERE v.id=$2 RETURNING id`,
        [businessId,v,"t"+v])).rows[0].id;
      const lotPack=await packFor(batchV), serialPack=await packFor(serialV);
      await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT $1,$2,$3,id,$4,'in_stock' FROM inventory_batches WHERE business_id=$1 AND variant_id=$3`,
        [businessId,locationId,serialV,code26+"B"]);
      const boxed={...batchPick,trackedPackSize:2,uomConversionId:lotPack,priceOverride:{unitPrice:42,reason:"Twin rate"}};
      const paired={...snPick,trackedPackSize:2,uomConversionId:serialPack,serialNumbers:[code26,code26+"B"],
        priceOverride:{unitPrice:52,reason:"Pair rate"}};
      const trackedSwap={...exchange,key:randomUUID(),invoice:toSwap.invoice,saleId:toSwap.saleId,
        saleItemId:startLine.saleItemId,replacements:[boxed,paired,packagePick],
        difference:94,reviewedTotal:134,customerId:customer.id};
      Object.assign(env,{windowsTracking:false,androidTracking:false});
      assert.equal((await ok({action:"status"})).trackedExchange,false);
      assert.notEqual((await call(trackedSwap)).status,200);
      Object.assign(env,{windowsTracking:platform==="windows",androidTracking:platform==="android"});
      assert.equal((await ok({action:"status"})).trackedExchange,true);
      assert.equal((await call({...trackedSwap,reviewedTotal:undefined})).status,400);
      assert.equal((await ok({action:"status"})).trackedPacks,true);
      Object.assign(env,{nativePricing:false});
      assert.equal((await call(trackedSwap)).status,403);
      Object.assign(env,{nativePricing:true});
      assert.equal((await ok({action:"status"})).exchangePriceOverride,true);
      for(const invalid of [
        [{...boxed,trackedPackSize:1},paired,packagePick],
        [boxed,{...paired,serialNumbers:[code26]},packagePick],
        [boxed,{...paired,priceOverride:{unitPrice:52,reason:" "}},packagePick],
        [boxed,{...paired,priceOverride:{unitPrice:54,reason:"Changed"}},packagePick],
        [batchPick,{...snPick,serialNumbers:[code26,code26],quantity:2},packagePick],
        [batchPick,{...snPick,serialNumbers:["missing"]},packagePick],
        [{...batchPick,batchId:undefined},snPick,packagePick],
        [batchPick,{...snPick,uomConversionId:pair},packagePick],
        [batchPick,batchPick,snPick],
      ]) assert.ok([400,409].includes((await call({...trackedSwap,replacements:invalid})).status));
      assert.equal((await call({...trackedSwap,difference:93})).status,400);
      assert.equal(await available(),2);
      assert.equal((await snState()).status,"in_stock");
      assert.equal(await stock(variantId),beforePack-2);
      const swap26=await ok(trackedSwap);
      assert.deepEqual(await recover(trackedSwap.key),swap26);
      assert.deepEqual(await ok(trackedSwap),swap26);
      const out=(await ok({action:"lookup",invoice:swap26.replacement})).lines;
      const item26=async(v:number)=>(await sql.query("SELECT id FROM sale_items WHERE sale_id=$1 AND variant_id=$2",[swap26.replacementId,v])).rows[0].id;
      assert.equal(out.find((l:{packFactor?:number})=>l.packFactor===2).quantity,2);
      assert.deepEqual(await snState(),{status:"sold",sale_item_id:await item26(serialV)});
      assert.equal(await available(),0);
      assert.equal(await stock(batchV),60);
      assert.equal(await stock(serialV),58);
      const overrides=await sql.query(`SELECT entered_unit_price::float8 price,price_adjustments->0->>'reason' reason
        FROM sale_items WHERE sale_id=$1 AND quantity=2 AND entered_quantity=1 AND conversion_factor=2
        AND variant_id IN ($2,$3) ORDER BY price`,[swap26.replacementId,batchV,serialV]);
      assert.deepEqual(overrides.rows,[{price:42,reason:"Twin rate"},{price:52,reason:"Pair rate"}]);
      const serialItem=await item26(serialV),batchItem=await item26(batchV);
      const serialLine=out.find((l:{saleItemId:number})=>l.saleItemId===serialItem);
      assert.equal(serialLine.packFactor,2);
      assert.equal(serialLine.canExchangePart,true);
      const [firstSerial,secondSerial]=serialLine.returnSerials;
      assert.equal(firstSerial.code,code26);
      assert.equal(secondSerial.code,code26+"B");
      const back={invoice:swap26.replacement,saleId:swap26.replacementId,saleItemId:serialItem};
      const fees32=[{label:"Wrapping",amount:6},{label:"Handling",amount:4}];
      const pieces=[{saleItemId:serialItem,quantity:1,serialIds:[secondSerial.id]},{saleItemId:batchItem,quantity:1}];
      const part32={...exchange,...back,key:randomUUID(),additional:[batchItem],partial:pieces,
        replacements:[packagePick],customerId:customer.id,charges:fees32,difference:3,reviewedTotal:50};
      Object.assign(env,{nativeDelivery:false});
      assert.equal((await ok({action:"status"})).exchangeCharges,false);
      assert.equal((await call(part32)).status,403);
      Object.assign(env,{nativeDelivery:true,windowsTracking:false,androidTracking:false});
      assert.equal((await ok({action:"lookup",invoice:back.invoice})).lines.some((l:{saleItemId:number;returnSerials?:unknown[]})=>l.returnSerials),false);
      assert.equal((await call(part32)).status,403);
      Object.assign(env,{windowsTracking:platform==="windows",androidTracking:platform==="android"});
      for(const patch of [{reviewedTotal:undefined},{reviewedTotal:49},{difference:2},
        {charges:[{label:" ",amount:10}]},{charges:[{label:"Fee",amount:0}]},
        ...[{serialIds:undefined},{serialIds:[secondSerial.id,secondSerial.id],quantity:2},
          {serialIds:[99999999]},{packFactor:3}].map(x=>({partial:[{...pieces[0],...x},pieces[1]]}))]){
        assert.ok([400,409].includes((await call({...part32,...patch})).status),JSON.stringify(patch));
      }
      assert.equal(await available(),0);
      const sendBack={...reversal,...back,key:randomUUID(),quantity:1,serialIds:[secondSerial.id],
        additional:[{saleItemId:batchItem,quantity:1}]};
      for(const serialIds of [undefined,[99999999],[firstSerial.id,firstSerial.id]])
        assert.ok([400,409].includes((await call({...sendBack,serialIds})).status));
      const restored=await ok(sendBack);
      assert.equal(restored.cashOut,47);
      assert.deepEqual(await recover(sendBack.key),restored);
      assert.equal(await available(),1);
      assert.equal((await snState()).status,"sold");
      const leftSerial=(await ok({action:"lookup",invoice:back.invoice})).lines.find((l:{saleItemId:number;returnSerials?:unknown[]})=>l.saleItemId===serialItem);
      assert.equal(leftSerial.remaining,1);
      assert.deepEqual(leftSerial.returnSerials,[firstSerial]);
      assert.ok([400,409].includes((await call(part32)).status));
      const filtered={action:"receipts",search:back.invoice,refund:"partial"};
      const partialReceipt=(await basket(filtered)).data.items.find((r:any)=>r.id===back.saleId);
      assert.equal(partialReceipt.refunded,47);
      assert.equal(partialReceipt.hasReturns,true);
      assert.equal((await basket({action:"receipt",id:back.saleId})).data.refunded,47);
      const remainingSwap={...part32,partial:[{...pieces[0],serialIds:[firstSerial.id]},pieces[1]]};
      const partDone=await ok(remainingSwap);
      assert.deepEqual(await recover(part32.key),partDone);
      assert.deepEqual(await ok(remainingSwap),partDone);
      assert.deepEqual((await sql.query("SELECT label,amount::float8 amount FROM sale_charges WHERE sale_id=$1 ORDER BY sort_order",
        [partDone.replacementId])).rows,fees32);
      assert.equal((await snState()).status,"in_stock");
      assert.equal(await available(),2);
      assert.equal(await stock(batchV),62);
      assert.equal(await stock(serialV),60);
      // Direct verified sales must protect the exact selections while the
      // customer is paying, even when the same SKU has other stock.
      const {choices}=await import("../modules/auth/stockChoices.js");
      const visibleLot=async()=>Number((await choices({businessId,locationId},batchV,"batch","",0,{batchId:lot}))[0]?.available??0);
      const visibleSerial=async()=> (await choices({businessId,locationId},serialV,"serial","",0,{serialNumbers:[code26]})).length;
      const trackedPay={...order,action:"card",key:randomUUID(),items:[batchPick,snPick],total:45,cash:5,customerId:null};
      const holds=async(key:string)=>(await sql.query("SELECT * FROM pos_card_stock_holds WHERE business_id=$1 AND checkout_id=$2",[businessId,key])).rowCount;
      valid=false;
      const initialStarts=starts;
      Object.assign(env,{windowsTracking:false,androidTracking:false});
      assert.equal((await ok({action:"status"})).trackedVerifiedPayment,false);
      assert.equal((await call(trackedPay)).status,403);
      Object.assign(env,{windowsTracking:platform==="windows",androidTracking:platform==="android"});
      assert.equal((await ok({action:"status"})).trackedVerifiedPayment,true);
      for(const patch of [{total:44},{items:[batchPick,{...snPick,serialNumbers:["MISSING"]}]},
        {items:[batchPick,{...snPick,serialNumbers:undefined}]},{items:[{...batchPick,batchId:lot+99999},snPick]}])
        assert.ok([400,409].includes((await call({...trackedPay,...patch})).status));
      assert.equal(starts,initialStarts);
      const pending28=await ok(trackedPay);
      assert.equal(pending28.status,"pending");
      assert.equal(pending28.providerAmount,40);
      assert.equal(await holds(trackedPay.key),2);
      assert.equal(await visibleSerial(),0);
      assert.equal(await visibleLot(),1);
      assert.equal((await snState()).status,"in_stock");
      assert.equal(await available(),2);
      const competing=async(item:object,price:number,qty:number)=>api("sales",{
        saleDate:new Date().toISOString(),idempotencyKey:randomUUID(),customerId:null,discount:null,vatPercent:0,
        payments:[{method:"cash",amount:price*qty}],items:[{...item,unitPrice:price,discount:null,quantity:qty}]});
      for (const result of [await competing(snPick,25,1),await competing(batchPick,20,2)])
        assert.equal(result.status,409,JSON.stringify(result));
      assert.equal((await recover(trackedPay.key)).status,"pending");
      failed=true;
      assert.equal((await recover(trackedPay.key)).status,"failed");
      assert.equal((await reg({action:"status"})).data.blockers.payments,0);
      failed=false;
      assert.equal(await holds(trackedPay.key),0);
      assert.equal(await visibleSerial(),1);
      assert.equal(await visibleLot(),2);

      // If the original batch becomes ineligible after capture, never switch
      // to the other lot. Route the payment to review and release its holds.
      const changed={...trackedPay,action:"bangla_qr",key:randomUUID(),cash:0};
      assert.equal((await ok(changed)).status,"pending");
      await sql.query("UPDATE inventory_batches SET expiry_date=current_date-1 WHERE id=$1",[lot]);
      valid=true;
      assert.equal((await recover(changed.key)).status,"review");
      assert.equal((await reg({action:"status"})).data.blockers.payments,1);
      assert.equal(await holds(changed.key),0);
      assert.equal((await snState()).status,"in_stock");
      assert.equal(await available(),2);
      const resolved=await api("finance/card-checkout-reviews/"+changed.key+"/external-refund",
        {reference:"LAB-"+randomUUID(),note:"Simulated refund after lot expiry"});
      assert.equal(resolved.status,200,JSON.stringify(resolved));
      assert.equal((await reg({action:"status"})).data.blockers.payments,0);
      await sql.query("UPDATE inventory_batches SET expiry_date=null WHERE id=$1",[lot]);

      for(const action of ["card","bangla_qr"]){
        valid=false;
        const before=starts, card=action==="card";
        if(!card){
          await sql.query("UPDATE inventory_batches SET quantity_received=3,quantity_remaining=2 WHERE id=$1",[lot]);
          await sql.query("UPDATE inventory_stock SET quantity=quantity+1 WHERE variant_id=$1",[batchV]);
        }
        const adjusted={...(card?batchPick:boxed),priceOverride:{unitPrice:card?21.5:43,reason:"Counter match"}};
        const pay={...trackedPay,action,key:randomUUID(),
          items:card?[adjusted,paired]:[adjusted,{variantId:replacement,quantity:2,uomConversionId:null}],
          delivery,charges:[{label:"Packing",amount:5}],total:card?88.5:148,cash:card?5:0};
        Object.assign(env,{nativePricing:false});
        assert.equal((await ok({action:"status"})).trackedPriceOverride,false);
        assert.equal((await call(pay)).status,403);
        Object.assign(env,{nativePricing:true});
        assert.equal((await ok({action:"status"})).trackedPriceOverride,true);
        for(const priceOverride of [{unitPrice:21.5,reason:" "},{unitPrice:0,reason:"Zero"},{unitPrice:21.5,reason:"Sale",clearance:true}])
          assert.equal((await call({...pay,items:[{...batchPick,priceOverride},pay.items[1]]})).status,400);
        assert.equal((await call({...pay,delivery:{...delivery,quotedFee:9}})).status,409);
        assert.equal((await call({...pay,total:pay.total-1})).status,409);
        if(!card){
          await sql.query("UPDATE product_unit_conversions SET conversion_factor=3 WHERE id=$1",[lotPack]);
          assert.equal((await call(pay)).status,409);
          await sql.query("UPDATE product_unit_conversions SET conversion_factor=2 WHERE id=$1",[lotPack]);
        }
        assert.equal(starts,before);
        const pending=await ok(pay);
        assert.equal(await visibleLot(),card?1:0);
        assert.equal(pending.status,"pending");
        assert.ok(pending.code);
        assert.equal((await ok(pay)).transactionId,pending.transactionId);
        assert.equal(Number(amount),pay.total-pay.cash);
        await sql.query("UPDATE storefront_delivery_zones SET rate=25 WHERE id=$1",[zoneId]);
        valid=true;
        const done=await recover(pay.key);
        await sql.query("UPDATE storefront_delivery_zones SET rate=10 WHERE id=$1",[zoneId]);
        const snapshot=await sql.query(`SELECT s.delivery_fee::float8 fee,s.final_total::float8 total,c.label,c.amount::float8 amount
          FROM sales s JOIN sale_charges c ON c.sale_id=s.id WHERE s.id=$1 AND s.counter_delivery`,[done.saleId]);
        assert.deepEqual(snapshot.rows,[{fee:10,total:pay.total,label:"Packing",amount:5}]);
        const changedPrice=await sql.query(`SELECT selling_price::float8 price,price_adjustments FROM sale_items
          WHERE sale_id=$1 AND variant_id=$2`,[done.saleId,batchV]);
        assert.equal(changedPrice.rows[0].price,21.5);
        assert.equal(changedPrice.rows[0].price_adjustments.filter((a:any)=>a.kind==="manual" && a.reason==="Counter match").length,1);
        assert.equal(done.status,"completed",JSON.stringify(done));
        assert.deepEqual(await recover(pay.key),done);
        assert.equal(starts,before+1);
        assert.equal(await holds(pay.key),0);
        assert.equal(await available(),card?1:0);
        if(card) assert.equal((await snState()).sale_item_id,
          (await sql.query("SELECT id FROM sale_items WHERE sale_id=$1 AND variant_id=$2",[done.saleId,serialV])).rows[0].id);
      }
      assert.equal(await stock(batchV),60);
      assert.equal(await stock(serialV),58);
      // RC.33: saving tracked packs must not lead to an unpayable quotation.
      // Use the installed operations on both platforms, including callback replay.
      Object.assign(env,{nativeCustomerPayments:true});
      await sql.query("INSERT INTO loyalty_programs(business_id,is_active,earn_rate,redeem_value,min_redemption_points) VALUES($1,true,0,2,1)",[businessId]);
      await sql.query("INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES($1,$2,60,'manual')",[businessId,customer.id]);
      await sql.query("INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,30,'manual')",[businessId,customer.id]);
      await sql.query("INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining) VALUES($1,$2,30,30)",[businessId,customer.id]);
      for(const kind of ["serial","batch"]){
        const v=await product(20), unit=await packFor(v);
        await sql.query("UPDATE products SET tracking_type=$1 WHERE id=(SELECT product_id FROM product_variants WHERE id=$2)",[kind,v]);
        const batchId=(await sql.query("SELECT id FROM inventory_batches WHERE variant_id=$1",[v])).rows[0].id;
        let remaining=60;
        for(const method of ["cash","card","bangla_qr","due","store_credit","loyalty_points"]){
          const codes=[randomUUID(),randomUUID()];
          if(kind==="serial") for(const code of codes)
            await sql.query(`INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
              VALUES($1,$2,$3,$4,$5,'in_stock')`,[businessId,locationId,v,batchId,code]);
          const offer={customerId:customer.id,notes:"RC33",packs:true,items:[{
            variantId:v,uomConversionId:unit,conversionFactor:2,quantity:1,
            priceOverride:{unitPrice:38,reason:"Twin rate"},...(kind==="serial"?{serialNumbers:codes}:{batchId})}]};
          const preview=await basket({action:"review",...offer});
          assert.equal(preview.data.total,38,JSON.stringify(preview));
          const draft=await basket({action:"quote",key:randomUUID(),...offer,review:preview.data.review});
          assert.equal(draft.status,200,JSON.stringify(draft));
          await basket({action:"ack",key:draft.data.key});
          const id=draft.data.id;
          await sql.query("UPDATE quotations SET status='accepted' WHERE id=$1",[id]);
          const detail=async()=>(await basket({action:"detail",id})).data;
          const verified=method==="card" || method==="bangla_qr";
          const key=randomUUID(),oldStarts=starts;
          const pay={advanced:true,packs:true,id,shiftId,version:(await detail()).version,total:38,key,
            ...(verified?{action:"verified",method,cash:0}:method==="cash"?{action:"convert"}:{action:"convert",payment:{method,cash:8,...(method==="loyalty_points" && {points:15})}})};
          valid=false;
          await sql.query("UPDATE product_unit_conversions SET conversion_factor=3 WHERE id=$1",[unit]);
          assert.equal((await basket(pay)).status,409);
          await sql.query("UPDATE product_unit_conversions SET conversion_factor=2 WHERE id=$1",[unit]);
          Object.assign(env,{windowsTracking:false,androidTracking:false});
          assert.equal((await basket(pay)).status,403);
          Object.assign(env,{windowsTracking:platform==="windows",androidTracking:platform==="android"});
          assert.equal(starts,oldStarts);
          const firstTry=await basket(pay);
          assert.equal(firstTry.status,200,JSON.stringify(firstTry));
          if(verified){
            assert.equal(firstTry.data.status,"pending");
            assert.equal(await stock(v),remaining);
            assert.equal((await basket(pay)).data.transactionId,firstTry.data.transactionId);
          }
          valid=true;
          const final=verified?await basket({action:"checkPayment",key}):firstTry;
          if(verified)assert.equal(final.data.status,"completed",JSON.stringify(final));
          assert.equal(starts,oldStarts+Number(verified));
          assert.deepEqual((await basket(pay)).data,final.data);
          assert.ok(final.data.saleId);
          assert.equal((await detail()).saleId,final.data.saleId);
          assert.equal((await basket({action:"ack",key})).status,200);
          assert.equal(await stock(v),remaining-=2);
          assert.equal(Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE id=$1",[batchId])).rows[0].quantity_remaining),remaining);
          const receipt=(await basket({action:"receipt",id:final.data.saleId})).data;
          assert.equal(receipt.items[0].unitPrice,38);
          assert.equal(receipt.items[0].quantity,1);
          if(kind==="serial") assert.deepEqual(receipt.items[0].serials.sort(),codes.sort());
        }
      }
      await sql.query("DELETE FROM loyalty_programs WHERE business_id=$1",[businessId]);
      Object.assign(env,{nativeCustomerPayments:false});
      const closed=await reg({action:"close",shiftId,key:randomUUID(),amount:671.5});
      assert.equal(closed.data.difference,0,JSON.stringify(closed));
      // Reconcile RC.34 settlement separately from the original pack shift.
      const nextShift=(await reg({action:"open",drawer,amount:0,key:randomUUID()})).data.shiftId;
      assert.ok(nextShift);
      Object.assign(env,{nativeCustomerPayments:true,nativeDue:true});
      const paidOriginal=async()=>{
        const paid=await ok({...order,shiftId:nextShift,key:randomUUID(),cash:0});
        const collected=await reg({action:"collect",key:randomUUID(),shiftId:nextShift,saleId:paid.saleId,
          customerId:customer.id,amount:40,balance:40});
        assert.equal(collected.status,200,JSON.stringify(collected));
        return ok({action:"lookup",invoice:paid.invoice});
      };
      const externalReference=randomUUID();
      for(const collectionMethod of ["card","bangla_qr","card"]){
        const source=await paidOriginal();
        const method=collectionMethod;
        assert.ok(source.collectionMethods.includes(method));
        const duplicate=method==="card" && (await sql.query("SELECT 1 FROM sale_payments WHERE business_id=$1 AND reference=$2",[businessId,externalReference])).rowCount;
        const pick={invoice:source.invoice,saleId:source.saleId,saleItemId:source.lines[0].saleItemId,shiftId:nextShift,
          replacements:exchange.replacements,category:"wrong_item",disposition:"inspection"};
        const estimate=await ok({...pick,action:"previewExchange"});
        assert.deepEqual(estimate,{replacementTotal:45,returnTotal:40,difference:5});
        const external={...pick,action:"exchange",key:randomUUID(),pin,reason:"Wrong size",difference:5,
          collectionMethod,reference:method==="card"?externalReference:randomUUID(),externalConfirmed:true};
        assert.equal((await call({...external,externalConfirmed:undefined})).status,400);
        assert.equal((await call({...external,reference:" "})).status,400);
        const before=await stock(variantId);
        if(duplicate){
          assert.equal((await call(external)).status,409);
          assert.equal((await sql.query("SELECT 1 FROM sale_refunds WHERE sale_id=$1",[source.saleId])).rowCount,0);
          assert.equal(await stock(variantId),before);
          // A legacy partial refund with a missing allocation must never
          // release a second cash payout or make the invoice voidable.
          const returned=await ok({...reversal,shiftId:nextShift,saleId:source.saleId,invoice:source.invoice,
            saleItemId:source.lines[0].saleItemId,key:randomUUID(),refundMethod:"cash"});
          assert.equal(returned.cashOut,20);
          const missing=await sql.query("UPDATE sale_refund_allocations SET amount=19 WHERE refund_id=$1 AND kind='cash'",[returned.refundId]);
          assert.equal(missing.rowCount,1);
          const ambiguous=await ok({action:"lookup",invoice:source.invoice});
          assert.equal(ambiguous.review,"allocation");
          assert.equal(ambiguous.canVoid,false);
          assert.equal((await call({...reversal,shiftId:nextShift,saleId:source.saleId,invoice:source.invoice,
            saleItemId:source.lines[0].saleItemId,key:randomUUID()})).status,409);
          await sql.query("UPDATE sale_refund_allocations SET amount=20 WHERE refund_id=$1 AND kind='cash'",[returned.refundId]);
          continue;
        }
        const receipt=await ok(external);
        assert.equal(receipt.externalIn,5);
        assert.equal(receipt.collectionMethod,method);
        assert.equal(receipt.cashIn,0);
        assert.equal(receipt.disposition,"inspection");
        assert.equal(await stock(variantId),before);
        assert.deepEqual(await recover(external.key),receipt);
        assert.deepEqual(await ok(external),receipt);
        assert.equal((await ok({action:"lookup",invoice:receipt.replacement})).review,"tender");
        const journal=await sql.query("SELECT metadata FROM audit_log WHERE business_id=$1 AND action='sale.native_exchange' AND request_id=$2",[businessId,external.key]);
        assert.equal(journal.rowCount,1);
        assert.equal(journal.rows[0].metadata.externalIn,5);
        assert.ok(!JSON.stringify(journal.rows[0].metadata).includes(external.reference));
      }
      const customerSale=await paidOriginal();
      assert.ok(customerSale.refundMethods.includes("store_credit"));
      const returnCredit={...reversal,shiftId:nextShift,saleId:customerSale.saleId,invoice:customerSale.invoice,
        saleItemId:customerSale.lines[0].saleItemId,key:randomUUID(),category:"damaged",
        disposition:"damaged",refundMethod:"store_credit"};
      assert.equal((await call({...returnCredit,disposition:"restock"})).status,400);
      Object.assign(env,{nativeCustomerPayments:false});
      assert.equal((await call(returnCredit)).status,403);
      Object.assign(env,{nativeCustomerPayments:true});
      const beforeCredit=await stock(variantId);
      const credited=await ok(returnCredit);
      assert.equal(credited.storeCredit,20);
      assert.equal(credited.cashOut,0);
      assert.equal(credited.electronic,0);
      assert.deepEqual(await recover(returnCredit.key),credited);
      const creditRows=await sql.query("SELECT amount::float8 FROM customer_credits WHERE business_id=$1 AND customer_id=$2 AND source_type='refund' AND source_id=$3",
        [businessId,customer.id,credited.refundId]);
      assert.deepEqual(creditRows.rows,[{amount:20}]);
      assert.equal(await stock(variantId),beforeCredit);
      assert.equal((await ok({action:"lookup",invoice:customerSale.invoice})).review,"allocation");
      assert.equal((await call({...returnCredit,key:randomUUID(),refundMethod:"cash"})).status,409);
      const loose=await product(20);
      await sql.query("UPDATE products SET tracking_type='serial' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[loose]);
      await sql.query("INSERT INTO product_warranty_configs(business_id,product_id,duration) SELECT business_id,product_id,12 FROM product_variants WHERE id=$1",[loose]);
      const serials=[randomUUID(),randomUUID(),randomUUID()];
      for(const code of serials) await sql.query(`INSERT INTO serial_numbers (business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT business_id,location_id,variant_id,id,$2,'in_stock' FROM inventory_batches WHERE variant_id=$1`,[loose,code]);
      const serialSale=await ok({...order,shiftId:nextShift,key:randomUUID(),cash:0,total:60,
        items:[{variantId:loose,quantity:3,serialNumbers:serials,uomConversionId:null}]});
      const readSerial=()=>ok({action:"lookup",invoice:serialSale.invoice});
      const looseLine=(await readSerial()).lines[0];
      assert.equal(looseLine.returnSerials.length,3);
      assert.equal(looseLine.packFactor,null);
      const looseReturn={...reversal,shiftId:nextShift,key:randomUUID(),saleId:serialSale.saleId,
        invoice:serialSale.invoice,saleItemId:looseLine.saleItemId,quantity:1,category:"quality_issue"};
      assert.notEqual((await call(looseReturn)).status,200);
      for(const [index,disposition] of ["inspection","damaged","restock"].entries()){
        const serial=looseLine.returnSerials[index];
        const piece={...looseReturn,key:randomUUID(),disposition,serialIds:[serial.id]};
        const refund=await ok(piece);
        assert.deepEqual(await ok(piece),refund);
        assert.equal(refund.receivableReduction,20);
        assert.notEqual((await call({...piece,key:randomUUID()})).status,200);
        assert.equal(await stock(loose),index===2?58:57);
        assert.equal((await sql.query("SELECT status FROM serial_numbers WHERE id=$1",[serial.id])).rows[0].status,["returned","damaged","in_stock"][index]);
        if(index<2) assert.equal((await readSerial()).lines[0].returnSerials.length,2-index);
        const voided=await sql.query("SELECT 1 FROM customer_warranties WHERE sale_id=$1 AND voided_at IS NOT NULL",[serialSale.saleId]);
        assert.equal(voided.rowCount,index+1);
      }
      assert.equal(Number((await sql.query("SELECT quantity_remaining FROM inventory_batches WHERE variant_id=$1",[loose])).rows[0].quantity_remaining),58);
      // A cheaper replacement must not turn a provider capture into cash.
      // Even after a failed payout, recovery only reads the existing refund.
      const cheaper=await product(10);
      for(const reject of [false,true]){
        valid=false;
        const card={...order,action:"card",key:randomUUID(),shiftId:nextShift,customerId:null,cash:0};
        assert.equal((await ok(card)).status,"pending");
        valid=true;
        const originalSale=await recover(card.key);
        assert.equal(originalSale.status,"completed");
        const source=await ok({action:"lookup",invoice:originalSale.invoice});
        assert.equal(source.canVoid,false);
        assert.ok(source.refundMethods.includes("original_payment"));
        assert.ok(!source.refundMethods.includes("cash"));
        const selection={invoice:source.invoice,saleId:source.saleId,saleItemId:source.lines[0].saleItemId,
          shiftId:nextShift,replacements:[{variantId:cheaper,quantity:1,uomConversionId:null}]};
        assert.deepEqual(await ok({...selection,action:"previewExchange"}),
          {replacementTotal:10,returnTotal:40,difference:-30});
        const payout={...selection,action:"exchange",key:randomUUID(),difference:-30,pin,reason:"Smaller size",refundMethod:"original_payment"};
        const previousRefunds=refunds;
        assert.equal((await call({...payout,refundMethod:"cash"})).status,409);
        failPayout=reject;
        const receipt=await ok(payout);
        failPayout=false;
        assert.equal(receipt.status,reject?"review":"completed",JSON.stringify(receipt));
        assert.equal(receipt.electronic,30);
        assert.equal(receipt.cashOut,0);
        assert.deepEqual(await recover(payout.key),receipt);
        assert.deepEqual(await ok(payout),receipt);
        assert.equal(refunds,previousRefunds+1);
        const unallocated=await ok({action:"lookup",invoice:receipt.replacement});
        assert.equal(unallocated.review,"allocation");
        assert.deepEqual(unallocated.lines,[]);
        assert.equal((await call({...payout,key:randomUUID(),saleId:receipt.replacementId,invoice:receipt.replacement})).status,409);
      }
      const finish=await reg({action:"close",shiftId:nextShift,key:randomUUID(),amount:140});
      assert.equal(finish.data.difference,0,JSON.stringify(finish));
      Object.assign(env,{nativeCustomerPayments:false});
    }
    }finally{Object.assign(env,flags)}
  });

  it("posts stock once, checks authority, and reconciles branch transfers across installed clients", async (t) => {
    if (!(await sql.query("SELECT to_regclass('native_stock_operations') AS name")).rows[0].name)
      return t.skip("Requires optional native-stock-pilot.sql on ezpos_test.");
    const flags = { ...env },
      origin = locationId;
    try {
      Object.assign(env, {
        androidReads: true,
        androidCheckout: true,
        windowsPilot: true,
        nativeReceiving: true,
        nativePurchaseReturns: true,
        nativeSupplierBalances: true,
        nativeCounts: true,
        nativeAdjustments: true,
        nativeTransfers: true,
      });
      await setCap(75);
      const route = "auth/device/stock";
      assert.equal((await api(route, { action: "menu" })).status, 401);
      async function client(platform: string) {
        const terminal = (await api("terminals", { name: "Stock " + randomUUID() })).data.id;
        const code = (await claim(terminal)).data.code;
        const token = (await api("auth/device/login", { ...device(terminal), code, ...login, platform })).data
          .accessToken;
        assert.ok(token);
        const call = (cmd: unknown) => api(route, cmd, token, terminal);
        async function ok(cmd: any) {
          const res = await call(cmd);
          assert.equal(res.status, 200, cmd.action + " " + JSON.stringify(res.data));
          return res.data;
        }
        const list = (section: string, query = "") => ok({ action: "list", section, query });
        return { ok, call, list };
      }
      const { ok, call, list } = await client("windows");
      const dest = (await api("locations", { name: "Wave C" })).data.id;
      assert.ok(dest);
      locationId = dest;
      const phone = await client("android");
      locationId = origin;
      assert.ok((await ok({ action: "menu" })).locations.find((i: any) => i.id === dest));
      const supplierId = (
        await api("contacts/supplier", {
          supplierName: "Wave C",
          phone: "+8801711000000",
          address: "Test address",
          email: randomUUID() + "@example.test",
        })
      ).data.supplierId;
      assert.ok(supplierId);
      async function order(tracking: string, pack = false) {
        const {
          rows: [v],
        } = await sql.query(
          `WITH p AS (INSERT INTO products(business_id,name,status,tracking_type) VALUES($1,'Tea','active',$2) RETURNING id)
          INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
          SELECT $1,p.id,'tea-'||p.id,'active',12 FROM p RETURNING id,sku,product_id`,
          [businessId, tracking],
        );
        let uomConversionId;
        if (pack) {
          const unit = (
            await sql.query("INSERT INTO units(business_id,name,abbreviation) VALUES($1,'Box','box') RETURNING id", [
              businessId,
            ])
          ).rows[0];
          uomConversionId = (
            await sql.query(
              `INSERT INTO product_unit_conversions(business_id,product_id,unit_id,conversion_factor) VALUES($1,$2,$3,12) RETURNING id`,
              [businessId, v.product_id, unit.id],
            )
          ).rows[0].id;
        }
        const po = (
          await api("purchases", {
            items: [{ variantId: v.id, quantity: 8, purchasePrice: pack ? 60 : 5, uomConversionId }],
            supplierId,
            purchaseDate: new Date().toISOString(),
          })
        ).data;
        assert.ok(po.id, JSON.stringify(po));
        return v.sku;
      }
      const sku = await order("none");
      const reason = "Pilot check";
      const cmd = (action: string, { id, tag }: any, body = {}) => ({ action, id, tag, key: randomUUID(), ...body });
      const receive = { quantity: 4, batch: "", expiry: "", serials: [] };
      const [row] = await list("orders", sku);
      const part = cmd("receive", row, receive);
      assert.equal((await phone.list("orders", sku)).length, 1); // Unassigned until first receipt.
      assert.equal((await phone.call(part)).status, 409);
      const [first, again] = await Promise.all([ok(part), ok(part)]);
      assert.deepEqual(first, again);
      assert.equal(first.after, 4);
      assert.deepEqual(await phone.list("orders", sku), []);
      assert.equal((await call({ ...part, key: randomUUID() })).status, 409);
      assert.equal((await phone.call({ action: "recover", key: part.key })).status, 409);
      Object.assign(env, { nativeReceiving: false });
      assert.deepEqual(await ok({ action: "recover", key: part.key }), first);
      const rest = cmd("receive", (await list("orders", sku))[0], receive);
      assert.equal((await call(rest)).status, 403);
      Object.assign(env, { nativeReceiving: true });
      assert.equal((await ok(rest)).after, 8);
      const ret = await ok(
        cmd("supplierReturn", (await list("orders", sku))[0], { quantity: 1, serials: [], reason }),
      );
      assert.equal(ret.after, 7);
      assert.equal(Number(ret.credit), 5);
      const [due] = await list("balances", "Wave C");
      assert.match(due.detail, /35\.00/);
      assert.deepEqual(await phone.list("balances", "Wave C"), []);
      assert.deepEqual(await ok({ action: "list", section: "balances", query: "Wave C", after: due.id }), []);
      Object.assign(env, { syncEnabled: true });
      const unavailable = await call({ action: "menu" });
      assert.equal(unavailable.status, 503);
      assert.equal(unavailable.data.code, "STORE_RECOVERY");
      const { stockOperation, stockEnabled } = await import("../modules/auth/stockOperations.js");
      assert.equal(await stockEnabled(), false);
      await assert.rejects(stockOperation(undefined, part), /inventory permissions/);
      Object.assign(env, { syncEnabled: false });
      const stock = async () => (await list("stock", sku))[0];
      const counted = await ok(cmd("count", await stock(), { reason, quantity: 6, batch: "", serials: [] }));
      assert.equal(counted.after, 7);
      assert.equal((await ok(cmd("approve", (await list("counts", sku))[0]))).after, 6);
      const adjust = cmd("adjust", await stock(), { quantity: 5, reason, kind: "damaged" });
      await ok({ action: "recover", key: adjust.key });
      assert.equal((await call(adjust)).status, 409);
      assert.equal((await ok({ ...adjust, key: randomUUID() })).after, 5);
      const draft = await ok(cmd("transfer", await stock(), { quantity: 2, destination: dest, reason }));
      assert.equal(draft.after, 5);
      const transfer = async () => (await list("transfers", sku))[0];
      assert.equal((await ok(cmd("reserve", await transfer()))).after, 5);
      assert.equal((await ok(cmd("ship", await transfer()))).after, 3);
      for (const expected of [1, 2]) {
        const accept = cmd("accept", (await phone.list("transfers", sku))[0], { quantity: 1, serials: [] });
        const got = await phone.ok(accept);
        assert.equal(got.after, expected);
        assert.deepEqual(await phone.ok(accept), got);
      }
      const movements = await sql.query(
        `SELECT location_id, count(*)::int AS total
          FROM inventory_movements WHERE business_id=$1 AND variant_id=$2 GROUP BY location_id`,
        [businessId, first.variant],
      );
      // Two receipts, one return, one count approval, one correction and one shipment.
      assert.equal(movements.rows.find((r) => r.location_id === origin).total, 6);
      assert.equal(movements.rows.find((r) => r.location_id === dest).total, 2);
      const unaudited = await sql.query(
        `SELECT op FROM native_stock_operations n WHERE business_id=$1
          AND NOT EXISTS (SELECT FROM audit_log a WHERE a.business_id=n.business_id AND a.location_id=n.location_id
            AND a.request_id=n.op::text AND a.action='inventory.native_'||n.action)`,
        [businessId],
      );
      assert.equal(unaudited.rowCount, 0);
      const boxes = await order("none", true);
      const boxLine = async () => (await list("orders", boxes))[0];
      assert.equal((await boxLine()).factor, 12);
      const half = await ok(cmd("receive", await boxLine(), receive));
      assert.equal(half.after, 48);
      const freight = await api("purchases/" + half.document + "/landed-cost", {
        method: "quantity",
        expenses: [{ expenseType: "shipping", amount: 96, isCapitalizable: true }],
      });
      assert.equal(freight.status, 201, JSON.stringify(freight.data));
      assert.equal((await api("landed-costs/" + freight.data.id + "/post", {})).status, 200);
      const full = await ok(cmd("receive", await boxLine(), receive));
      assert.equal(full.after, 96);
      assert.equal(full.landedCost.amount, 48);
      const credit = await ok(cmd("supplierReturn", await boxLine(), { reason, quantity: 1, serials: [] }));
      assert.equal(credit.after, 84);
      assert.equal(Number(credit.credit), 60);
      assert.equal(credit.landedCost.amount, 12);
      const lot = (await list("orders", await order("batch")))[0];
      assert.equal(
        (await call(cmd("receive", lot, { ...receive, batch: "LOT", expiry: "2001-01-01" }))).status,
        400,
      );
      assert.equal((await ok(cmd("receive", lot, { ...receive, batch: "LOT", expiry: "2099-01-01" }))).after, 4);
      const serialSku = await order("serial");
      const serial = async () => (await list("orders", serialSku))[0];
      const serials = [randomUUID(), randomUUID()];
      assert.equal((await ok(cmd("receive", await serial(), { ...receive, quantity: 2, serials }))).after, 2);
      const send = cmd("supplierReturn", await serial(), { quantity: 1, reason });
      assert.equal((await call({ ...send, serials: [randomUUID()] })).status, 409);
      assert.equal((await ok({ ...send, serials: serials.slice(1) })).after, 1);
    } finally {
      Object.assign(env, flags);
      locationId = origin;
    }
  });

  it("reconciles native daily reports with the web and never rings a second online order", async (t) => {
    if (!(await sql.query("SELECT to_regclass('native_office_operations') AS name")).rows[0].name)
      return t.skip("Requires optional native-office-pilot.sql on ezpos_test.");
    const flags = { ...env },
      origin = locationId;
    try {
      Object.assign(env, {
        androidReads: true,
        androidCheckout: true,
        windowsPilot: true,
        nativeCash: true,
        nativeDailyReports: true,
        nativeExpenses: true,
        nativeExpenseEntry: true,
        nativeFinance: true,
        nativeCommissions: true,
        nativeLoyalty: true,
        nativeWarranties: true,
        nativeFulfillment: true,
        nativeOrderProcess: true,
        nativeOrderPack: true,
        nativeOrderReady: true,
        nativeOrderShip: true,
        nativeAlerts: true,
      });
      await setCap(85);
      const route = "auth/device/office";
      assert.equal((await api(route, { action: "menu" })).status, 401);
      async function client(platform: string) {
        const terminal = (await api("terminals", { name: "Office " + randomUUID() })).data.id;
        const code = (await claim(terminal)).data.code;
        const token = (await api("auth/device/login", { ...device(terminal), code, ...login, platform })).data
          .accessToken;
        assert.ok(token);
        const call = (cmd: unknown) => api(route, cmd, token, terminal);
        async function ok(cmd: any) {
          const res = await call(cmd);
          assert.equal(res.status, 200, JSON.stringify([cmd.action, cmd.section, res.data]));
          return res.data;
        }
        const list = (section: string, query = "") => ok({ action: "list", section, query });
        return { ok, call, list };
      }
      const win = await client("windows"),
        phone = await client("android");
      const menu = await win.ok({ action: "menu" });
      assert.equal(menu.sections.length, 8);
      const role = (
        await sql.query(
          "INSERT INTO roles(business_id,name,slug) VALUES($1,'Office reader','office-reader') RETURNING id",
          [businessId],
        )
      ).rows[0].id;
      await sql.query(
        "INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('pos.view','pos.create_sale','cash_register.view','products.view','reports.sales.view','orders.view')",
        [role],
      );
      const reader = { email: "reader-" + randomUUID() + "@example.test", password: login.password };
      assert.equal(
        (await api("users", { ...reader, fullName: "Office reader", roleIds: [role], locationIds: [locationId] }))
          .status,
        201,
      );
      const station = (await api("terminals", { name: "Limited office" })).data.id;
      const token = (
        await api("auth/device/login", { ...device(station), ...reader, code: (await claim(station)).data.code })
      ).data.accessToken;
      assert.ok(token);
      const desk=(body:unknown)=>api("auth/device/desk",body,token,station);
      const tools=await desk({action:"status"});
      assert.equal(tools.status,200);
      assert.equal(tools.data.manage,false);
      assert.equal(tools.data.stock,false);
      assert.equal(tools.data.demand,false);
      assert.deepEqual(tools.data.alerts,[]);
      assert.equal((await desk({action:"request",key:randomUUID(),name:"Test",quantity:1})).status,403);
      assert.equal((await desk({action:"revoke",id:1})).status,403);
      const limited = (body: unknown) => api(route, body, token, station);
      assert.deepEqual((await limited({ action: "menu" })).data.sections, ["day", "orders"]);
      assert.equal((await limited({ action: "list", section: "finance" })).status, 403);
      assert.equal(
        (await limited({ action: "list", section: "day" })).data.metrics.some((m: any) => m.label === "Expenses"),
        false,
      );
      const activation = await api("finance/activation", {
        accounts: [{ name: "Office test cash", type: "cash", openingBalance: 100 }],
      });
      assert.ok([200, 201].includes(activation.status), JSON.stringify(activation.data));
      const cmd = {
        action: "expense",
        key: randomUUID(),
        cents: 1275,
        category: null,
        title: "Courier bags",
        day: menu.today,
      };
      assert.equal((await limited(cmd)).status, 403);
      const late = { ...cmd, key: randomUUID() };
      assert.equal((await win.ok({ action: "recover", key: late.key })).action, "cancelled");
      assert.equal((await win.call(late)).status, 409);
      assert.equal((await win.call({ ...cmd, day: "2020-01-01" })).status, 409);
      const [expense, again] = await Promise.all([win.ok(cmd), win.ok(cmd)]);
      assert.deepEqual(again, expense);
      assert.equal((await phone.call({ action: "recover", key: cmd.key })).status, 409);
      assert.equal((await win.call({ ...cmd, cents: 2500 })).status, 409);
      Object.assign(env, { nativeExpenseEntry: false });
      assert.equal((await win.call({ ...cmd, key: randomUUID() })).status, 403);
      assert.deepEqual(await win.ok({ action: "recover", key: cmd.key }), expense);
      assert.equal((await phone.list("expenses", "Courier bags")).rows.length, 1);
      const entries = await phone.list("finance", "expense");
      assert.equal(entries.rows.length, 1);
      assert.match(entries.rows[0].detail, /Debit 12.75.*Credit 12.75/);
      assert.equal(
        (
          await sql.query(
            "SELECT id FROM journal_entries WHERE source_type='expense' AND business_id=$1 AND source_id=$2",
            [businessId, expense.document],
          )
        ).rowCount,
        1,
      );
      assert.equal(
        (
          await sql.query("SELECT * FROM expense_payments WHERE business_id=$1 AND expense_id=$2", [
            businessId,
            expense.document,
          ])
        ).rowCount,
        0,
      );
      const {
        rows: [v],
      } = await sql.query(
        `WITH p AS (INSERT INTO products(business_id,name,status,tracking_type) VALUES($1,'Wave D tea','active','none') RETURNING id)
    INSERT INTO product_variants(business_id,product_id,sku,status,selling_price,alert_quantity)
    SELECT $1,p.id,'wave-'||p.id,'active',50,10 FROM p RETURNING id,product_id`,
        [businessId],
      );
      await sql.query(
        "INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,10)",
        [businessId, locationId, v.id],
      );
      await sql.query(
        `INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
    VALUES($1,$2,$3,'PACK-D',10,10,10)`,
        [businessId, locationId, v.id],
      );
      const { createOnlineOrder, confirmOnlineOrder } = await import("../modules/commerce/orders.service.js");
      const integrationId = (
        await sql.query(
          "INSERT INTO integrations(business_id,platform,name,location_id,status) VALUES($1,'custom_storefront','Wave D shop',$2,'connected') RETURNING id",
          [businessId, locationId],
        )
      ).rows[0].id;
      const external = {
        businessId,
        channel: "custom_storefront" as const,
        integrationId,
        requestHash: "a".repeat(64),
        externalOrderId: "WEB-114",
        locationId,
        customer: { name: "Web shopper", phone: "+8801711223344" },
        lines: [{ variantId: v.id, quantity: 2 }],
        idempotencyKey: "web-" + randomUUID(),
      };
      const initial = (await sql.query("SELECT count(*)::int n FROM sales WHERE business_id=$1", [businessId]))
        .rows[0].n;
      const [online, duplicate] = await Promise.all([
        createOnlineOrder(external),
        createOnlineOrder({ ...external, idempotencyKey: randomUUID() }),
      ]);
      assert.equal(online.saleId, duplicate.saleId);
      assert.notEqual(online.duplicated, duplicate.duplicated);
      await confirmOnlineOrder(businessId, online.saleId);
      const order = async () => (await phone.list("orders", "WEB-114")).rows[0];
      locationId = (await api("locations", { name: "Wave D second" })).data.id;
      const other = await client("android");
      locationId = origin;
      assert.equal((await other.list("orders")).rows.length, 0);
      assert.equal((await other.list("expenses")).rows.length, 0);
      for (const [action, fields] of [
        ["process", {}],
        ["pack", { packageType: "Box" }],
        ["ready", {}],
        ["dispatch", { courier: "Local courier", tracking: "D-119" }],
      ] as const) {
        const row = await order();
        assert.equal(row?.id, online.saleId, JSON.stringify(row));
        assert.match(row.title, /WEB-114/);
        assert.match(row.detail, /Wave D tea .* × 2/);
        assert.ok(row.actions.includes(action), JSON.stringify(row));
        const payload = { action, ...fields, key: randomUUID(), id: row.id, tag: row.tag };
        assert.equal((await limited(payload)).status, 403);
        const out = await phone.ok(payload);
        assert.deepEqual(await phone.ok(payload), out);
        assert.deepEqual(await phone.ok({ action: "recover", key: payload.key }), out);
        assert.equal((await phone.call({ ...payload, key: randomUUID() })).status, 409);
      }
      const repeated = await createOnlineOrder({ ...external, idempotencyKey: randomUUID() });
      await assert.rejects(createOnlineOrder({ ...external, requestHash: "b".repeat(64) }), /different request/);
      assert.equal(repeated.saleId, online.saleId);
      assert.equal(repeated.duplicated, true);
      assert.equal(
        (await sql.query("SELECT count(*)::int n FROM sales WHERE business_id=$1", [businessId])).rows[0].n,
        initial + 1,
      );
      assert.equal(
        (await sql.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1", [v.id])).rows[0].quantity,
        8,
      );
      for (const table of ["sale_packages", "sale_shipments"])
        assert.equal(
          (await sql.query("SELECT id FROM " + table + " WHERE sale_id=$1", [online.saleId])).rowCount,
          1,
        );
      assert.equal(
        (
          await sql.query("SELECT id FROM sale_order_events WHERE sale_id=$1 AND event_type='shipped'", [
            online.saleId,
          ])
        ).rowCount,
        1,
      );
      const {
        rows: [customer],
      } = await sql.query(
        "INSERT INTO customers(business_id,name,phone) VALUES($1,'Pilot buyer','01711111994') RETURNING id",
        [businessId],
      );
      await sql.query(
        `INSERT INTO sales(business_id,location_id,customer_id,status,subtotal,discount,final_total,due_amount,payment_status,invoice_number)
      VALUES($1,$2,$3,'completed',25,5,20,20,'unpaid','FIX-DUE')`,
        [businessId, locationId, customer.id],
      );
      {
        await sql.query(
          "INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES($1,$2,25,'manual')",
          [businessId, customer.id],
        );
        assert.ok(
          (await phone.list("loyalty")).rows.some((r: any) => r.id === customer.id && r.detail.startsWith("25")),
        );
      }
      await sql.query(
        `INSERT INTO customer_warranties(business_id,location_id,warranty_number,sale_id,sale_item_id,product_id,variant_id,provider,warranty_type,duration,duration_unit,start_date,expiry_date)
      SELECT $1,$2,'W-114',sale_id,id,$3,variant_id,'store','replacement',1,'year',now(),now()+interval '1 year' FROM sale_items WHERE sale_id=$4`,
        [businessId, origin, v.product_id, online.saleId],
      );
      const rule = (
        await sql.query(
          "INSERT INTO commission_rules(business_id,name,calc_method,rate) VALUES($1,'Tea','fixed_per_sale',5) RETURNING id",
          [businessId],
        )
      ).rows[0];
      await sql.query(
        `INSERT INTO commission_entries(business_id,sale_id,salesperson_user_id,rule_id,rule_name_snapshot,calc_method,rate,base_amount,amount)
      VALUES($1,$2,$3,$4,'Tea','fixed_per_sale',5,100,5)`,
        [businessId, online.saleId, userId, rule.id],
      );
      for (const section of menu.sections) {
        const left = await win.list(section),
          right = await phone.list(section);
        if (section === "orders") {
          assert.notEqual(left.rows[0].tag, right.rows[0].tag);
          for (const row of [...left.rows, ...right.rows]) delete row.tag;
        }
        assert.deepEqual(left, right, section);
      }
      assert.equal((await win.list("alerts", "Wave D tea")).rows.length, 1);
      assert.match((await win.list("warranties", "W-114")).rows[0].detail, /active/);
      assert.match((await win.list("commissions", "Tea")).rows[0].detail, /5/);
      const report = await win.list("day");
      const metrics = Object.fromEntries(report.metrics.map((m: any) => [m.label, m.value]));
      async function webReport(path: string) {
        const r = await api("reports/" + path + "?period=today&locationId=" + locationId);
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data;
      }
      assert.ok(metrics.Discounts >= 5);
      assert.ok(metrics["Customer dues now"] >= 20);
      const audits = await sql.query(
        `SELECT n.action FROM native_office_operations n WHERE n.business_id=$1 AND NOT EXISTS(SELECT FROM audit_log a
     WHERE a.business_id=n.business_id AND a.location_id=n.location_id AND a.request_id=n.op::text AND a.action='office.native_'||n.action)`,
        [businessId],
      );
      assert.equal(audits.rowCount, 0);
      const s = (await webReport("sales/summary")).totals;
      assert.equal(metrics["Gross sales"], Number(s.total_gross_sales));
      assert.equal(metrics["Net sales"], Number(s.total_net_sales));
      assert.equal(metrics.Refunds, Number(s.total_refunds));
      assert.equal(metrics.Discounts, Number(s.total_discount));
      assert.equal(metrics.Expenses, Number((await webReport("financial/expenses")).summary.grandTotal));
      assert.equal(
        metrics["Stock now · base units"],
        Number((await webReport("inventory/stock")).valuation.totalUnits),
      );
      assert.equal(
        metrics["Closed drawers · counted"],
        Number((await webReport("financial/register-close")).totals.countedCash),
      );
      assert.equal(
        metrics["Customer dues now"],
        Number((await webReport("financial/receivables")).totals.totalReceivable),
      );
      assert.equal(
        metrics["Supplier dues now"],
        Number((await webReport("purchases/payables")).totals.totalPayable),
      );
      Object.assign(env, { syncEnabled: true });
      const { officeEnabled, officeOperation } = await import("../modules/auth/office.js");
      assert.equal(await officeEnabled(), false);
      await assert.rejects(officeOperation(undefined, cmd), /branch and permissions/);
    } finally {
      locationId = origin;
      Object.assign(env, flags);
    }
  });

  it("separates rejected work from applied reviews and verifies only current branch evidence", async () => {
    const route = "sync/recovery";
    const station = (await api("terminals",{name:"Recovery desk"})).data.id;
    const reference = randomUUID(), card = randomUUID(), invoice = "TEST-" + randomUUID().slice(0,10);
    const inspect = (ref:string = reference) => api(route,{reference:ref,decision:"inspect",request:randomUUID()});
    assert.equal((await api(route,undefined,"")).status,401);
    assert.equal((await api(route)).status,200);
    await sql.query(`INSERT INTO sync_conflicts (business_id,terminal_id,op_id,op_type,reason,message,payload)
      VALUES ($1,$2,$3,'sale.create','stock','private detail','{"contact":"private"}')`,[businessId,station,reference]);
    const rejected = await inspect();
    assert.equal(rejected.status,200);
    assert.equal(rejected.data.state,"unapplied");
    assert.ok(!JSON.stringify(rejected.data).includes("private"));
    const decision = {reference,decision:"verify",request:randomUUID(),revision:rejected.data.revision};
    assert.equal((await api(route,decision)).status,409);
    assert.equal((await api(route,{...decision,decision:"escalate"})).status,200);
    await sql.query(`INSERT INTO sales(business_id,location_id,terminal_id,channel,status,idempotency_key,invoice_number,final_total,due_amount,payment_status)
      VALUES ($1,$2,$3,'pos','completed',$4,$5,5,0,'paid')`,[businessId,locationId,station,reference,invoice]);
    const applied = await inspect(invoice);
    assert.equal(applied.data.state,"applied_review");
    assert.equal(applied.data.reason,"stock");
    await sql.query("UPDATE sync_conflicts SET status='resolved_applied' WHERE business_id=$1 AND op_id=$2",[businessId,reference]);
    assert.equal((await api(route,{...decision,request:randomUUID(),revision:applied.data.revision})).status,409);
    const confirmed = await inspect();
    assert.equal(confirmed.data.state,"confirmed");
    assert.equal(confirmed.data.last.action,"recovery.escalate");
    const verify = {...decision,request:randomUUID(),revision:confirmed.data.revision};
    const saved = await Promise.all([api(route,verify),api(route,verify)]);
    for (const result of saved) assert.equal(result.data.last.action,"recovery.verify");
    const events = await sql.query("SELECT * FROM audit_log WHERE business_id=$1 AND request_id=$2",[businessId,verify.request]);
    assert.equal(events.rowCount,1);
    assert.equal(events.rows[0].actor_user_id,userId);
    assert.equal(events.rows[0].metadata.operation,reference);
    assert.equal((await api(route,{...verify,reference:invoice})).status,409);
    await sql.query(`INSERT INTO pos_card_checkouts (business_id,location_id,terminal_id,cashier_id,checkout_id,transaction_id,origin,payload,amount,status)
      VALUES ($1,$2,$3,$4,$5,$6,'pos','{}',5,'review')`,[businessId,locationId,station,userId,card,"txn-"+card.slice(0,12)]);
    assert.equal((await inspect(card)).data.state,"payment_uncertain");
    assert.ok((await api(route)).data.payments>=1);
    await sql.query("UPDATE pos_card_checkouts SET status='failed' WHERE checkout_id=$1",[card]);
    assert.equal((await inspect(card)).data.state,"payment_rejected");
    // The printed provisional reference is useful before an ACK exists.
    // A mismatched digest must never make the alleged cloud invoice verifiable.
    const provisional="P-"+randomUUID(), event=randomUUID(), originId=randomUUID();
    const pendingSale=(await sql.query(`INSERT INTO sales(business_id,location_id,terminal_id,channel,status,sync_uuid,final_total,due_amount,payment_status,invoice_number)
      VALUES ($1,$2,$3,'pos','completed',$4,5,0,'paid','FIX-PENDING') RETURNING id`,[businessId,locationId,station,originId])).rows[0].id;
    await sql.query(`INSERT INTO accepted_receipts(business_id,location_id,sale_id,origin_uuid,business_day,currency,counter_id,provisional,facts,digest,initial_payment_ids)
      VALUES ($1,$2,$3,$4,current_date,'BDT',$5,$6,'{}','original','{}')`,[businessId,locationId,pendingSale,originId,station,provisional]);
    await sql.query(`INSERT INTO sync_outbox(event_id,business_id,location_id,generation,kind,local_id,entity_id,seq,document)
      VALUES ($1,$2,$3,1,'sale',$4,$5,-$4::integer,jsonb_build_object('recordedAt',now()))`,[event,businessId,locationId,pendingSale,originId]);
    const awaiting=await inspect(provisional);
    assert.equal(awaiting.data.state,"awaiting_ack");
    assert.equal(awaiting.data.verifiable,false);
    assert.equal(awaiting.data.terminal,station);
    await sql.query(`UPDATE sync_outbox SET state='acknowledged',receipt=$2 WHERE event_id=$1`,
      [event,{entityId:originId,factsDigest:"mismatch",invoiceNumber:"untrusted"}]);
    const disputed=await inspect(provisional);
    assert.equal(disputed.data.state,"applied_review");
    assert.equal(disputed.data.invoice,null);
    assert.equal(disputed.data.verifiable,false);
    const flag = (decision:string)=>api(route,{decision,terminal:station,request:randomUUID()});
    assert.equal((await flag("update_failed")).status,200);
    assert.equal((await api(route)).data.updates,1);
    const origin = locationId;
    try {
      locationId = (await api("locations",{name:"Other recovery desk"})).data.id;
      assert.equal((await inspect()).status,404);
      assert.equal((await inspect(card)).status,404);
      assert.equal((await flag("update_restored")).status,404);
      assert.equal((await api(route)).data.updates,0);
    } finally { locationId = origin; }
    assert.equal((await flag("update_restored")).status,200);
    assert.equal((await api(route)).data.updates,0);
  });

  it("invalidates logout and applies role changes to an already signed-in owner", async () => {
    const d = device();
    const first = (await api("auth/device/login", { ...login, ...d })).data;
    await api("auth/device/logout", { ...d, refreshToken:first.refreshToken });
    assert.equal((await status(first.accessToken)).status, 401);
    const current = (await api("auth/device/login", { ...login, ...d })).data;
    await sql.query(`UPDATE business_memberships m SET role_id=r.id FROM roles r
      WHERE r.business_id=m.business_id AND r.slug='manager' AND m.user_id=$1 AND m.business_id=$2`, [userId,businessId]);
    assert.equal((await status(current.accessToken)).status, 403);
  });
});
