/**
 * Phase 9.3 integration tests: WooCommerce integration — connection with
 * credential validation against a LOCAL mock store, encrypted credentials,
 * product sync, signed order webhooks (create/confirm/cancel/replay),
 * inventory push, and portal isolation. Double-guarded like the other
 * suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("woocommerce integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let nightlyOrders:unknown[]=[],nightlyProducts:unknown[]=[];
  let reconciliation:unknown[]=[];
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  let labActive=false,dropVariation=false;
  function wooRequest(method:string,path:string,payload?:unknown){
    assert.ok(process.env.WOO_LAB && process.env.NODE_ENV==="test");
    const result=spawnSync("php",[resolve("scripts/woo-lab-dispatch.php")],{
      cwd:process.env.WOO_LAB,windowsHide:true,input:JSON.stringify({method,path,payload}),
      encoding:"utf8",timeout:12000});
    assert.equal(result.status,0,"Disposable WooCommerce CLI bridge failed");
    const answer=JSON.parse(result.stdout);
    if(answer.status>=400) console.error(method,path,answer.status,answer.body.code);
    return answer;
  }

  // --- mock WooCommerce store ---
  let wcServer: import("node:http").Server | undefined;
  let wcBaseUrl = "";
  const wcReceived: { method: string; path: string; body: any }[] = [];
  const wcCredentials = { key: "ck_test_mock", secret: "cs_test_mock" };
  let wcValidateCalled = 0;
  let rejectWebhook = false;
  let disabledSecond = false, replacedFirst = false;
  let rejectStock = false;
  let rejectChild=false,skipVerification=false;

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
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    // Minimal WooCommerce REST v3 mock.
    wcServer = createServer((req, res) => {
      const url = req.url ?? "";
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", async () => {
        let body: any = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          body = raw;
        }
        wcReceived.push({ method: req.method ?? "GET", path: url, body });

        const auth = (req.headers.authorization ?? "").replace("Basic ", "");
        const credentialsOk =
          auth === Buffer.from(`${wcCredentials.key}:${wcCredentials.secret}`).toString("base64");

        if(labActive && credentialsOk && !url.includes("/webhooks")){
          const result=wooRequest(req.method??"GET",url.slice("/wp-json/wc/v3".length),body??undefined);
          if(dropVariation && req.method==="POST" && url.endsWith("/variations") && result.status===201){
            dropVariation=false; res.destroy();return;
          }
          res.writeHead(result.status,{"Content-Type":"application/json",Connection:"close"});
          res.end(JSON.stringify(result.body));return;
        }
        if(req.method==="GET"&&url.includes("/webhooks/")){
          const id=Number(url.split("/").pop());
          const topic=id===55?"order.created":"order.updated";
          const registration=wcReceived.slice().reverse().find(r=>r.method==="POST"&&r.body?.topic===topic);
          res.writeHead(200,{"Content-Type":"application/json"});
          res.end(JSON.stringify({id,topic,status:rejectWebhook&&id===56?"disabled":"active",delivery_url:replacedFirst && id===55?'https://unrelated.example.test':registration?.body.delivery_url}));
          return;
        }
        if(url.includes("/products/categories")){
          res.writeHead(200,{"Content-Type":"application/json"});
          res.end(JSON.stringify(req.method==="GET"?[]:{id:771,...body}));return;
        }
        if(req.method==="GET"&&url.includes("?orderby=id")){
          const n=Number(new URL(url,"https://example.test").searchParams.get("page"));
          const data=url.includes("/orders?")?nightlyOrders:nightlyProducts;
          res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(data.slice((n-1)*100,n*100)));return;
        }
        if(req.method==="GET"&&url.includes("/orders?modified_after")){res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(reconciliation));return;}
        if(req.method==="GET"&&/(orders|products)[?]/.test(url)){res.writeHead(200,{"Content-Type":"application/json"});res.end("[]");return;}
        if(req.method==="DELETE"&&url.includes("/webhooks/")){res.writeHead(200,{"Content-Type":"application/json"});res.end("{}");return;}
        if (url.startsWith("/wp-json/wc/v3/data")) {
          if (!credentialsOk) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "Invalid credentials" }));
            return;
          }
          wcValidateCalled += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ environment: { version: "8.0.0" } }));
          return;
        }
        if (url.startsWith("/wp-json/wc/v3/webhooks") && req.method === "POST") {
          const registration=body as {topic:string;secret:string;delivery_url:string};
          const hookId=registration.topic==="order.created"?55:56;
          const probe="webhook_id="+hookId;
          const signature=(await import("node:crypto")).createHmac("sha256",registration.secret).update(probe).digest("base64");
          if(!skipVerification){
          const reply=await fetch(baseUrl+new URL(registration.delivery_url).pathname,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","x-wc-webhook-signature":signature},body:probe});
          assert.equal(reply.status,200);}
          res.writeHead(rejectWebhook ? 503 : 201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rejectWebhook ? {} : { id: hookId, topic: registration.topic, delivery_url: registration.delivery_url, status: disabledSecond && hookId===56?'disabled':'active' }));
          return;
        }
        if(url.includes("/variations?sku=")){res.writeHead(200,{"Content-Type":"application/json"});res.end("[]");return;}
        if(rejectChild&&url.endsWith("/variations")&&body.sku==="WC-Child"){res.writeHead(503);res.end("{}");return;}
        if (url.startsWith("/wp-json/wc/v3/products") && req.method === "POST") {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 900 + wcReceived.length, ...body }));
          return;
        }
        if (/\/variations$/.test(url) && req.method === "POST") {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 950 + wcReceived.length, ...body }));
          return;
        }
        if (rejectStock && req.method === "PUT") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "sensitive remote content" }));
          return;
        }
        if (/\/products\/\d+$/.test(url) && req.method === "PUT") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: Number(url.split("/").pop()), ...body }));
          return;
        }
        if (/\/variations\/\d+$/.test(url) && req.method === "PUT") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: Number(url.split("/").pop()), ...body }));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Not found" }));
      });
    });
    wcServer.listen(0);
    const wcAddress = wcServer.address() as AddressInfo;
    wcBaseUrl = `http://127.0.0.1:${wcAddress.port}`;
  });

  after(async () => {
    server?.close();
    wcServer?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () =>
    `wc-${Date.now()}-${(counter += 1)}@example.test`;

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  async function api(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
        ...(labActive ? { Connection: "close" } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  async function createOwnerCtx(businessName: string): Promise<Ctx> {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "WC Test",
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
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: businessName }),
    });
    assert.equal(biz.status, 201);
    const bizBody = (await biz.json()) as { business: { id: number } };
    const loc = await fetch(`${baseUrl}/api/locations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
        "X-Business-Id": String(bizBody.business.id),
      },
      body: JSON.stringify({ name: "Main Store" }),
    });
    assert.equal(loc.status, 201);
    return {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
  }

  async function seedVariant(
    businessId: number,
    qty: number,
  ): Promise<number> {
    counter += 1;
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'batch', 'active') RETURNING id`,
      [businessId, `WC Product ${counter}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 120, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `WCSKU-${counter}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    // Batch-tracked stock is sold FIFO from batches — real stocked products
    // always have them (created at purchase/opening).
    await pg!.query(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, $4, 80, $5, $5)`,
      [businessId, variant.rows[0]!.id, location.id, `WCB-${counter}`, qty],
    );
    return variant.rows[0]!.id as number;
  }

  it("rejects a partial WooCommerce monetary snapshot before pricing",async()=>{
    const {readWooCommerceAmounts}=await import("../modules/integrations/integrations.service.js");
    const order={id:77,status:"pending",line_items:[{product_id:12,quantity:1}]};
    assert.equal(readWooCommerceAmounts(order),undefined);
    for(const partial of [{currency:"USD"},{shipping_total:"15.00"},{line_items:[{quantity:1,total:"120.00"}]}])
      assert.throws(()=>readWooCommerceAmounts({...order,...partial}),/amount|currency/);
  });

  it("distinguishes edited Woo orders from reordered or split lines", async () => {
    const {wooOrderChanged}=await import("../modules/integrations/integrations.service.js");
    const local=[{product:"5",variation:"8",quantity:2},{product:"2",variation:null,quantity:1}];
    const item={product_id:5,variation_id:8,quantity:1};
    const order={id:1,status:"pending",currency:"BDT",total:"12.50",
      line_items:[{product_id:2,variation_id:0,quantity:1},item,item]};
    assert.equal(wooOrderChanged(order,12.5,local),false);
    for(const changed of [{currency:"USD"},{total:"15.00"},{line_items:[]},
      {line_items:[item,{...item,variation_id:12}]},{line_items:[{...item,quantity:-2}]}]){
      assert.equal(wooOrderChanged({...order,...changed},12.5,local),true);
    }
  });

  if (process.env.WOO_LAB) it("runs a real WooCommerce catalog, lost response, order, cancellation and refund", async () => {
    const owner = await createOwnerCtx("Isolated Woo shop");
    const root = "/api/businesses/" + owner.businessId;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    const variant = await seedVariant(owner.businessId,7);
    const sku = "Lab-" + Date.now();
    const product = (await pg!.query("UPDATE product_variants SET sku=$1 WHERE id=$2 RETURNING product_id",[sku,variant])).rows[0].product_id;
    await pg!.query("UPDATE products SET has_variants=true WHERE id=$1",[product]);
    await pg!.query("INSERT INTO product_variants (business_id,product_id,sku,selling_price,is_default,status) VALUES ($1,$2,$3,99,false,'active')",[owner.businessId,product,sku+"-blue"]);
    labActive=true;
    try {
      const link = await api(owner,"POST",root+"/integrations/woocommerce/connect",{name:"Local demo",storeUrl:wcBaseUrl,consumerKey:wcCredentials.key,consumerSecret:wcCredentials.secret});
      assert.equal(link.status,201,link.body.message);
      const id=link.body.data.integrationId;
      const sync=(kind:string)=>api(owner,"POST",root+"/integrations/"+id+"/sync-"+kind);
      dropVariation=true;
      assert.equal((await sync("products")).status,409);
      assert.equal(dropVariation,false);
      const recovered=await sync("products");
      assert.equal(recovered.status,200,recovered.body.message);
      const mapping=(await pg!.query("SELECT external_product_id,external_variation_id FROM integration_variant_mappings WHERE integration_id=$1 AND ez_variant_id=$2",[id,variant])).rows[0];
      const parent=Number(mapping.external_product_id),child=Number(mapping.external_variation_id);
      const variations="/products/"+parent+"/variations";
      const children=wooRequest("GET",variations).body;
      assert.equal(children.length,2);
      assert.deepEqual(children.map((c:any)=>c.sku).sort(),[sku,sku+"-blue"]);
      assert.equal(children.find((c:any)=>c.id===child).stock_quantity,7);
      const order=()=>wooRequest("POST","/orders",{payment_method:"cod",status:"pending",currency:"BDT",
        billing:{first_name:"Demo",phone:"01700000000"},line_items:[{product_id:parent,variation_id:child,quantity:2}]}).body;
      const secret=(await pg!.query("SELECT webhook_secret FROM integrations WHERE id=$1",[id])).rows[0].webhook_secret;
      const deliver=async (data:unknown)=>{
        const body=JSON.stringify(data);
        const res=await fetch(baseUrl+new URL(link.body.data.webhookDeliveryUrl).pathname,{method:"POST",headers:{Connection:"close","Content-Type":"application/json",
          "X-WC-Webhook-Signature":createHmac("sha256",secret).update(body).digest("base64")},body});
        assert.equal(res.status,200,await res.text());
      };
      const pending=order();
      assert.equal(Number(pending.total),240,JSON.stringify(pending.code));
      await deliver(pending); await deliver(pending);
      const held=async()=> (await pg!.query("SELECT reserved_quantity FROM inventory_stock WHERE variant_id=$1",[variant])).rows[0].reserved_quantity;
      assert.equal(await held(),2);
      const edit={...pending,line_items:pending.line_items.map((item:any)=>({...item,quantity:4}))};
      await deliver(edit);
      const state=async()=> (await pg!.query("SELECT status FROM channel_remote_orders WHERE integration_id=$1 AND external_id=$2",[id,String(pending.id)])).rows[0].status;
      assert.equal(await state(),"review");
      assert.equal(await held(),2);
      await deliver(pending);
      assert.equal(await state(),"linked");
      assert.equal((await sync("stock")).status,200);
      assert.equal(wooRequest("GET",variations+"/"+child).body.stock_quantity,5);
      await deliver(wooRequest("PUT","/orders/"+pending.id,{status:"cancelled"}).body);
      assert.equal(await held(),0);
      const another=order();
      await deliver(another);
      const refund=wooRequest("POST","/orders/"+another.id+"/refunds",{amount:"100.00",api_refund:false,reason:"Sample partial refund"});
      assert.equal(refund.status,201,refund.body.code);
      const changed=wooRequest("GET","/orders/"+another.id).body;
      assert.equal(changed.refunds.length,1);
      await deliver(changed);
      assert.equal((await pg!.query("SELECT id FROM integration_sync_logs WHERE integration_id=$1 AND job_type='refund_review'",[id])).rowCount,1);
      assert.equal((await pg!.query("SELECT id FROM sales WHERE business_id=$1",[owner.businessId])).rowCount,2);
    } finally {labActive=false;dropVariation=false}
  });

  it("connects a store after validating credentials and stores them encrypted", async () => {
    const owner = await createOwnerCtx("WC Connect Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, {
      mode: "omnichannel",
    });

    // Invalid credentials are rejected before anything is stored.
    const bad = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/woocommerce/connect`,
      {
        name: "Bad store",
        storeUrl: wcBaseUrl,
        consumerKey: "ck_wrong_value",
        consumerSecret: "cs_wrong_value",
      },
    );
    assert.equal(bad.status, 409);

    const good = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/woocommerce/connect`,
      {
        name: "My WC store",
        storeUrl: wcBaseUrl,
        consumerKey: wcCredentials.key,
        consumerSecret: wcCredentials.secret,
      },
    );
    assert.equal(good.status, 201);
    assert.ok(good.body.data.webhookDeliveryUrl.includes("/webhook/"));
    const id = good.body.data.integrationId;
    const state = (await pg!.query("SELECT webhook_secret, customer_sync_enabled FROM integrations WHERE id=$1", [id])).rows[0];
    assert.equal(state.customer_sync_enabled, false);
    assert.ok(!good.body.data.webhookDeliveryUrl.includes(state.webhook_secret));
    assert.equal((await pg!.query("SELECT id FROM integration_sync_jobs WHERE integration_id=$1", [id])).rowCount, 0);

    const path="/api/businesses/"+owner.businessId+"/integrations/"+id+"/health";
    const health=await api(owner,"GET",path);
    assert.equal(health.status,200);
    assert.deepEqual(health.body.data.checks.map((c:{ok:boolean})=>c.ok),[true,true,true,true,true]);
    assert.ok(!JSON.stringify(health.body).includes("/webhook/"));
    rejectWebhook=true;
    try{
      const issue=await api(owner,"GET",path);
      assert.deepEqual(issue.body.data.checks.filter((c:{ok:boolean})=>!c.ok),[{key:"order.updated",ok:false}]);
    }finally{rejectWebhook=false;}
    const queue=path.replace("/health","/queue");
    const jobs=(await pg!.query("INSERT INTO integration_sync_jobs (integration_id,business_id,job_type,source_key,policy_version,status,payload) SELECT $1,$2,k,k||':store',0,'dead',jsonb_build_object('secret','sensitive-test') FROM unnest(ARRAY['stock_push','refund_sync','customer_push','product_push']) k RETURNING id,job_type",[id,owner.businessId])).rows;
    const snapshot=await api(owner,"GET",queue);
    assert.equal(snapshot.status,200,snapshot.body.message);
    assert.equal(snapshot.body.data.counts.failed,4);
    await pg!.query("INSERT INTO integration_sync_logs (business_id,integration_id,job_type,direction,status,message,created_at) VALUES ($1,$2,'stock_push','push','error','sensitive-test',now()),($1,$2,'order_review','webhook','error','sensitive-test',now()-interval '9 days')",[owner.businessId,id]);
    const overview = (await api(owner,"GET","/api/businesses/"+owner.businessId+"/integrations")).body.data[0];
    assert.equal(overview.trend.length,7);
    assert.ok(overview.trend[6].failed>=1);
    assert.equal(overview.incidents[0].kind,"stock_push");
    assert.deepEqual(Object.keys(overview.incidents[0]).sort(),["at","id","kind"]);
    assert.equal(overview.incidents.some((row:any)=>row.kind==="order_review"),false);
    assert.equal(overview.operations.failed,4);
    assert.equal(overview.operations.delayed,0);
    assert.equal(overview.deliveryVerified,true);
    assert.ok(overview.changes.some((e:any)=>e.action==="integration.connected"));
    assert.ok(overview.changes.every((e:any)=>Object.keys(e).sort().join(",")==="action,actor,at,id"));
    assert.ok(!JSON.stringify(overview).includes("sensitive-test"));
    assert.ok(!JSON.stringify(snapshot.body).includes('sensitive-test'));
    assert.deepEqual(snapshot.body.data.jobs.filter((j:any)=>j.retryable).map((j:any)=>j.kind),["stock_push"]);
    const retry=(job:number)=>api(owner,"POST",queue+"/"+job+"/retry");
    for(const blocked of jobs.filter(j=>j.job_type!=="stock_push"))assert.equal((await retry(blocked.id)).status,409);
    const stockJob=jobs.find(j=>j.job_type==="stock_push").id;
    const retries=await Promise.all([retry(stockJob),retry(stockJob)]);
    assert.deepEqual(retries.map(r=>r.status).sort(),[200,409]);
    assert.equal((await api(owner,"GET",queue)).body.data.counts.queued,1);
    await pg!.query("UPDATE integration_sync_jobs SET status='cancelled' WHERE integration_id=$1",[id]);
    const settingsUrl=path.replace("/health","/policy");
    await pg!.query("INSERT INTO products (business_id,name,product_type,tracking_type,status) SELECT $1,'Catalog '||n,'physical','batch','active' FROM generate_series(1,5101) n",[owner.businessId]);
    const first=(await api(owner,"GET",settingsUrl)).body.data;
    assert.equal(first.catalog.length,100);
    const second=(await api(owner,"GET",settingsUrl+"?after="+first.nextProduct)).body.data;
    assert.ok(second.catalog[0].id>first.nextProduct);
    const match=(await api(owner,"GET",settingsUrl+"?q=Catalog%205101")).body.data;
    assert.equal(match.catalog.length,1);
    const include=[first.catalog[0].id,match.catalog[0].id];
    assert.equal((await api(owner,"PUT",settingsUrl,{priceMode:"base",buffer:2,currency:"BDT",revision:0,productIds:include})).status,200);
    assert.deepEqual((await api(owner,"GET",settingsUrl)).body.data.productIds,include);
    // Credentials at rest are ciphertext — the plaintext must not appear.
    const stored = await pg!.query(
      "SELECT cipher_text, iv, auth_tag FROM integration_credentials ORDER BY id DESC LIMIT 1",
    );
    const cipherText = stored.rows[0]!.cipher_text as string;
    assert.ok(cipherText.length > 0);
    assert.equal(cipherText.includes(wcCredentials.key), false);
    assert.equal(cipherText.includes(wcCredentials.secret), false);
    // Everything that reads credentials decrypts to the right values.
    assert.ok(wcValidateCalled >= 1);

    const list = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/integrations`,
    );
    assert.equal(list.status, 200);
    const integration = list.body.data[0];
    assert.equal(integration.status, "connected");
    assert.equal(
      JSON.stringify(list.body.data).includes(wcCredentials.secret),
      false,
    );
  });

  it("keeps failed webhook registrations inactive, without queuing products", async () => {
    const owner = await createOwnerCtx("Failed registration");
    await api(owner, "PATCH", "/api/businesses/" + owner.businessId + "/mode", { mode: "omnichannel" });
    const root = "/api/businesses/" + owner.businessId + "/integrations";
    rejectWebhook = true;
    try {
      const failed = await api(owner, "POST", root + "/woocommerce/connect", {
        name: "Unavailable", storeUrl: wcBaseUrl, consumerKey: wcCredentials.key, consumerSecret: wcCredentials.secret,
      });
      assert.equal(failed.status, 409);
      const link = (await api(owner, "GET", root)).body.data[0];
      assert.equal(link.status, "error");
      assert.equal((await pg!.query("SELECT id FROM integration_sync_jobs WHERE integration_id=$1", [link.id])).rowCount, 0);
      assert.equal((await api(owner, "POST", root + "/" + link.id + "/disconnect")).status, 200);
    } finally {
      rejectWebhook = false;
    }
  });

  it("refuses a disabled second subscription and never removes a reassigned webhook", async () => {
    const owner = await createOwnerCtx("Subscription changes");
    const base = "/api/businesses/" + owner.businessId;
    await api(owner, "PATCH", base + "/mode", { mode: "omnichannel" });
    const root = base + "/integrations";
    const start = wcReceived.length;
    disabledSecond = true;
    try {
      const result = await api(owner, "POST", root + "/woocommerce/connect", {
        name: "Disabled hook", storeUrl: wcBaseUrl, consumerKey: wcCredentials.key, consumerSecret: wcCredentials.secret,
      });
      assert.equal(result.status, 409);
      const link = (await api(owner, "GET", root)).body.data[0];
      assert.equal(link.status, "error");
      replacedFirst = true;
      assert.equal((await api(owner, "POST", root + "/" + link.id + "/disconnect")).status, 200);
      const deletes = wcReceived.slice(start).filter(r => r.method === "DELETE");
      assert.deepEqual(deletes.map(r => r.path), ["/wp-json/wc/v3/webhooks/56?force=true"]);
      const review = await pg!.query("SELECT status FROM integration_sync_logs WHERE integration_id=$1 AND job_type='webhook_cleanup'",[link.id]);
      assert.equal(review.rows[0]?.status, "error");
      assert.equal((await pg!.query("SELECT id FROM integration_credentials WHERE integration_id=$1",[link.id])).rowCount, 0);
    } finally {
      disabledSecond = replacedFirst = false;
    }
  });

  it("blocks unverified exports and resumes a partially published option set",async()=>{
    const owner=await createOwnerCtx("WC options");
    const root="/api/businesses/"+owner.businessId;
    await api(owner,"PATCH",root+"/mode",{mode:"omnichannel"});
    const variant=await seedVariant(owner.businessId,5);
    const product=(await pg!.query("UPDATE products SET has_variants=true WHERE id=(SELECT product_id FROM product_variants WHERE id=$1) RETURNING id",[variant])).rows[0].id;
    await pg!.query("INSERT INTO product_variants (business_id,product_id,sku,selling_price,is_default,status) VALUES ($1,$2,'WC-Child',99,false,'active')",[owner.businessId,product]);
    skipVerification=true;
    try{
      const link=await api(owner,"POST",root+"/integrations/woocommerce/connect",{name:"Options",storeUrl:wcBaseUrl,consumerKey:wcCredentials.key,consumerSecret:wcCredentials.secret});
      const id=link.body.data.integrationId;
      const sync=()=>api(owner,"POST",root+"/integrations/"+id+"/sync-products");
      const start=wcReceived.length;
      assert.equal((await sync()).status,409);
      assert.equal(wcReceived.length,start);
      const {webhook_secret}= (await pg!.query("SELECT webhook_secret FROM integrations WHERE id=$1",[id])).rows[0];
      const body="webhook_id=55";
      const response=await fetch(baseUrl+new URL(link.body.data.webhookDeliveryUrl).pathname,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","x-wc-webhook-signature":createHmac("sha256",webhook_secret).update(body).digest("base64")},body});
      assert.equal(response.status,200);
      rejectChild=true;
      assert.equal((await sync()).status,409);
      rejectChild=false;
      assert.equal((await sync()).status,200);
      const writes=wcReceived.slice(start).filter(r=>r.method==="POST");
      assert.equal(writes.filter(r=>r.path.endsWith("/products")).length,1);
      assert.equal(writes.filter(r=>r.path.endsWith("/variations")).length,3);
      assert.equal((await pg!.query("SELECT 1 FROM integration_variant_mappings WHERE integration_id=$1",[id])).rowCount,2);
    }finally{rejectChild=false;skipVerification=false;}
  });

  it("product sync pushes unmapped products and records mappings", async () => {
    const owner = await createOwnerCtx("WC Sync Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, {
      mode: "omnichannel",
    });
    const variantId = await seedVariant(owner.businessId, 6);
    await pg!.query("WITH c AS (INSERT INTO categories(business_id,name,status) VALUES($1,'Apparel','active') RETURNING id) UPDATE products SET category_id=c.id FROM c WHERE products.id=(SELECT product_id FROM product_variants WHERE id=$2)",[owner.businessId,variantId]);
    const connect = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/woocommerce/connect`,
      {
        name: "Sync store",
        storeUrl: wcBaseUrl,
        consumerKey: wcCredentials.key,
        consumerSecret: wcCredentials.secret,
      },
    );
    const integrationId = connect.body.data.integrationId as number;

    const policyUrl="/api/businesses/"+owner.businessId+"/integrations/"+integrationId+"/policy";
    const settings=await api(owner,"GET",policyUrl);
    assert.equal(settings.status,200);
    const draft={revision:0,buffer:1,currency:"BDT",priceMode:"base",productIds:[]};
    assert.equal((await api(owner,"PUT",policyUrl,draft)).status,200);
    assert.equal((await api(owner,"PUT",policyUrl,draft)).status,409);
    const hidden=await api(owner,"POST",policyUrl.replace("/policy","/sync-products"));
    assert.equal(hidden.body.data.pushed,0);
    assert.equal((await api(owner,"PUT",policyUrl,{...draft,revision:1,buffer:0,productIds:null,categories:true})).status,200);
    const sync = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/${integrationId}/sync-products`,
    );
    assert.equal(sync.status, 200);
    assert.equal(sync.body.data.pushed, 1);

    const mapping = await pg!.query(
      "SELECT external_product_id FROM integration_product_mappings WHERE integration_id = $1 AND ez_product_id = (SELECT product_id FROM product_variants WHERE id = $2)",
      [integrationId, variantId],
    );
    assert.equal(mapping.rows.length, 1);
    assert.ok(mapping.rows[0]!.external_product_id !== null);

    // The mock store received the product with the ezPos price and stock.
    const pushed = wcReceived.filter(
      (r) => r.method === "POST" && r.path.startsWith("/wp-json/wc/v3/products"),
    );
    assert.ok(
      pushed.some(
        (r) => (r.body as any).regular_price === "120.00" && (r.body as any).stock_quantity === 6 && r.body.categories?.[0]?.id===771,
      ),
    );
    await pg!.query("UPDATE product_variants SET selling_price=135 WHERE id=$1",[variantId]);
    const beforePrice=wcReceived.length;
    const repriced=await api(owner,"POST",policyUrl.replace("/policy","/sync-products"));
    assert.equal(repriced.status,200);
    assert.ok(wcReceived.slice(beforePrice).some(r=>r.method==="PUT"&&r.body.regular_price==="135.00"));
    await pg!.query("UPDATE inventory_stock SET quantity=3 WHERE variant_id=$1", [variantId]);
    const stockPath = "/api/businesses/" + owner.businessId + "/integrations/" + integrationId + "/sync-stock";
    rejectStock = true;
    try {
      assert.equal((await api(owner, "POST", stockPath)).status, 409);
      const link = await pg!.query("SELECT last_sync_at FROM integrations WHERE id=$1", [integrationId]);
      assert.equal(link.rows[0].last_sync_at, null);
      const log = await pg!.query("SELECT message FROM integration_sync_logs WHERE integration_id=$1 AND job_type='stock_push'", [integrationId]);
      assert.match(log.rows[0].message, /HTTP 503/);
      assert.doesNotMatch(log.rows[0].message, /sensitive/);
    } finally {
      rejectStock = false;
    }
    const writes = wcReceived.length;
    process.env.EZPOS_PAUSE_EXPORTS = String(owner.businessId);
    try {
      const stopped = await api(owner, "POST", "/api/businesses/" + owner.businessId + "/integrations/" + integrationId + "/sync-stock");
      assert.equal(stopped.status, 409);
      assert.equal(wcReceived.length, writes);
    } finally {
      delete process.env.EZPOS_PAUSE_EXPORTS;
    }
    const stock = await api(owner, "POST", "/api/businesses/" + owner.businessId + "/integrations/" + integrationId + "/sync-stock");
    assert.equal(stock.status, 200);
    assert.equal(wcReceived.at(-1)?.body.stock_quantity, 3);
    assert.equal(wcReceived.at(-1)?.method, "PUT");
    await pg!.query("INSERT INTO integration_sync_jobs(business_id,integration_id,job_type) VALUES ($1,$2,'product_push')",
      [owner.businessId, integrationId]);
    // Seed enough additional links to force a second stock page.
    await pg!.query(`WITH variants AS (
      INSERT INTO product_variants(business_id,product_id,sku,selling_price,is_default,status)
      SELECT business_id,product_id,'bulk-' || n,125,false,'active'
      FROM product_variants CROSS JOIN generate_series(1,500) n WHERE id=$1
      RETURNING id,business_id)
      INSERT INTO integration_variant_mappings(business_id,integration_id,ez_variant_id,external_product_id,external_variation_id)
      SELECT business_id,$2,id,$3,id::text FROM variants`, [variantId,integrationId,mapping.rows[0].external_product_id]);
    const pageStart = wcReceived.length;
    const paged = await api(owner, "POST", stockPath);
    assert.equal(paged.status, 200);
    assert.equal(paged.body.data.pushed, 501);
    assert.equal(new Set(wcReceived.slice(pageStart).map(record => record.path)).size, 501);
    const before = wcReceived.length;
    const { processSyncJobs } = await import("../modules/integrations/integrations.service.js");
    await processSyncJobs();
    assert.equal(wcReceived.length, before, "legacy export must not run");
    assert.equal((await pg!.query("SELECT status FROM integration_sync_jobs WHERE integration_id=$1", [integrationId])).rows[0].status, "cancelled");
    await pg!.query("INSERT INTO integration_sync_jobs(business_id,integration_id,job_type) VALUES ($1,$2,'stock_push')",
      [owner.businessId, integrationId]);
    const disconnected = await api(owner, "POST", "/api/businesses/" + owner.businessId + "/integrations/" + integrationId + "/disconnect");
    assert.equal(disconnected.status, 200);
    const blocked = await api(owner, "POST", "/api/businesses/" + owner.businessId + "/integrations/" + integrationId + "/sync-stock");
    assert.equal(blocked.status, 409);
    await processSyncJobs();
    assert.deepEqual(wcReceived.slice(before).map(r=>[r.method,r.path]),[55,56].flatMap(id => [["GET","/wp-json/wc/v3/webhooks/"+id],["DELETE","/wp-json/wc/v3/webhooks/"+id+"?force=true"]]));
    assert.equal((await pg!.query("SELECT 1 FROM integration_credentials WHERE integration_id=$1",[integrationId])).rowCount,0);
    const reconnected=await api(owner,"POST","/api/businesses/"+owner.businessId+"/integrations/woocommerce/connect",{name:"Reconnected",storeUrl:wcBaseUrl,consumerKey:wcCredentials.key,consumerSecret:wcCredentials.secret});
    assert.equal(reconnected.body.data.integrationId,integrationId);
    assert.equal((await pg!.query("SELECT 1 FROM integration_variant_mappings WHERE integration_id=$1",[integrationId])).rowCount,501);
    const jobs = await pg!.query("SELECT status FROM integration_sync_jobs WHERE integration_id=$1", [integrationId]);
    assert.deepEqual(jobs.rows.map(row => row.status), ["cancelled", "cancelled"]);
    const {enqueueDueStores}=await import("../jobs/integrationJobs.js");
    const cutoff=new Date("2002-01-01T00:00:00Z");
    await pg!.query("UPDATE integrations SET sync_after='2001-01-01' WHERE id=$1",[integrationId]);
    await Promise.all([enqueueDueStores(cutoff),enqueueDueStores(cutoff)]);
    const scheduled=await pg!.query("SELECT job_type,policy_version FROM integration_sync_jobs WHERE integration_id=$1 AND status='queued' ORDER BY job_type",[integrationId]);
    assert.deepEqual(scheduled.rows.map(r=>r.job_type),["order_reconcile","stock_push"]);
    assert.equal(scheduled.rows[1].policy_version,2);
    await pg!.query("UPDATE integration_sync_jobs SET next_attempt_at='2001-01-01',policy_version=1 WHERE integration_id=$1 AND status='queued'",[integrationId]);
    const requests=wcReceived.length;
    await processSyncJobs(cutoff,"exports");
    assert.equal(wcReceived.length,requests);
    assert.equal((await pg!.query("SELECT job_type FROM integration_sync_jobs WHERE integration_id=$1 AND status='queued'",[integrationId])).rows[0].job_type,"order_reconcile");
    await processSyncJobs(cutoff,"orders");
    assert.equal((await pg!.query("SELECT 1 FROM integration_sync_jobs WHERE integration_id=$1 AND status='queued'",[integrationId])).rowCount,0);
  });

  it("processes signed order webhooks: creation, retries, unverified payments and terminal events", async () => {
    const owner = await createOwnerCtx("WC Webhook Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, {
      mode: "omnichannel",
    });
    const variantId = await seedVariant(owner.businessId, 10);
    const connect = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/woocommerce/connect`,
      {
        name: "Webhook store",
        storeUrl: wcBaseUrl,
        consumerKey: wcCredentials.key,
        consumerSecret: wcCredentials.secret,
      },
    );
    const integrationId = connect.body.data.integrationId as number;
    const integration = (await pg!.query(
      "SELECT webhook_secret FROM integrations WHERE id = $1",
      [integrationId],
    )).rows[0] as { webhook_secret: string } | undefined;
    assert.ok(integration, "integration missing");
    const secret = integration.webhook_secret;

    // Product sync so the webhook line item can be mapped.
    await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/${integrationId}/sync-products`,
    );
    const mapping = (await pg!.query(
      "SELECT external_product_id FROM integration_product_mappings WHERE integration_id = $1",
      [integrationId],
    )).rows[0] as { external_product_id: string } | undefined;
    assert.ok(mapping, "product mapping missing");

    const wcProductId = Number(mapping.external_product_id);
    const orderPayload = {
      id: 5001,
      number: "5001",
      status: "pending",
      billing: { first_name: "Web", last_name: "Buyer", phone: "+8801700999000" },
      line_items: [{ product_id: wcProductId, quantity: 2 }],
    };
    const rawBody = JSON.stringify(orderPayload);
    const signature = createHmac("sha256", secret)
      .update(rawBody)
      .digest("base64");
    const deliveryPath = new URL(connect.body.data.webhookDeliveryUrl).pathname;

    // Invalid signature is rejected.
    const badSig = await fetch(`${baseUrl}${deliveryPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WC-Webhook-Signature": "invalid-signature",
      },
      body: rawBody,
    });
    assert.equal(badSig.status, 401);

    // An unavailable link table must roll the sale and stock hold back together.
    const fixture=owner.businessId;
    assert.ok(Number.isSafeInteger(fixture));
    await pg!.query(`ALTER TABLE integration_order_mappings ADD CONSTRAINT fail_link_${fixture} CHECK(business_id<>${fixture}) NOT VALID`);
    try{
      const failed=await fetch(baseUrl+deliveryPath,{method:"POST",headers:{"Content-Type":"application/json","X-WC-Webhook-Signature":signature},body:rawBody});
      assert.equal(failed.status,503);
      assert.equal((await pg!.query("SELECT id FROM sales WHERE business_id=$1",[fixture])).rowCount,0);
      assert.equal((await pg!.query("SELECT id FROM inventory_reservations WHERE business_id=$1",[fixture])).rowCount,0);
      assert.equal((await pg!.query("SELECT status FROM channel_remote_orders WHERE integration_id=$1 AND external_id='5001'",[integrationId])).rows[0].status,"failed");
    }finally{
      await pg!.query(`ALTER TABLE integration_order_mappings DROP CONSTRAINT fail_link_${fixture}`);
    }
    const hook = await fetch(`${baseUrl}${deliveryPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WC-Webhook-Signature": signature,
      },
      body: rawBody,
    });
    assert.equal(hook.status, 200);

    const saleRow = (await pg!.query(
      "SELECT id, status, channel, payment_status FROM sales WHERE external_order_id = '5001' AND business_id = $1",
      [owner.businessId],
    )).rows[0] as { id: number; status: string; channel: string; payment_status: string } | undefined;
    assert.ok(saleRow, "webhook did not create a sale");
    assert.equal(saleRow.status, "pending");
    assert.equal(saleRow.channel, "woocommerce");

    const stock = (await pg!.query(
      "SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id = $1",
      [variantId],
    )).rows[0] as { quantity: number; reserved_quantity: number };
    assert.equal(stock.quantity, 10); // reserved, not deducted
    assert.equal(stock.reserved_quantity, 2);

    // Duplicate webhook (same order id, same state) → no second sale.
    await fetch(`${baseUrl}${deliveryPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WC-Webhook-Signature": signature,
      },
      body: rawBody,
    });
    const salesCount = (await pg!.query(
      "SELECT count(*)::int AS n FROM sales WHERE external_order_id = '5001' AND business_id = $1",
      [owner.businessId],
    )).rows[0]!.n as number;
    assert.equal(salesCount, 1);

    const send = async (status: string, id: number, payment_method: string) => {
      const body = JSON.stringify({ ...orderPayload, id, status, payment_method });
      const response = await fetch(baseUrl + deliveryPath, {
        method: "POST", body, headers: {
          "Content-Type": "application/json",
          "X-WC-Webhook-Signature": createHmac("sha256", secret).update(body).digest("base64"),
        },
      });
      assert.equal(response.status, 200);
    };
    await send("processing", 5001, "cod");
    await send("completed", 5001, "cod");
    await send("processing", 5002, "cod");
    await send("completed", 5003, "card");
    await send("refunded", 5004, "cod");
    await send("cancelled", 5005, "cod");
    await send("failed", 5006, "cod");
    const rows = (await pg!.query(
      "SELECT status, payment_status FROM sales WHERE business_id=$1 AND channel='woocommerce'", [owner.businessId])).rows;
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.status, "pending");
      assert.equal(row.payment_status, "unpaid");
    }
    assert.equal((await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1", [owner.businessId])).rowCount, 0);
    const after = await pg!.query("SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id=$1", [variantId]);
    assert.deepEqual(after.rows[0], { quantity: 10, reserved_quantity: 6 });
    const {reconcileWooOrders}=await import("../modules/integrations/integrations.service.js");
    const time=Date.now();
    const missed={...orderPayload,id:5010,number:"5010",date_modified_gmt:new Date(time).toISOString()};
    reconciliation=[missed,missed];
    assert.equal(await reconcileWooOrders(integrationId,new Date(time+1000)),1);
    reconciliation=[{...missed,status:"cancelled",date_modified_gmt:new Date(time-1000).toISOString()}];
    assert.equal(await reconcileWooOrders(integrationId,new Date(time+2000)),0);
    assert.equal((await pg!.query("SELECT status FROM sales WHERE integration_id=$1 AND external_order_id='5010'",[integrationId])).rows[0].status,"pending");
    reconciliation=[{...missed,status:"cancelled",date_modified_gmt:new Date(time+2500).toISOString()}];
    assert.equal(await reconcileWooOrders(integrationId,new Date(time+3000)),1);
    reconciliation=[];
    assert.equal((await pg!.query("SELECT reserved_quantity FROM inventory_stock WHERE variant_id=$1",[variantId])).rows[0].reserved_quantity,6);
    assert.ok((await pg!.query("SELECT id FROM integration_sync_logs WHERE integration_id=$1 AND job_type='payment_review'", [integrationId])).rowCount);
  });

  for (const scenario of ["draft", "custom status", "duplicate link", "missing option"]) {
    it("keeps Woo " + scenario + " out of reserved stock", async () => {
      const owner = await createOwnerCtx("Channel audit " + scenario);
      const b = owner.businessId, root = "/api/businesses/" + b;
      await api(owner, "PATCH", root + "/mode", {mode:"omnichannel"});
      const variant = await seedVariant(b,8);
      const link = await api(owner,"POST",root+"/integrations/woocommerce/connect",{
        name:"Order audit", storeUrl:wcBaseUrl, consumerKey:wcCredentials.key, consumerSecret:wcCredentials.secret,
      });
      const site = link.body.data.integrationId;
      await api(owner,"POST",root+"/integrations/"+site+"/sync-products");
      const {rows:[mapping]} = await pg!.query(
        "SELECT external_product_id FROM integration_variant_mappings WHERE integration_id=$1 AND ez_variant_id=$2",[site,variant]);
      const remote = mapping.external_product_id;
      const secret = (await pg!.query("SELECT webhook_secret FROM integrations WHERE id=$1",[site])).rows[0].webhook_secret;
      if(scenario==="duplicate link"){
        const second = await seedVariant(b,8);
        await pg!.query("INSERT INTO integration_variant_mappings(business_id,integration_id,ez_variant_id,external_product_id) VALUES($1,$2,$3,$4)",[b,site,second,remote]);
      }
      if(scenario==="missing option"){
        await pg!.query("UPDATE integration_variant_mappings SET external_variation_id='532' WHERE integration_id=$1 AND ez_variant_id=$2",[site,variant]);
        await pg!.query("UPDATE products SET has_variants=true WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[variant]);
      }
      async function deliver(status:string) {
        const body=JSON.stringify({id:5801,status, line_items:[{product_id:Number(remote),quantity:2}]});
        const res=await fetch(baseUrl+new URL(link.body.data.webhookDeliveryUrl).pathname,{
          method:"POST",headers:{"Content-Type":"application/json","X-WC-Webhook-Signature":createHmac("sha256",secret).update(body).digest("base64")},body});
        assert.equal(res.status,200);
      }
      const orders=async()=> (await pg!.query("SELECT id FROM sales WHERE business_id=$1",[b])).rowCount;
      await deliver(scenario==="draft"?"checkout-draft":scenario==="custom status"?"manual-approval":"pending");
      assert.equal(await orders(),0);
      assert.equal((await pg!.query("SELECT id FROM inventory_reservations WHERE business_id=$1",[b])).rowCount,0);
      const {rows} = await pg!.query("SELECT status FROM channel_remote_orders WHERE integration_id=$1",[site]);
      if(scenario==="draft"){
        assert.equal(rows.length,0);
        await deliver("pending");await deliver("pending");
        assert.equal(await orders(),1);
        const {nightlyReport}=await import("../modules/integrations/nightly.js");
        const scan = async (quantity:number,status="pending",total:unknown="240.00") => {
          const order = {id:5801,status,currency:"BDT",total,line_items:[{product_id:Number(remote),quantity}]};
          const reader = {request: async (_method:string,path:string) => path.startsWith("/orders?")?[order]:[]};
          return (await nightlyReport(b,site,reader as unknown as Parameters<typeof nightlyReport>[2])).counts;
        };
        assert.equal((await scan(2)).order_items,undefined);
        assert.equal((await scan(1)).order_items,1);
        assert.equal((await scan(2,"manual-approval")).order_status,1);
        assert.equal((await scan(2,"pending",["240"])).order_amount,1);
        assert.equal(await orders(),1);
        assert.equal((await pg!.query("SELECT quantity FROM inventory_reservations WHERE business_id=$1 AND status='active'",[b])).rows[0].quantity,2);
      } else assert.equal(rows[0].status,"review");
      if (scenario === "duplicate link") {
        const before=wcReceived.length;
        assert.equal((await api(owner,"POST",root+"/integrations/"+site+"/sync-stock")).status,409);
        assert.ok(wcReceived.slice(before).every(row=>row.method==="GET"));
      }
    });
  }

  it("recovers only eligible stalled receipts for the requested store past a full batch", async () => {
    const connect = async (label: string) => {
      const owner = await createOwnerCtx(label);
      const base = "/api/businesses/" + owner.businessId;
      await api(owner, "PATCH", base + "/mode", {mode:"omnichannel"});
      const result = await api(owner, "POST", base + "/integrations/woocommerce/connect", {
        name: label, storeUrl: wcBaseUrl, consumerKey: wcCredentials.key, consumerSecret: wcCredentials.secret,
      });
      return result.body.data.integrationId as number;
    };
    const site = await connect("Receipt recovery"), other = await connect("Other store");
    const { processSyncJobs } = await import("../modules/integrations/integrations.service.js");
    await pg!.query(
      `INSERT INTO channel_remote_orders (integration_id,external_id,fingerprint,status,updated_at)
        SELECT CASE WHEN n=0 THEN $2::int ELSE $1::int END,n::text,'retry','processing',
          now()-interval '2 days'+n*interval '1 minute' FROM generate_series(0,102) n`,[site,other]);
    await pg!.query(
      `INSERT INTO integration_sync_jobs (business_id,integration_id,job_type,payload,source_key,status,next_attempt_at)
        SELECT i.business_id,i.id,'order_webhook_retry',jsonb_build_object('wcOrderId',n::text),
          'order_webhook_retry:'||n,CASE WHEN n=101 THEN 'dead' ELSE 'queued' END,now()+interval '1 day'
        FROM integrations i CROSS JOIN generate_series(1,101) n WHERE i.id=$1`,[site]);
    try {
      for(let n=0;n<2;n++) await processSyncJobs(new Date(0),"orders",site);
      const rows = await pg!.query(
        `SELECT source_key FROM integration_sync_jobs WHERE integration_id IN ($1,$2)
           AND source_key IN ('order_webhook_retry:0','order_webhook_retry:101','order_webhook_retry:102')
           AND status='queued'`,[site,other]);
      assert.deepEqual(rows.rows,[{source_key:"order_webhook_retry:102"}]);
    } finally {
      await pg!.query("DELETE FROM channel_remote_orders WHERE integration_id IN ($1,$2)",[site,other]);
      await pg!.query("DELETE FROM integration_sync_jobs WHERE integration_id IN ($1,$2)",[site,other]);
    }
  });

  it("recovers multiple expired lease batches without repeating refunds or stealing active jobs", async () => {
    const owner = await createOwnerCtx("Worker restart");
    const b = owner.businessId,
      base = "/api/businesses/" + b;
    await api(owner, "PATCH", base + "/mode", { mode: "omnichannel" });
    const result = await api(owner, "POST", base + "/integrations/woocommerce/connect", {
      name: "Lease recovery",
      storeUrl: wcBaseUrl,
      consumerKey: wcCredentials.key,
      consumerSecret: wcCredentials.secret,
    });
    const site = result.body.data.integrationId;
    const { processSyncJobs } = await import("../modules/integrations/integrations.service.js");
    await pg!.query(
      `INSERT INTO integration_sync_jobs(business_id,integration_id,job_type,source_key,
      status,payload,lease_id,lease_until,updated_at)
      SELECT $1,$2,case when n=1 then 'stock_push' when n<=31 then 'refund_sync' else 'product_push' end,
       'restart:'||n,'running','{}',gen_random_uuid(),case when n=81 then now()+interval '3 minutes'
         when n%2=0 then NULL else now()-interval '10 minutes' end,now()-interval '3 days'
      FROM generate_series(1,81) n`,
      [b, site],
    );
    const start = wcReceived.length;
    for (let pass = 0; pass < 4; pass++)
      await Promise.all([
        processSyncJobs(new Date(), "all", site),
        processSyncJobs(new Date(), "all", site),
      ]);
    const resultRows = await pg!.query(
      `SELECT job_type,status,count(*)::int n FROM integration_sync_jobs
       WHERE integration_id=$1 AND source_key LIKE 'restart:%' GROUP BY job_type,status`,
      [site],
    );
    assert.deepEqual(
      Object.fromEntries(resultRows.rows.map((r) => [r.job_type + "/" + r.status, r.n])),
      {
        "stock_push/succeeded": 1,
        "refund_sync/dead": 30,
        "product_push/cancelled": 49,
        "product_push/running": 1,
      },
    );
    assert.ok(wcReceived.slice(start).every((r) => r.method === "GET"));
    const queue=await api(owner,"GET",base+"/integrations/"+site+"/queue");
    assert.equal(queue.body.data.counts.failed,30);
    assert.ok(queue.body.data.jobs.every((job:any)=>!job.retryable));
  });

  it("runs one nightly comparison at the Dhaka boundary and detects drift across pages", async () => {
    const owner = await createOwnerCtx("WC nightly"),
      business = owner.businessId;
    const root = "/api/businesses/" + business;
    await api(owner, "PATCH", root + "/mode", { mode: "omnichannel" });
    const v = await seedVariant(business, 6);
    const result = await api(owner, "POST", root + "/integrations/woocommerce/connect", {
      name: "Nightly",
      storeUrl: wcBaseUrl,
      consumerKey: wcCredentials.key,
      consumerSecret: wcCredentials.secret,
    });
    const site = result.body.data.integrationId;
    assert.equal(
      (await api(owner, "POST", root + "/integrations/" + site + "/sync-products")).status,
      200,
    );
    const { external_product_id, sku } = (
      await pg!.query(
        "SELECT m.external_product_id,v.sku FROM integration_variant_mappings m JOIN product_variants v ON v.id=m.ez_variant_id WHERE m.integration_id=$1 AND v.id=$2",
        [site, v],
      )
    ).rows[0];
    const { scheduleNightly } = await import("../modules/integrations/nightly.js");
    const { processSyncJobs } = await import("../modules/integrations/integrations.service.js");
    const justBefore = new Date("2026-12-12T19:59:59Z"),
      after = new Date("2026-12-12T20:00:00Z");
    const report = async () =>
      (
        await pg!.query(
          "SELECT business_day::text AS day,status,summary FROM channel_reconciliation_runs WHERE integration_id=$1 ORDER BY business_day DESC",
          [site],
        )
      ).rows;
    nightlyOrders = Array.from({ length: 101 }, (_, i) => ({
      id: i + 1,
      total: "1",
      currency: "BDT",
      status: "pending",
    }));
    nightlyOrders.push({id:102,status:"checkout-draft"});
    nightlyProducts = [
      { id: Number(external_product_id), sku, stock_quantity: 5, regular_price: "50.00" },
    ];
    try {
      const start = wcReceived.length;
      const queued = await Promise.all([
        scheduleNightly(justBefore, site),
        scheduleNightly(justBefore, site),
      ]);
      assert.equal(queued[0]! + queued[1]!, 1);
      await Promise.all([
        processSyncJobs(new Date(Date.now() + 1000), "nightly", site),
        processSyncJobs(new Date(Date.now() + 1000), "nightly", site),
      ]);
      const [row] = await report();
      assert.equal(row.status, "review");
      assert.equal(row.day, "2026-12-12");
      assert.equal(row.summary.remoteOrders, 101);
      assert.equal(row.summary.issues, 103);
      assert.equal(row.summary.counts.price, 1);
      assert.equal(row.summary.counts.stock, 1);
      assert.equal(wcReceived.slice(start).filter((r) => r.path.includes("/orders?orderby")).length, 2);
      assert.ok(wcReceived.slice(start).every((r) => r.method === "GET"));
      assert.equal(await scheduleNightly(justBefore, site), 0);
      nightlyOrders = [];
      nightlyProducts = [
        { id: Number(external_product_id), sku, stock_quantity: 6, regular_price: "120.00" },
      ];
      assert.equal(await scheduleNightly(after, site), 1);
      await processSyncJobs(new Date(Date.now() + 1000), "nightly", site);
      const rows = await report();
      assert.equal(rows[0].status, "passed");
      assert.equal(rows[0].day, "2026-12-13");
      assert.equal(rows[0].summary.checkedVariants, 1);
    } finally {
      nightlyOrders = [];
      nightlyProducts = [];
    }
  });

  it("cancelled pending webhooks release the reservation", async () => {
    const owner = await createOwnerCtx("WC Cancel Co");
    await api(owner, "PATCH", `/api/businesses/${owner.businessId}/mode`, {
      mode: "omnichannel",
    });
    const variantId = await seedVariant(owner.businessId, 5);
    const connect = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/woocommerce/connect`,
      {
        name: "Cancel store",
        storeUrl: wcBaseUrl,
        consumerKey: wcCredentials.key,
        consumerSecret: wcCredentials.secret,
      },
    );
    const integrationId = connect.body.data.integrationId as number;
    const secret = (
      (await pg!.query("SELECT webhook_secret FROM integrations WHERE id = $1", [integrationId]))
        .rows[0] as { webhook_secret: string }
    ).webhook_secret;
    await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/integrations/${integrationId}/sync-products`,
    );
    const mapping = (
      await pg!.query(
        "SELECT external_product_id FROM integration_product_mappings WHERE integration_id = $1",
        [integrationId],
      )
    ).rows[0] as { external_product_id: string };

    // Existing installations must still receive cancellations during rollout.
    await pg!.query("UPDATE integrations SET webhook_token=NULL WHERE id=$1", [integrationId]);
    const deliveryPath = "/api/integrations/woocommerce/webhook/" + secret;
    const wcProductId = Number(mapping.external_product_id);
    const sign = (payload: unknown) =>
      createHmac("sha256", secret).update(JSON.stringify(payload)).digest("base64");

    const post = (payload: unknown) =>
      fetch(`${baseUrl}${deliveryPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-WC-Webhook-Signature": sign(payload),
        },
        body: JSON.stringify(payload),
      });

    await post({
      id: 6001,
      status: "pending",
      line_items: [{ product_id: wcProductId, quantity: 3 }],
    });
    assert.equal(
      (await pg!.query(
        "SELECT reserved_quantity FROM inventory_stock WHERE variant_id = $1",
        [variantId],
      )).rows[0]!.reserved_quantity,
      3,
    );
    await post({
      id: 6001,
      status: "cancelled",
      line_items: [{ product_id: wcProductId, quantity: 3 }],
    });
    const stock = (
      await pg!.query(
        "SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id = $1",
        [variantId],
      )
    ).rows[0] as { quantity: number; reserved_quantity: number };
    assert.equal(stock.reserved_quantity, 0);
    assert.equal(stock.quantity, 5);
    const sale = (
      await pg!.query(
        "SELECT status FROM sales WHERE external_order_id = '6001' AND business_id = $1",
        [owner.businessId],
      )
    ).rows[0] as { status: string };
    assert.equal(sale.status, "cancelled");
  });

  it("isolates portal access to the owning business", async () => {
    const ownerA = await createOwnerCtx("WC Iso A");
    const ownerB = await createOwnerCtx("WC Iso B");
    await api(ownerA, "PATCH", `/api/businesses/${ownerA.businessId}/mode`, {
      mode: "omnichannel",
    });
    const connect = await api(
      ownerA,
      "POST",
      `/api/businesses/${ownerA.businessId}/integrations/woocommerce/connect`,
      {
        name: "A store",
        storeUrl: wcBaseUrl,
        consumerKey: wcCredentials.key,
        consumerSecret: wcCredentials.secret,
      },
    );
    const integrationId = connect.body.data.integrationId as number;

    // B cannot see or mutate A's integration.
    const foreignList = await api(
      ownerB,
      "GET",
      `/api/businesses/${ownerA.businessId}/integrations`,
    );
    assert.equal(foreignList.status, 403);
    const foreignLogs = await api(
      ownerB,
      "GET",
      `/api/businesses/${ownerA.businessId}/integrations/${integrationId}/logs`,
    );
    assert.equal(foreignLogs.status, 403);
    const foreignSync = await api(
      ownerB,
      "POST",
      `/api/businesses/${ownerA.businessId}/integrations/${integrationId}/sync-products`,
    );
    assert.equal(foreignSync.status, 403);
  });
});
