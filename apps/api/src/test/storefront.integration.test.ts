/**
 * Phase 9.2 integration tests: storefront API — key lifecycle, scoped
 * auth, catalog contract (no cost leakage), availability, idempotent
 * order submission, cross-tenant isolation, rate limiting — against a
 * REAL PostgreSQL database with the business-mode gate enforced.
 * Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("storefront api integration", { skip: !runIntegration }, () => {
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
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () =>
    `sf-${Date.now()}-${(counter += 1)}@example.test`;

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
        fullName: "Storefront Test",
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
    // Default location — storefront stock lives here.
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

  async function setMode(ctx: Ctx, mode: string): Promise<void> {
    const res = await api(ctx, "PATCH", `/api/businesses/${ctx.businessId}/mode`, {
      mode,
    });
    assert.equal(res.status, 200);
  }

  async function createKey(
    ctx: Ctx,
    options: {
      scopes?: string[];
      allowedDomains?: string[];
      name?: string;
    } = {},
  ): Promise<{ id: number; publishableKey: string; secretKey: string }> {
    const res = await api(
      ctx,
      "POST",
      `/api/businesses/${ctx.businessId}/storefront/keys`,
      {
        acknowledgeLiveData: true,
        name: options.name ?? "Test key",
        scopes: options.scopes ?? [
          "products:read",
          "inventory:read",
          "orders:read",
          "orders:write",
        ],
        allowedDomains: options.allowedDomains,
      },
    );
    assert.equal(res.status, 201);
    return res.body.data;
  }

  async function seedVariant(
    businessId: number,
    qty: number,
    price = 100,
  ): Promise<number> {
    counter += 1;
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, description, product_type, tracking_type, status)
       VALUES ($1, $2, 'Storefront product description', 'physical', 'none', 'active') RETURNING id`,
      [businessId, `Storefront Product ${counter}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, $4, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SF-${Date.now()}-${counter}`, price],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    await pg!.query(
      `INSERT INTO product_images (business_id, product_id, image_url, sort_order)
       VALUES ($1, $2, $3, 0)`,
      [businessId, product.rows[0]!.id, `https://cdn.example.test/img-${counter}.jpg`],
    );
    return variant.rows[0]!.id as number;
  }

  function sfGet(
    key: string,
    path: string,
    origin?: string,
  ): Promise<{ status: number; body: any }> {
    return fetch(`${baseUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${key}`,
        ...(origin ? { Origin: origin } : {}),
      },
    }).then(async (res) => ({
      status: res.status,
      body: await res.json().catch(() => null),
    }));
  }

  function sfPost(key: string, path: string, body: unknown, idempotencyKey?: string) {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    }).then(async (res) => ({
      status: res.status,
      body: await res.json().catch(() => null),
    }));
  }

  it("creates keys: secret shown once, listing never contains it, revocation is immediate", async () => {
    const owner = await createOwnerCtx("SF Keys Co");
    await setMode(owner, "omnichannel");

    const unconfirmed = await api(owner, "POST", "/api/businesses/" + owner.businessId + "/storefront/keys",
      { name: "Unconfirmed", scopes: ["products:read"] });
    assert.equal(unconfirmed.status, 400);
    const created = await createKey(owner);
    assert.match(created.publishableKey, /^ezpos_pk_/);
    assert.match(created.secretKey, /^ezpos_sk_/);

    const list = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/storefront/keys`,
    );
    assert.equal(list.status, 200);
    const listed = (list.body.data as { id: number; publishableKey: string }[]).find(
      (k) => k.id === created.id,
    );
    assert.ok(listed);
    assert.equal(list.body.data.length, 1);
    assert.equal(list.body.data[0].environment, "live");
    assert.equal(listed.publishableKey, created.publishableKey);
    assert.equal(JSON.stringify(list.body.data).includes(created.secretKey), false);

    const usage = async () => (await api(owner, "GET", "/api/businesses/"+owner.businessId+"/storefront/keys")).body.data[0];
    assert.equal(list.body.data[0].minuteHits, 0);
    assert.equal((await sfGet(created.secretKey,"/api/v1/storefront/products")).status,200);
    assert.equal((await sfGet(created.publishableKey,"/api/v1/storefront/products")).status,200);
    const window = await usage();
    assert.ok(window.minuteLimit > 0);
    assert.equal(window.minuteHits, 2);
    assert.equal(window.requestCount, 2);
    assert.ok(window.lastUsedAt);
    await Promise.all(Array.from({length:12},()=>sfGet(created.publishableKey,"/api/v2/storefront/categories")));
    assert.equal((await usage()).requestCount, 14);
    assert.ok(Number.isFinite(Date.parse(window.resetsAt)));
    await pg!.query("UPDATE channel_api_windows SET window_start=now()-interval '61 seconds' WHERE key_id=$1",[created.id]);
    const expired = await usage();
    assert.equal(expired.minuteHits,0);
    assert.equal(expired.resetsAt,null);

    // Revoke → the key stops working immediately.
    const revoke = await api(
      owner,
      "POST",
      `/api/businesses/${owner.businessId}/storefront/keys/${created.id}/revoke`,
    );
    assert.equal(revoke.status, 200);
    const denied = await sfGet(created.secretKey, "/api/v1/storefront/products");
    assert.equal(denied.status, 401);
  });

  it("pauses issuance, intake and downgraded access independently", async (t) => {
    const owner = await createOwnerCtx("Stop controls");
    const path = "/api/businesses/" + owner.businessId + "/storefront/keys";
    const body = { name: "Live", acknowledgeLiveData: true, scopes: ["products:read"] };
    assert.equal((await api(owner, "POST", path, body)).status, 403);
    await setMode(owner, "omnichannel");
    t.after(() => {
      delete process.env.EZPOS_PAUSE_KEYS;
      delete process.env.EZPOS_PAUSE_ORDERS;
    });
    process.env.EZPOS_PAUSE_KEYS = String(owner.businessId);
    assert.equal((await api(owner, "POST", path, body)).status, 503);
    delete process.env.EZPOS_PAUSE_KEYS;
    const key = await createKey(owner);
    process.env.EZPOS_PAUSE_ORDERS = "*";
    assert.equal((await sfPost(key.secretKey, "/api/v1/storefront/orders", {}, "stopped-checkout")).status, 503);
    assert.equal((await sfGet(key.publishableKey, "/api/v1/storefront/products")).status, 200);
    await pg!.query("UPDATE subscriptions SET status='expired' WHERE business_id=$1", [owner.businessId]);
    assert.equal((await sfGet(key.publishableKey, "/api/v1/storefront/products")).status, 403);
    assert.equal((await api(owner,"POST",path,body)).status,403);
    assert.equal((await api(owner,"GET",path)).status,200);
    assert.equal((await api(owner,"POST",path+"/"+key.id+"/revoke")).status,200);
  });

  it("enforces live expiry for catalog and secret access and prevents reactivation",async()=>{
    const owner=await createOwnerCtx("Key expiry");
    await setMode(owner,"omnichannel");
    const path="/api/businesses/"+owner.businessId+"/storefront/keys";
    const input={name:"Short lived",acknowledgeLiveData:true,scopes:["products:read"],expiresInDays:7};
    assert.equal((await api(owner,"POST",path,{...input,expiresInDays:366})).status,400);
    const issued=await api(owner,"POST",path,input);
    assert.equal(issued.status,201);
    const key=issued.body.data;
    const list=await api(owner,"GET",path);
    assert.ok(list.body.data[0].expiresAt);
    await pg!.query("UPDATE storefront_api_keys SET expires_at=now()-interval '1 second' WHERE id=$1",[key.id]);
    for(const value of [key.publishableKey,key.secretKey])assert.equal((await sfGet(value,"/api/v1/storefront/products")).status,401);
    await pg!.query("UPDATE storefront_api_keys SET suspended_at=now() WHERE id=$1",[key.id]);
    assert.equal((await api(owner,"POST",path+"/"+key.id+"/resume",{acknowledgeLiveData:true})).status,409);
  });

  it("rejects requests without/with-invalid keys and gates by business mode", async () => {
    const owner = await createOwnerCtx("SF Gate Co");
    await setMode(owner, "omnichannel");
    const key = await createKey(owner);

    const noKey = await sfGet("", "/api/v1/storefront/products");
    assert.equal(noKey.status, 401);

    const badKey = await sfGet("ezpos_sk_deadbeef", "/api/v1/storefront/products");
    assert.equal(badKey.status, 401);

    // Physical-only businesses have no storefront surface.
    const root = "/api/businesses/" + owner.businessId;
    const preview = (await api(owner,"GET",root+"/operations")).body.operations.channels.impact;
    assert.equal(preview.keys,1);
    assert.equal((await api(owner,"PATCH",root+"/mode",{mode:"physical_only"})).status,409);
    assert.equal((await api(owner,"PATCH",root+"/mode",{mode:"physical_only",revision:preview.revision})).status,200);
    const physical = await sfGet(key.publishableKey, "/api/v1/storefront/products");
    assert.equal(physical.status, 401);

    // Back to omnichannel for the other tests in this file.
    await setMode(owner, "omnichannel");
    assert.equal((await sfGet(key.publishableKey, "/api/v1/storefront/products")).status,401);
    assert.equal((await api(owner,"POST",root+"/storefront/keys/"+key.id+"/resume",{acknowledgeLiveData:true})).status,200);
    const ok = await sfGet(key.publishableKey, "/api/v1/storefront/products");
    assert.equal(ok.status, 200);
  });

  it("serves the catalog with availability and never leaks cost or supplier data", async () => {
    const owner = await createOwnerCtx("SF Catalog Co");
    await setMode(owner, "omnichannel");
    const variantId = await seedVariant(owner.businessId, 7, 250);
    const key = await createKey(owner);
    const both = `${key.publishableKey}`;

    const list = await sfGet(both, "/api/v1/storefront/products?pageSize=50");
    assert.equal(list.status, 200);
    const product = (list.body.products as {
      id: number;
      name: string;
      variants: { id: number; price: number; availability: number }[];
      images: string[];
      description: string;
    }[]).find((p) => p.variants.some((v) => v.id === variantId));
    assert.ok(product, "seeded product not returned");
    assert.equal(product.variants[0]!.price, 250);
    assert.equal(product.variants[0]!.availability, 7);
    assert.equal(product.images.length, 1);
    // Contract: no internal fields ever leave.
    const serialized = JSON.stringify(list.body);
    assert.equal(/purchase|cost|supplier/i.test(serialized), false);

    // Search narrows.
    const search = await sfGet(
      both,
      `/api/v1/storefront/products?search=${encodeURIComponent(product.name)}`,
    );
    assert.equal(search.status, 200);
    assert.equal(search.body.total, 1);

    // Detail + availability endpoints.
    const detail = await sfGet(both, `/api/v1/storefront/products/${product.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.id, product.id);
    const availability = await sfGet(
      both,
      `/api/v1/storefront/inventory?variantIds=${variantId}`,
    );
    assert.equal(availability.body.data.availability[variantId], 7);
    await pg!.query("UPDATE products SET tracking_type='batch' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)", [variantId]);
    await pg!.query("INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining) SELECT business_id, variant_id, location_id, 'eligible', 120, 2, 2 FROM inventory_stock WHERE variant_id=$1", [variantId]);
    const limited = await sfGet(key.publishableKey, "/api/v1/storefront/inventory?variantIds=" + variantId);
    assert.equal(limited.body.data.availability[variantId], 2);
  });

  it("publishable keys cannot submit orders; scopes are enforced", async () => {
    const owner = await createOwnerCtx("SF Scopes Co");
    await setMode(owner, "omnichannel");
    const readOnlyKey = await createKey(owner, {
      scopes: ["products:read", "inventory:read"],
      name: "read-only",
    });
    const variantId = await seedVariant(owner.businessId, 5);

    const denied = await sfPost(
      readOnlyKey.publishableKey,
      "/api/v1/storefront/orders",
      { lines: [{ variantId, quantity: 1 }], customer: { name: "X" } },
      "idempotency-scopes-1",
    );
    assert.equal(denied.status, 403);

    const minimal = await createKey(owner, { scopes: ["products:read"] });
    assert.equal((await sfGet(minimal.publishableKey, "/api/v1/storefront/inventory?variantIds=" + variantId)).status, 403);
    // A secret key without orders:write is also denied.
    const secretNoWrite = await createKey(owner, {
      scopes: ["products:read", "orders:read"],
      name: "no-write",
    });
    const denied2 = await sfPost(
      secretNoWrite.secretKey,
      "/api/v1/storefront/orders",
      { lines: [{ variantId, quantity: 1 }], customer: { name: "X" } },
      "idempotency-scopes-2",
    );
    assert.equal(denied2.status, 403);
    void variantId;
  });

  it("isolates sample stock, checkout, lookup and reset from the merchant and other sample keys",async()=>{
    const owner=await createOwnerCtx("Sandbox separation");
    await setMode(owner,"omnichannel");
    const path="/api/businesses/"+owner.businessId+"/storefront/keys";
    const issue=async()=> (await api(owner,"POST",path,{name:"Demo site",sandboxOnly:true,scopes:["products:read","orders:write","inventory:read","orders:read"]})).body.data;
    const key=await issue(),other=await issue();
    assert.equal(key.environment,"sandbox");
    const root="/api/v1/storefront";
    const payload={lines:[{variantId:1,quantity:2}],customer:{name:"Demo"}};
    const send=()=>sfPost(key.secretKey,root+"/orders",payload,"sample-reference");
    const initial=await send();
    assert.equal(initial.body.data.total,500);
    assert.equal((await send()).body.data.duplicated,true);
    const read=async(k:string)=>(await sfGet(k,root+"/inventory?variantIds=1")).body.data.availability["1"];
    assert.equal(await read(key.publishableKey),8);
    assert.equal(await read(other.publishableKey),10);
    const inventory="/api/v2/storefront/inventory?variantIds=";
    assert.equal((await sfGet(key.publishableKey,inventory+"1,bad")).status,400);
    assert.equal((await sfGet(key.publishableKey,inventory+Array(201).fill(1).join(","))).status,400);
    assert.deepEqual((await sfGet(key.publishableKey,inventory+"2")).body.data.availability,{});
    assert.equal((await sfGet(other.secretKey,root+"/orders/"+initial.body.data.orderId)).status,404);
    assert.equal((await pg!.query("SELECT id FROM sales WHERE business_id=$1",[owner.businessId])).rowCount,0);
    assert.equal((await api(owner,"POST",path+"/"+key.id+"/reset")).status,200);
    assert.equal(await read(key.publishableKey),10);
  });

  it("submits orders idempotently and isolates cross-tenant reads", async () => {
    const ownerA = await createOwnerCtx("SF Orders A");
    await setMode(ownerA, "omnichannel");
    const ownerB = await createOwnerCtx("SF Orders B");
    await setMode(ownerB, "omnichannel");
    const variantA = await seedVariant(ownerA.businessId, 10);
    const keyA = await createKey(ownerA);
    const keyB = await createKey(ownerB);

    const idempotencyKey = `sf-orders-idem-${Date.now()}`;
    const payload = {
      lines: [{ variantId: variantA, quantity: 2 }],
      customer: { name: "Web Buyer", phone: "+8801700111222" },
      externalOrderId: "WC-1001",
    };

    const missingHeader = await sfPost(
      keyA.secretKey,
      "/api/v1/storefront/orders",
      payload,
    );
    assert.equal(missingHeader.status, 400);

    const first = await sfPost(
      keyA.secretKey,
      "/api/v1/storefront/orders",
      payload,
      idempotencyKey,
    );
    assert.equal(first.status, 201);
    assert.equal(first.body.data.status, "pending");
    const orderId = first.body.data.orderId as number;

    assert.equal(first.body.data.paymentStatus,"unpaid");
    assert.ok(first.body.data.reservedUntil);
    const changed=await sfPost(keyA.secretKey,"/api/v1/storefront/orders",{...payload,lines:[{variantId:variantA,quantity:3}]},idempotencyKey);
    assert.equal(changed.status,409);
    const pair={...payload,lines:[{variantId:variantA,quantity:1},{variantId:variantA,quantity:1}]};
    const merged=await sfPost(keyA.secretKey,"/api/v1/storefront/orders",pair,idempotencyKey);
    assert.equal(merged.body.data.duplicated,true);
    const boundary="a".repeat(120);
    const race=await Promise.all([1,2].map(()=>sfPost(keyA.secretKey,"/api/v1/storefront/orders",{...pair,externalOrderId:"distinct-ref"},boundary)));
    assert.equal(race[0]!.status,201);assert.equal(race[1]!.status,201);
    assert.equal(race[0]!.body.data.orderId,race[1]!.body.data.orderId);
    assert.equal((await pg!.query("SELECT id FROM inventory_reservations WHERE sale_id=$1",[race[0]!.body.data.orderId])).rowCount,1);
    assert.equal((await sfPost(keyA.secretKey,"/api/v1/storefront/orders",payload,boundary+"x")).status,400);
    const quote=await sfPost(keyA.secretKey,"/api/v2/storefront/quote",pair);
    assert.equal(quote.status,200);assert.equal(quote.body.data.reserved,false);
    const strict=await sfPost(keyA.secretKey,"/api/v2/storefront/orders",{...pair,total:1,reviewedTotal:quote.body.data.total},"strict-checkout");
    assert.equal(strict.status,400);
    const stale=await sfPost(keyA.secretKey,"/api/v2/storefront/orders",{...pair,reviewedTotal:1},"strict-checkout");
    assert.equal(stale.status,409);
    assert.equal(stale.body.quote.total,quote.body.data.total);

    // Duplicate idempotency key → same order, flagged duplicated.
    const duplicate = await sfPost(
      keyA.secretKey,
      "/api/v1/storefront/orders",
      payload,
      idempotencyKey,
    );
    assert.equal(duplicate.body.data.duplicated, true);
    assert.equal(duplicate.body.data.orderId, orderId);

    // B's key cannot see A's order.
    const foreign = await sfGet(keyB.secretKey, `/api/v1/storefront/orders/${orderId}`);
    assert.equal(foreign.status, 404);

    // Status endpoint reflects the created order for the owner key.
    const status = await sfGet(keyA.secretKey, `/api/v1/storefront/orders/${orderId}`);
    assert.equal(status.status, 200);
    assert.equal(status.body.data.status, "pending");

    // Availability dropped by the reservation.
    const availability = await sfGet(
      keyA.publishableKey,
      `/api/v1/storefront/inventory?variantIds=${variantA}`,
    );
    // Two separate checkout references each held two units, including the concurrent replay above.
    assert.equal(availability.body.data.availability[variantA], 6);
    const manage=await createKey(ownerA,{scopes:["orders:manage","orders:read"]});
    const foreignManager=await createKey(ownerB,{scopes:["orders:manage"]});
    const ref="/api/v2/storefront/orders/"+orderId;
    const reason={reason:"Customer changed plans"};
    assert.equal((await sfPost(keyA.secretKey,ref+"/cancel",reason)).status,403);
    assert.equal((await sfPost(manage.publishableKey,ref+"/cancel",reason)).status,403);
    assert.equal((await sfPost(foreignManager.secretKey,ref+"/cancel",reason)).status,404);
    assert.equal((await sfPost(manage.secretKey,ref+"/returns",reason)).status,409);
    const cancellations=await Promise.all([1,2].map(()=>sfPost(manage.secretKey,ref+"/cancel",reason)));
    assert.deepEqual(cancellations.map(response=>response.status),[200,200]);
    assert.equal(cancellations.filter(response=>response.body.data.duplicated).length,1);
    assert.equal((await sfGet(manage.secretKey,ref)).body.data.status,"cancelled");
    const fulfilled=race[0]!.body.data.orderId;
    await pg!.query("UPDATE sales SET status='completed',fulfillment_status='delivered' WHERE id=$1 AND business_id=$2",[fulfilled,ownerA.businessId]);
    const done="/api/v2/storefront/orders/"+fulfilled;
    assert.equal((await sfPost(manage.secretKey,done+"/cancel",reason)).status,409);
    assert.equal((await sfPost(manage.secretKey,done+"/returns",reason)).status,202);
    assert.equal((await sfPost(manage.secretKey,done+"/returns",reason)).body.data.duplicated,true);
    const checked=await sfGet(manage.secretKey,done);
    assert.equal(checked.body.data.returnRequested,true);
    assert.equal(checked.body.data.fulfillmentStatus,"delivered");
    assert.equal((await pg!.query("SELECT id FROM sale_refunds WHERE sale_id=$1",[fulfilled])).rowCount,0);
  });

  it("keeps a website identity across replacement keys, separate from shared business access",async()=>{
    const owner=await createOwnerCtx("API site rotation");
    await setMode(owner,"omnichannel");
    const variantId=await seedVariant(owner.businessId,5);
    const branch=(await pg!.query("SELECT id FROM locations WHERE business_id=$1 AND is_default",[owner.businessId])).rows[0].id;
    const root="/api/businesses/"+owner.businessId;
    const live={acknowledgeLiveData:true,name:"Website",scopes:["products:read","orders:read","orders:write"]};
    const key=await api(owner,"POST",root+"/storefront/keys",{...live,newSiteLocationId:branch});
    assert.equal(key.status,201,JSON.stringify(key.body.message));
    const site=key.body.data.integrationId;
    assert.ok(site);
    const cart={customer:{name:"Demo"},lines:[{variantId,quantity:1}]};
    const quote=await sfPost(key.body.data.secretKey,"/api/v2/storefront/quote",cart);
    assert.equal(quote.status,200);
    const reviewed={...cart,reviewedTotal:quote.body.data.total,quoteToken:quote.body.data.quoteToken};
    const {quoteReceipt}=await import("../modules/storefront/quoteReceipt.js");
    const receipt=quoteReceipt(55,cart);
    const token=receipt.issue({total:10},500).quoteToken;
    assert.equal(receipt.matches(token,{total:10},600499),true);
    assert.equal(receipt.matches(token,{total:10},600500),false);
    assert.equal(receipt.matches(token,{total:15},700),false);
    assert.equal(quoteReceipt(77,cart).matches(token,{total:10},700),false);
    const submit=(payload:Record<string,unknown>)=>sfPost(key.body.data.secretKey,"/api/v2/storefront/orders",payload,"website-rotation");
    assert.equal((await submit({...reviewed,quoteToken:"expired"})).status,409);
    assert.equal((await submit({...reviewed,customer:{name:"Changed"}})).status,409);
    const order=await submit(reviewed);
    assert.equal((await submit(reviewed)).body.data.duplicated,true);
    assert.equal(order.status,201,order.body.message);
    const url="/api/v2/storefront/orders/"+order.body.data.orderId;
    const second=await api(owner,"POST",root+"/storefront/keys",{...live,integrationId:site});
    assert.equal((await sfGet(second.body.data.secretKey,url)).status,200);
    const shared=await createKey(owner);
    assert.equal((await sfGet(shared.secretKey,url)).status,404);
    const policy=root+"/integrations/"+site+"/policy";
    assert.equal((await api(owner,"PUT",policy,{revision:0,buffer:0,productIds:[],priceMode:"base",currency:"BDT"})).status,200);
    assert.equal((await sfGet(second.body.data.secretKey,"/api/v2/storefront/products")).body.total,0);
    assert.equal((await api(owner,"POST",root+"/integrations/"+site+"/disconnect")).status,200);
    assert.equal((await sfGet(second.body.data.secretKey,url)).status,401);
  });

  it("restricts category and brand listings to the website selection", async () => {
    const { owner, b, url, key } = await commercialSite("Selected products");
    const item = async (name: string) => {
      const variant = await seedVariant(b, 7);
      const result = await pg!.query(
        `WITH c AS (INSERT INTO categories (business_id,name,status) VALUES ($1,$2,'active') RETURNING id),
           br AS (INSERT INTO brands (business_id,name,status) VALUES ($1,$2,'active') RETURNING id)
         UPDATE products SET category_id=c.id,brand_id=br.id FROM c,br
           WHERE products.id=(SELECT product_id FROM product_variants WHERE id=$3) RETURNING products.id`,
        [b,name,variant]);
      return result.rows[0].id;
    };
    const visible = await item("Visible");
    await item("Private");
    for(const [revision,productIds] of [[0,[visible]],[1,[]]] as const) {
      assert.equal((await api(owner,"PUT",url,{revision,productIds,priceMode:"base",currency:"BDT",buffer:0})).status,200);
      for (const resource of ["categories","brands"]) {
        const response = await sfGet(key, "/api/v2/storefront/" + resource);
        assert.deepEqual(response.body.data.map((entry:{name:string})=>entry.name),revision===0?["Visible"]:[]);
      }
    }
  });

  it("omits stock for serialized items excluded from website sales", async () => {
    const { b, key } = await commercialSite("Serial stock");
    const v = await seedVariant(b, 9);
    await pg!.query("UPDATE products SET tracking_type='serial' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[v]);
    const root = "/api/v2/storefront";
    assert.equal((await sfGet(key,root+"/products")).body.total,0);
    const response = await sfGet(key,root+"/inventory?variantIds="+v);
    assert.equal(response.body.data.availability[v] ?? 0,0);
  });

  it("keeps quotes read-only with optional trailing slashes and validates catalog queries", async () => {
    const { b, key } = await commercialSite("Website contract");
    const variantId = await seedVariant(b, 2);
    const root = "/api/v2/storefront";
    const cart = { customer: {name:"Buyer"}, lines: [{variantId,quantity:1}] };
    const preview = await sfPost(key, root + "/quote/", cart);
    assert.equal(preview.status,200);
    assert.equal(preview.body.data.reserved,false);
    assert.equal((await pg!.query("SELECT id FROM sales WHERE business_id=$1",[b])).rowCount,0);
    for (const invalid of ["page=oops","pageSize=1.5","brandId=0","categoryId=2147483648","sort=unknown"]) {
      assert.equal((await sfGet(key, root + "/products?" + invalid)).status,400,invalid);
    }
  });

  it("paginates by the prices shown to website buyers", async () => {
    const { owner, b, key, url } = await commercialSite("Website prices");
    const expensive = await seedVariant(b, 5, 200);
    await seedVariant(b, 5, 120);
    const created = await api(owner,"POST","/api/pricing/price-lists", {
      name:"Online offer",kind:"retail",assignments:[{channel:"custom_storefront"}],
      rules:[{variantId:expensive,method:"fixed",value:90}],
    });
    assert.equal(created.status,201,created.body.message);
    async function price(sort: string, page: number) {
      const response=await sfGet(key,"/api/v2/storefront/products?pageSize=1&page="+page+"&sort="+sort);
      assert.equal(response.status,200,response.body.message);
      return response.body.products[0].variants[0].price;
    }
    assert.equal(await price("price_asc",1),90);
    assert.equal(await price("price_asc",2),120);
    assert.equal(await price("price_desc",1),120);
    assert.equal((await api(owner,"PUT",url,{revision:0,productIds:null,priceMode:"base",currency:"BDT",buffer:0})).status,200);
    assert.equal(await price("price_asc",1),120);
    assert.equal(await price("price_desc",1),200);
  });

  it("hides unsupported assembly stock from website checkout, inventory and product listings", async () => {
    const {b,key}=await commercialSite("Website assemblies");
    const parent=await seedVariant(b,3), part=await seedVariant(b,8);
    const {setBom}=await import("../modules/bom/bom.service.js");
    await setBom(b,parent,{components:[{componentVariantId:part,quantity:2}]});
    const root="/api/v2/storefront";
    const quote=await sfPost(key,root+"/quote",{customer:{name:"Demo"},lines:[{variantId:parent,quantity:1}]});
    assert.equal(quote.status,400);
    const available=(await sfGet(key,root+"/inventory?variantIds="+parent+","+part)).body.data.availability;
    assert.equal(available[parent],0);
    assert.equal(available[part],8);
    const list=(await sfGet(key,root+"/products")).body.products;
    const quantities = Object.fromEntries(list.flatMap((p:{variants:{id:number,availability:number}[]})=>
      p.variants.map((v)=>[v.id,v.availability])));
    assert.equal(quantities[parent],0);
    assert.equal(quantities[part],8);
  });

  // Observe the real business transitions at the transactional outbox boundary.
  async function watchSite(b: number, site: number) {
    const { encryptSecret } = await import("../utils/encryption.js");
    const { catalog } = await import("../modules/webhooks/catalog.js");
    const {rows:[hook]} = await pg!.query(
      `insert into webhook_endpoints(business_id,integration_id,url,events,"secretEncrypted")
       values($1,$2,'http://127.0.0.1:9/webhook',$3,$4) returning id`,
      [b,site,catalog.map(x=>x[0]),encryptSecret("test-only")],
    );
    const events = async (prefix:string) =>
      (await pg!.query("select event from webhook_deliveries where business_id=$1 and endpoint_id=$2 and event like $3 order by id",[b,hook.id,prefix+"%"])).rows.map(row=>row.event);
    return {id:hook.id,events};
  }

  it("counts only unresolved live endpoint failures in store reconciliation", async () => {
    const {b,site} = await commercialSite("Reconciliation controls");
    const {nightlyReport} = await import("../modules/integrations/nightly.js");
    const watch=await watchSite(b,site);
    const total = async () => (await nightlyReport(b,site)).counts.failed_notification ?? 0;
    await pg!.query(`insert into webhook_deliveries(business_id,endpoint_id,event,status,payload)
      values($1,$2,'order.created','failed','{"test":true}'),($1,$2,'order.created','failed','{}')`,[b,watch.id]);
    assert.equal(await total(),1);
    await pg!.query("update webhook_endpoints set status='archived' where id=$1",[watch.id]);
    assert.equal(await total(),0);
  });

  async function commercialSite(label: string) {
    const owner = await createOwnerCtx(label);
    await setMode(owner, "omnichannel");
    const b = owner.businessId;
    const root = "/api/businesses/" + b;
    const location = (
      await pg!.query("SELECT id FROM locations WHERE business_id=$1 AND is_default", [b])
    ).rows[0].id;
    const issued = await api(owner, "POST", root + "/storefront/keys", {
      acknowledgeLiveData: true,
      newSiteLocationId: location,
      name: "Commercial",
      scopes: [
        "products:read",
        "inventory:read",
        "orders:read",
        "orders:write",
        "orders:manage",
        "payments:write",
      ],
    });
    assert.equal(issued.status, 201, issued.body.message);
    const { secretKey: key, integrationId: site } = issued.body.data;
    const url = root + "/integrations/" + site + "/policy";
    const rules = {
      revision: 0,
      priceMode: "base",
      currency: "BDT",
      productIds: null,
      buffer: 0,
      checkout: {
        branches: [] as number[],
        returnOrigin: "https://shop.example.test",
        deliveryFee: 20,
        freeFrom: 500,
        taxPercent: 5,
        promotion: { code: "WEB10", percent: 10, until: new Date(Date.now() + 86400000).toISOString() },
      },
    };
    async function stock(qty = 6, price = 100) {
      const v = await seedVariant(b, qty, price);
      await pg!.query(
        "INSERT INTO inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) VALUES($1,$2,$3,$4,25,$5,$5)",
        [b, v, location, "web-" + v, qty],
      );
      return v;
    }
    const customer = {
      name: "Test buyer",
      phone: "01711112222",
      address: "Sample street",
      email: "sample@example.test",
    };
    const save = async () => {
      const result = await api(owner, "PUT", url, rules);
      assert.equal(result.status, 200, result.body.message);
      rules.revision++;
    };
    return {
      owner,
      b,
      key,
      location,
      site,
      url,
      rules,
      stock,
      customer,
      save,
      base: "/api/v2/storefront",
    };
  }

  it("binds SSLCommerz checkout, callbacks, reconciliation and refunds to the original merchant", async (t) => {
    const { encryptSecret } = await import("../utils/encryption.js");
    const { resolveRefundProvider } = await import("../modules/sales/refundProvider.js");
    const { nightlyReport } = await import("../modules/integrations/nightly.js");
    const { b, site, key, customer, stock, save, base, owner, url } =
      await commercialSite("Gateway account");
    const gatewayEvents = await watchSite(b,site);
    const variantId = await stock();
    await save();
    const setAccount = async (storeId: string, enabled = true) => {
      const encrypted = encryptSecret(JSON.stringify({ storeId, storePassword: "fixture-password" }));
      await pg!.query(
        "INSERT INTO payment_provider_configs(business_id,provider,mode,enabled,credentials_encrypted) VALUES($1,'sslcommerz','sandbox',$2,$3) ON CONFLICT(business_id,provider) DO UPDATE SET enabled=$2,credentials_encrypted=$3",
        [b, enabled, encrypted],
      );
    };
    const cart = { customer, paymentMethod: "sslcommerz", lines: [{ variantId, quantity: 1 }] };
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    let transaction = "",
      amount = "",
      risk: unknown = "0",
      validation = "", validationOffline=false, changedBank=false;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === baseUrl) return realFetch(input, init);
      assert.equal(url.origin, "https://sandbox.sslcommerz.com");
      const params = init?.body ? new URLSearchParams(String(init.body)) : url.searchParams;
      assert.equal(params.get("store_id"), "customer-store");
      assert.equal(params.get("store_passwd"), "fixture-password");
      calls.push(url.pathname);
      if (url.pathname.endsWith("/v4/api.php")) {
        transaction = params.get("tran_id")!;
        amount = params.get("total_amount")!;
        assert.equal(amount, "125.00");
        return Response.json({
          status: "SUCCESS",
          GatewayPageURL: url.origin + "/checkout",
          sessionkey: "test",
        });
      }
      if (url.pathname.endsWith("merchantTransIDvalidationAPI.php"))
        return Response.json({
          APIConnect: "DONE",
          element: [{ status: "VALID", tran_id: transaction, val_id: validation }],
        });
      if (url.pathname.endsWith("merchantRefundAPI.php")) {
        assert.equal(params.get("bank_tran_id"), "BANK-" + transaction);
        return Response.json({
          status: "success",
          refund_ref: "REFUNDED-" + transaction,
          bank_tran_id: "BANK-" + transaction,
          refund_amount: amount,
        });
      }
      assert.ok(url.pathname.endsWith("validationserverAPI.php"));
      if(validationOffline)throw new Error("Provider interrupted");
      validation = params.get("val_id")!;
      return Response.json({
        val_id: validation,
        tran_id: transaction,
        amount,
        status: "VALID",
        currency: "BDT",
        risk_level: risk,
        bank_tran_id: changedBank ? "MISMATCH" : "BANK-" + transaction,
      });
    });
    const accountPath = url.replace("/policy", "/merchant-account");
    const credentials = {
      storeId: "customer-store",
      storePassword: "fixture-password",
      mode: "sandbox",
      acknowledgeBusinessAccount: true,
    };
    assert.equal((await api(owner, "POST", accountPath, { ...credentials, mode: "live" })).status, 400);
    const configured = await api(owner, "POST", accountPath, credentials);
    assert.equal(configured.status, 201, configured.body.message);
    assert.equal(configured.body.data.state, "configured");
    assert.equal(
      (await api(owner, "POST", accountPath, { ...credentials, storeId: "replacement" })).status,
      409,
    );
    const policy = await api(owner, "GET", url);
    assert.equal(policy.body.data.merchant.mode, "sandbox");
    await pg!.query(
      "UPDATE payment_provider_configs SET mode='live' WHERE business_id=$1 AND provider='sslcommerz'",
      [b],
    );
    assert.equal((await api(owner, "GET", url)).body.data.merchant.state, "incompatible");
    assert.equal((await sfPost(key, base + "/quote", cart)).status, 409);
    await pg!.query(
      "UPDATE payment_provider_configs SET mode='sandbox' WHERE business_id=$1 AND provider='sslcommerz'",
      [b],
    );
    assert.ok(!JSON.stringify([policy.body, configured.body]).includes("fixture-password"));
    assert.ok(!JSON.stringify([policy.body, configured.body]).includes("customer-store"));
    await setAccount("customer-store", false);
    assert.equal((await sfPost(key, base + "/quote", cart)).status, 409);
    assert.equal(calls.length, 0);
    await setAccount("customer-store");
    const quote = (await sfPost(key, base + "/quote", cart)).body.data;
    const place = (ref: string) =>
      sfPost(
        key,
        base + "/orders",
        { ...cart, reviewedTotal: quote.total, quoteToken: quote.quoteToken },
        ref,
      );
    await setAccount("different-store");
    assert.equal((await place("merchant-00")).status, 409);
    assert.equal(
      (await pg!.query("SELECT 1 FROM sales WHERE business_id=$1 AND integration_id=$2", [b, site]))
        .rowCount,
      0,
    );
    assert.equal(calls.length, 0);
    await setAccount("customer-store");
    const first = await place("merchant-01");
    assert.equal(first.status, 201, first.body.message);
    const sale = first.body.data.orderId;
    const notify = async () =>
      (
        await fetch(baseUrl + "/api/payments/ipn", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            tran_id: transaction,
            val_id: "validated-" + transaction,
            status: "VALID",
          }),
        })
      ).json();
    await setAccount("different-store");
    assert.equal((await place("merchant-01")).status, 409);
    assert.equal((await notify()).verified, false);
    assert.deepEqual(await gatewayEvents.events("payment.succeeded"),[]);
    assert.deepEqual(await gatewayEvents.events("order.paid"),[]);
    assert.equal(calls.length, 1);
    await setAccount("customer-store");
    assert.equal((await notify()).verified, true);
    assert.deepEqual(await gatewayEvents.events("payment.succeeded"),["payment.succeeded"]);
    assert.deepEqual(await gatewayEvents.events("order.paid"),["order.paid"]);
    const captured = (
      await pg!.query(
        "SELECT provider,provider_txn_id FROM sale_payment_intents WHERE business_id=$1 AND sale_id=$2",
        [b, sale],
      )
    ).rows[0];
    assert.match(captured.provider, /^web_[a-f0-9]{24}$/);
    assert.equal(captured.provider_txn_id, "BANK-" + transaction);
    await pg!.query(
      "UPDATE online_order_payments SET created_at=now()-interval '2 hours' WHERE sale_id=$1",
      [sale],
    );
    const matched = await nightlyReport(b, site);
    assert.deepEqual([matched.issues, matched.gatewayChecks], [0, 1]);
    amount = "124.99";
    assert.equal((await nightlyReport(b, site)).counts.gateway_amount, 1);
    amount = "125.00";
    risk = ["0"];
    assert.equal((await nightlyReport(b, site)).counts.gateway_risk, 1);
    risk = "0";
    validationOffline=true;
    assert.equal((await nightlyReport(b, site)).counts.provider_unavailable,1);
    validationOffline=false;
    changedBank=true;
    assert.equal((await nightlyReport(b, site)).counts.gateway_reference,1);
    changedBank=false;
    const payout=(await pg!.query("INSERT INTO sslcommerz_payouts (business_id,reference) VALUES ($1,'lab-settlement') RETURNING id",[b])).rows[0].id;
    await pg!.query(`INSERT INTO sslcommerz_settlement_lines
        (business_id,payout_id,kind,reference,gross_poisha,fee_poisha,match_status,sale_id,local_poisha)
        VALUES ($1,$2,'payment','sample-payment',12499,0,'amount_mismatch',$3,12500),
        ($1,$2,'refund','sample-refund',800,0,'ambiguous',$3,NULL)`, [b,payout,sale]);
    const drift=await nightlyReport(b, site);
    assert.equal(drift.counts.gateway_settlement,1);
    assert.equal(drift.counts.refund_settlement,1);
    assert.ok(!JSON.stringify(drift).includes(transaction));
    assert.equal((await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1 AND sale_id=$2",[b,sale])).rowCount,1);
    assert.equal((await pg!.query("SELECT id FROM sale_refunds WHERE business_id=$1 AND sale_id=$2",[b,sale])).rowCount,0);
    // Disconnect a test client mid-transaction. No half-applied correction may survive.
    const {Client}=await import("pg");
    const disconnected = new Client({connectionString:process.env.DATABASE_URL});
    await disconnected.connect();
    try {
      await disconnected.query("BEGIN");
      await disconnected.query("UPDATE sslcommerz_settlement_lines SET match_status='matched' WHERE business_id=$1 AND payout_id=$2",[b,payout]);
    } finally { await disconnected.end() }
    assert.equal((await nightlyReport(b,site)).issues,2);
    await pg!.query("UPDATE sslcommerz_settlement_lines SET match_status='matched',local_poisha=gross_poisha WHERE business_id=$1 AND payout_id=$2",[b,payout]);
    assert.equal((await nightlyReport(b,site)).issues,0);

    await setAccount("different-store");
    assert.ok("error" in (await resolveRefundProvider(b, captured.provider)));
    assert.equal((await nightlyReport(b, site)).counts.provider_changed, 1);
    await setAccount("customer-store");
    const resolved = await resolveRefundProvider(b, captured.provider);
    assert.ok(!("error" in resolved));
    assert.equal(
      (await resolved.provider.refundPayment!({ transactionId: captured.provider_txn_id, amount: 125 }))
        .accepted,
      true,
    );
    risk = "1";
    const second = await place("merchant-02");
    assert.equal(second.status, 201);
    assert.equal((await notify()).verified, false);
    assert.equal(
      (await sfGet(key, base + "/orders/" + second.body.data.orderId)).body.data.payment.status,
      "review",
    );
    assert.equal(
      (await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1", [b])).rowCount,
      1,
    );
    risk = [0];
    const malformed = await place("merchant-malformed-risk");
    assert.equal(malformed.status, 201);
    assert.equal((await notify()).verified, false);
    const status = await sfGet(key, base + "/orders/" + malformed.body.data.orderId);
    assert.equal(status.body.data.payment.status, "review");
    assert.equal((await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1", [b])).rowCount, 1);
    risk = 0;
    const recovery=url.replace("/policy","/recover-payment");
    const third=await place("merchant-03");
    assert.equal(third.status,201);
    const orderId=third.body.data.orderId;
    const check=()=>api(owner,"POST",recovery,{orderId});
    validation="";
    assert.equal((await check()).status,409);
    assert.equal((await api(owner,"POST",recovery,{orderId,amount:1})).status,400);
    validation="validated-"+transaction;
    await setAccount("other");
    assert.equal((await check()).status,409);
    await setAccount("customer-store");
    assert.equal((await check()).body.data.state,"paid");
    assert.equal((await check()).body.data.state,"recorded");
    assert.equal((await notify()).verified,true);
    assert.equal((await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1 AND sale_id=$2",[b,orderId])).rowCount,1);
  });

  it("never reissues a cached payment link for a former website address", async () => {
    const { key, customer, stock, save, base, rules, b } = await commercialSite("Return origin change");
    const variantId = await stock();
    await save();
    const cart = { customer, paymentMethod: "sslcommerz", lines: [{ variantId, quantity: 1 }] };
    const q = (await sfPost(key, base + "/quote", cart)).body.data;
    const submit = () =>
      sfPost(
        key,
        base + "/orders",
        { ...cart, reviewedTotal: q.total, quoteToken: q.quoteToken },
        "origin-retry",
      );
    const first = await submit();
    assert.equal(first.status, 201);
    // Simulate an existing URL encrypted by the previous release.
    const legacy = await pg!.query(
      "UPDATE channel_payment_sessions c SET gateway_url=c.gateway_url-'returnOrigin' FROM online_order_payments op WHERE c.payment_id=op.id AND op.business_id=$1 RETURNING c.payment_id",
      [b],
    );
    assert.equal(legacy.rowCount, 1);
    assert.equal((await submit()).body.data.payment.gatewayUrl, first.body.data.payment.gatewayUrl);
    const origin = rules.checkout.returnOrigin;
    rules.checkout.returnOrigin = "https://replacement.example.test";
    await save();
    const staleLegacy = await submit();
    assert.equal(staleLegacy.status, 409);
    assert.ok(!staleLegacy.body.data?.payment);
    await pg!.query(
      "UPDATE channel_payment_sessions SET gateway_url=gateway_url||jsonb_build_object('returnOrigin',$1::text) WHERE payment_id=$2",
      [origin, legacy.rows[0].payment_id],
    );
    const rejected = await submit();
    assert.equal(rejected.status, 409);
    assert.ok(!rejected.body.data?.payment);
    rules.checkout.returnOrigin = origin;
    await save();
    assert.equal((await submit()).body.data.payment.gatewayUrl, first.body.data.payment.gatewayUrl);
    assert.equal(
      (await pg!.query("SELECT id FROM online_order_payments WHERE business_id=$1", [b])).rowCount,
      1,
    );
  });

  it("prices the commercial checkout, verifies one capture and puts late funds into review", async () => {
    const { key, b, customer, stock, save, base, site, owner } =
      await commercialSite("Commercial checkout");
    const v = await stock();
    const cart = {
      customer,
      paymentMethod: "sslcommerz",
      couponCode: "WEB10",
      lines: [{ variantId: v, quantity: 2 }],
    };
    const quote = () => sfPost(key, base + "/quote", cart);
    assert.equal((await quote()).status, 400);
    await save();
    assert.equal((await sfPost(key, base + "/quote", { ...cart, couponCode: "NOPE" })).status, 400);
    const q = await quote();
    assert.equal(q.status, 200, q.body.message);
    const { total, discount, vat, deliveryFee, quoteToken } = q.body.data;
    assert.deepEqual([total, discount, vat, deliveryFee], [209, 20, 9, 20]);
    const place = (ref: string) =>
      sfPost(key, base + "/orders", { ...cart, reviewedTotal: total, quoteToken }, ref);
    const orders = await Promise.all([place("commercial-01"), place("commercial-01")]);
    assert.equal(orders[0]!.status, 201, orders[0]!.body.message);
    const first = orders[0]!.body.data;
    assert.equal(first.payment.gatewayUrl, orders[1]!.body.data.payment.gatewayUrl);
    assert.equal(first.paymentStatus, "unpaid");
    const ipn = async (id: number, value: number) =>
      await (
        await fetch(baseUrl + "/api/payments/ipn", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            tran_id: "ord-" + id,
            val_id: "MOCK-VALID-T-ord-" + id + "-" + value,
            status: "VALID",
          }),
        })
      ).json();
    assert.notEqual((await ipn(first.orderId, 190)).verified, true);
    assert.notEqual((await ipn(first.orderId,-1)).verified,true);
    assert.equal((await sfGet(key,base+"/orders/"+first.orderId)).body.data.payment.status,"pending");
    const captures = await Promise.all([ipn(first.orderId, 209), ipn(first.orderId, 209)]);
    assert.ok(captures.every((c) => c.verified));
    assert.notEqual((await ipn(first.orderId,190)).verified,true);
    assert.equal(
      (
        await pg!.query("SELECT id FROM sale_payments WHERE business_id=$1 AND sale_id=$2", [
          b,
          first.orderId,
        ])
      ).rowCount,
      1,
    );
    const paid = await sfGet(key, base + "/orders/" + first.orderId);
    assert.equal(paid.body.data.paymentStatus, "paid");
    assert.equal(paid.body.data.items.length, 1);
    assert.equal((await place("commercial-01")).body.data.duplicated, true);
    const sessions = await pg!.query(
      "SELECT 1 FROM channel_payment_sessions c JOIN online_order_payments p ON p.id=c.payment_id WHERE p.sale_id=$1",
      [first.orderId],
    );
    assert.equal(sessions.rowCount, 0);
    const late = (await place("commercial-02")).body.data.orderId;
    await pg!.query("UPDATE sales SET gateway_expires_at=now()-interval '1 minute' WHERE id=$1", [late]);
    assert.equal((await ipn(late, 209)).verified, false);
    assert.equal((await sfGet(key, base + "/orders/" + late)).body.data.payment.status, "review");
    assert.equal((await pg!.query("SELECT id FROM sale_payments WHERE sale_id=$1", [late])).rowCount, 0);
    const { nightlyReport } = await import("../modules/integrations/nightly.js");
    const { mockProvider } = await import("../services/payments/mockProvider.js");
    await pg!.query(
      "UPDATE online_order_payments SET created_at=now()-interval '1 hour' WHERE business_id=$1",
      [b],
    );
    const report = await nightlyReport(b, site, undefined, {
      ...mockProvider,
      lookupPayment: async (tran) => ({
        validationId: tran === "ord-" + late ? "unexpected" : "MOCK-VALID-T-" + tran + "-209",
      }),
    });
    assert.equal(report.gatewayChecks, 2);
    assert.equal(report.counts.capture_review, 1);
    assert.equal(report.counts.gateway_capture, 1);
    assert.equal(report.issues, 2);
    const queue = "/api/businesses/" + b + "/orders";
    const open = await api(owner, "GET", queue + "/exceptions");
    assert.ok(open.body.data.some((row: any) => row.id === late && row.kind === "capture_review"));
    const resolve = () =>
      api(owner, "POST", queue + "/" + late + "/exceptions", {
        kind: "capture_review",
        action: "refund_verified",
        note: "Verified external test refund R-01",
      });
    assert.equal((await resolve()).status, 200);
    assert.equal((await resolve()).status, 409);
    assert.equal(
      (await sfGet(key, base + "/orders/" + late)).body.data.payment.status,
      "refund_verified",
    );
    assert.equal((await nightlyReport(b, site)).issues, 0);
    assert.deepEqual(
      (
        await pg!.query("SELECT quantity,reserved_quantity FROM inventory_stock WHERE variant_id=$1", [
          v,
        ])
      ).rows[0],
      { quantity: 4, reserved_quantity: 0 },
    );
  });

  it("quotes area rates, rejects unknown areas and preserves the reviewed shipping address",async()=>{
    const {b,key,customer,stock,base,owner,url,rules}=await commercialSite("Delivery areas");
    const variantId=await stock();
    const zones=[{area:"Dhaka",fee:60,freeFrom:200,days:2},{area:"খুলনা",fee:100,freeFrom:null,days:4}];
    const settings=(z:typeof zones)=>api(owner,"PUT",url,{...rules,checkout:{...rules.checkout,zones:z}});
    assert.equal((await settings([...zones,{...zones[0]!,area:"dhaka"}])).status,400);
    assert.equal((await settings(zones)).status,200);
    const options=await sfGet(key,base+"/shipping-options");
    assert.deepEqual(options.body.data.zones,zones);
    assert.equal(options.body.data.standard,null);
    const cart={customer,paymentMethod:"cod",lines:[{variantId,quantity:1}]};
    const quote=(shippingArea?:string,quantity=1)=>sfPost(key,base+"/quote",{...cart,shippingArea,lines:[{variantId,quantity}]});
    assert.equal((await quote()).status,400);
    assert.equal((await quote("invalid")).status,400);
    assert.equal((await quote("খুলনা",2)).body.data.deliveryFee,100);
    assert.equal((await quote("Dhaka",2)).body.data.deliveryFee,0);
    const q=(await quote("Dhaka")).body.data;
    assert.deepEqual([q.deliveryFee,q.estimatedDays,q.total],[60,2,165]);
    const place=(shippingArea:string)=>sfPost(key,base+"/orders",{...cart,shippingArea,quoteToken:q.quoteToken,reviewedTotal:q.total},"area-example");
    assert.equal((await place("খুলনা")).status,409);
    const placed=await place("Dhaka");
    assert.equal(placed.status,201,placed.body.message);
    assert.equal((await pg!.query("SELECT shipping_area FROM sales WHERE business_id=$1 AND id=$2",[b,placed.body.data.orderId])).rows[0].shipping_area,"Dhaka");
  });

  it("binds prepaid payments to the chosen shipment, reuses its session and never bills its sibling", async () => {
    const { b, key, customer, rules, location, stock, save, base, owner, url } =
      await commercialSite("Split payment");
    const variantId = await stock(1);
    const extra = (
      await pg!.query(
        "INSERT INTO locations(business_id,name,status) VALUES($1,'East','active') RETURNING id",
        [b],
      )
    ).rows[0].id;
    await pg!.query(
      "INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity,reserved_quantity) VALUES ($1,$2,$3,3,0)",
      [b, extra, variantId],
    );
    await pg!.query(
      "INSERT INTO inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) VALUES($1,$2,$3,'east',25,3,3)",
      [b, variantId, extra],
    );
    rules.checkout.branches = [location];
    assert.equal((await api(owner, "PUT", url, rules)).status, 400);
    rules.checkout.branches = [extra];
    await save();
    const cart = { customer, paymentMethod: "sslcommerz", lines: [{ variantId, quantity: 3 }] };
    const q=await sfPost(key,base+"/split/quote",cart);
    assert.equal(q.status,200,q.body.message);
    assert.equal(q.body.data.paymentPlan,"per_shipment");
    const body={...cart,quoteToken:q.body.data.quoteToken,reviewedTotal:q.body.data.total};
    const submit=(payShipmentOrderId?:number,ref="prepay-split-01")=>sfPost(key,base+"/split/orders",{...body,payShipmentOrderId},ref);
    assert.equal((await submit(12)).status,409);
    const placed=await submit();
    assert.equal(placed.status,201,placed.body.message);
    assert.equal(placed.body.data.payment,undefined);
    const [first,second]=placed.body.data.shipments;
    assert.equal(first.total+second.total,q.body.data.total);
    assert.equal((await submit(first.orderId,"other-checkout")).status,409);
    assert.equal((await submit(2147483647)).status,409);
    const [a,d]=await Promise.all([submit(first.orderId),submit(first.orderId)]);
    assert.equal(a.status,201,a.body.message);
    assert.equal(d.status,201,d.body.message);
    assert.equal(a.body.data.payment.amount,first.total);
    assert.equal(a.body.data.payment.gatewayUrl,d.body.data.payment.gatewayUrl);
    const txn="ord-"+first.orderId;
    const ipn=await fetch(baseUrl+"/api/payments/ipn",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({tran_id:txn,val_id:"MOCK-VALID-T-"+txn+"-"+first.total,status:"VALID"})});
    assert.equal((await ipn.json()).verified,true);
    assert.equal((await submit(first.orderId)).status,409);
    const next=await submit(second.orderId);
    assert.equal(next.body.data.payment.amount,second.total);
    assert.equal(next.body.data.shipments[0].paymentStatus,"paid");
    assert.equal(next.body.data.shipments[1].paymentStatus,"unpaid");
    assert.equal((await pg!.query("SELECT 1 FROM sale_payments WHERE business_id=$1",[b])).rowCount,1);
    assert.equal((await pg!.query("SELECT 1 FROM sales WHERE business_id=$1",[b])).rowCount,2);
  });

  it("routes split COD atomically and releases only the cancelled shipment", async () => {
    const { b, key, customer, rules, location, stock, save, base, owner, url } =
      await commercialSite("Split website");
    const variantId = await stock(1);
    const extra = (
      await pg!.query(
        "INSERT INTO locations(business_id,name,status) VALUES($1,'East','active') RETURNING id",
        [b],
      )
    ).rows[0].id;
    await pg!.query(
      "INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity,reserved_quantity) VALUES ($1,$2,$3,3,0)",
      [b, extra, variantId],
    );
    await pg!.query(
      "INSERT INTO inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) VALUES($1,$2,$3,'east',25,3,3)",
      [b, variantId, extra],
    );
    rules.checkout.branches = [location];
    assert.equal((await api(owner, "PUT", url, rules)).status, 400);
    rules.checkout.branches = [extra];
    await save();
    const cart = { customer, paymentMethod: "cod", lines: [{ variantId, quantity: 3 }] };
    const preview = () => sfPost(key, base + "/split/quote", cart);
    const res = await preview();
    assert.equal(res.status, 200, res.body.message);
    const q = res.body.data;
    assert.equal(q.total, 355);
    assert.deepEqual(
      q.shipments.map((s: any) => [s.locationId, s.items[0].quantity]),
      [
        [location, 1],
        [extra, 2],
      ],
    );
    const submit = () =>
      sfPost(
        key,
        base + "/split/orders",
        { ...cart, reviewedTotal: q.total, quoteToken: q.quoteToken },
        "split-number-one",
      );
    await pg!.query("UPDATE inventory_stock SET quantity=0 WHERE variant_id=$1 AND location_id=$2", [
      variantId,
      extra,
    ]);
    assert.equal((await submit()).status, 409);
    assert.equal(
      (await pg!.query("SELECT 1 FROM inventory_reservations WHERE business_id=$1", [b])).rowCount,
      0,
    );
    await pg!.query("UPDATE inventory_stock SET quantity=3 WHERE variant_id=$1 AND location_id=$2", [
      variantId,
      extra,
    ]);
    // Force the final shipment insert to fail after both invoices have been written.
    assert.ok(Number.isSafeInteger(b));
    await pg!.query(`ALTER TABLE channel_shipments ADD CONSTRAINT fail_second_${b} CHECK(business_id<>${b} OR position<>1) NOT VALID`);
    try{
      assert.ok((await submit()).status>=400);
      for(const table of ["sales","inventory_reservations","channel_checkouts","channel_shipments"])
        assert.equal((await pg!.query("SELECT 1 FROM "+table+" WHERE business_id=$1",[b])).rowCount,0);
      assert.equal((await pg!.query("SELECT sum(reserved_quantity)::int held FROM inventory_stock WHERE business_id=$1",[b])).rows[0].held,0);
    }finally{
      await pg!.query(`ALTER TABLE channel_shipments DROP CONSTRAINT fail_second_${b}`);
    }
    const [a, d] = await Promise.all([submit(), submit()]);
    assert.equal(a.status, 201, a.body.message);
    assert.equal(d.status, 201, d.body.message);
    assert.equal(a.body.data.checkoutId, d.body.data.checkoutId);
    assert.notEqual(a.body.data.duplicated, d.body.data.duplicated);
    const shipments = a.body.data.shipments;
    assert.equal(shipments.length, 2);
    const groupUrl = base + "/split/orders/" + a.body.data.checkoutId;
    assert.equal((await sfGet((await createKey(owner)).secretKey, groupUrl)).status, 403);
    assert.equal(
      (
        await sfPost(key, base + "/orders/" + shipments[0].orderId + "/cancel", {
          reason: "Customer request",
        })
      ).status,
      200,
    );
    const status = await sfGet(key, groupUrl);
    assert.deepEqual(
      status.body.data.shipments.map((s: any) => s.status),
      ["cancelled", "pending"],
    );
    assert.equal(status.body.data.shipments[0].amountDue, 0);
    assert.deepEqual(
      (
        await pg!.query(
          "SELECT reserved_quantity FROM inventory_stock WHERE business_id=$1 ORDER BY id",
          [b],
        )
      ).rows.map((r) => r.reserved_quantity),
      [0, 2],
    );
    assert.equal((await pg!.query("SELECT 1 FROM sales WHERE business_id=$1", [b])).rowCount, 2);
  });

  it("reviews and settles a damaged website exchange exactly once without restocking", async () => {
    const { owner, b, site, key, customer, rules, stock, save, base } =
      await commercialSite("Exchange website");
    const notices = await watchSite(b,site);
    const variantId = await stock(),
      replacement = await stock();
    rules.checkout.taxPercent = 0;
    rules.checkout.deliveryFee = 0;
    await save();
    const cart = { customer, paymentMethod: "cod", lines: [{ variantId, quantity: 1 }] };
    const quote = (await sfPost(key, base + "/quote", cart)).body.data;
    const order = (
      await sfPost(
        key,
        base + "/orders",
        { ...cart, reviewedTotal: quote.total, quoteToken: quote.quoteToken },
        "exchange-source",
      )
    ).body.data;
    const sale = order.orderId,
      url = base + "/orders/" + sale;
    const id = (await sfGet(key, url)).body.data.items[0].saleItemId;
    const body = {
      returns: [{ saleItemId: id }],
      replacements: [{ variantId: replacement, quantity: 1 }],
      reason: "damaged",
    };
    const request = (ref: string) => sfPost(key, url + "/exchanges", body, ref);
    assert.equal((await request("exchange-1")).status, 409);
    const commerce = await import("../modules/commerce/orders.service.js");
    await commerce.markOnlineOrderPaid(b, sale);
    await commerce.applyFulfillmentTransition(b, sale, "delivered");
    const first = await request("exchange-1");
    assert.equal(first.status, 202, first.body.message);
    assert.equal((await request("exchange-1")).body.data.duplicated, true);
    const review = "/api/businesses/" + b + "/orders/" + sale + "/exchanges";
    const list = await api(owner, "GET", review);
    assert.equal(list.status, 200, list.body.message);
    assert.equal(list.body.data[0].websiteExchangeId, first.body.data.requestId);
    assert.ok(list.body.data[0].replacements[0].name.includes("#" + replacement));
    assert.equal(
      (
        await api(owner, "POST", review + "/" + first.body.data.requestId + "/decline", {
          reason: "Inspect before accepting",
        })
      ).status,
      200,
    );
    const accepted = (await request("exchange-2")).body.data.requestId;
    const settle = (disposition: string) =>
      api(owner, "POST", "/api/sales/" + sale + "/exchange", {
        ...body,
        websiteExchangeId: accepted,
        idempotencyKey: "settle-exchange",
        disposition,
      });
    assert.equal((await settle("restock")).status, 400);
    const success = await settle("damaged");
    assert.equal(success.status, 201, success.body.message);
    assert.equal((await settle("damaged")).status, 200);
    assert.deepEqual(await notices.events("exchange."),[
      "exchange.requested","exchange.rejected","exchange.requested","exchange.completed",
    ]);
    assert.equal((await sfGet(key, url)).body.data.exchanges[0].status, "exchanged");
    assert.equal(
      (await pg!.query("SELECT 1 FROM sales WHERE exchange_of_sale_id=$1", [sale])).rowCount,
      1,
    );
    assert.deepEqual(
      (
        await pg!.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 ORDER BY id", [b])
      ).rows.map((r) => r.quantity),
      [5, 5],
    );
  });

  if (process.env.CHANNEL_SCALE === "1")
    it("large catalog and sustained storefront traffic", async () => {
      assert.equal(process.env.NODE_ENV, "test");
      assert.equal(new URL(process.env.DATABASE_URL!).hostname, "127.0.0.1");
      const owner = await createOwnerCtx("Catalog endurance");
      await setMode(owner, "omnichannel");
      const { publishableKey: key, id: keyId } = await createKey(owner);
      const b = owner.businessId;
      await pg!.query(
        "INSERT INTO categories(business_id,name,status) VALUES ($1,'Notebook','active')",
        [b],
      );
      await pg!.query("INSERT INTO brands(business_id,name,status) VALUES ($1,'Paper','active')", [b]);
      const seed = await pg!.query(
        `WITH catalog AS (
        INSERT INTO products(business_id,name,product_type,tracking_type,status)
          SELECT $1,'Catalog item '||n,'physical','none','active' FROM generate_series(1,100000) n RETURNING id
        ), variants AS (
          INSERT INTO product_variants(business_id,product_id,sku,selling_price,is_default,status)
          SELECT $1,id,'SCALE-'||id,100,true,'active' FROM catalog RETURNING id,product_id
        ), stock AS (
          INSERT INTO inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity)
          SELECT $1,v.id,l.id,10,0 FROM variants v CROSS JOIN locations l WHERE l.business_id=$1 AND l.is_default
          RETURNING variant_id
        )
        SELECT v.id,v.product_id FROM variants v JOIN stock s ON s.variant_id=v.id ORDER BY v.product_id`,
        [b],
      );
      assert.equal(seed.rowCount, 100000);
      for (const table of ["products", "product_variants", "inventory_stock"])
        await pg!.query("ANALYZE " + table);
      const root = "/api/v2/storefront/";
      const read = async (path: string) => {
        const response = await sfGet(key, root + path);
        assert.equal(response.status, 200, path);
        assert.equal(response.body.success, true);
        return response.body;
      };
      for (const page of [1, 1000, 2000]) {
        const reply = await read("products?pageSize=50&page=" + page);
        assert.equal(reply.total, 100000);
        assert.deepEqual(
          reply.products.map((p: { id: number }) => p.id),
          seed.rows
            .slice(100000 - page * 50, 100050 - page * 50)
            .reverse()
            .map((r) => r.product_id),
        );
      }
      const sample = async (n: number) => {
        const i = n % 10;
        if (i < 7) {
          const result = await read(i < 4 ? "categories" : "brands");
          assert.ok(
            result.data.some((row: { name: string }) => row.name === (i < 4 ? "Notebook" : "Paper")),
          );
        } else if (i < 9) {
          const offset = Math.floor(n / 10) * 10 + (i - 7) * 5;
          const ids = seed.rows.slice(offset, offset + 5).map((row) => row.id);
          const reply = await read("inventory?variantIds=" + ids.join(","));
          for (const id of ids) assert.equal(reply.data.availability[id], 10);
        } else {
          const row = seed.rows[(n * 7919) % 100000];
          const detail = await read("products/" + row.product_id);
          assert.equal(detail.data.id, row.product_id);
          assert.equal(detail.data.variants[0].id, row.id);
        }
      };
      for (const i of [0, 4, 7, 9]) await sample(i);
      const total = async () =>
        (await pg!.query("SELECT request_count FROM storefront_api_keys WHERE id=$1", [keyId])).rows[0]
          .request_count;
      assert.equal(await total(), 7);
      console.log("SCALE_SEEDED", seed.rowCount);
      for (let round = 0; round < 20; round++) {
        const latencies: number[] = [];
        let cursor = 0;
        const started = performance.now();
        await Promise.all(
          Array.from({ length: 24 }, async () => {
            while (cursor < 5000) {
              const n = cursor++,
                start = performance.now();
              await sample(round * 5000 + n);
              latencies.push(performance.now() - start);
            }
          }),
        );
        assert.equal(latencies.length, 5000);
        assert.equal(await total(), 7 + (round + 1) * 5000);
        latencies.sort((a, b) => a - b);
        console.log(
          "SCALE_RESULT",
          JSON.stringify({
            round: round + 1,
            requests: latencies.length,
            ms: Math.round(performance.now() - started),
            p95: Math.round(latencies[4749]!),
            p99: Math.round(latencies[4949]!),
            rssMiB: Math.round(process.memoryUsage().rss / 1048576),
          }),
        );
      }
    });

  if (process.env.CHANNEL_LOAD === "1")
    it("commercial mixed load preserves stock and request identity", async () => {
      assert.equal(process.env.NODE_ENV, "test");
      assert.equal(new URL(process.env.DATABASE_URL!).hostname, "127.0.0.1");
      const rounds = Number(process.env.CHANNEL_LOAD_ROUNDS ?? 1);
      assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 30);
      for (let round = 0; round < rounds; round++) {
        const { b, key, customer, stock, base, save } = await commercialSite("Load fixture " + round);
        await save();
        const variantId = await stock(80);
        const parallelism = Number(process.env.CHANNEL_LOAD_CONCURRENCY ?? 16);
        assert.ok(Number.isInteger(parallelism) && parallelism >= 1 && parallelism <= 64);
        const results: Record<string, number[]> = {};
        const timings: Record<string, unknown> = {};
        async function run<T>(label: string, count: number, fn: (i: number) => Promise<T>) {
          let next = 0;
          const out: T[] = [],
            ms: number[] = [];
          const start = performance.now();
          await Promise.all(
            Array.from({ length: parallelism }, async () => {
              for (;;) {
                const index = next++;
                if (index >= count) return;
                const t = performance.now();
                out[index] = await fn(index);
                ms.push(performance.now() - t);
              }
            }),
          );
          const elapsed = performance.now() - start;
          ms.sort((a, b) => a - b);
          results[label] = ms;
          const p = (n: number) => Math.round(ms[Math.ceil(n * count) - 1]!);
          timings[label] = {
            count,
            p50: p(0.5),
            p95: p(0.95),
            p99: p(0.99),
            rps: Math.round((10000 * count) / elapsed) / 10,
          };
          return out;
        }
        const cart = { customer, lines: [{ variantId, quantity: 1 }], paymentMethod: "cod" };
        const started = performance.now();
        await run("reads", 240, async (n) => {
          const read = await sfGet(
            key,
            base + (n % 2 ? "/products" : "/inventory?variantIds=" + variantId),
          );
          assert.equal(read.status, 200, read.body.message);
        });
        const quotes = await run("quote", 100, async () => {
          const q = await sfPost(key, base + "/quote", cart);
          assert.equal(q.status, 200, q.body.message);
          return { ...cart, reviewedTotal: q.body.data.total, quoteToken: q.body.data.quoteToken };
        });
        const place = (index: number) =>
          sfPost(key, base + "/orders", quotes[index], "load-request-" + index);
        const ordered = await run("checkout", 100, place);
        const accepted = ordered.flatMap((o, i) => (o.status === 201 ? [i] : []));
        const errors = ordered.filter((o) => ![201, 409].includes(o.status));
        assert.equal(errors.length, 0, errors[0]?.body?.message);
        assert.equal(accepted.length, 80);
        assert.equal(ordered.filter((o) => o.status === 409).length, 20);
        await run("replay", 80, async (n) => {
          const index = accepted[n]!;
          const retry = await place(index);
          assert.equal(retry.status, 201);
          assert.equal(retry.body.data.orderId, ordered[index]!.body.data.orderId);
          assert.equal(retry.body.data.duplicated, true);
        });
        const elapsed = performance.now() - started;
        assert.equal((await pg!.query("SELECT id FROM sales WHERE business_id=$1", [b])).rowCount, 80);
        assert.deepEqual(
          (
            await pg!.query(
              "SELECT quantity,reserved_quantity FROM inventory_stock WHERE business_id=$1",
              [b],
            )
          ).rows[0],
          { quantity: 80, reserved_quantity: 80 },
        );
        assert.equal(
          (
            await pg!.query(
              "SELECT id FROM inventory_reservations WHERE business_id=$1 AND status='active'",
              [b],
            )
          ).rowCount,
          80,
        );
        console.log(
          "CHANNEL_LOAD_RESULT",
          JSON.stringify({
            round:round+1,
            rssMiB:Math.round(process.memoryUsage().rss/1048576),
            parallelism,
            requests: Object.values(results).flat().length,
            elapsedMs: Math.round(elapsed),
            timings,
            accepted: 80,
            expectedStockConflicts: 20,
            duplicateSales: 0,
          }),
        );
      }
    });

  it("publishable keys honor domain restrictions", async () => {
    const owner = await createOwnerCtx("SF Domains Co");
    await setMode(owner, "omnichannel");
    const restricted = await createKey(owner, {
      scopes: ["products:read"],
      allowedDomains: ["https://shop.example.test"],
      name: "domain-locked",
    });

    const origin="https://shop.example.test";
    for(const version of [1,2]){
      const root=baseUrl+"/api/v"+version+"/storefront/";
      const options={method:"OPTIONS",headers:{origin,"Access-Control-Request-Method":"GET","Access-Control-Request-Headers":"authorization"}};
      const preflight=await fetch(root+"products",options);
      assert.equal(preflight.headers.get("access-control-allow-origin"),origin);
      assert.equal(preflight.headers.get("access-control-allow-credentials"),null);
      assert.equal(preflight.headers.get("access-control-allow-methods"),"GET");
      const read=(host:string)=>fetch(root+"products",{headers:{origin:host,authorization:"Bearer "+restricted.publishableKey}});
      const catalog=await read(origin);
      assert.equal(catalog.headers.get("access-control-allow-origin"),origin);
      assert.equal(catalog.headers.get("access-control-allow-credentials"),null);
      assert.equal((await read("https://other.example.test")).headers.get("access-control-allow-origin"),null);
      assert.equal((await fetch(root+"orders",options)).headers.get("access-control-allow-origin"),null);
    }
    const allowed = await sfGet(
      restricted.publishableKey,
      "/api/v1/storefront/products",
      "https://shop.example.test",
    );
    assert.equal(allowed.status, 200);

    const denied = await sfGet(
      restricted.publishableKey,
      "/api/v1/storefront/products",
      "https://evil.example.test",
    );
    assert.equal(denied.status, 403);
  });

  it("rate-limits per key", async () => {
    const owner = await createOwnerCtx("SF Rate Co");
    await setMode(owner, "omnichannel");
    const key = await createKey(owner, { name: "rate" });
    // The limiter is shared by the key pair. Exceeding the configured per-minute
    // ceiling must eventually produce 429 (env-tunable for tests).
    const limit = Number(process.env.STOREFRONT_RATE_LIMIT_PER_MINUTE ?? 600);
    let sawLimited = false;
    for (let i = 0; i < limit + 5; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/storefront/products`, {
        headers: { Authorization: `Bearer ${key.publishableKey}` },
      });
      if (res.status === 429) {
        sawLimited = true;
        break;
      }
    }
    assert.equal(sawLimited, true);
  });
  it("shares option photos across 12 variants and gates public delivery", async()=>{
 const owner=await createOwnerCtx("Gallery test")
 await setMode(owner,"omnichannel")
 const key=await createKey(owner)
 const b=owner.businessId
 const first=await seedVariant(b,4)
 const query=async (sql:string,args:unknown[])=> (await pg!.query(sql,args)).rows[0]
 const p=(await query("select product_id from product_variants where id=$1",[first])).product_id
 const type=(await query("insert into variant_types(business_id,name) values ($1,'Colour') returning id",[b])).id
 const sizeType=(await query("insert into variant_types(business_id,name) values ($1,'Size') returning id",[b])).id
 const option=async(t:number,label:string)=>(await query("insert into variant_options(business_id,variant_type_id,value) values($1,$2,$3) returning id",[b,t,label])).id
 const sizes: number[] = []
 for(const label of ['S','M','L','XL']) sizes.push(await option(sizeType,label))
 const {db}=await import("../db/schema/index.js")
 const {saveGallery,editGallery}=await import("../modules/productImages/gallery.js")
 const {ingest}=await import("../modules/productImages/assets.js")
 const {default:sharp}=await import("sharp")
 const {createEndpoint}=await import('../modules/webhooks/webhookDelivery.service.js')
 const endpoint=await createEndpoint(b,{url:'http://127.0.0.1:9/gallery',events:['product.media.updated']})
 // Exercise the gallery against an established merchant endpoint. Verification is covered by the receiver suite.
 await pg!.query("UPDATE webhook_endpoints SET status='active',verify_required=false WHERE id=$1",[endpoint.id])
 const draft=await editGallery(b,p,0)
 const expected=new Map<number,string[]>()
 for(let colour=0;colour<3;colour++){
 const o=await option(type,'Colour '+colour)
 const ids:string[]=[]
 for(let i=0;i<4;i++){
 const bytes=await sharp({create:{width:160,height:120,channels:3,background:{r:colour*100,g:i*70,b:100}}}).png().toBuffer()
 const id=await ingest(b,owner.userId,bytes,'shirt.png')
 ids.push(id)
 draft.items.push({id,scope:'o:'+o,alt:'Colour '+colour,caption:'',primary:i===0,visible:true})
 }
 for(const size of sizes){
 const v=expected.size===0?first:(await query("insert into product_variants(business_id,product_id,sku,selling_price,status) values ($1,$2,$3,50,'active') returning id",[b,p,'sku-'+expected.size])).id
 await query("insert into variant_values(business_id,variant_id,option_id) values ($1,$2,$3),($1,$2,$4)",[b,v,o,size])
 expected.set(v,ids)
 }
 }
 await db.transaction(tx=>saveGallery(tx,b,p,draft))
 await assert.rejects(db.transaction(tx=>saveGallery(tx,b,p,draft)),/Images changed/)
 const event=await query("select event,payload from webhook_deliveries where endpoint_id=$1",[endpoint.id])
 assert.equal(event.event,'product.media.updated')
 assert.equal(event.payload.mediaRevision,1)
 assert.equal(event.payload.productId,p)
 assert.ok(event.payload.eventId)
 await pg!.query("delete from webhook_deliveries where endpoint_id=$1",[endpoint.id])
 await pg!.query("delete from webhook_endpoints where id=$1",[endpoint.id])
 const response=await sfGet(key.publishableKey,'/api/v1/storefront/products/'+p)
 assert.equal(response.status,200)
 const product=response.body.data
 assert.equal(product.variants.length,12)
 assert.equal(product.images.length,1)
 for(const v of product.variants)assert.deepEqual(v.imageIds,expected.get(v.id))
 const path=new URL(product.variants[0].gallery[0].thumbnailUrl).pathname
 assert.equal((await fetch(baseUrl+path)).status,200)
 const second=await editGallery(b,p,1)
 second.items.find(i=>i.id===expected.get(first)![0])!.visible=false
 await db.transaction(tx=>saveGallery(tx,b,p,second))
 assert.equal((await fetch(baseUrl+path)).status,404)
 const list=await sfGet(key.publishableKey,'/api/v1/storefront/products?pageSize=1')
 assert.equal(list.body.products[0].variants.length,12)
 const {getAllProducts}=await import('../modules/products/products.service.js')
 const loc=(await query('select id from locations where business_id=$1',[b])).id
 const catalog=await getAllProducts(b,loc)
 assert.match(catalog[0]!.variants[0]!.imageUrl!,/thumbnail$/)
 })
 it("reserves quota once and preserves files after downgrade",async()=>{
 const owner=await createOwnerCtx("Media quota")
 const b=owner.businessId
 const plan=(await pg!.query("insert into subscription_plans(name,slug,interval,price,currency,limits) values ('test',$1,'monthly',0,'BDT',$2) returning id",['media-'+b,JSON.stringify({maxMediaStorageMb:1})])).rows[0].id
 await pg!.query("update subscriptions set plan_id=$1 where business_id=$2",[plan,b])
 const {ingest}=await import("../modules/productImages/assets.js")
 const {default:sharp}=await import("sharp")
 const {randomBytes}=await import("node:crypto")
 const {getMediaStorageBytes}=await import('../services/entitlements.js')
 const make=async()=>ingest(b,owner.userId,await sharp(randomBytes(650*650*3),{raw:{width:650,height:650,channels:3}}).png().toBuffer(),'large.png')
 const results=await Promise.allSettled([make(),make()])
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(results))
 const used=await getMediaStorageBytes(b)
 assert.ok(used>524288&&used<=1048576)
 await pg!.query("update subscription_plans set limits=$1 where id=$2",[JSON.stringify({maxMediaStorageMb:0}),plan])
 await assert.rejects(make(),/storage/)
 assert.equal(await getMediaStorageBytes(b),used)
 })
});
