/**
 * Flexible Business Operating Model — Phase 1 integration tests.
 *
 * Covers the business-operating-capability surface: the operating model
 * captured at business creation, the mode exposed via /auth/me and the
 * business detail, the Settings → Business Operations snapshot
 * (GET /operations), the dedicated PATCH /mode switch (including the
 * read-only-mode restriction and the "Online Store" auto-provision), and the
 * settings.edit permission gate on business profile/mode changes.
 *
 * Double-guarded like the other suites: plain `npm test` NEVER runs this
 * file — it needs INTEGRATION_TESTS=1 and DATABASE_URL pointing at
 * ezpos_test.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";
import { uniqueEmail } from "./helpers/fixtures.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("business operating model (Phase 1)", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  before(async () => {
    const { default: pgDefault } = await import("pg");
    const client = new pgDefault.Client({
      connectionString: process.env.DATABASE_URL,
    });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    pg = client;
    await ensureTestTrial(client);
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await pg?.end();
  });

  async function registerOwner(): Promise<string> {
    const email = uniqueEmail("bizops");
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "BizOps Owner",
        email,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    const body = (await login.json()) as { accessToken: string };
    return body.accessToken;
  }

  async function createBusiness(
    token: string,
    name: string,
    mode?: "physical_only" | "online_only" | "omnichannel",
  ): Promise<number> {
    const res = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(mode ? { name, mode } : { name }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { business: { id: number } };
    return body.business.id;
  }

  async function getMe(token: string) {
    const res = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return (await res.json()) as {
      businesses: {
        businessId: number;
        mode: "physical_only" | "online_only" | "omnichannel";
      }[];
    };
  }

  it("captures the operating model at business creation and exposes it via /auth/me", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Mode Capture Co", "online_only");

    const me = await getMe(token);
    const membership = me.businesses.find((b) => b.businessId === businessId);
    assert.ok(membership, "created business missing from /auth/me");
    assert.equal(membership.mode, "online_only");

    const detail = await fetch(`${baseUrl}/api/businesses/${businessId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(detail.status, 200);
    const detailBody = (await detail.json()) as {
      business: { mode: string };
    };
    assert.equal(detailBody.business.mode, "online_only");
  });

  it("rechecks new orders, paused stores, held sales and offline terminals before shutdown",async()=>{
    const token=await registerOwner();
    const id=await createBusiness(token,"Shutdown review","omnichannel");
    const headers={Authorization:"Bearer "+token,"X-Business-Id":String(id),"Content-Type":"application/json"};
    const root=baseUrl+"/api/businesses/"+id;
    const snapshot=async()=> (await (await fetch(root+"/operations",{headers})).json()).operations.channels.impact;
    const change=(mode:string,revision:string,devicesSynced=false)=>fetch(root+"/mode",{headers,method:"PATCH",body:JSON.stringify({mode,revision,devicesSynced})});
    const before=await snapshot();
    await pg!.query("INSERT INTO sales (business_id,invoice_number,channel,status) VALUES ($1,'PHASE1-ORDER','woocommerce','pending')",[id]);
    const stale=await change("physical_only",before.revision);
    assert.equal(stale.status,409);
    assert.equal((await stale.json()).code,"MODE_REVIEW_STALE");
    const open=await snapshot();
    assert.equal(open.orders,1);
    assert.equal((await change("physical_only",open.revision)).status,409);
    await pg!.query("UPDATE sales SET status='cancelled' WHERE business_id=$1",[id]);
    await pg!.query("INSERT INTO integrations (business_id,platform,name,status) VALUES ($1,'woocommerce','Waiting','paused')",[id]);
    const paused=await snapshot();
    assert.equal(paused.stores[0].status,"paused");
    assert.equal((await change("physical_only",paused.revision)).status,409);
    await pg!.query("INSERT INTO held_sales (business_id,name,items,location_id,held_by_user_id) SELECT $1,'Test','[{}]',l.id,m.user_id FROM locations l JOIN business_memberships m ON m.business_id=l.business_id WHERE l.business_id=$1 LIMIT 1",[id]);
    const held=await snapshot();
    assert.equal(held.carts,1);
    assert.equal((await change("online_only",held.revision,true)).status,409);
    await pg!.query("DELETE FROM held_sales WHERE business_id=$1",[id]);
    await pg!.query("INSERT INTO pos_terminals (business_id,location_id,name,status) SELECT $1,id,'Front desk','active' FROM locations WHERE business_id=$1",[id]);
    const terminal=await snapshot();
    assert.equal(terminal.terminals,1);
    assert.equal((await change("online_only",terminal.revision)).status,409);
    assert.equal((await change("online_only",terminal.revision,true)).status,200);
  });

  it("records a redacted receipt and refuses duplicate channel operations",async()=>{
    const token=await registerOwner();
    const id=await createBusiness(token,"Receipt","physical_only");
    const headers={Authorization:"Bearer "+token,"X-Business-Id":String(id),"Content-Type":"application/json"};
    const root=baseUrl+"/api/businesses/"+id;
    const operationId=crypto.randomUUID();
    const save=()=>fetch(root+"/mode?operationId="+operationId,{headers,method:"PATCH",body:JSON.stringify({mode:"omnichannel"})});
    assert.equal((await save()).status,200);
    assert.equal((await save()).status,409);
    const status=await fetch(root+"/channel-operations/"+operationId,{headers});
    const record=(await status.json()).data;
    assert.deepEqual(Object.keys(record).sort(),["action","finishedAt","status"]);
    assert.equal(record.status,200);
    assert.equal(record.action,"changeBusinessMode");
    const other=await createBusiness(token,"Second");
    const denied=await fetch(baseUrl+"/api/businesses/"+other+"/channel-operations/"+operationId,{headers:{...headers,"X-Business-Id":String(other)}});
    assert.equal(denied.status,404);
  });

  it("limits a WooCommerce operator to assigned stores and immediately denies a suspended membership",async()=>{
    const token=await registerOwner();
    const id=await createBusiness(token,"Assigned branches","omnichannel");
    // Exercise branch permissions on an entitled shop regardless of test order.
    await selectTestBillingPlan(pg!,id,{storefrontApi:true,woocommerceIntegration:true,
      advancedWebhooks:true,multiLocation:true});
    const ownerHeaders={Authorization:"Bearer "+token,"X-Business-Id":String(id),"Content-Type":"application/json"};
    const post=(path:string,data:unknown)=>fetch(baseUrl+path,{method:"POST",headers:ownerHeaders,body:JSON.stringify(data)});
    const role=await post("/api/roles",{name:"Channel operator",permissionKeys:["integrations.manage","storefront.manage","webhooks.view","webhooks.history","webhooks.create"]});
    assert.equal(role.status,201);
    const {rows}=await pg!.query("SELECT id FROM locations WHERE business_id=$1",[id]);
    const loc=rows[0].id;
    const other=(await pg!.query("INSERT INTO locations (business_id,name) VALUES ($1,'Unassigned') RETURNING id",[id])).rows[0].id;
    const email=uniqueEmail("channel-operator");
    const password="strong-password-123";
    const created=await post("/api/users",{fullName:"Operator",email,password,roleIds:[(await role.json()).data.id],locationIds:[loc]});
    assert.equal(created.status,201);
    const login=await post("/api/auth/login",{email,password});
    const staff=await login.json();
    const headers={...ownerHeaders,Authorization:"Bearer "+staff.accessToken};
    const list=baseUrl+"/api/businesses/"+id+"/integrations";
    const insert=await pg!.query("INSERT INTO integrations (business_id,location_id,name,platform,status) VALUES ($1,$2,'Private','woocommerce','paused'),($1,$3,'Assigned','woocommerce','paused') RETURNING id,name",[id,other,loc]);
    const allowed=await fetch(list,{headers});
    assert.equal(allowed.status,200);
    const overview = await allowed.json();
    assert.deepEqual(overview.data.map((row:{name:string})=>row.name),["Assigned"]);
    assert.equal(overview.data[0].changes, null, "audit.view is separate from integrations.manage");
    assert.equal(overview.data[0].operations.failed, 0);
    assert.equal(allowed.headers.get("cache-control"), "no-store");
    const denied=list+"/"+insert.rows.find(r=>r.name==="Private").id;
    assert.equal((await fetch(denied+"/logs",{headers})).status,403);
    assert.equal((await fetch(denied+"/disconnect",{headers,method:"POST"})).status,403);
    const portal="/api/businesses/"+id+"/storefront/keys";
    const staffPost=(suffix:string,payload:unknown)=>fetch(baseUrl+portal+suffix,{headers,method:"POST",body:JSON.stringify(payload)});
    const keyData={name:"Branch only",scopes:["products:read"],acknowledgeLiveData:true};
    const sites=await pg!.query("INSERT INTO integrations (business_id,location_id,name,platform,status) VALUES ($1,$2,'Allowed','custom_storefront','connected'),($1,$2,'Split','custom_storefront','connected'),($1,$3,'Other','custom_storefront','connected') RETURNING id",[id,loc,other]);
    const [allowedSite,splitSite,otherSite]=sites.rows.map(row=>row.id);
    await pg!.query("INSERT INTO channel_policies(business_id,integration_id,location_id,checkout) VALUES($1,$2,$3,$4)",[id,splitSite,loc,JSON.stringify({branches:[other],deliveryFee:0,taxPercent:0,freeFrom:null,promotion:null,returnOrigin:null})]);
    const webhookPath="/api/businesses/"+id+"/webhooks";
    const seeded=await pg!.query(`insert into webhook_endpoints (business_id,integration_id,location_id,url,events,"secretEncrypted")
    select $1,site,branch,'http://127.0.0.1:9/test',array['order.created'],'{}'::jsonb from (values ($2::int,null::int),($3,null),($4,null),(null,$5::int),(null,$6),(null,null)) v(site,branch) returning id,integration_id,location_id`,[id,allowedSite,splitSite,otherSite,loc,other]);
    const hooks=await fetch(baseUrl+webhookPath,{headers});
    assert.equal(hooks.status,200);
    const visibleHooks=(await hooks.json()).data.map((h:{id:number})=>h.id);
    assert.equal(visibleHooks.length,2);
    for(const hook of seeded.rows){
      const allowed=hook.integration_id===allowedSite||hook.location_id===loc;
      assert.equal(visibleHooks.includes(hook.id),allowed);
      assert.equal((await fetch(baseUrl+webhookPath+"/"+hook.id+"/deliveries",{headers})).status,allowed?200:404);
      assert.equal((await fetch(baseUrl+webhookPath+"/"+hook.id+"/keys",{headers,method:"POST",body:"{}"})).status,403);
    }
    assert.equal((await fetch(baseUrl+webhookPath,{headers,method:"POST",body:JSON.stringify({integrationId:splitSite,url:"http://127.0.0.1:9/test",events:["order.created"]})})).status,403);
    const issue=async(integrationId:number|null)=>{
      const res=await post(portal,{...keyData,integrationId});
      assert.equal(res.status,201);
      return (await res.json()).data.id;
    };
    const hidden=[await issue(null),await issue(otherSite),await issue(splitSite)];
    assert.equal((await fetch(list+"/"+allowedSite+"/merchant-account",{headers,method:"POST",body:"{}"})).status,403);
    const own=await staffPost("",{...keyData,integrationId:allowedSite});
    assert.equal(own.status,201);
    const ownId=(await own.json()).data.id;
    const visible=await fetch(baseUrl+portal,{headers});
    assert.deepEqual((await visible.json()).data.map((k:{id:number})=>k.id),[ownId]);
    await pg!.query("UPDATE storefront_api_keys SET last_used_at=now() WHERE business_id=$1 AND id<>$2",[id,ownId]);
    const operations=baseUrl+"/api/businesses/"+id+"/operations";
    const view=await fetch(operations,{headers});
    assert.equal(view.status,200);
    const impact=(await view.json()).operations.channels.impact;
    assert.equal(impact.keys,1);
    assert.equal(impact.lastApiUse,null);
    const all=(await (await fetch(operations,{headers:ownerHeaders})).json()).operations.channels.impact;
    assert.equal(all.keys,4);
    assert.ok(all.lastApiUse);
    assert.equal((await staffPost("",keyData)).status,403);
    assert.equal((await staffPost("",{...keyData,integrationId:splitSite})).status,409);
    assert.equal((await fetch(list+"/"+splitSite+"/policy",{headers})).status,403);
    await pg!.query("UPDATE storefront_api_keys SET suspended_at=now() WHERE business_id=$1",[id]);
    for(const keyId of hidden){
      assert.equal((await staffPost("/"+keyId+"/resume",{acknowledgeLiveData:true})).status,409);
      assert.equal((await staffPost("/"+keyId+"/revoke",{})).status,409);
    }
    assert.equal((await staffPost("/"+ownId+"/resume",{acknowledgeLiveData:true})).status,200);
    assert.equal((await staffPost("/"+ownId+"/revoke",{})).status,200);
    assert.equal((await pg!.query("SELECT id FROM storefront_api_keys WHERE business_id=$1 AND revoked_at IS NULL AND suspended_at IS NOT NULL",[id])).rowCount,3);
    await pg!.query("UPDATE business_memberships SET status='suspended' WHERE business_id=$1 AND user_id=$2",[id,staff.user.id]);
    assert.equal((await fetch(list,{headers})).status,403);
  });

  it("defaults to physical_only when no mode is sent", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Default Mode Co");
    const me = await getMe(token);
    const membership = me.businesses.find((b) => b.businessId === businessId);
    assert.equal(membership?.mode, "physical_only");
  });

  it("exposes the operations snapshot and readiness flags", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Ops Snapshot Co", "online_only");

    const res = await fetch(`${baseUrl}/api/businesses/${businessId}/operations`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      operations: {
        mode: string;
        counts: { activeLocations: number; activeRegisters: number };
        readiness: { stockSourceReady: boolean; registerReady: boolean };
      };
    };
    assert.equal(body.operations.mode, "online_only");
    // Online-capable signup provisions the single stock source (warehouse)
    // immediately — inventory/orders/purchases work with no physical store.
    assert.equal(body.operations.counts.activeLocations, 1);
    assert.equal(body.operations.readiness.stockSourceReady, true);
    assert.equal(body.operations.readiness.registerReady, false);
  });

  it("provisions the stock source as a warehouse for online-only and a store for omnichannel", async () => {
    const token = await registerOwner();
    const onlineId = await createBusiness(token, "Provision Online Co", "online_only");
    const omniId = await createBusiness(token, "Provision Omni Co", "omnichannel");

    const list = await fetch(`${baseUrl}/api/locations`, {
      headers: { Authorization: `Bearer ${token}`, "X-Business-Id": String(onlineId) },
    });
    assert.equal(list.status, 200);
    const listBody = (await list.json()) as {
      data: { name: string; locationType: string; isDefault: boolean }[];
    };
    const onlineLocation = listBody.data.find((l) => l.isDefault);
    assert.ok(onlineLocation, "online-only business must have a default stock source");
    assert.equal(onlineLocation.name, "Online Store");
    assert.equal(onlineLocation.locationType, "warehouse");

    const omniList = await fetch(`${baseUrl}/api/locations`, {
      headers: { Authorization: `Bearer ${token}`, "X-Business-Id": String(omniId) },
    });
    const omniBody = (await omniList.json()) as {
      data: { name: string; locationType: string; isDefault: boolean }[];
    };
    const omniLocation = omniBody.data.find((l) => l.isDefault);
    assert.ok(omniLocation, "omnichannel business must have a default location");
    assert.equal(omniLocation.name, "Online Store");
    assert.equal(omniLocation.locationType, "store");
  });

  it("keeps the dashboard usable for a business with zero locations", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Zero Location Co");

    const res = await fetch(`${baseUrl}/api/dashboard_summary?period=today`, {
      headers: { Authorization: `Bearer ${token}`, "X-Business-Id": String(businessId) },
    });
    // Previously a 400 ("no locations yet") — the dashboard is meaningful
    // without any physical counter.
    assert.equal(res.status, 200);
  });

  it("blocks counter-sale surfaces for an online-only business even via direct API calls", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Surface Gate Co", "online_only");

    // POS checkout: 403 SURFACE_NOT_ACTIVE before any validation of the cart.
    const sale = await fetch(`${baseUrl}/api/sales`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({ items: [] }),
    });
    assert.equal(sale.status, 403);
    const saleBody = (await sale.json()) as { code?: string };
    assert.equal(saleBody.code, "SURFACE_NOT_ACTIVE");

    // Registers: same gate.
    const registers = await fetch(`${baseUrl}/api/registers`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
    });
    assert.equal(registers.status, 403);
  });

  it("switches modes via PATCH /mode and auto-provisions a stock location for online-capable modes", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Mode Switch Co");

    const patch = await fetch(`${baseUrl}/api/businesses/${businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ mode: "omnichannel" }),
    });
    assert.equal(patch.status, 200);
    const patchBody = (await patch.json()) as {
      business: { mode: string };
    };
    assert.equal(patchBody.business.mode, "omnichannel");

    // Zero locations + online-capable mode ⇒ exactly one stock location.
    const ops = await fetch(`${baseUrl}/api/businesses/${businessId}/operations`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const opsBody = (await ops.json()) as {
      operations: {
        counts: { activeLocations: number };
        readiness: { stockSourceReady: boolean };
      };
    };
    assert.equal(opsBody.operations.counts.activeLocations, 1);
    assert.equal(opsBody.operations.readiness.stockSourceReady, true);
  });

  it("reviews all six transitions, preserves one source and rejects stale saves", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Six transitions");
    const root = baseUrl + "/api/businesses/" + businessId;
    const headers = { Authorization: "Bearer "+token, "Content-Type":"application/json" };
    const snapshot = async () => (await (await fetch(root+"/operations",{headers})).json() as any).operations.channels;
    const save = (mode:string,revision:string) => fetch(root+"/mode",{headers,method:"PATCH",body:JSON.stringify({mode,revision})});
    const first = await snapshot();
    assert.equal(first.blocked.mode,null);
    assert.equal(first.blocked.woo,"mode");
    assert.equal(first.manageWoo,true);
    for (const next of ["online_only","omnichannel","physical_only","omnichannel","online_only","physical_only"]) {
      const state = await snapshot();
      const result = await save(next,state.impact.revision);
      assert.equal(result.status,200,await result.text());
      const after = await snapshot();
      assert.equal(after.impact.mode,next);
      assert.equal(after.sources.length,1);
      assert.equal(after.sources[0].type,"warehouse");
      assert.equal((await save(state.impact.mode,state.impact.revision)).status,409);
    }
    const last = await snapshot();
    const race = await Promise.all(["online_only","omnichannel"].map(m=>save(m,last.impact.revision)));
    assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  });

  it("rejects invalid mode payloads on PATCH /mode", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Mode Invalid Co");

    const bad = await fetch(`${baseUrl}/api/businesses/${businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ mode: "retail" }),
    });
    assert.equal(bad.status, 400);

    const missing = await fetch(`${baseUrl}/api/businesses/${businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);
  });

  it("blocks mode switches and profile changes during read-only access", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "ReadOnly Mode Co");

    // Force the subscription into an expired (read-only) state.
    await pg!.query(
      "UPDATE subscriptions SET status = 'expired' WHERE business_id = $1",
      [businessId],
    );

    // Expiry blocks configuration changes while cleanup stays separate.
    const patch = await fetch(`${baseUrl}/api/businesses/${businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ mode: "online_only" }),
    });
    assert.equal(patch.status, 403);

    // Any other profile write stays blocked by requireFullAccess.
    const put = await fetch(`${baseUrl}/api/businesses/${businessId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: "Should Not Apply" }),
    });
    assert.equal(put.status, 403);
  });

  it("requires settings.edit on business profile and mode changes (staff cannot flip the mode)", async () => {
    const token = await registerOwner();
    const businessId = await createBusiness(token, "Perm Gate Co");

    // Create a manager (no settings.edit in the default manager template).
    const rolesRes = await fetch(`${baseUrl}/api/roles`, {
      headers: { Authorization: `Bearer ${token}`, "X-Business-Id": String(businessId) },
    });
    assert.equal(rolesRes.status, 200);
    const rolesBody = (await rolesRes.json()) as {
      data: { id: number; slug: string }[];
    };
    const managerRole = rolesBody.data.find((role) => role.slug === "manager");
    assert.ok(managerRole, "manager role not seeded");

    const staffEmail = uniqueEmail("bizops-staff");
    const staffRes = await fetch(`${baseUrl}/api/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({
        fullName: "BizOps Manager",
        email: staffEmail,
        password: "strong-password-123",
        roleIds: [managerRole.id],
      }),
    });
    assert.equal(staffRes.status, 201);

    const staffLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: staffEmail,
        password: "strong-password-123",
      }),
    });
    assert.equal(staffLogin.status, 200);
    const staffToken = ((await staffLogin.json()) as { accessToken: string })
      .accessToken;

    const root = baseUrl+"/api/businesses/"+businessId;
    const headers = {Authorization:"Bearer "+staffToken,"X-Business-Id":String(businessId)};
    const snapshot = await fetch(root+"/operations",{headers});
    assert.equal(snapshot.status,200);
    const access=(await snapshot.json()).operations.channels;
    assert.equal(access.blocked.mode,"permission");
    assert.equal(access.manageWoo,false);
    assert.equal((await fetch(root+"/integrations",{headers})).status,403);
    assert.equal((await fetch(root+"/integrations/1/disconnect",{method:"POST",headers})).status,403);

    // Profile update: previously membership-only — now settings.edit gated.
    const staffPut = await fetch(`${baseUrl}/api/businesses/${businessId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${staffToken}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({ name: "Hijacked Name" }),
    });
    assert.equal(staffPut.status, 403);

    // Mode switch: same gate — a manager cannot flip the operating model.
    const staffPatch = await fetch(
      `${baseUrl}/api/businesses/${businessId}/mode`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "X-Business-Id": String(businessId),
        },
        body: JSON.stringify({ mode: "online_only" }),
      },
    );
    assert.equal(staffPatch.status, 403);

    // The owner (wildcard) still can.
    const ownerPatch = await fetch(
      `${baseUrl}/api/businesses/${businessId}/mode`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Business-Id": String(businessId),
        },
        body: JSON.stringify({ mode: "online_only" }),
      },
    );
    assert.equal(ownerPatch.status, 200);
  });
});
