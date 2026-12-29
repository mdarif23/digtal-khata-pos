/**
 * Offline terminals (Phase 3): server-enforced stock allocations that two
 * disconnected terminals cannot double-spend, open-mode conflicts, the
 * offline op surface (sale/customer/drawer), and manager review. Real
 * Postgres, real HTTP.
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("offline terminals (Phase 3)", { skip: !runIntegration, concurrency: 1 }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let dbClient: import("pg").Client;

  before(async () => {
    const { default: pg } = await import("pg");
    dbClient = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await dbClient.connect();
    if ((await dbClient.query("SELECT current_database() AS db")).rows[0]?.db !== "ezpos_test") {
      throw new Error("SAFETY ABORT: integration tests may only run against ezpos_test.");
    }
    await dbClient.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE SET is_active = true`,
    );
    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();
    const app = buildApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.close();
    await dbClient?.end();
  });

  const uniqueEmail = () =>
    `offline-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;

  let token = "";
  let businessId = 0;
  let mainLocationId = 0;
  let unitId = 0;
  let customerId = 0;
  let allocatedVariantId = 0; // stock 10, policy allocated
  let openVariantId = 0; // stock 2, policy open
  let serialVariantId = 0; // serial-tracked
  let terminalA = 0;
  let terminalB = 0;
  let registerA = 0;

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  async function createProduct(
    name: string,
    price: number,
    qty: number,
    trackingType: "none" | "serial",
  ) {
    const prodRes = await api("POST", "/api/product", {
      name,
      categoryId: null, brandId: null, unitId, description: "", productType: "physical",
      hasVariants: false, trackingType, supplierId: null, status: "active",
      imageUrl: null, imageFile: null, source: "opening",
      variants: [{
        sku: "", barcode: null, sellingPrice: price, alertQuantity: 0, isDefault: true,
        status: "active", imageUrl: null, imageFile: null, batchNumber: "",
        purchasePrice: price / 2, quantity: qty,
        expiryDate: null,
        ...(trackingType === "serial"
          ? {
              serialNumbers: Array.from({ length: Math.max(qty, 1) }, (_, i) => ({
                serial: `SN-${name.replace(/\s+/g, "")}-${Date.now()}-${i}`,
              })),
            }
          : {}),
      }],
    });
    assert.equal(prodRes.status, 201, JSON.stringify(prodRes.json));
    const list = await api("GET", "/api/products");
    const found = (list.json as { id: number; name: string }[]).find((p) => p.name === name)!;
    const detail = await api("GET", `/api/product/${found.id}`);
    return (detail.json as { variants: { id: number }[] }).variants[0]!.id;
  }

  before(async () => {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Offline Owner", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    token = ((await login.json()) as { accessToken: string }).accessToken;
    const biz = await api("POST", "/api/businesses", { name: `Offline Biz ${Date.now()}` });
    assert.equal(biz.status, 201);
    businessId = biz.json.business.id;
    const loc = await api("POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);
    const locs = await api("GET", "/api/locations");
    mainLocationId = locs.json.data.find((l: any) => l.name === "Main Store").id;
    const unit = await api("POST", "/api/product/unit", { unitName: "Piece", abbreviation: "Pcs" });
    unitId = unit.json.data.value;
    const cust = await api("POST", "/api/customers", { name: "Offline Cust", phone: "1755000044" });
    customerId = cust.json.id;

    allocatedVariantId = await createProduct("Off Allocated", 60, 10, "none");
    openVariantId = await createProduct("Off Open", 60, 2, "none");
    serialVariantId = await createProduct("Off Serial", 100, 2, "serial");

    await dbClient.query(`UPDATE products SET offline_policy = 'open' WHERE name = 'Off Open'`);
    await dbClient.query(`UPDATE products SET offline_policy = 'blocked' WHERE name = 'Off Serial'`);

    // Two terminals + a register for the drawer tests.
    for (const name of ["Offline T1", "Offline T2"]) {
      const id = (
        await dbClient.query(
          `INSERT INTO pos_terminals (business_id, location_id, name) VALUES ($1, $2, $3) RETURNING id`,
          [businessId, mainLocationId, name],
        )
      ).rows[0].id;
      if (name === "Offline T1") terminalA = id;
      else terminalB = id;
    }
    const regA = await api("POST", "/api/registers", { name: "Offline Drawer A" });
    assert.equal(regA.status, 201);
    registerA = regA.json.data.id;
  });

  function saleOpPayload(
    key: string,
    variant: number,
    quantity: number,
    overrides: Record<string, unknown> = {},
  ) {
    return {
      sale: {
        saleDate: new Date().toISOString(),
        customerId: null,
        payments: [
          { method: "cash", amount: 60 * quantity, tendered: 60 * quantity },
        ],
        discount: null,
        vatPercent: 0,
        idempotencyKey: key,
        items: [{ variantId: variant, quantity, unitPrice: 60, discount: null }],
        ...overrides,
      },
    };
  }

  async function syncOps(
    terminal: number,
    ops: unknown[],
  ): Promise<{ status: number; results: any[] }> {
    const res = await api(
      "POST",
      "/api/offline/sync",
      { ops },
      { "X-Terminal-Id": String(terminal) },
    );
    return { status: res.status, results: res.json?.data?.results ?? [] };
  }

  it("requires a bound terminal for offline access", async () => {
    const unbound = await api("GET", "/api/offline/session");
    assert.equal(unbound.status, 400);
    const bound = await api("GET", "/api/offline/session", undefined, {
      "X-Terminal-Id": String(terminalA),
    });
    assert.equal(bound.status, 200);
    assert.equal(bound.json.data.policies.offlineAllocationTtlHours, 24);
  });

  it("releases expired browser stock only on an acknowledged drain from its own cache", async () => {
    const variant = await createProduct("Drain check",60,12,"none");
    const owner = "34c4efef-5a08-4b06-a423-fab9ff480d88";
    const other = "34c4efef-5a08-4b06-a423-fab9ff480d89";
    async function refresh(browserCacheId:string,drainedThrough?:number) {
      const response = await api("POST","/api/offline/allocations",{
        variantIds:[variant], requestedOnly:true, browserCacheId, drainedThrough,
      },{"X-Terminal-Id":String(terminalA)});
      assert.equal(response.status,200,JSON.stringify(response.json));
      return response.json.data;
    }
    const balance = async () => (await dbClient.query(
      "SELECT quantity,browser_held_quantity(id) held FROM inventory_stock WHERE variant_id=$1",[variant])).rows[0];
    assert.equal((await refresh(owner))[0].remainingQty,3);
    assert.deepEqual(await refresh(other,Date.now()),[]);
    assert.equal((await refresh(owner,Date.now()))[0].remainingQty,3);
    const grant = (await dbClient.query(`UPDATE offline_allocations SET expires_at=now()-interval '1 second'
      WHERE terminal_id=$1 AND variant_id=$2 RETURNING id`,[terminalA,variant])).rows[0].id;
    assert.deepEqual(await refresh(owner),[]); // queue not drained
    assert.deepEqual(await refresh(owner,Date.now()-60_000),[]);
    assert.deepEqual(await refresh(other,Date.now()),[]);
    const conflict = (await dbClient.query(`INSERT INTO sync_conflicts
      (business_id,terminal_id,op_id,op_type,reason,message) VALUES($1,$2,'drain-check','sale.create','stock','Pending review') RETURNING id`,
      [businessId,terminalA])).rows[0].id;
    assert.deepEqual(await refresh(owner,Date.now()),[]);
    assert.deepEqual(await balance(),{quantity:12,held:3});
    await dbClient.query("UPDATE sync_conflicts SET status='resolved_discarded' WHERE id=$1",[conflict]);
    assert.deepEqual(await refresh(owner,Date.now()),[]);
    assert.deepEqual(await balance(),{quantity:12,held:0});
    assert.equal((await dbClient.query("SELECT status FROM offline_allocations WHERE id=$1",[grant])).rows[0].status,"released");
    const audit = await dbClient.query(`SELECT metadata FROM audit_log WHERE business_id=$1
      AND entity_id=$2 AND action='offline.expired_allocations_released'`,[businessId,terminalA]);
    assert.deepEqual(audit.rows,[{metadata:{allocationIds:[grant]}}]);
    assert.equal((await refresh(owner,Date.now()))[0].remainingQty,3);
  });

  it("releases expired browser holds without requesting products and without granting replacements", async () => {
    const owner = "1f14fd22-5034-4cbb-b80b-4bec42fb00c9";
    const other = "67f63698-8df3-4bcb-a499-12020886c603";
    const item = await createProduct("Out of catalog", 60, 8, "none");
    const current = await createProduct("Fresh grant", 60, 8, "none");
    const legacy = await createProduct("Unverified hold", 60, 2, "none");
    const post = (body: object, terminal = terminalA) =>
      api("POST", "/api/offline/allocations", body, { "X-Terminal-Id": String(terminal) });
    const grant = await post({ requestedOnly: true, variantIds: [item, current], browserCacheId: owner });
    assert.equal(grant.status, 200);
    const expiry = async () => (await dbClient.query(
      "SELECT expires_at::text AS deadline FROM offline_allocations WHERE terminal_id=$1 AND variant_id=$2",
      [terminalA, current])).rows[0].deadline;
    const originalDeadline = await expiry();
    await post({ requestedOnly: true, variantIds: [current], browserCacheId: owner });
    assert.equal(await expiry(), originalDeadline);
    await post({ variantIds: [legacy] });
    // Preparing the same item must not assign a legacy hold to a fresh profile.
    await post({ requestedOnly: true, variantIds: [legacy], browserCacheId: owner });
    await dbClient.query(`UPDATE offline_allocations SET expires_at=now()-interval '1 second'
      WHERE terminal_id=$1 AND variant_id IN ($2,$3)`, [terminalA, item, legacy]);
    const check = { variantIds: [], requestedOnly: true, browserCacheId: owner,
      releaseExpiredOnly: true, drainedThrough: Date.now() };
    const balance = async () => (await dbClient.query(`SELECT quantity,browser_held_quantity(id) held
      FROM inventory_stock WHERE variant_id IN ($1,$2,$3) ORDER BY variant_id`, [item, current, legacy])).rows;
    assert.equal((await post({ ...check, drainedThrough: undefined })).status, 400);
    assert.equal((await post({ ...check, variantIds: [item] })).status, 400);
    assert.equal((await post({ ...check, browserCacheId: other })).json.data.released, 0);
    assert.equal((await post(check, terminalB)).json.data.released, 0);
    assert.equal((await post({ ...check, drainedThrough: Date.now()-60000 })).json.data.released, 0);
    const conflict = (await dbClient.query(`INSERT INTO sync_conflicts
      (business_id,terminal_id,op_id,op_type,reason,message) VALUES($1,$2,'empty-catalog','sale.create','stock','Review') RETURNING id`,
      [businessId, terminalA])).rows[0].id;
    assert.equal((await post(check)).json.data.released, 0);
    assert.deepEqual(await balance(), [{quantity:8,held:2},{quantity:8,held:2},{quantity:2,held:2}]);
    await dbClient.query("UPDATE sync_conflicts SET status='resolved_discarded' WHERE id=$1",[conflict]);
    const concurrent = await Promise.all([post(check), post(check)]);
    assert.deepEqual(concurrent.map(r => r.json.data.released).sort(), [0,1]);
    assert.equal((await post(check)).json.data.released, 0);
    assert.deepEqual(await balance(), [{quantity:8,held:0},{quantity:8,held:2},{quantity:2,held:2}]);
    const audits = await dbClient.query(`SELECT 1 FROM audit_log l JOIN offline_allocations a
      ON l.metadata->'allocationIds' @> jsonb_build_array(a.id)
      WHERE l.business_id=$1 AND l.entity_id=$2 AND l.action='offline.expired_allocations_released'
      AND a.variant_id=$3 AND a.status='released'`, [businessId, terminalA, item]);
    assert.equal(audits.rowCount, 1);
  });

  it("records the owner when an empty legacy row first reserves stock for a browser", async () => {
    const item = await createProduct("First reservation", 60, 8, "none");
    const headers = { "X-Terminal-Id": String(terminalA) };
    const owner = "079cc903-243a-4131-9049-fd72fae46f40";
    await dbClient.query(`INSERT INTO offline_allocations
      (business_id,location_id,terminal_id,variant_id,allocated_qty,expires_at)
      VALUES ($1,$2,$3,$4,0,now()-interval '1 hour')`, [businessId, mainLocationId, terminalA, item]);
    const request = { variantIds:[item], requestedOnly:true, browserCacheId:owner };
    assert.deepEqual((await api("POST", "/api/offline/allocations", request, headers)).json.data, []);
    const grant = await api("POST", "/api/offline/allocations",
      { ...request, drainedThrough:Date.now() }, headers);
    assert.equal(grant.json.data[0].remainingQty, 2);
    const row = await dbClient.query("SELECT browser_cache_id FROM offline_allocations WHERE terminal_id=$1 AND variant_id=$2",
      [terminalA, item]);
    assert.equal(row.rows[0].browser_cache_id, owner);
  });

  it("grants disjoint allowances to two offline terminals", async () => {
    const grantA = await api(
      "POST",
      "/api/offline/allocations",
      { variantIds: [allocatedVariantId] },
      { "X-Terminal-Id": String(terminalA) },
    );
    assert.equal(grantA.status, 200);
    const a = grantA.json.data.find((x: any) => x.variantId === allocatedVariantId);
    assert.equal(a.allocatedQty, 10, JSON.stringify(grantA.json.data));

    // Terminal B's grant must SUBTRACT A's active allowance — the same units
    // can never be promised to two disconnected terminals.
    const grantB = await api(
      "POST",
      "/api/offline/allocations",
      { variantIds: [allocatedVariantId] },
      { "X-Terminal-Id": String(terminalB) },
    );
    const b = grantB.json.data.find((x: any) => x.variantId === allocatedVariantId);
    assert.equal(b.allocatedQty, 0);

    // A re-grant keeps its full allowance (B's 0 doesn't reduce A).
    const grantA2 = await api(
      "POST",
      "/api/offline/allocations",
      { variantIds: [allocatedVariantId] },
      { "X-Terminal-Id": String(terminalA) },
    );
    const a2 = grantA2.json.data.find((x: any) => x.variantId === allocatedVariantId);
    assert.equal(a2.allocatedQty, 10);
  });

  it("blocks serial-tracked products from offline sale (hard rule)", async () => {
    const res = await syncOps(terminalA, [
      {
        opId: `off-serial-${Date.now()}`,
        type: "sale.create",
        payload: saleOpPayload(`off-serial-${Date.now()}`, serialVariantId, 1),
      },
    ]);
    assert.equal(res.results[0].status, "failed");
    assert.match(res.results[0].error, /serial/i);
  });

  it("applies an offline sale, consumes the allocation, flags overages", async () => {
    const key = `off-sale-${Date.now()}`;
    const res = await syncOps(terminalA, [
      { opId: key, type: "sale.create", payload: saleOpPayload(key, allocatedVariantId, 6) },
    ]);
    assert.equal(res.results[0].status, "applied", JSON.stringify(res.results));

    const saleRow = await dbClient.query(
      `SELECT channel, terminal_id FROM sales WHERE idempotency_key = $1`,
      [key],
    );
    assert.equal(saleRow.rows[0].channel, "offline");
    assert.equal(saleRow.rows[0].terminal_id, terminalA);

    const allocation = await dbClient.query(
      `SELECT allocated_qty, consumed_qty FROM offline_allocations
       WHERE terminal_id = $1 AND variant_id = $2 AND status = 'active'`,
      [terminalA, allocatedVariantId],
    );
    assert.equal(Number(allocation.rows[0].consumed_qty), 6);
    assert.equal(Number(allocation.rows[0].allocated_qty), 10);
    const conflictCount = await dbClient.query(
      `SELECT count(*)::int AS n FROM sync_conflicts WHERE business_id = $1 AND status = 'open'`,
      [businessId],
    );
    assert.equal(conflictCount.rows[0].n, 0);

    // Overage: sell 6 more against a remaining allowance of 4 → applies
    // (the sale physically happened) + conflict for review.
    const overKey = `off-over-${Date.now()}`;
    const over = await syncOps(terminalA, [
      { opId: overKey, type: "sale.create", payload: saleOpPayload(overKey, allocatedVariantId, 6) },
    ]);
    assert.equal(over.results[0].status, "applied");
    assert.ok(over.results[0].conflictId, "overage surfaces a conflict record");
    const conflict = await dbClient.query(
      `SELECT reason FROM sync_conflicts WHERE id = $1`,
      [over.results[0].conflictId],
    );
    assert.equal(conflict.rows[0].reason, "allocation_exceeded");
  });

  it("debits a prepared allowance once across retries and flags expired grants without losing the sale", async () => {
    const variant = await createProduct("Offline retry", 60, 6, "none");
    const grant = await api("POST", "/api/offline/allocations", { variantIds: [variant] },
      { "X-Terminal-Id": String(terminalA) });
    assert.equal(grant.status, 200);
    const key = "grant-retry-" + Date.now();
    const op = { opId: key, type: "sale.create", payload: saleOpPayload(key, variant, 2) };
    const first = (await syncOps(terminalA, [op])).results[0];
    assert.equal(first.status, "applied");
    assert.equal((await syncOps(terminalA, [op])).results[0].saleId, first.saleId);
    const row = await dbClient.query(
      "UPDATE offline_allocations SET expires_at=now()-interval '1 minute' WHERE business_id=$1 AND terminal_id=$2 AND variant_id=$3 RETURNING consumed_qty",
      [businessId, terminalA, variant],
    );
    assert.equal(Number(row.rows[0].consumed_qty), 2);
    const other=await api("POST","/api/offline/allocations",{variantIds:[variant]}, {"X-Terminal-Id":String(terminalB)});
    assert.equal(other.json.data.find((g:any)=>g.variantId===variant).remainingQty,0);
    await assert.rejects(dbClient.query("UPDATE inventory_stock SET reserved_quantity=1 WHERE variant_id=$1 AND business_id=$2",
      [variant,businessId]),/assigned to another register/);
    const late = key + "-late";
    const retry = { opId: late, type: "sale.create", payload: saleOpPayload(late, variant, 1) };
    const applied = (await syncOps(terminalA, [retry])).results[0];
    assert.equal(applied.status, "applied");
    assert.ok(applied.conflictId);
    await syncOps(terminalA, [retry]);
    const count = await dbClient.query(
      "SELECT count(*)::int n FROM sync_conflicts WHERE business_id=$1 AND op_id=$2 AND reason='allocation_exceeded'",
      [businessId, late],
    );
    assert.equal(count.rows[0].n, 1);
    const stock = await dbClient.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2",
      [businessId, variant]);
    assert.equal(Number(stock.rows[0].quantity), 3);
  });

  it("races the web reservation engine against a disconnected register for one unit",async()=>{
    const { db }=await import("../db/schema/index.js");
    const {createReservationsInTx,getOnlineAvailability}=await import("../modules/commerce/reservations.service.js");
    const variant=await createProduct("Last unit online",60,1,"none");
    const [web,register]=await Promise.all([
      db.transaction(tx=>createReservationsInTx(tx,{businessId,locationId:mainLocationId,
        lines:[{variantId:variant,quantity:1}],expiresAt:new Date(Date.now()+600000)}))
        .then(()=>1,error=>{assert.match(error.message,/Insufficient online stock/);return 0;}),
      api("POST","/api/offline/allocations",{variantIds:[variant]},{"X-Terminal-Id":String(terminalA)}),
    ]);
    assert.equal(register.status,200);
    assert.equal(web+register.json.data.find((g:any)=>g.variantId===variant).remainingQty,1);
    assert.equal((await getOnlineAvailability(businessId,mainLocationId,null,[variant])).get(variant),0);
  });

  it("serializes two connected counters, storefront and offline grant for the last base unit",async()=>{
    const {db}=await import("../db/schema/index.js");
    const {createReservationsInTx}=await import("../modules/commerce/reservations.service.js");
    for(let i=0;i<3;i++){
      const variant=await createProduct("Final claim "+i,60,1,"none");
      const counter=(id:number)=>api("POST","/api/sales",saleOpPayload("race-"+variant+"-"+id,variant,1).sale,
        {"X-Terminal-Id":String(id)});
      const web=()=>db.transaction(tx=>createReservationsInTx(tx,{businessId,locationId:mainLocationId,
        lines:[{variantId:variant,quantity:1}],expiresAt:new Date(Date.now()+600000)}))
        .then(()=>1,error=>{assert.match(error.message,/Insufficient online stock/);return 0;});
      const [a,b,online,grant]=await Promise.all([counter(terminalA),counter(terminalB),web(),
        api("POST","/api/offline/allocations",{variantIds:[variant]},{"X-Terminal-Id":String(terminalA)})]);
      for(const response of [a,b]) assert.ok([201,400,409].includes(response.status),JSON.stringify(response.json));
      assert.equal(grant.status,200);
      const offline=grant.json.data.find((g:any)=>g.variantId===variant).remainingQty;
      const sold=[a,b].filter(x=>x.status===201).length;
      assert.equal(sold+online+offline,1);
      const {rows:[stock]}=await dbClient.query(`SELECT quantity,reserved_quantity,browser_held_quantity(id) AS held
        FROM inventory_stock WHERE business_id=$1 AND location_id=$2 AND variant_id=$3`,[businessId,mainLocationId,variant]);
      assert.deepEqual(stock,{quantity:1-sold,reserved_quantity:online,held:offline});
    }
  });

  it("holds expired units for reconciliation and accepts only the original pre-expiry receipt",async()=>{
    const variant=await createProduct("Strict last unit",60,1,"none");
    const grant=(id:number)=>api("POST","/api/offline/allocations",{variantIds:[variant]},{"X-Terminal-Id":String(id)});
    assert.equal((await grant(terminalA)).json.data.find((g:any)=>g.variantId===variant).remainingQty,1);
    const sale=(key:string,date:string)=>({opId:key,type:"sale.create",payload:saleOpPayload(key,variant,1,{
      saleDate:date,browserQuote:{total:60,subtotal:60,vat:0,lines:[{variantId:variant,quantity:1,unitPrice:60}]},
    })});
    const original=sale("on-time-"+variant,new Date().toISOString());
    await dbClient.query("UPDATE offline_allocations SET expires_at=clock_timestamp() WHERE variant_id=$1",[variant]);
    // A new empty cache has no authority over a legacy client's hold.
    await api("POST","/api/offline/allocations",{variantIds:[variant],requestedOnly:true,
      browserCacheId:"34c4efef-5a08-4b06-a423-fab9ff480d88",drainedThrough:Date.now()},
      {"X-Terminal-Id":String(terminalA)});
    assert.equal((await grant(terminalA)).json.data.some((g:any)=>g.variantId===variant),false);
    assert.equal((await grant(terminalB)).json.data.find((g:any)=>g.variantId===variant).remainingQty,0);
    for(const terminal of [terminalA,terminalB]){
      const denied=(await syncOps(terminal,[sale("expired-"+variant+"-"+terminal,new Date().toISOString())])).results[0];
      assert.equal(denied.status,"failed",JSON.stringify(denied));
      assert.ok(denied.conflictId);
    }
    const accepted=(await syncOps(terminalA,[original])).results[0];
    assert.equal(accepted.status,"applied",JSON.stringify(accepted));
    assert.equal((await syncOps(terminalA,[original])).results[0].saleId,accepted.saleId);
    const {rows}=await dbClient.query("SELECT quantity,browser_held_quantity(id) held FROM inventory_stock WHERE variant_id=$1",[variant]);
    assert.deepEqual(rows,[{quantity:0,held:0}]);
  });

  it("leaves connected stock while two browsers prepare in parallel",async()=>{
    const variant=await createProduct("Offline bounded",60,8,"none");
    const grants=await Promise.all([terminalA,terminalB].map(id=>api("POST","/api/offline/allocations",
      {variantIds:[variant],requestedOnly:true},{"X-Terminal-Id":String(id)})));
    assert.deepEqual(grants.map(g=>g.json.data[0].remainingQty).sort(),[1,2]);
    const {rows}=await dbClient.query("SELECT quantity-browser_held_quantity(id) available FROM inventory_stock WHERE variant_id=$1",[variant]);
    assert.equal(Number(rows[0].available),5);
  });

  it("holds new browser credit and electronic tenders for connected checkout",async()=>{
    for(const method of ["due","card","bangla_qr"]){
      const key="connected-"+method+"-"+Date.now();
      const payload=saleOpPayload(key,allocatedVariantId,1,{
        payments:[{method,amount:60}],browserQuote:{subtotal:60,total:60,vat:0,
          lines:[{variantId:allocatedVariantId,quantity:1,unitPrice:60}]},
      });
      const result=(await syncOps(terminalA,[{opId:key,type:"sale.create",payload}])).results[0];
      assert.equal(result.status,"failed");
      assert.match(result.error,/Reconnect to cloud checkout/);
      assert.equal((await dbClient.query("SELECT id FROM sales WHERE business_id=$1 AND idempotency_key=$2",[businessId,key])).rowCount,0);
    }
  });

  it("keeps a provisional receipt unposted when the browser totals disagree",async()=>{
    const variant=await createProduct("Receipt disagreement",60,5,"none");
    const key="mismatch-"+Date.now();
    const payload=saleOpPayload(key,variant,1);
    const op={opId:key,type:"sale.create",payload:{sale:{...payload.sale,browserQuote:{
      subtotal:60,total:60,vat:1,lines:[{variantId:variant,quantity:1,unitPrice:60}],
    }}}};
    const result=(await syncOps(terminalA,[op])).results[0];
    assert.equal(result.status,"failed");
    assert.equal((await dbClient.query("SELECT 1 FROM sales WHERE business_id=$1 AND idempotency_key=$2",[businessId,key])).rowCount,0);
    assert.equal((await dbClient.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variant])).rows[0].quantity,5);
  });

  it("keeps three-decimal weight through grant, sync, retry and refresh", async () => {
    const variant = await createProduct("Offline by weight", 60, 3, "none");
    await dbClient.query("UPDATE product_variants SET sold_by_weight=true WHERE business_id=$1 AND id=$2", [businessId, variant]);
    const auth = { "X-Terminal-Id": String(terminalA) };
    const grant = () => api("POST", "/api/offline/allocations", { variantIds: [variant] }, auth);
    assert.equal((await grant()).status, 200);
    const key = "weight-retry-" + Date.now();
    const op = { opId: key, type: "sale.create", payload: saleOpPayload(key, variant, 1.125) };
    const first = (await syncOps(terminalA, [op])).results[0];
    assert.equal(first.status, "applied", JSON.stringify(first));
    assert.equal((await syncOps(terminalA, [op])).results[0].saleId, first.saleId);
    const row = (await grant()).json.data.find((r: { variantId: number }) => r.variantId === variant);
    assert.deepEqual([row.allocatedQty, row.consumedQty, row.remainingQty], [3, 1.125, 1.875]);
  });

  it("accepts a bare sale payload (pre-contract outbox back-compat)", async () => {
    // Outboxes recorded before the browser client adopted the wrapped
    // { sale } contract hold the bare CreateSalePayload — those entries
    // must still sync instead of failing with "requires a sale payload".
    // Uses its own product so the shared fixtures' stock stays untouched.
    const bareVariantId = await createProduct("Off Bare", 60, 3, "none");
    await dbClient.query(`UPDATE products SET offline_policy = 'open' WHERE name = 'Off Bare'`);

    const key = `off-bare-${Date.now()}`;
    const res = await syncOps(terminalB, [
      {
        opId: key,
        type: "sale.create",
        payload: saleOpPayload(key, bareVariantId, 1).sale,
      },
    ]);
    assert.equal(res.results[0].status, "applied", JSON.stringify(res.results));
    const saleRow = await dbClient.query(
      `SELECT id FROM sales WHERE idempotency_key = $1`,
      [key],
    );
    assert.equal(saleRow.rows.length, 1);
    const stock = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [bareVariantId, businessId],
    );
    assert.equal(Number(stock.rows[0].quantity), 2);
  });

  it("reviews offline fee mismatches once and posts approved adjustments", async (t) => {
    const variantId = await createProduct("Off Delivery", 60, 10, "none");
    await dbClient.query("UPDATE products SET offline_policy = 'open' WHERE name = 'Off Delivery' AND business_id = $1", [businessId]);
    const { rows: [zone] } = await dbClient.query(
      `WITH storefront AS (
        INSERT INTO storefronts (business_id, name, subdomain, theme_id)
        VALUES ($1, 'Offline delivery store', $2, 'fashion-aura') RETURNING id
      )
      INSERT INTO storefront_delivery_zones (storefront_id, name, areas, rate, free_threshold)
      SELECT id, 'Dhaka', '{Dhaka}', 40, 120 FROM storefront RETURNING id`,
      [businessId, `offline-zone-${businessId}`],
    );
    const activation = await api("POST", "/api/finance/activation", {
      accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 1 }, { name: "Bank", type: "bank", openingBalance: 0 }],
    });
    assert.equal(activation.status, 201, JSON.stringify(activation.json));
    const unchangedOp = (key: string, quotedFee: number, quantity: number) => ({
      opId: key,
      type: "sale.create",
      payload: saleOpPayload(key, variantId, quantity, {
        customerId,
        payments: [{ method: "cash", amount: 20 }, { method: "due", amount: 60 * quantity + quotedFee - 20 }],
        delivery: { zoneId: zone.id, quotedFee, name: "Offline Buyer", phone: "01700000001", address: "12/A Road, Dhaka" },
      }),
    });
    const unchanged = unchangedOp(`delivery-free-${businessId}`, 0, 2);
    const [free] = (await syncOps(terminalA, [unchanged])).results;
    assert.equal(free.status, "applied", JSON.stringify(free));
    assert.equal(free.conflictId, undefined);

    await dbClient.query("UPDATE storefront_delivery_zones SET rate = 55 WHERE id = $1", [zone.id]);
    const changed = unchangedOp(`delivery-changed-${businessId}`, 40, 1);
    const staleOnline = await api("POST", "/api/sales", changed.payload.sale);
    assert.equal(staleOnline.status, 409, JSON.stringify(staleOnline.json));
    const [recorded] = (await syncOps(terminalA, [changed])).results;
    assert.equal(recorded.status, "applied", JSON.stringify(recorded));
    assert.ok(recorded.conflictId);
    assert.match(recorded.conflictMessage, /৳40\.00.*৳55\.00/);
    const sale = (await dbClient.query(
      "SELECT channel, fulfillment_status, delivery_fee, final_total, due_amount FROM sales WHERE id = $1",
      [recorded.saleId],
    )).rows[0];
    assert.equal(sale.channel, "offline");
    assert.equal(sale.fulfillment_status, "confirmed");
    assert.equal(Number(sale.delivery_fee), 40);
    assert.equal(Number(sale.final_total), 100);
    assert.equal(Number(sale.due_amount), 80);
    const receipt = await api("GET", `/api/sales/${recorded.saleId}/receipt`);
    assert.equal(receipt.json.deliveryFee, 40);

    await dbClient.query("UPDATE storefront_delivery_zones SET is_active = false WHERE id = $1", [zone.id]);
    const [replay, unavailable] = (await syncOps(terminalA, [changed, unchangedOp(`delivery-unavailable-${businessId}`, 55, 1)])).results;
    assert.equal(replay.saleId, recorded.saleId);
    assert.equal(replay.conflictId, recorded.conflictId);
    assert.equal(replay.conflictMessage, recorded.conflictMessage);
    assert.equal(unavailable.status, "applied", JSON.stringify(unavailable));
    assert.match(unavailable.conflictMessage, /no longer available/);
    const conflicts = await api("GET", "/api/offline/conflicts", undefined, { "X-Terminal-Id": String(terminalA) });
    const feeConflicts = conflicts.json.data.filter(({ reason }: { reason: string }) => reason === "delivery_fee_mismatch");
    assert.equal(feeConflicts.filter(({ opId }: { opId: string }) => opId === changed.opId).length, 1);
    assert.deepEqual(feeConflicts.find(({ id }: { id: number }) => id === recorded.conflictId).payload,
      { saleId: recorded.saleId, zoneId: zone.id, recordedFee: 40, currentFee: 55 });
    assert.equal(feeConflicts.find(({ id }: { id: number }) => id === unavailable.conflictId).payload.currentFee, null);
    const stock = await dbClient.query("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variantId]);
    assert.equal(Number(stock.rows[0].quantity), 6, "replaying the same sale must not decrement stock twice");

    const resolve = (conflictId: number, decision: object) => api("POST", `/api/offline/conflicts/${conflictId}/resolve`, decision,
      { "X-Terminal-Id": String(terminalA) });
    const keep = await resolve(unavailable.conflictId, { action: "keep_original", reason: "Honor the checkout receipt" });
    assert.equal(keep.status, 200, JSON.stringify(keep.json));
    assert.equal(keep.json.data.resolution.approvedFee, 55);
    assert.equal(keep.json.data.resolution.journalEntryId, null);
    const keptReceipt = await api("GET", `/api/sales/${unavailable.saleId}/receipt`);
    assert.equal(keptReceipt.json.deliveryFee, 55);
    assert.equal(keptReceipt.json.dueAmount, 95);

    assert.equal((await resolve(recorded.conflictId, { action: "approve_adjustment", approvedFee: -1 })).status, 400);
    const adjustment = { action: "approve_adjustment", approvedFee: 55, reason: "Confirmed the current rate" };
    const approvals = await Promise.all([resolve(recorded.conflictId, adjustment), resolve(recorded.conflictId, adjustment)]);
    assert.deepEqual(approvals.map(({ status }) => status).sort(), [200, 409]);
    const journalId = approvals.find(({ status }) => status === 200)?.json.data.resolution.journalEntryId;
    assert.ok(journalId);
    const adjusted = await api("GET", `/api/sales/${recorded.saleId}/receipt`);
    assert.equal(adjusted.json.deliveryFee, 55);
    assert.equal(adjusted.json.finalTotal, 115);
    assert.equal(adjusted.json.dueAmount, 95);
    assert.equal(adjusted.json.paidAmount, 20);
    const ledger = await dbClient.query(
      `SELECT c.code, l.debit, l.credit FROM journal_entry_lines l
         JOIN chart_of_accounts c ON c.id = l.account_id
         WHERE l.entry_id = $1 ORDER BY c.code`, [journalId],
    );
    assert.deepEqual(ledger.rows.map(({ code, debit, credit }) => [code, Number(debit), Number(credit)]),
      [["1040", 15, 0], ["4030", 0, 15]]);
    const audit = await dbClient.query(
      `SELECT entity_id, actor_user_id, metadata, before_state, after_state FROM audit_log
        WHERE business_id = $1 AND action = 'offline.delivery_fee.resolved' ORDER BY id`, [businessId],
    );
    assert.equal(audit.rows.length, 2);
    assert.equal(audit.rows[0].entity_id, unavailable.saleId);
    assert.equal(audit.rows[0].metadata.decision, "keep_original");
    assert.equal(audit.rows[0].metadata.reason, "Honor the checkout receipt");
    assert.deepEqual(audit.rows[0].before_state, audit.rows[0].after_state);
    assert.equal(audit.rows[1].entity_id, recorded.saleId);
    assert.equal(audit.rows[1].actor_user_id, audit.rows[0].actor_user_id);
    assert.ok(audit.rows[1].actor_user_id);
    assert.equal(audit.rows[1].metadata.journalEntryId, journalId);
    assert.equal(audit.rows[1].before_state.deliveryFee, 40);
    assert.equal(audit.rows[1].after_state.dueAmount, 95);

    const reverse = (id: number) => api("POST", `/api/finance/journal-entries/${id}/reverse`, { reason: "Manual reversal" });
    assert.equal((await reverse(journalId)).status, 409);
    const original = await dbClient.query("SELECT id FROM journal_entries WHERE business_id = $1 AND source_type = 'sale' AND source_id = $2",
      [businessId, recorded.saleId]);
    assert.equal((await reverse(original.rows[0].id)).status, 409);

    const orderPath = (saleId: number) => `/api/businesses/${businessId}/orders/${saleId}`;
    assert.equal((await api("PUT", `/api/businesses/${businessId}/orders/couriers/steadfast`, {
      apiKey: "test-offline-delivery", secretKey: "test-offline-delivery-secret",
    })).status, 200);
    const realFetch = globalThis.fetch;
    const expectedCod = [95, 80, 80];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "portal.packzy.com") return realFetch(input, init);
      const { invoice, cod_amount } = JSON.parse(String(init?.body));
      assert.equal(cod_amount, expectedCod.shift());
      return Response.json({ status: 200, consignment: {
        invoice, consignment_id: 4120 + expectedCod.length, tracking_code: `OFFADJUST${expectedCod.length}`, status: "in_review",
      } });
    });
    const book = async (saleId: number) => {
      const order = orderPath(saleId);
      assert.equal((await api("POST", `${order}/start-processing`)).status, 200);
      assert.equal((await api("POST", `${order}/packages`, { packageType: "box" })).status, 201);
      assert.equal((await api("POST", `${order}/ready-to-ship`)).status, 200);
      const booking = await api("POST", `${order}/couriers/steadfast/book`);
      assert.equal(booking.status, 200, JSON.stringify(booking.json));
      return booking.json.data;
    };
    await book(recorded.saleId);

    const preview = (conflictId: number) => api("GET", `/api/offline/conflicts/${conflictId}/settlement`, undefined,
      { "X-Terminal-Id": String(terminalA) });
    const settle = (conflictId: number, kind: "cash_refund" | "cash_collection", amount: number) =>
      resolve(conflictId, { action: "settle_adjustment", settlement: { kind, amount } });
    const [booked] = (await syncOps(terminalA, [unchangedOp(`delivery-booked-${businessId}`, 40, 1)])).results;
    const shipment = await book(booked.saleId);
    const queued = await resolve(booked.conflictId, { action: "approve_adjustment", approvedFee: 55, reason: "Collect difference separately" });
    assert.equal(queued.status, 200, JSON.stringify(queued.json));
    assert.equal(queued.json.data.status, "awaiting_fee_settlement");
    assert.match((await preview(booked.conflictId)).json.data.waitingFor, /original Steadfast COD/);
    assert.equal((await settle(booked.conflictId, "cash_collection", 15)).status, 409);
    assert.equal((await api("GET", `/api/sales/${booked.saleId}/receipt`)).json.dueAmount, 80);
    const bookedPath = orderPath(booked.saleId);
    assert.equal((await api("POST", `${bookedPath}/ship`, { bookedCourier: true })).status, 200);
    assert.equal((await api("POST", `${bookedPath}/deliver`, { codCollected: true, codMethod: "cash" })).status, 200);
    assert.deepEqual((await preview(booked.conflictId)).json.data, { kind: "cash_collection", amount: 15, waitingFor: null });
    assert.equal((await settle(booked.conflictId, "cash_collection", 14)).status, 409);
    assert.equal((await settle(booked.conflictId, "cash_collection", 15)).status, 200);
    const bookedReceipt = (await api("GET", `/api/sales/${booked.saleId}/receipt`)).json;
    assert.equal(bookedReceipt.finalTotal, 115);
    assert.equal(bookedReceipt.paidAmount, 115);
    assert.equal(bookedReceipt.dueAmount, 0);
    assert.deepEqual(bookedReceipt.payments.map(({ amount }: { amount: number }) => amount), [20, 80, 15]);
    const { rows: [bookedCod] } = await dbClient.query("SELECT courier_cod_amount FROM sale_shipments WHERE business_id = $1 AND sale_id = $2",
      [businessId, booked.saleId]);
    assert.equal(Number(bookedCod.courier_cod_amount), 80);

    const postRemittance = async (saleId: number, consignment: { courierInvoice: string; courierConsignmentId: string }) => {
      const payouts = "/api/finance/steadfast-payouts";
      const reference = `FEE-ADJUST-${saleId}`;
      const statement = `payout_reference,consignment_id,merchant_invoice,cod_bdt,fee_bdt,currency\n${reference},${consignment.courierConsignmentId},${consignment.courierInvoice},80,5,BDT`;
      assert.equal((await api("POST", `${payouts}/imports`, { kind: "settlement", filename: "statement.csv", csv: statement })).status, 201);
      const payoutId = (await api("GET", payouts)).json.rows.find((row: { reference: string }) => row.reference === reference).id;
      const payout = `${payouts}/${payoutId}`;
      assert.equal((await api("GET", payout)).json.lines[0].matchStatus, "matched");
      const { rows: [bankDate] } = await dbClient.query(
        "SELECT entry_date::text FROM journal_entries WHERE business_id = $1 AND source_type = 'sale' AND source_id = $2", [businessId, saleId],
      );
      const deposits = `payout_reference,deposit_reference,amount_bdt,deposit_date,currency\n${reference},DEPOSIT-${saleId},75,${bankDate.entry_date},BDT`;
      assert.equal((await api("POST", `${payouts}/imports`, { kind: "deposit", filename: "deposit.csv", csv: deposits })).status, 201);
      assert.equal((await api("POST", `${payout}/approval`, { approved: true })).status, 200);
      const depositId = (await api("GET", payout)).json.deposits[0].id;
      const bankAccountId = (await api("GET", `${payouts}/posting-accounts`)).json[0].id;
      assert.equal((await api("POST", `${payout}/post`, { deposits: [{ depositId, bankAccountId }] })).status, 200);
    };
    await postRemittance(booked.saleId, shipment);
    assert.equal((await api("GET", `/api/sales/${booked.saleId}/receipt`)).json.payments.length, 3);

    const [remitted] = (await syncOps(terminalA, [unchangedOp(`delivery-remitted-${businessId}`, 40, 1)])).results;
    const remittedShipment = await book(remitted.saleId);
    assert.equal((await api("POST", `${orderPath(remitted.saleId)}/ship`, { bookedCourier: true })).status, 200);
    assert.equal((await api("POST", `${orderPath(remitted.saleId)}/deliver`)).status, 200);
    await postRemittance(remitted.saleId, remittedShipment);
    assert.equal((await resolve(remitted.conflictId, { action: "approve_adjustment", approvedFee: 30 })).json.data.status, "awaiting_fee_settlement");
    assert.deepEqual((await preview(remitted.conflictId)).json.data, { kind: "cash_refund", amount: 10, waitingFor: null });
    assert.equal((await settle(remitted.conflictId, "cash_refund", 10)).status, 200);
    const remittedReceipt = (await api("GET", `/api/sales/${remitted.saleId}/receipt`)).json;
    assert.equal(remittedReceipt.dueAmount, 0);
    assert.deepEqual(remittedReceipt.payments.map(({ method, amount }: { method: string; amount: number }) => [method, amount]),
      [["cash", 20], ["steadfast", 80], ["delivery_fee_refund", -10]]);

    const paidOp = unchangedOp(`delivery-paid-${businessId}`, 40, 1);
    paidOp.payload.sale.payments = [{ method: "cash", amount: 100, tendered: 100 }];
    const [paid] = (await syncOps(terminalA, [paidOp])).results;
    const belowPaid = await resolve(paid.conflictId, { action: "approve_adjustment", approvedFee: 35 });
    assert.equal(belowPaid.json.data.status, "awaiting_fee_settlement");
    assert.deepEqual((await preview(paid.conflictId)).json.data, { kind: "cash_refund", amount: 5, waitingFor: null });
    const refunds = await Promise.all([settle(paid.conflictId, "cash_refund", 5), settle(paid.conflictId, "cash_refund", 5)]);
    assert.deepEqual(refunds.map(({ status }) => status).sort(), [200, 409]);
    const refunded = (await api("GET", `/api/sales/${paid.saleId}/receipt`)).json;
    assert.equal(refunded.deliveryFee, 35);
    assert.equal(refunded.paidAmount, 95);
    assert.equal(refunded.dueAmount, 0);
    assert.equal(refunded.payments[1].amount, -5);
    assert.equal(refunded.payments[1].method, "delivery_fee_refund");
    const refundJournal = refunds.find(({ status }) => status === 200)?.json.data.resolution.journalEntryId;
    const refundLines = await dbClient.query(
      "SELECT debit, credit FROM journal_entry_lines WHERE entry_id = $1 ORDER BY debit DESC", [refundJournal],
    );
    assert.deepEqual(refundLines.rows.map(({ debit, credit }) => [Number(debit), Number(credit)]), [[5, 0], [0, 5]]);
    const settledAudit = await dbClient.query(
      "SELECT metadata FROM audit_log WHERE business_id = $1 AND entity_id = $2 AND action = 'offline.delivery_fee.resolved'", [businessId, paid.saleId],
    );
    assert.equal(settledAudit.rows.length, 1);
    assert.deepEqual(settledAudit.rows[0].metadata.settlement, { kind: "cash_refund", amount: 5 });

    const [reducible] = (await syncOps(terminalA, [unchangedOp(`delivery-reduce-${businessId}`, 40, 1)])).results;
    const reduction = await resolve(reducible.conflictId, { action: "approve_adjustment", approvedFee: 0 });
    assert.equal(reduction.status, 200, JSON.stringify(reduction.json));
    const reduced = await api("GET", `/api/sales/${reducible.saleId}/receipt`);
    assert.equal(reduced.json.finalTotal, 60);
    assert.equal(reduced.json.dueAmount, 40);
    const voided = await api("POST", `/api/sales/${reducible.saleId}/cancel`, { reason: "Customer cancelled delivery" });
    assert.equal(voided.status, 200, JSON.stringify(voided.json));
    const reversed = await dbClient.query(
      "SELECT status FROM journal_entries WHERE business_id = $1 AND source_id = $2 AND source_type IN ('sale', 'sale_delivery_fee_adjustment')",
      [businessId, reducible.saleId],
    );
    assert.deepEqual(reversed.rows.map(({ status }) => status), ["reversed", "reversed"]);
  });

  it("open mode: selling beyond stock applies with negative stock + conflict", async () => {
    // Stock is 2; terminal B has no allocation gate on 'open' products.
    const grantB = await api(
      "POST",
      "/api/offline/allocations",
      { variantIds: [openVariantId] },
      { "X-Terminal-Id": String(terminalB) },
    );
    const b = grantB.json.data.find((x: any) => x.variantId === openVariantId);
    assert.equal(b.policy, "open");

    const key = `off-open-${Date.now()}`;
    const res = await syncOps(terminalB, [
      { opId: key, type: "sale.create", payload: saleOpPayload(key, openVariantId, 5) },
    ]);
    assert.equal(res.results[0].status, "applied", JSON.stringify(res.results));
    const stock = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [openVariantId, businessId],
    );
    assert.equal(Number(stock.rows[0].quantity), -3);
    const conflict = await dbClient.query(
      `SELECT reason, status FROM sync_conflicts
       WHERE business_id = $1 AND op_id = $2 AND reason = 'negative_stock_open_mode'`,
      [businessId, key],
    );
    assert.equal(conflict.rows.length, 1);
    assert.equal(conflict.rows[0].status, "open");
  });

  it("offline sale replays are idempotent", async () => {
    const key = `off-replay-${Date.now()}`;
    const op = { opId: key, type: "sale.create", payload: saleOpPayload(key, allocatedVariantId, 1) };
    const first = await syncOps(terminalA, [op]);
    assert.equal(first.results[0].status, "applied");
    const stockAfterFirst = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [allocatedVariantId, businessId],
    );
    const replay = await syncOps(terminalA, [op]);
    assert.equal(replay.results[0].status, "applied");
    const stockAfterReplay = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [allocatedVariantId, businessId],
    );
    assert.equal(
      Number(stockAfterReplay.rows[0].quantity),
      Number(stockAfterFirst.rows[0].quantity),
    );
  });

  it("recovers a lost reply for a keyless legacy sale and rejects changed operation content", async () => {
    const variant = await createProduct("Lost receipt", 60, 10, "none");
    const opId = "lost-reply-" + Date.now();
    const { idempotencyKey: _, ...sale } = saleOpPayload(opId, variant, 1).sale;
    const op = { opId, type: "sale.create", payload: sale };
    const send = async (payload: unknown, terminal = terminalA) =>
      (await syncOps(terminal, [{ ...op, payload }])).results[0];
    // Discard a committed response, then retry concurrently through both legacy shapes.
    await send(sale);
    const [first, retry] = await Promise.all([send({ sale }), send(sale)]);
    assert.equal(first.status, "applied", JSON.stringify(first));
    assert.ok(first.invoiceNumber);
    assert.equal(first.saleId, retry.saleId);
    assert.equal(first.invoiceNumber, retry.invoiceNumber);
    for (const change of [
      { payments: [{ method: "cash", amount: 10 }] },
      { saleDate: new Date(Date.parse(sale.saleDate) + 60000).toISOString() },
      { idempotencyKey: opId + "-replaced" },
    ]) {
      const conflict = await send({ ...sale, ...change });
      assert.equal(conflict.status, "failed", JSON.stringify(conflict));
      assert.match(conflict.error, /different|review/i);
    }
    assert.equal((await send(sale, terminalB)).status, "failed");
    const state = (await dbClient.query(`SELECT s.id,s.invoice_number,
        (SELECT sum(amount) FROM sale_payments WHERE sale_id=s.id) AS paid,
        (SELECT quantity FROM inventory_stock WHERE variant_id=$3 AND location_id=$4) AS remaining
      FROM sales s JOIN accepted_receipts a ON a.business_id=s.business_id AND a.sale_id=s.id
      WHERE a.business_id=$1 AND a.browser_key=$2`, [businessId, opId, variant, mainLocationId])).rows;
    assert.equal(state.length, 1);
    assert.equal(state[0].id, first.saleId);
    assert.equal(state[0].invoice_number, first.invoiceNumber);
    assert.equal(Number(state[0].paid), 60);
    assert.equal(Number(state[0].remaining), 9);
    const renamed = await syncOps(terminalA, [{...op, opId: opId + "-other", payload: {...sale, idempotencyKey: opId}}]);
    assert.equal(renamed.results[0].status, "failed");
  });

  it("retries a cash refund only with its original content and returns one payout reference", async () => {
    const variant = await createProduct("Refund retry", 60, 5, "none");
    const key = "refund-sale-" + Date.now();
    const posted = await syncOps(terminalA, [{opId: key, type: "sale.create", payload: saleOpPayload(key, variant, 1)}]);
    const originalSaleId = posted.results[0].saleId;
    assert.ok(originalSaleId);
    await dbClient.query(`INSERT INTO pos_settings(business_id,offline_refund_cap) VALUES($1,100)
      ON CONFLICT(business_id) DO UPDATE SET offline_refund_cap=100`, [businessId]);
    const op = { opId: "refund-" + Date.now(), type: "return.create", payload: {originalSaleId, reason: "other"} };
    const first = (await syncOps(terminalA, [op])).results[0];
    assert.equal(first.status, "applied", JSON.stringify(first));
    assert.ok(first.refundId);
    const replay = (await syncOps(terminalA, [op])).results[0];
    assert.equal(replay.status, "duplicate", JSON.stringify(replay));
    assert.equal(replay.refundId, first.refundId);
    const changed = { ...op, payload: {...op.payload, notes: "different reason"} };
    assert.equal((await syncOps(terminalA, [changed])).results[0].status, "failed");
    assert.equal((await dbClient.query("SELECT id FROM sale_refunds WHERE business_id=$1 AND sale_id=$2",
      [businessId, originalSaleId])).rowCount, 1);
  });

  if (process.env.EZPOS_OPERATION_RECEIPTS === "write") {
    it("rolls back when the operation receipt cannot commit, then tolerates concurrent retries and reader rollback", async () => {
      const variant = await createProduct("Receipt rollback", 60, 5, "none");
      const opId = "rollback-" + Date.now();
      const op = { version: 1, opId, type: "sale.create", payload: saleOpPayload(opId, variant, 1) };
      const send = async () => (await syncOps(terminalA, [op])).results[0];
      const constraint = "test_receipt_failure_" + businessId;
      await dbClient.query(`ALTER TABLE offline_operation_receipts ADD CONSTRAINT ${constraint}
        CHECK (business_id <> ${businessId}) NOT VALID`);
      try {
        assert.equal((await send()).status, "failed");
        assert.equal((await dbClient.query("SELECT id FROM sales WHERE business_id=$1 AND idempotency_key=$2",
          [businessId,opId])).rowCount, 0);
        assert.equal((await dbClient.query("SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variant])).rows[0].quantity,5);
      } finally {
        await dbClient.query(`ALTER TABLE offline_operation_receipts DROP CONSTRAINT ${constraint}`);
      }
      const [one,two] = await Promise.all([send(),send()]);
      assert.equal(one.status, "applied", JSON.stringify(one));
      assert.deepEqual(one,two);
      const { rows } = await dbClient.query(`SELECT * FROM offline_operation_receipts
        WHERE business_id=$1 AND operation_id=$2`,[businessId,opId]);
      assert.equal(rows.length,1);
      assert.equal(rows[0].terminal_id,terminalA);
      assert.equal(rows[0].destination,"cloud");
      assert.equal(rows[0].result.invoiceNumber,one.invoiceNumber);
      assert.equal(Number(rows[0].sequence)>0,true);
      assert.match(rows[0].fingerprint,/^[a-f0-9]{64}$/);
      await assert.rejects(dbClient.query("UPDATE offline_operation_receipts SET version=1 WHERE business_id=$1 AND operation_id=$2",
        [businessId,opId]), /immutable/);
      const {env} = await import("../config/env.js");
      const previous = env.operationReceipts;
      try {
        Object.assign(env, {operationReceipts: "read"});
        assert.deepEqual(await send(),one);
        const paused = await syncOps(terminalA,[{...op,opId:opId+"-new"}]);
        assert.match(paused.results[0].error,/paused/);
      } finally {
        Object.assign(env, {operationReceipts: previous});
      }
      assert.equal((await syncOps(terminalA,[{...op,version:2}])).status,400);
    });
  }

  it("offline customer.create adopts the client UUID idempotently", async () => {
    const clientUuid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const op = {
      opId: `off-cust-${Date.now()}`,
      type: "customer.create",
      payload: { clientUuid, name: "Offline Created", phone: "1766000055" },
    };
    const first = await syncOps(terminalA, [op]);
    assert.equal(first.results[0].status, "applied");
    const replay = await syncOps(terminalA, [op]);
    assert.equal(replay.results[0].status, "duplicate");
    assert.equal(replay.results[0].customerId, first.results[0].customerId);
    const altered = {...op, payload:{...op.payload, name:"Replaced customer"}};
    assert.equal((await syncOps(terminalA,[altered])).results[0].status,"failed");
  });

  it("offline drawer: open, movement, close — all replay-safe", async () => {
    // Run-unique: the shared ezpos_test keeps rows from earlier runs.
    const sessionId = `a1b2c3d4-0000-4000-8000-${String(Date.now()).slice(-12).padStart(12, "0")}`;
    const openOp = {
      opId: `off-dopen-${Date.now()}`,
      type: "drawer.open",
      payload: { clientSessionId: sessionId, registerId: registerA, openingCash: 500 },
    };
    const open = await syncOps(terminalA, [openOp]);
    assert.equal(open.results[0].status, "applied", JSON.stringify(open.results));
    const sessionRow = await dbClient.query(
      `SELECT terminal_id, user_id FROM register_sessions WHERE client_session_id = $1`,
      [sessionId],
    );
    assert.equal(sessionRow.rows[0].terminal_id, terminalA);

    const openReplay = await syncOps(terminalA, [openOp]);
    assert.equal(openReplay.results[0].status, "duplicate");

    const moveOpId = `off-dmove-${Date.now()}`;
    const move = await syncOps(terminalA, [
      {
        opId: moveOpId,
        type: "drawer.movement",
        payload: { clientSessionId: sessionId, clientOpId: moveOpId, type: "cash_in", amount: 200 },
      },
    ]);
    assert.equal(move.results[0].status, "applied", JSON.stringify(move.results));
    const moveReplay = await syncOps(terminalA, [
      {
        opId: `${moveOpId}-replay`,
        type: "drawer.movement",
        payload: { clientSessionId: sessionId, clientOpId: moveOpId, type: "cash_in", amount: 200 },
      },
    ]);
    assert.equal(moveReplay.results[0].status, "duplicate");
    const alteredMove = { opId: moveOpId, type: "drawer.movement",
      payload: { clientSessionId: sessionId, clientOpId: moveOpId, type: "cash_in", amount: 300 } };
    assert.equal((await syncOps(terminalA,[alteredMove])).results[0].status,"failed");
    assert.equal((await syncOps(terminalA,[{...alteredMove, opId:moveOpId+"-alias"}])).results[0].status,"failed");
    const movements = await dbClient.query(
      `SELECT count(*)::int AS n FROM register_transactions WHERE client_op_id = $1`,
      [moveOpId],
    );
    assert.equal(movements.rows[0].n, 1);

    const closeId = `off-dclose-${Date.now()}`;
    const close = await syncOps(terminalA, [
      {
        opId: closeId,
        type: "drawer.close",
        payload: { clientSessionId: sessionId, countedCash: 700 },
      },
    ]);
    assert.equal(close.results[0].status, "applied", JSON.stringify(close.results));
    const closeAgain = (countedCash: number) => syncOps(terminalA, [{ opId: closeId, type: "drawer.close",
      payload: {clientSessionId: sessionId, countedCash} }]);
    assert.equal((await closeAgain(700)).results[0].status, "duplicate");
    assert.equal((await closeAgain(705)).results[0].status, "failed");
    const closed = await dbClient.query(
      `SELECT status, difference FROM register_sessions WHERE client_session_id = $1`,
      [sessionId],
    );
    assert.equal(closed.rows[0].status, "closed");
    assert.equal(Number(closed.rows[0].difference), 0); // 500 + 200 = 700
  });

  it("offline drawer.open adopts an online-open session instead of failing forever", async () => {
    // Real-world breakage this encodes: ops recorded offline (before the
    // terminal was even paired), then the register was opened ONLINE while
    // back online — the "one open session per register" guard made the
    // replay insert fail with a raw duplicate-key error, and every queued
    // op behind it stuck as Review-required. The replay must adopt the
    // online session (same user) instead.
    await dbClient.query(
      `UPDATE register_sessions SET status = 'closed'
       WHERE register_id = $1 AND status = 'open'`,
      [registerA],
    );
    const ctxUser = (
      await dbClient.query(
        `SELECT user_id FROM register_sessions WHERE terminal_id = $1 AND user_id IS NOT NULL LIMIT 1`,
        [terminalA],
      )
    ).rows[0].user_id;
    const onlineSessionId = (
      await dbClient.query(
        `INSERT INTO register_sessions (business_id, register_id, user_id, opening_cash, status)
         VALUES ($1, $2, $3, 1000, 'open') RETURNING id`,
        [businessId, registerA, ctxUser],
      )
    ).rows[0].id;

    const op = {
      opId: `off-dopen-adopt-${Date.now()}`,
      type: "drawer.open",
      payload: {
        clientSessionId: `a1b2c3d4-0000-4000-8000-${String(Date.now()).slice(-12).padStart(12, "0")}`,
        registerId: registerA,
        openingCash: 1000,
      },
    };
    const first = await syncOps(terminalA, [op]);
    assert.equal(first.results[0].status, "applied", JSON.stringify(first.results));
    assert.equal(first.results[0].sessionId, onlineSessionId);

    // Adoption is stable: the client_session_id is not persisted for an
    // adopted session, so a retry re-adopts the same session — still one
    // open session, never a second row.
    const replay = await syncOps(terminalA, [op]);
    assert.equal(replay.results[0].status, "applied");
    assert.equal(replay.results[0].sessionId, onlineSessionId);
    const openCount = await dbClient.query(
      `SELECT count(*)::int AS n FROM register_sessions
       WHERE register_id = $1 AND status = 'open'`,
      [registerA],
    );
    assert.equal(openCount.rows[0].n, 1);

    // Restore: leave no open session for the conflict-review test below.
    await dbClient.query(`UPDATE register_sessions SET status = 'closed' WHERE id = $1`, [
      onlineSessionId,
    ]);
  });

  it("conflict review: manager lists and resolves", async () => {
    const list = await api("GET", "/api/offline/conflicts");
    assert.equal(list.status, 200);
    const open = list.json.data.filter((c: any) => c.status === "open");
    assert.ok(open.length >= 2);

    const target = open.find((c: any) => c.reason !== "delivery_fee_mismatch");
    assert.ok(target);
    const resolve = await api(
      "POST",
      `/api/offline/conflicts/${target.id}/resolve`,
      { action: "discard" },
    );
    assert.equal(resolve.status, 200);
    const after = await dbClient.query(
      `SELECT status FROM sync_conflicts WHERE id = $1`,
      [target.id],
    );
    assert.equal(after.rows[0].status, "resolved_discarded");
  });
});
