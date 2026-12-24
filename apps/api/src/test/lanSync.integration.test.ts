/**
 * LAN sync (Phase 2) — CLOUD side: sync-agent authentication, bootstrap
 * snapshot, catalog/stock/customers pulls, and idempotent op application.
 * The agent half (push/pull orchestration) is proven in
 * syncAgent.integration.test.ts against a scripted cloud.
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { hashTerminalSecret } from "../middleware/terminalAuth.js";

import { signEvent, validateEvent, type StoreEvent } from "../sync/protocol.js";
import type {Page,PageRequest} from "../sync/stockFeed.js";
import { claimPage, deliver, settle } from "../sync/outbox.js";
import { sendCashOutcomes } from "../sync/cash.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("LAN sync cloud API (Phase 2)", { skip: !runIntegration }, () => {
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
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await dbClient?.end();
  });

  const uniqueEmail = () =>
    `lansync-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;

  let token = "";
  let businessId = 0;
  let mainLocationId = 0;
  let secondLocationId = 0;
  let unitId = 0;
  let customerId = 0;
  let variantId = 0;
  let agentSecret = "";
  let agentTerminalId = 0;
  let plainTerminalId = 0;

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

  function agentHeaders(secret = agentSecret): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
      "X-Terminal-Id": String(agentTerminalId),
    };
  }

  async function syncApi(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = agentHeaders(),
  ): Promise<{ status: number; json: any; retryAfter:string|null }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null),retryAfter:res.headers.get("Retry-After") };
  }

  before(async () => {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "LAN Sync Owner", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    token = ((await login.json()) as { accessToken: string }).accessToken;
    const biz = await api("POST", "/api/businesses", { name: `LAN Sync Biz ${Date.now()}` });
    assert.equal(biz.status, 201);
    businessId = biz.json.business.id;
    const loc = await api("POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);
    const locs = await api("GET", "/api/locations");
    mainLocationId = locs.json.data.find((l: any) => l.name === "Main Store").id;
    const loc2 = await api("POST", "/api/locations", { name: "Second" });
    assert.equal(loc2.status, 201);
    const locs2 = await api("GET", "/api/locations");
    secondLocationId = locs2.json.data.find((l: any) => l.name === "Second").id;

    const unit = await api("POST", "/api/product/unit", { unitName: "Piece", abbreviation: "Pcs" });
    unitId = unit.json.data.value;
    const cust = await api("POST", "/api/customers", { name: "LAN Customer", phone: "1722000011" });
    customerId = cust.json.id;
    const prodRes = await api("POST", "/api/product", {
      name: "LAN Product",
      categoryId: null, brandId: null, unitId, description: "", productType: "physical",
      hasVariants: false, trackingType: "none", supplierId: null, status: "active",
      imageUrl: null, imageFile: null, source: "opening",
      variants: [{ sku: "", barcode: null, sellingPrice: 80, alertQuantity: 0, isDefault: true,
        status: "active", imageUrl: null, imageFile: null, batchNumber: "", purchasePrice: 40,
        quantity: 25, expiryDate: null }],
    });
    assert.equal(prodRes.status, 201);
    const list = await api("GET", "/api/products");
    const found = (list.json as { id: number; name: string }[]).find((p) => p.name === "LAN Product")!;
    const detail = await api("GET", `/api/product/${found.id}`);
    variantId = (detail.json as { variants: { id: number }[] }).variants[0]!.id;

    agentSecret = `ezpos_tb_${randomBytes(12).toString("hex")}`;
    agentTerminalId = (
      await dbClient.query(
        `INSERT INTO pos_terminals (business_id, location_id, name, is_sync_agent, secret_hash)
         VALUES ($1, $2, 'LAN Server', true, $3) RETURNING id`,
        [businessId, mainLocationId, hashTerminalSecret(agentSecret)],
      )
    ).rows[0].id;
    plainTerminalId = (
      await dbClient.query(
        `INSERT INTO pos_terminals (business_id, location_id, name, secret_hash)
         VALUES ($1, $2, 'Bridge Only', $3) RETURNING id`,
        [businessId, mainLocationId, hashTerminalSecret(`ezpos_tb_${randomBytes(12).toString("hex")}`)],
      )
    ).rows[0].id;
  });

  it("authenticates only the designated sync agent", async () => {
    // A paired-but-not-agent terminal with a VALID secret is refused.
    const bridgeHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ezpos_tb_wrong`,
      "X-Terminal-Id": String(agentTerminalId),
    };
    const wrongSecret = await syncApi("GET", "/api/sync/bootstrap/v2", undefined, bridgeHeaders);
    assert.equal(wrongSecret.status, 401);

    const plainHeaders = {
      "Content-Type": "application/json",
      "X-Terminal-Id": String(plainTerminalId),
    };
    // Extract the plain terminal's secret? We cannot — use a fresh valid
    // secret for a NEW non-agent terminal to prove the capability gate.
    const plainSecret = `ezpos_tb_${randomBytes(12).toString("hex")}`;
    await dbClient.query(`UPDATE pos_terminals SET secret_hash = $1 WHERE id = $2`, [
      hashTerminalSecret(plainSecret),
      plainTerminalId,
    ]);
    const notAgent = await syncApi("GET", "/api/sync/bootstrap/v2", undefined, {
      ...plainHeaders,
      Authorization: `Bearer ${plainSecret}`,
    });
    assert.equal(notAgent.status, 403);
    assert.equal(notAgent.json.code, "SYNC_AGENT_REQUIRED");

    const ok = await syncApi("GET", "/api/sync/bootstrap/v2");
    assert.equal(ok.status, 200);
  });

  it("bootstrap carries identity, plans and the permissions catalog", async () => {
    const res = await syncApi("GET", "/api/sync/bootstrap/v2");
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.business.id, businessId);
    assert.equal((await syncApi("GET", "/api/sync/bootstrap")).status, 426);
    assert.equal((await syncApi("GET", "/api/sync/stock")).status, 426);
    assert.deepEqual(data.locations.map((l: any) => l.id), [mainLocationId]);
    for (const user of data.users) {
      assert.deepEqual(Object.keys(user).sort(), ["email", "fullName", "id", "isActive"]);
      assert.ok(data.memberships.some((m: any) => m.userId === user.id && m.businessId === businessId));
    }
    assert.ok(data.users.length >= 1);
    assert.ok(data.plans.length >= 1);
    assert.ok(data.permissions.length >= 1);
    assert.equal(data.terminal.locationId, mainLocationId);
  });

  it("catalog delta returns the full tree first, then only changes", async () => {
    const full = await syncApi("GET", "/api/sync/catalog");
    assert.equal(full.status, 200);
    const myProductId = await productIdByName();
    const fullProduct = full.json.data.products.find((p: any) => p.id === myProductId);
    assert.ok(fullProduct, "full pull includes the product");
    assert.ok(full.json.data.variants.some((v: any) => v.id === variantId));
    const cursor = full.json.data.cursor as string;

    const unchanged = await syncApi("GET", `/api/sync/catalog?since=${encodeURIComponent(cursor)}`);
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.json.data.products.length, 0);

    // A price change on the VARIANT must surface through the product tree.
    await dbClient.query(
      `UPDATE product_variants SET selling_price = 90 WHERE id = $1`,
      [variantId],
    );
    const delta = await syncApi("GET", `/api/sync/catalog?since=${encodeURIComponent(cursor)}`);
    assert.equal(delta.status, 200);
    assert.ok(delta.json.data.variants.some((v: any) => v.id === variantId));
    assert.ok(delta.json.data.cursor > cursor);
  });

  async function productIdByName(): Promise<number> {
    const row = await dbClient.query(
      `SELECT id FROM products WHERE business_id = $1 AND name = 'LAN Product'`,
      [businessId],
    );
    return row.rows[0].id;
  }

  it("isolates staff, locations and alias deltas when variant and foreign product IDs collide", async () => {
    const foreignEmail = uniqueEmail();
    const { rows: [foreign] } = await dbClient.query(
      "INSERT INTO users(email, full_name, password_hash) VALUES ($1,'Other owner','!') RETURNING id", [foreignEmail]);
    const { rows: [other] } = await dbClient.query(
      "INSERT INTO businesses(name, slug, created_by_user_id) VALUES ('Other', $1, $2) RETURNING id",
      ["other-" + Date.now(), foreign.id]);
    await dbClient.query("INSERT INTO locations(business_id,name) VALUES ($1,'North'),($1,'South')", [other.id]);
    const { rows: [role] } = await dbClient.query(
      "SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'", [businessId]);
    const email = uniqueEmail();
    const created = await api("POST", "/api/users", {
      email, fullName: "Elsewhere", password: "strong-password-123", roleIds: [role.id], locationIds: [secondLocationId],
    });
    assert.equal(created.status, 201);
    const identity = (await syncApi("GET", "/api/sync/bootstrap/v2")).json.data;
    assert.ok(identity.users.every((u: any) => u.email !== foreignEmail && u.email !== email));
    assert.ok(identity.memberships.every((m: any) => m.userId !== created.json.data.userId));
    const { rows: [parent] } = await dbClient.query("SELECT product_id FROM product_variants WHERE id=$1", [variantId]);
    // Repeated runs may have already used the old business-derived key.
    // Keep the intentional cross-table collision and avoid unrelated rows.
    const {rows:[slot]}=await dbClient.query(`SELECT candidate FROM generate_series(699900000,699999999) AS candidate
      WHERE NOT EXISTS(SELECT FROM products WHERE id=candidate)
        AND NOT EXISTS(SELECT FROM product_variants WHERE id=candidate) LIMIT 1`);
    const collision = slot.candidate;
    await dbClient.query("INSERT INTO products(id,business_id,name) VALUES ($1,$2,'Other product')", [collision, other.id]);
    await dbClient.query("INSERT INTO product_variants(id,business_id,product_id,sku,selling_price) VALUES ($1,$2,$3,'ALIAS-TEST',1)",
      [collision, businessId, parent.product_id]);
    const before = (await syncApi("GET", "/api/sync/catalog")).json.data.cursor;
    await dbClient.query("INSERT INTO variant_barcode_aliases(business_id,variant_id,barcode) VALUES ($1,$2,'alias-only')",
      [businessId, collision]);
    for (const suffix of ["", "?since=" + encodeURIComponent(before)]) {
      const delta = (await syncApi("GET", "/api/sync/catalog" + suffix)).json.data;
      assert.ok(delta.products.some((p: any) => p.id === parent.product_id));
      for (const rows of [delta.products, delta.variants, delta.barcodeAliases, delta.taxRates]) {
        assert.ok(rows.every((r: any) => r.businessId === businessId));
      }
      assert.ok(delta.barcodeAliases.some((a: any) => a.variantId === collision));
    }
  });

  it("stock snapshot is scoped to the agent's location and includes batches", async () => {
    // Ring a sale so stock + a batch exist. The catalog test above raised
    // the trusted price to 90 — payments must match the DB price, not the
    // seeded one (the server never trusts client prices).
    const sale = await api("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 180, tendered: 180 }],
      discount: null,
      vatPercent: 0,
      items: [{ variantId, quantity: 2, unitPrice: 90, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));

    const res = await syncApi("GET", "/api/sync/stock/initial");
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.locationId, mainLocationId);
    const stockRow = data.stock.find((s: any) => s.variantId === variantId);
    assert.ok(stockRow, "stock row present");
    assert.equal(Number(stockRow.quantity), 23);
    assert.ok(data.batches.some((b: any) => Number(b.quantityRemaining) > 0));
  });

  it("customer.create is idempotent by clientUuid", async () => {
    const op = {
      opId: `cust-op-${Date.now()}`,
      type: "customer.create",
      payload: { clientUuid: "3f9d1c00-0000-4000-8000-000000000001", name: "Synced Customer", phone: "1733000022" },
    };
    const first = await syncApi("POST", "/api/sync/ops", { ops: [op] });
    assert.equal(first.status, 200);
    assert.equal(first.json.data.results[0].status, "applied");
    const cloudId = first.json.data.results[0].customerId;

    const replay = await syncApi("POST", "/api/sync/ops", { ops: [op] });
    assert.equal(replay.json.data.results[0].status, "duplicate");
    assert.equal(replay.json.data.results[0].customerId, cloudId);
  });

  it("sale.create applies a replica, deducts stock, replays idempotently", async () => {
    const idempotencyKey = `lan-sale-${Date.now()}`;
    const op = {
      opId: idempotencyKey,
      type: "sale.create",
      payload: {
        locationId: mainLocationId,
        cashierUserId: null,
        terminalName: "Counter 1 (LAN)",
        sale: {
          saleDate: new Date().toISOString(),
          customerId: null,
          payments: [{ method: "cash", amount: 90, tendered: 90 }],
          discount: null,
          vatPercent: 0,
          idempotencyKey,
          items: [{ variantId, quantity: 1, unitPrice: 90, discount: null }],
        },
      },
    };
    const first = await syncApi("POST", "/api/sync/ops", { ops: [op] });
    assert.equal(first.status, 200);
    assert.equal(first.json.data.results[0].status, "applied", JSON.stringify(first.json.data.results));
    const invoice = first.json.data.results[0].invoiceNumber as string;
    assert.ok(invoice);

    const saleRow = await dbClient.query(
      `SELECT channel, idempotency_payload_hash IS NOT NULL AS has_hash FROM sales
       WHERE business_id = $1 AND idempotency_key = $2`,
      [businessId, idempotencyKey],
    );
    assert.equal(saleRow.rows[0].channel, "offline");

    const stockAfterFirst = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );

    // Crash-before-ack replay: the SAME op applies again → same invoice.
    const replay = await syncApi("POST", "/api/sync/ops", { ops: [op] });
    assert.equal(replay.json.data.results[0].status, "applied");
    assert.equal(replay.json.data.results[0].invoiceNumber, invoice);

    const stockAfterReplay = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    assert.equal(
      Number(stockAfterReplay.rows[0].quantity),
      Number(stockAfterFirst.rows[0].quantity),
      "replay must not deduct stock twice",
    );
  });

  it("sale.create preserves an explicit selection or no selection after checkout policy changes", async () => {
    const { rows: [owner] } = await dbClient.query<{ user_id: number }>(`SELECT m.user_id
      FROM business_memberships m JOIN roles r ON r.id=m.role_id WHERE m.business_id=$1 AND r.slug='owner'`, [businessId]);
    assert.ok(owner);
    try {
      for (const mode of ["disabled", "cashier", "selected_required"]) {
        const selected = mode === "disabled";
        await dbClient.query("UPDATE businesses SET commission_attribution_mode=$1 WHERE id=$2", [mode, businessId]);
        const key = `lan-policy-${mode}-${Date.now()}`;
        const result = await syncApi("POST", "/api/sync/ops", { ops: [{
          opId: key, type: "sale.create", payload: { locationId: mainLocationId, cashierUserId: owner.user_id,
            commissionAttributionRecorded: true, terminalName: "Counter 1 (LAN)",
            sale: { saleDate: new Date().toISOString(), customerId: null, idempotencyKey: key,
              payments: [{ method: "cash", amount: 90, tendered: 90 }], discount: null, vatPercent: 0,
              ...(selected ? { commissionSplit: [{ userId: owner.user_id, shareBps: 10_000 }] } : {}),
              items: [{ variantId, quantity: 1, unitPrice: 90, discount: null }] },
          },
        }] });
        assert.equal(result.status, 200);
        assert.equal(result.json.data.results[0].status, "applied", JSON.stringify(result.json.data.results));
        const { rows: [sale] } = await dbClient.query(`SELECT salesperson_user_id,cashier_user_id
          FROM sales WHERE business_id=$1 AND idempotency_key=$2`, [businessId, key]);
        assert.deepEqual(sale, { salesperson_user_id: selected ? owner.user_id : null, cashier_user_id: owner.user_id });
      }
    } finally {
      await dbClient.query("UPDATE businesses SET commission_attribution_mode='selected_optional' WHERE id=$1", [businessId]);
    }
  });

  it("sale.create for another location is rejected", async () => {
    const op = {
      opId: `lan-wrongloc-${Date.now()}`,
      type: "sale.create",
      payload: {
        locationId: secondLocationId,
        cashierUserId: null,
        terminalName: "Counter 1 (LAN)",
        sale: {
          saleDate: new Date().toISOString(),
          customerId: null,
          payments: [{ method: "cash", amount: 90, tendered: 90 }],
          discount: null,
          vatPercent: 0,
          idempotencyKey: `lan-wrongloc-${Date.now()}`,
          items: [{ variantId, quantity: 1, unitPrice: 90, discount: null }],
        },
      },
    };
    const res = await syncApi("POST", "/api/sync/ops", { ops: [op] });
    assert.equal(res.json.data.results[0].status, "failed");
    assert.match(res.json.data.results[0].error, /location/);
  });

  it("rejects a store agent at the bridge and fences stale generations before sync", async () => {
    const bridge = await syncApi("GET", "/api/bridge/terminal");
    assert.ok([401,403].includes(bridge.status));
    await dbClient.query("UPDATE pos_terminals SET server_generation=2 WHERE id=$1", [agentTerminalId]);
    try {
      for (const method of ["card","bangla_qr"]) {
        const result=await api("POST","/api/sales",{saleDate:new Date().toISOString(),customerId:null,
          payments:[{method,amount:90,reference:"manual-test"}],discount:null,vatPercent:0,
          idempotencyKey:randomUUID(),items:[{variantId,quantity:1,unitPrice:90,discount:null}]});
        assert.equal(result.status,409,JSON.stringify(result.json));
        assert.match(JSON.stringify(result.json),/verified card or QR/);
      }
      const path = "/api/sync/ops";
      assert.equal((await syncApi("POST", path, {ops:[]})).status,403);
      const stale = {...agentHeaders(), "X-Store-Generation":"1"};
      assert.equal((await syncApi("POST",path,{ops:[]},stale)).status,403);
      const current = {...agentHeaders(), "X-Store-Generation":"2"};
      assert.equal((await syncApi("GET","/api/sync/bootstrap/v2",undefined,current)).status,200);
      await dbClient.query("UPDATE pos_terminals SET credential_expires_at=now() WHERE id=$1",[agentTerminalId]);
      assert.equal((await syncApi("POST",path,{ops:[]},current)).status,403);
    } finally {
      await dbClient.query("UPDATE pos_terminals SET server_generation=NULL, credential_expires_at=NULL WHERE id=$1", [agentTerminalId]);
    }
  });

  it("sync status counts only un-synced POS sales, not offline replicas", async () => {
    // Two offline-channel replicas exist by now — neither counts. The only
    // pending row is this suite's own POS sale from the stock-snapshot test.
    const res = await api("GET", "/api/sync/status");
    assert.equal(res.status, 200);
    assert.equal(res.json.data.pendingCount, 1);
    assert.equal(res.json.data.agentEnabled, false);
  });

  it("matches a legacy receipt without reselling and holds unmatched legacy operations",async()=>{
    const headers={...agentHeaders(),"X-Store-Generation":"7"};
    const key="legacy-"+randomUUID();
    const sale={saleDate:new Date().toISOString(),customerId:null,payments:[{method:"cash",amount:90,tendered:90}],
      discount:null,vatPercent:0,idempotencyKey:key,items:[{variantId,quantity:1,unitPrice:90,discount:null}]};
    const prior=await syncApi("POST","/api/sync/ops",{ops:[{opId:key,type:"sale.create",
      payload:{locationId:mainLocationId,cashierUserId:null,terminalName:"Legacy",sale}}]});
    const receipt=prior.json.data.results[0];
    assert.equal(receipt.status,"applied",receipt.error);
    await dbClient.query("UPDATE pos_terminals SET server_generation=7,credential_expires_at=now()+interval '1 day' WHERE id=$1",[agentTerminalId]);
    assert.equal((await syncApi("POST","/api/sync/events/activate",{},headers)).status,200);
    const lookup={version:1,intent:"lookup",kind:"sale",eventId:randomUUID(),entityId:randomUUID(),
      reference:"Local-1",businessId,locationId:mainLocationId,agentId:agentTerminalId,generation:7,
      userId:null,shiftId:null,counterId:null,businessDate:"2026-12-14",recordedAt:sale.saleDate,
      sequence:2001,dependencies:[],payload:{sale,total:90,customerUuid:null}};
    const mismatch={...lookup,eventId:randomUUID(),entityId:randomUUID(),payload:{...lookup.payload,
      sale:{...sale,idempotencyKey:"unknown-"+key}}};
    const result=await syncApi("POST","/api/sync/events",{events:[signEvent(lookup),signEvent(mismatch)]},headers);
    assert.equal(result.json.data.results[0].remoteId,receipt.saleId,JSON.stringify(result.json.data.results[0]));
    assert.equal(result.json.data.results[0].invoiceNumber,receipt.invoiceNumber);
    assert.equal(result.json.data.results[1].retry,false);
    const rows=await dbClient.query("SELECT id FROM sales WHERE business_id=$1 AND idempotency_key=ANY($2)",[businessId,[key,"unknown-"+key]]);
    assert.deepEqual(rows.rows,[{id:receipt.saleId}]);
  });

  it("resumes the same cut after a lost page, then publishes concurrent edits and deletions",async()=>{
    const headers={...agentHeaders(),"X-Store-Generation":"7","X-Store-Serial-States":"1"};
    const fetchPage=async (body:PageRequest):Promise<Page>=>{
      const response=await syncApi("POST","/api/sync/revisions",body,headers);
      assert.equal(response.status,200);
      return response.json.data;
    };
    await dbClient.query("INSERT INTO brands(business_id,name) SELECT $1,'cut-'||i FROM generate_series(1,205)i",[businessId]);
    const ids=(await dbClient.query(`INSERT INTO products(business_id,name,status)
      VALUES($1,'before cut','active'),($1,'remove me','active') RETURNING id`,[businessId])).rows;
    const request={page:0,requestId:randomUUID(),cursor:0,repair:false};
    const first=await fetchPage(request);
    assert.ok(first.manifest.hashes.length>=2);
    await dbClient.query("UPDATE products SET name='after cut' WHERE id=$1",[ids[0].id]);
    await dbClient.query("DELETE FROM products WHERE id=$1",[ids[1].id]);
    const lost=await fetchPage({...request,page:1});
    const resumed=await fetchPage({...request,page:1});
    assert.deepEqual(resumed,lost);
    assert.deepEqual(resumed.manifest,first.manifest);
    const initial=[...first.contents,...resumed.contents];
    for(let page=2;page<first.manifest.hashes.length;page++) initial.push(...(await fetchPage({...request,page})).contents);
    assert.equal(initial.length,first.manifest.count);
    assert.ok(initial.some(x=>x.table==="products" && x.row.id===ids[0].id && x.row.name==="before cut"));
    const next=await fetchPage({...request,requestId:randomUUID(),cursor:first.manifest.revision});
    assert.ok(next.contents.some(x=>x.table==="products" && x.row.id===ids[0].id && x.row.name==="after cut"));
    assert.ok(next.contents.some(x=>x.table==="products" && x.row.id===ids[1].id && x.remove));
    const final=await fetchPage({...request,requestId:randomUUID(),cursor:next.manifest.revision});
    assert.ok(!final.contents.some(x=>x.table==="products" && x.row.id===ids[1].id));
    assert.equal((await syncApi("POST","/api/sync/revisions",{...request,page:1},headers)).status,409);
  });

  it("atomically releases only matching holds and replays a lost batch reply", async () => {
    const headers = {...agentHeaders(),"X-Store-Generation":"7"};
    await dbClient.query("UPDATE pos_terminals SET server_generation=7,credential_expires_at=now()+interval '1 day' WHERE id=$1",[agentTerminalId]);
    assert.equal((await syncApi("POST","/api/sync/events/activate",{},headers)).status,200);
    const grant = randomUUID();
    await dbClient.query(`INSERT INTO cash_authority(id,business_id,location_id,generation,actor,currency,ceiling,valid_from,valid_until)
      VALUES($1,$2,$3,7,1,'BDT',100,now(),now()+interval '1 hour')`,[grant,businessId,mainLocationId]);
    const batch = [1,2].map(n=>({
      origin:randomUUID(),event:randomUUID(),reason:"released",amount:10,actor:1,grant,shift:1,counter:1,
      digest:String(n).repeat(64),at:new Date().toISOString(),
    }));
    for(const [i,item] of batch.entries()){
      await dbClient.query(`WITH receipt AS (
        INSERT INTO accepted_receipts(business_id,location_id,sale_id,origin_uuid,business_day,currency,facts,digest,initial_payment_ids,cloud_invoice)
        VALUES($1,$2,$3,$4,current_date,'BDT','{}',$5,'{}',$7) RETURNING *)
        INSERT INTO cash_holds(business_id,location_id,sale_id,origin,grant_id,actor,amount,digest,shift_id,counter_id)
        SELECT business_id,location_id,sale_id,origin_uuid,$6,1,10,digest,1,1 FROM receipt`,
        [businessId,mainLocationId,900000+i,item.origin,item.digest,grant,"fixture-"+item.origin]);
    }
    const send = (releases:unknown[])=>syncApi("POST","/api/sync/cash-releases",{releases},headers);
    const saved = async ()=>(await dbClient.query(
      "SELECT * FROM cash_outcomes WHERE origin=ANY($1::uuid[])",[batch.map(r=>r.origin)])).rows;
    assert.equal((await send([batch[0],batch[0]])).status,400);
    assert.equal((await send([{...batch[0],reason:"wrong_item"}])).status,400);
    assert.equal((await send(Array.from({length:21},()=>({...batch[0],origin:randomUUID(),event:randomUUID()})))).status,400);
    assert.equal((await send([batch[0],{...batch[1],digest:"f".repeat(64)}])).status,409);
    assert.equal((await saved()).length,0);
    assert.equal((await send(batch)).status,200);
    const replay = await send([...batch].reverse());
    assert.equal(replay.status,200);
    assert.deepEqual(replay.json.results.map((r:{event:string})=>r.event).sort(),batch.map(r=>r.event).sort());
    assert.ok(replay.json.results.every((r:{replay:boolean})=>r.replay));
    assert.equal((await send([{...batch[0],event:randomUUID()}])).status,409);
    const outcomes = await saved();
    assert.equal(outcomes.length,2);
    assert.ok(outcomes.every(r=>r.payout===null && r.refund_id===null && r.void_sale===null));

    // Seed the sender's delivery ledger for these two confirmed receipts.
    // Simulate a truncated response after the cloud committed both releases.
    const ids = batch.map(r=>r.origin);
    await dbClient.query("INSERT INTO cash_delivery(origin) SELECT unnest($1::uuid[])",[ids]);
    const scope = {businessId,locationId:mainLocationId,generation:7};
    const statuses = async () => (await dbClient.query(
      "SELECT confirmed_at IS NOT NULL AS done,attempts,needs_review FROM cash_delivery WHERE origin=ANY($1::uuid[])",
      [ids],
    )).rows;
    let singleCalls = 0;
    const single = async () => { singleCalls++; };
    await sendCashOutcomes(scope,single,async body=>{
      const reply = await send(body.releases);
      return {results:reply.json.results.slice(0,1)};
    });
    assert.deepEqual(await statuses(),Array(2).fill({done:false,attempts:1,needs_review:false}));
    await dbClient.query("UPDATE cash_delivery SET next_attempt=now() WHERE origin=ANY($1::uuid[])",[ids]);
    await sendCashOutcomes(scope,single,async body=>(await send(body.releases)).json);
    assert.deepEqual(await statuses(),Array(2).fill({done:true,attempts:1,needs_review:false}));
    assert.equal(singleCalls,0);
    assert.equal((await saved()).length,2);
  });

  const drill = process.env.EZPOS_QUEUE_DRILL;
  const size = Number(drill ?? 1000);
  it(`replays ${size} customer events through HTTP with loss, duplicates, reordering and expired leases`, async () => {
    assert.ok([201,1000,10000,30000].includes(size));
    const endurance = size === 30000;
    const agent = { businessId,locationId:mainLocationId,terminalId:agentTerminalId,generation:7 };
    const headers = {...agentHeaders(),"X-Store-Generation":"7"};
    await dbClient.query("UPDATE pos_terminals SET server_generation=7,credential_expires_at=now()+interval '1 day' WHERE id=$1",[agentTerminalId]);
    const activate = async () => (await syncApi("POST","/api/sync/events/activate",{},headers)).json;
    const transport = {activate,async send(events:StoreEvent[]) {
      let result=await syncApi("POST","/api/sync/events",{events},headers);
      if(drill && result.status===429){
        const wait=Number(result.retryAfter)||60;
        assert.ok(wait>0&&wait<=120);
        console.log("QUEUE_THROTTLE_SECONDS",wait);
        await new Promise(resolve=>setTimeout(resolve,(1+wait)*1000));
        result=await syncApi("POST","/api/sync/events",{events},headers);
      }
      assert.equal(result.status,200);
      return result.json as {data:{results:unknown[]}};
    }};
    assert.equal((await activate()).data.active,true);
    const old = await syncApi("POST","/api/sync/ops",{ops:[{opId:"retired-transport",type:"customer.create",
      payload:{clientUuid:randomUUID(),name:"Must not be created"}}]},headers);
    assert.equal(old.json.data.results[0].status,"failed");
    const sequences=(await dbClient.query("SELECT nextval('sync_event_sequence')::int AS n FROM generate_series(1,$1::int)",[size])).rows;
    const invitations = Array.from({length:size},(_,i)=>{
      const uuid=randomUUID();
      return validateEvent(signEvent({version:1,eventId:randomUUID(),entityId:uuid,reference:uuid,
        kind:"customer",intent:"create",dependencies:[],businessId,locationId:mainLocationId,
        generation:7,agentId:agentTerminalId,userId:null,shiftId:null,counterId:null,
        businessDate:"2026-12-14",recordedAt:"2026-12-14T01:00:00.000Z",sequence:sequences[i]!.n,
        payload:{name:"Delivery proof "+i,phone:null,email:null,address:null}}));
    });
    let checkoutVariant=0;
    if(drill){
      const {rows:[v]}=await dbClient.query(`WITH p AS (INSERT INTO products(business_id,name,status,tracking_type)
        VALUES($1,'Queue drill','active','none') RETURNING id)
        INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
        SELECT $1,p.id,'drill-'||p.id,'active',90 FROM p RETURNING id`,[businessId]);
      checkoutVariant=v.id;
      await dbClient.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,150)",[businessId,mainLocationId,v.id]);
      await dbClient.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
       VALUES($1,$2,$3,'DRILL',20,150,150)`,[businessId,mainLocationId,v.id]);
    }
    const idList=invitations.map(e=>e.eventId);
    const previous=(await dbClient.query("SELECT mode FROM sync_delivery")).rows[0].mode;
    await dbClient.query("UPDATE sync_delivery SET mode='events'");
    try {
      await dbClient.query(`INSERT INTO sync_outbox(event_id,business_id,location_id,generation,kind,local_id,entity_id,seq,document)
        SELECT (v->>'eventId')::uuid,$1,$2,7,'customer',1000000+(v->>'sequence')::int,
        (v->>'entityId')::uuid,(v->>'sequence')::int,v FROM jsonb_array_elements($3::jsonb) v`,
        [businessId,mainLocationId,JSON.stringify(invitations)]);
      const bytes=drill?Number((await dbClient.query("SELECT sum(pg_column_size(o)) AS n FROM sync_outbox o WHERE business_id=$1 AND event_id=ANY($2::uuid[])",[businessId,idList])).rows[0].n):0;
      const started=performance.now();
      const first = await claimPage(agent);
      assert.equal(first.length,100);
      const samples:number[]=[];
      let draining=true;
      const ring=async(count:number)=>{
        for(let i=0;drill&&draining&&i<count;i++){
          const at=performance.now();
          const sale=await api("POST","/api/sales",{
            idempotencyKey:randomUUID(),saleDate:new Date().toISOString(),customerId:null,
            payments:[{method:"cash",amount:90,tendered:90}],discount:null,vatPercent:0,
            items:[{variantId:checkoutVariant,quantity:1,unitPrice:90,discount:null}]
          },{"X-Location-Id":String(mainLocationId)});
          assert.equal(sale.status,201,JSON.stringify(sale.json));
          samples.push(performance.now()-at);
        }
      };
      const checkouts: Promise<void>[] = [];
      const startCheckouts = (count:number) => {
        const batch = ring(count);
        void batch.catch(()=>{}); // Await after draining, including early checkout errors.
        checkouts.push(batch);
      };
      startCheckouts(endurance ? 34 : 100);
      const original=(await transport.send(first.map(c=>c.event))).data.results;
      const interrupted=performance.now();
      // Simulate process loss after the cloud COMMIT, before any local acknowledgement.
      await dbClient.query("UPDATE sync_outbox SET lease_until=now()-interval '1 minute' WHERE business_id=$1 AND state='sending'",[businessId]);
      const reclaimed = await claimPage(agent);
      assert.deepEqual(reclaimed.map(c=>c.event.eventId),first.map(c=>c.event.eventId));
      assert.equal(await settle(first,original),0,"a stale lease cannot mark a later claim complete");
      const retry=(await transport.send(reclaimed.map(c=>c.event))).data.results;
      assert.deepEqual(retry,original);
      const replayMs=Math.round(performance.now()-interrupted);
      // One missing reply, one duplicate, one corrupted digest, 97 complete replies in reverse order.
      const partial=[...retry.slice(1),retry[1]];
      partial[1]={...(partial[1] as object),digest:"f".repeat(64)};
      assert.equal(await settle(reclaimed,partial.reverse()),97);
      await dbClient.query("UPDATE sync_outbox SET next_attempt=now() WHERE business_id=$1 AND state='pending'",[businessId]);
      let lookups=0;
      const lookup=async (id:string)=>{
        lookups++;
        const response=await syncApi("GET","/api/sync/events/"+id,undefined,headers);
        return response.json;
      };
      let split=false;
      const interruptions = [replayMs];
      for(let i=0;i<Math.ceil(size/100)+2;i++){
        const page=await claimPage(agent);
        if(!page.length) break;
        // Lose two more committed replies deep in the same backlog. The
        // replacement sender must recover exactly this page, in order.
        if(endurance && (i===99 || i===199)){
          startCheckouts(33);
          const ids = page.map(c=>c.event.eventId);
          const committed = (await transport.send(page.map(c=>c.event))).data.results;
          const lostAt = performance.now();
          const expired = await dbClient.query(
            "UPDATE sync_outbox SET lease_until=now()-interval '1 minute' WHERE business_id=$1 AND state='sending' AND event_id=ANY($2::uuid[])",
            [businessId,ids],
          );
          assert.equal(expired.rowCount,100);
          const replacement = await claimPage(agent);
          assert.deepEqual(replacement.map(c=>c.event.eventId),ids);
          assert.equal(await settle(page,committed),0);
          const replay = (await transport.send(replacement.map(c=>c.event))).data.results;
          assert.deepEqual(replay,committed);
          assert.equal(await settle(replacement,replay),replacement.length);
          interruptions.push(Math.round(performance.now()-lostAt));
          continue;
        }
        assert.equal(await deliver({activate,lookup,async send(events) {
          assert.ok(events.every(e=>!first.some(c=>c.event.eventId===e.eventId)));
          if(!split && events.length>1){split=true;throw {status:413};}
          return transport.send(events);
        }},page),page.length);
      }
      assert.ok(split);
      assert.equal(lookups,3);
      draining=false;
      const drainMs=Math.round(performance.now()-started);
      await Promise.all(checkouts);
      if(endurance){
        assert.equal(interruptions.length,3);
        assert.equal(samples.length,100);
      }
      if(drill){
        const {rows:[v]}=await dbClient.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",[businessId,checkoutVariant,mainLocationId]);
        assert.equal(Number(v.quantity),150-samples.length);
        samples.sort((a,b)=>a-b);
        console.log("QUEUE_DRILL",JSON.stringify({size,bytes,drainMs,replayMs,interruptions,checkouts:samples.length,
          p95Ms:Math.round(samples[Math.ceil(samples.length*.95)-1]!),maxRssKiB:process.resourceUsage().maxRSS}));
      }
      for(let offset=0;offset<size;offset+=100) {
        const events=invitations.slice(offset,offset+100).reverse();
        const replay=await transport.send(events);
        const stored=(await dbClient.query("SELECT receipt FROM sync_outbox WHERE event_id=ANY($1::uuid[]) ORDER BY seq DESC",[events.map(e=>e.eventId)])).rows;
        assert.deepEqual(replay.data.results,stored.map(r=>r.receipt));
      }
      const proof=await dbClient.query(`SELECT count(*)::int AS n,count(distinct c.id)::int AS customers
        FROM sync_outbox o JOIN sync_inbox i ON i.business_id=o.business_id AND i.event_id=o.event_id AND i.receipt=o.receipt
        JOIN customers c ON c.business_id=i.business_id AND c.client_uuid=i.entity_id
        JOIN sync_id_map m ON m.business_id=i.business_id AND m.kind='customer' AND m.local_id=o.local_id AND m.remote_id=c.id
        WHERE o.event_id=ANY($1::uuid[]) AND o.state='acknowledged'`,[idList]);
      assert.deepEqual(proof.rows[0],{n:size,customers:size});
      const receipt=await syncApi("GET","/api/sync/events/"+first[0]!.event.eventId,undefined,headers);
      assert.deepEqual(receipt.json.data,original[0]);
      const {digest:_,...body}=invitations[0]!;
      const changed=validateEvent(signEvent({...body,reference:"changed"}));
      assert.equal(((await transport.send([changed])).data.results[0] as {retry:boolean}).retry,false);
      const bad = await syncApi("POST","/api/sync/events",{events:[{...invitations[0],extra:1},{...invitations[1],version:99}]},headers);
      assert.ok(bad.json.data.results.every((row:{retry:boolean})=>row.retry===false));
      // Cloud size refusal for a single record and throttling remain visible.
      await dbClient.query(`UPDATE sync_outbox SET state='pending',receipt=NULL,settled_at=NULL,next_attempt=now()
        WHERE event_id=ANY($1::uuid[])`,[idList.slice(0,2)]);
      const small=await claimPage(agent);
      assert.equal(await deliver({activate,async send(events){
        if(events.length>1 || events[0]!.eventId===idList[0]) throw {status:413};
        throw {status:429,retryMs:120000};
      }},small),0);
      const states=(await dbClient.query(`SELECT state,next_attempt>now()+interval '100 seconds' AS delayed
        FROM sync_outbox WHERE event_id=ANY($1::uuid[]) ORDER BY seq`,[idList.slice(0,2)])).rows;
      assert.equal(states[0].state,"needs_review");
      assert.deepEqual(states[1],{state:"pending",delayed:true});
      await dbClient.query("UPDATE sync_delivery SET retry_at=NULL");
      await dbClient.query("UPDATE sync_outbox SET attempts=100,next_attempt=now() WHERE event_id=$1",[idList[1]]);
      const lost={activate,async send(){throw new Error("disconnected");}};
      assert.equal(await deliver(lost,await claimPage(agent)),0);
      assert.equal((await dbClient.query("SELECT state FROM sync_outbox WHERE event_id=$1",[idList[1]])).rows[0].state,"pending");
      await dbClient.query("UPDATE sync_outbox SET next_attempt=now() WHERE event_id=$1",[idList[1]]);
      await assert.rejects(deliver({...lost,async lookup(){throw Object.assign(new Error("expired"),{status:401});}},
        await claimPage(agent)),/expired/);
      assert.equal((await dbClient.query("SELECT mode FROM sync_delivery")).rows[0].mode,"paused");
      assert.deepEqual(await claimPage(agent),[]);
      await dbClient.query("UPDATE sync_delivery SET mode='events',reason=NULL");
      // Simulate approved manual review of the two transport failures.
      await dbClient.query("UPDATE sync_delivery SET retry_at=NULL");
      await dbClient.query("UPDATE sync_outbox SET state='pending',next_attempt=now() WHERE event_id=ANY($1::uuid[])",[idList.slice(0,2)]);
      assert.equal(await deliver({...lost,lookup},await claimPage(agent)),2);
      assert.equal((await dbClient.query("SELECT count(*)::int AS n FROM sync_outbox WHERE event_id=ANY($1::uuid[]) AND state='acknowledged'",[idList])).rows[0].n,size);
    } finally {
      await dbClient.query("UPDATE sync_delivery SET mode=$1,retry_at=NULL",[previous]);
    }
  });
});
