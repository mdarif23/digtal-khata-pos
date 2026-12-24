/**
 * LAN sync agent (Phase 2) — LOCAL side, against a SCRIPTED cloud (node:http
 * server). Proves: durable-outbox push (sales table + synced_at), customer
 * id mapping (deferred sale), failure dead-lettering, and the hard
 * push-before-pull gate that stops a stock snapshot from resurrecting sold
 * units. Cloud-side op semantics are proven in lanSync.integration.test.ts.
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.js";
import { pullRevision } from "../sync/applyStock.js";
import { env } from "../config/env.js";
import { stream } from "../sync/stockFeed.js";
import { sha256OfJson } from "../utils/canonicalJson.js";
import {
  SyncCloudClient,
  pushOnce,
  runSweep,
  type BootstrapSnapshot,
  type CatalogDelta,
  type PushOpResult,
  type StockSnapshot,
} from "../sync/sync.agent.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("LAN sync agent (Phase 2, scripted cloud)", { skip: !runIntegration, concurrency: 1 }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let dbClient: import("pg").Client;
  const streams=["agent","identity","catalog","customers","stock","push","sweep"];
  const savedPrefix="fixture-"+process.pid+"-";
  let isolated=false;

  // --- scripted cloud -----------------------------------------------------
  let mockCloud: Server | undefined;
  let mockCloudUrl = "";
  const cloudCalls: { method: string; url: string }[] = [];
  let dropNext = false;
  let opsHandler: (body: any) => { results: PushOpResult[] } = () => ({
    results: [],
  });
  let bootstrapPayload: BootstrapSnapshot | null = null;
  let catalogPayload: CatalogDelta | null = null;
  let stockPayload: StockSnapshot | null = null;

  before(async () => {
    const { default: pg } = await import("pg");
    dbClient = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await dbClient.connect();
    if ((await dbClient.query("SELECT current_database() AS db")).rows[0]?.db !== "ezpos_test") {
      throw new Error("SAFETY ABORT: integration tests may only run against ezpos_test.");
    }
    // Each invocation creates a different synthetic business. Keep the previous
    // test cursors out of its way, then restore them even on assertion failure.
    await dbClient.query("SELECT pg_advisory_lock(242, 10)");
    await dbClient.query("UPDATE sync_state SET stream=$1||stream WHERE stream=ANY($2::text[])",[savedPrefix,streams]);
    isolated=true;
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

    mockCloud = createServer((req, res) => {
      const url = req.url ?? "";
      cloudCalls.push({ method: req.method ?? "", url });
      const respond = (payload: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url.startsWith("/api/sync/bootstrap")) {
        respond(bootstrapPayload ? { data: bootstrapPayload } : { data: null });
      } else if (url.startsWith("/api/sync/catalog")) {
        respond({ data: catalogPayload ?? { products: [], variants: [], barcodeAliases: [], productTaxes: [], taxRates: [], categories: [], brands: [], units: [], cursor: new Date().toISOString() } });
      } else if (url.startsWith("/api/sync/stock")) {
        respond({ data: stockPayload ?? { locationId: 0, stock: [], batches: [], serials: [] } });
      } else if (url.startsWith("/api/sync/customers")) {
        respond({ data: { customers: [], cursor: new Date().toISOString() } });
      } else if (url.startsWith("/api/sync/ops")) {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          let body: any = { ops: [] };
          try {
            body = JSON.parse(raw);
          } catch {
            body = { ops: [] };
          }
          const data = opsHandler(body);
          if (dropNext) {
            dropNext = false;
            res.destroy();
            return;
          }
          respond({ data });
        });
      } else {
        respond({ message: "not found" }, 404);
      }
    });
    mockCloud.listen(0);
    mockCloudUrl = `http://127.0.0.1:${(mockCloud.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.close();
    mockCloud?.close();
    try {
      if(isolated){
        await dbClient.query("BEGIN");
        await dbClient.query("DELETE FROM sync_state WHERE stream=ANY($1::text[])",[streams]);
        await dbClient.query("UPDATE sync_state SET stream=substring(stream FROM $1::int) WHERE stream=ANY($2::text[])",
          [savedPrefix.length+1,streams.map(stream=>savedPrefix+stream)]);
        await dbClient.query("COMMIT");
      }
    }finally{await dbClient?.end();}
  });

  const uniqueEmail = () =>
    `agent-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;

  let token = "";
  let businessId = 0;
  let ownerUserId = 0;
  let mainLocationId = 0;
  let unitId = 0;
  let customerId = 0;
  let variantId = 0;
  let client: SyncCloudClient;

  async function api(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  before(async () => {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Agent Owner", email, password: "strong-password-123" }),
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
    token = loginBody.accessToken;
    ownerUserId = loginBody.user.id;
    const biz = await api("POST", "/api/businesses", { name: `Agent Biz ${Date.now()}` });
    assert.equal(biz.status, 201);
    businessId = biz.json.business.id;
    const loc = await api("POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);
    const locs = await api("GET", "/api/locations");
    mainLocationId = locs.json.data.find((l: any) => l.name === "Main Store").id;
    const unit = await api("POST", "/api/product/unit", { unitName: "Piece", abbreviation: "Pcs" });
    unitId = unit.json.data.value;
    const cust = await api("POST", "/api/customers", { name: "Agent Customer", phone: "1744000033" });
    customerId = cust.json.id;
    const prodRes = await api("POST", "/api/product", {
      name: "Agent Product",
      categoryId: null, brandId: null, unitId, description: "", productType: "physical",
      hasVariants: false, trackingType: "none", supplierId: null, status: "active",
      imageUrl: null, imageFile: null, source: "opening",
      variants: [{ sku: "", barcode: null, sellingPrice: 50, alertQuantity: 0, isDefault: true,
        status: "active", imageUrl: null, imageFile: null, batchNumber: "", purchasePrice: 20,
        quantity: 30, expiryDate: null }],
    });
    assert.equal(prodRes.status, 201);
    const list = await api("GET", "/api/products");
    const found = (list.json as { id: number; name: string }[]).find((p) => p.name === "Agent Product")!;
    const detail = await api("GET", `/api/product/${found.id}`);
    variantId = (detail.json as { variants: { id: number }[] }).variants[0]!.id;

    client = new SyncCloudClient(mockCloudUrl, 1, "ezpos_tb_agent-test-secret");

    // Default scripted bootstrap for every runSweep — the pull tests
    // override the payloads they care about.
    bootstrapPayload = {
      terminal: { id: 1, name: "LAN Server", locationId: mainLocationId },
      business: { id: businessId, name: "Agent Biz", slug: `agent-biz-${Date.now()}`, createdByUserId: ownerUserId },
      locations: [{ id: mainLocationId, businessId, name: "Main Store", isDefault: true }],
      users: [{ id: ownerUserId, fullName: "Agent Owner", email: uniqueEmail(), isActive: true }],
      roles: [],
      permissions: [],
      rolePermissions: [],
      userRoles: [],
      memberships: [],
      locationAssignments: [],
      plans: [{ id: 1, name: "Free trial", slug: "free-trial", interval: "monthly", price: 0, currency: "BDT", isActive: true }],
      subscription: null,
      posSettings: null,
    };
  });

  async function ringSale(idempotencyKey: string, withCustomer: boolean, quantity = 2) {
    const res = await api("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: withCustomer ? customerId : null,
      payments: [{ method: "cash", amount: 50 * quantity, tendered: 50 * quantity }],
      discount: null,
      vatPercent: 0,
      idempotencyKey,
      items: [{ variantId, quantity, unitPrice: 50, discount: null }],
    });
    assert.equal(res.status, 201);
    return res.json.data.sale.id as number;
  }

  async function pendingSales(): Promise<number> {
    const { rows } = await dbClient.query(
      `SELECT count(*)::int AS n FROM sales
       WHERE business_id = $1 AND synced_at IS NULL AND channel = 'pos' AND status = 'completed'`,
      [businessId],
    );
    return rows[0].n;
  }

  async function pendingSalesDetail(): Promise<unknown> {
    const { rows } = await dbClient.query(
      `SELECT id, idempotency_key, business_id FROM sales
       WHERE synced_at IS NULL AND channel = 'pos' AND status = 'completed' ORDER BY id DESC LIMIT 5`,
    );
    return rows;
  }

  it("pushes a customer-less sale as one idempotent op and marks it synced", async () => {
    const saleId = await ringSale(`agent-push-${Date.now()}`, false);
    assert.equal(
      await pendingSales(),
      1,
      `businessId=${businessId} pending=${JSON.stringify(await pendingSalesDetail())}`,
    );

    let seenSaleOp: any = null;
    opsHandler = (body) => {
      console.log("MOCK-OPS:", JSON.stringify(body.ops.map((o: any) => ({ type: o.type, opId: o.opId }))));
      const saleOp = body.ops.find((op: any) => op.type === "sale.create");
      if (saleOp) seenSaleOp = saleOp;
      return {
        results: body.ops.map((op: any) =>
          op.type === "sale.create"
            ? { opId: op.opId, status: "applied", saleId: 4242, invoiceNumber: "INV-CLOUD-000001" }
            : { opId: op.opId, status: "applied", customerId: 999 },
        ),
      };
    };

    const outcome = await pushOnce(client, { businessId, locationId: mainLocationId, name: "LAN Server" });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.pushed, 1);
    assert.equal(seenSaleOp.payload.sale.items[0].variantId, variantId);
    assert.equal(seenSaleOp.payload.sale.items[0].quantity, 2);
    assert.equal(seenSaleOp.payload.sale.items[0].unitPrice, 50);
    assert.equal(seenSaleOp.payload.locationId, mainLocationId);

    const row = await dbClient.query(`SELECT synced_at, sync_attempts FROM sales WHERE id = $1`, [saleId]);
    assert.ok(row.rows[0].synced_at, "sale marked synced");
    assert.equal(await pendingSales(), 0);
  });

  it("defers a sale whose customer has no cloud mapping, then pushes it mapped", async () => {
    const saleId = await ringSale(`agent-cust-${Date.now()}`, true);
    const { rows: localCustomer } = await dbClient.query(
      `SELECT id FROM customers WHERE id = $1`,
      [customerId],
    );
    assert.ok(localCustomer[0]);

    let customerOpSeen = false;
    let saleOpSeenInFirstPush = false;
    opsHandler = (body) => ({
      results: body.ops.map((op: any) => {
        if (op.type === "customer.create") customerOpSeen = true;
        if (op.type === "sale.create") saleOpSeenInFirstPush = true;
        return op.type === "customer.create"
          ? { opId: op.opId, status: "applied", customerId: 987654 }
          : { opId: op.opId, status: "applied", saleId: 1, invoiceNumber: "X" };
      }),
    });

    // Sweep 1: bootstrap+push — the customer op goes out, the sale waits.
    cloudCalls.length = 0;
    const deferred = await pushOnce(client, { businessId, locationId: mainLocationId, name: "LAN Server" });
    assert.equal(deferred.pending, 1);
    assert.equal(deferred.pushed, 0);
    assert.ok(!cloudCalls.some(c=>/stock|revisions/.test(c.url)));
    assert.ok(customerOpSeen, "customer.create pushed first");
    assert.equal(saleOpSeenInFirstPush, false, "sale deferred until the customer is mapped");
    assert.equal((await dbClient.query(`SELECT synced_at FROM sales WHERE id = $1`, [saleId])).rows[0].synced_at, null);

    // Sweep 2: the mapping now exists — the sale carries the CLOUD id.
    let mappedCustomerId: number | null = null;
    opsHandler = (body) => {
      const saleOp = body.ops.find((op: any) => op.type === "sale.create");
      if (saleOp) mappedCustomerId = saleOp.payload.sale.customerId;
      return {
        results: body.ops.map((op: any) =>
          op.type === "sale.create"
            ? { opId: op.opId, status: "applied", saleId: 4243, invoiceNumber: "INV-CLOUD-000002" }
            : { opId: op.opId, status: "duplicate", customerId: 987654 },
        ),
      };
    };
    await runSweep(client);
    assert.equal(mappedCustomerId, 987654, "sale op rewritten to the cloud customer id");
    assert.ok((await dbClient.query(`SELECT synced_at FROM sales WHERE id = $1`, [saleId])).rows[0].synced_at);
    const mapping = await dbClient.query(
      `SELECT remote_id FROM sync_id_map WHERE kind = 'customer' AND local_id = $1`,
      [customerId],
    );
    assert.equal(mapping.rows[0].remote_id, 987654);
  });

  it("rejects old identity fields and branch changes before writing", async () => {
    const current = bootstrapPayload!;
    try {
      bootstrapPayload = { ...current, users: [{ ...current.users[0], passwordHash: "blocked" }] };
      await assert.rejects(runSweep(client), /identity format/);
      bootstrapPayload = { ...current, terminal: { ...current.terminal, locationId: mainLocationId + 1 } };
      await assert.rejects(runSweep(client), /location changed/);
      assert.throws(() => new SyncCloudClient("http://shop.example", 1, "test"), /HTTPS/);
    } finally {
      bootstrapPayload = current;
    }
  });

  it("preserves exhausted and wrong-branch receipts without sending either", async () => {
    const id = await ringSale("blocked-" + Date.now(), false);
    const agent = { businessId, locationId: mainLocationId, name: "LAN Server" };
    cloudCalls.length = 0;
    const other = await pushOnce(client, { ...agent, locationId: mainLocationId + 1 });
    await dbClient.query("UPDATE sales SET sync_attempts=1000 WHERE id=$1", [id]);
    assert.equal((await pushOnce(client, agent)).pending, 1);
    await runSweep(client);
    assert.ok(!cloudCalls.some(c => /ops|stock|catalog/.test(c.url)));
    await dbClient.query("UPDATE sales SET sync_attempts=0 WHERE id=$1", [id]);
    assert.equal((await pushOnce(client, agent)).pending, 0);
    assert.equal(other.pending, 0, "only count receipts at the paired branch");
    assert.equal(other.ok, false, "unexpected branch data still blocks replacement");
  });

  it("retains an unconfirmed due receipt and retries the same valid payload", async () => {
    const { createSalePayloadSchema } = await import("../modules/sales/schemas/sales.schema.js");
    const key = "agent-due-" + Date.now();
    const id = await ringSale(key, true);
    await dbClient.query("UPDATE sales SET due_amount=50 WHERE id=$1", [id]);
    await dbClient.query("UPDATE sale_payments SET amount=50 WHERE sale_id=$1", [id]);
    const agent = { businessId, locationId: mainLocationId, name: "LAN Server" };
    const attempts: any[] = [];
    opsHandler = body => {
      attempts.push(body.ops[0]);
      return { results: attempts.length === 2 ? [] : [{ opId: key, status: "applied", saleId: 900 }] };
    };
    dropNext = true;
    const first = await pushOnce(client, agent);
    assert.equal(first.ok, false);
    assert.equal(first.pending, 1);
    assert.equal((await pushOnce(client, agent)).pending, 1, "empty response is not success");
    assert.equal((await pushOnce(client, agent)).pending, 0);
    assert.equal(attempts[0].opId, key);
    assert.equal(attempts[2].opId, key);
    assert.deepEqual(attempts[0].payload, attempts[1].payload);
    assert.deepEqual(attempts[0].payload.sale.payments.at(-1), { method: "due", amount: 50 });
    assert.ok(createSalePayloadSchema.safeParse(attempts[0].payload.sale).success);
  });

  it("recounts the 201st sale after a full upload page", async () => {
    await dbClient.query(`WITH inserted AS (
      INSERT INTO sales(business_id, location_id, cashier_user_id, idempotency_key, invoice_number)
      SELECT $1, $2, $3, 'queue-page-' || i, 'PAGE-' || i FROM generate_series(1,201) i RETURNING id
    ), lines AS (
      INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
      SELECT $1,id,$4,1,50,10,50 FROM inserted
    ) INSERT INTO sale_payments(business_id,sale_id,payment_method,amount)
      SELECT $1,id,'cash',50 FROM inserted`, [businessId, mainLocationId, ownerUserId, variantId]);
    opsHandler = body => ({ results: body.ops.map((op: any) => ({ opId: op.opId, status: "applied", saleId: 999 })) });
    const agent = { businessId, locationId: mainLocationId, name: "LAN Server" };
    const first = await pushOnce(client, agent);
    assert.equal(first.pending, 1);
    assert.equal(first.pushed, 200);
    assert.equal((await pushOnce(client, agent)).pending, 0);
  });

  it("a failed op dead-letters (attempts++) and hard-gates the pull", async () => {
    const saleId = await ringSale(`agent-fail-${Date.now()}`, false);
    cloudCalls.length = 0;
    opsHandler = (body) => ({
      results: body.ops.map((op: any) => ({
        opId: op.opId,
        status: "failed",
        error: "Insufficient stock on cloud (simulated)",
      })),
    });
    const outcome = await pushOnce(client, { businessId, locationId: mainLocationId, name: "LAN Server" });
    assert.equal(outcome.ok, false);
    const row = await dbClient.query(`SELECT sync_attempts, synced_at FROM sales WHERE id = $1`, [saleId]);
    assert.equal(row.rows[0].sync_attempts, 1);
    assert.equal(row.rows[0].synced_at, null);

    // The gate: a failing push must NEVER be followed by a stock pull.
    await runSweep(client);
    assert.ok(
      !cloudCalls.some((call) => call.url.startsWith("/api/sync/stock")),
      "stock snapshot must not be pulled while ops are failing",
    );
  });

  it("runSweep refreshes identity and catalog but freezes active store stock", async () => {
    // The dead-lettered sale from the previous test still pends; a
    // succeeding push unblocks the pull gate for everything.
    opsHandler = (body) => ({
      results: body.ops.map((op: any) =>
        op.type === "sale.create"
          ? { opId: op.opId, status: "applied", saleId: 4244, invoiceNumber: "INV-CLOUD-000003" }
          : { opId: op.opId, status: "duplicate", customerId: 987654 },
      ),
    });
    cloudCalls.length = 0;

    const { rows: uidRows } = await dbClient.query(
      `SELECT COALESCE(MAX(id),0)+100 AS base FROM users`,
    );
    const cloudUserId = Number(uidRows[0].base);
    const { rows: [localSubscription] } = await dbClient.query(
      `SELECT * FROM subscriptions WHERE business_id = $1`, [businessId],
    );
    assert.ok(localSubscription);
    const { rows: [localTrial] } = await dbClient.query(`SELECT id FROM subscription_plans WHERE slug = 'free-trial'`);
    const cloudPlanId = localTrial.id + 1_000_000;
    bootstrapPayload = {
      terminal: { id: 1, name: "LAN Server", locationId: mainLocationId },
      business: { id: businessId, name: "Agent Biz (cloud-updated)", slug: `agent-biz-${Date.now()}`, createdByUserId: ownerUserId },
      locations: [{ id: mainLocationId, businessId, name: "Main Store", isDefault: true }],
      users: [
        { id: ownerUserId, fullName: "Agent Owner", email: uniqueEmail(), isActive: true },
        { id: cloudUserId, fullName: "Cloud Cashier", email: `cloud-cashier-${Date.now()}@example.test`, isActive: true },
      ],
      roles: [],
      permissions: [],
      rolePermissions: [],
      userRoles: [],
      memberships: [],
      locationAssignments: [],
      plans: [{ id: cloudPlanId, name: "Free trial", slug: "free-trial", interval: "monthly", price: 0, currency: "BDT", isActive: true }],
      subscription: { ...localSubscription, planId: cloudPlanId, pendingPlanId: cloudPlanId },
      posSettings: null,
    };
    // Collision-proof cloud ids: derive from the DB's current max so two
    // runs (or parallel suites sharing ezpos_test) never reuse ids under a
    // different business (composite-FK upserts).
    const { rows: idRows } = await dbClient.query(
      `SELECT GREATEST((SELECT COALESCE(MAX(id),0)+100 FROM products),
                       (SELECT COALESCE(MAX(id),0)+100 FROM product_variants),
                       (SELECT COALESCE(MAX(id),0)+100 FROM inventory_batches)) AS base`,
    );
    const cloudProductId = Number(idRows[0].base);
    const cloudVariantId = cloudProductId + 1;
    const cloudBatchId = cloudProductId + 2;
    catalogPayload = {
      products: [{ id: cloudProductId, businessId, name: "Cloud Product", productType: "physical", hasVariants: true, trackingType: "none", status: "active" }],
      variants: [{ id: cloudVariantId, businessId, productId: cloudProductId, sku: "CLOUD-1", sellingPrice: 60, alertQuantity: 0, isDefault: true, status: "active" }],
      barcodeAliases: [],
      productTaxes: [],
      taxRates: [],
      categories: [],
      brands: [],
      units: [],
      cursor: "2026-11-06T00:00:00.000Z",
    };
    stockPayload = {
      locationId: mainLocationId,
      stock: [{ businessId, variantId: cloudVariantId, locationId: mainLocationId, quantity: 12, reservedQuantity: 0 }],
      batches: [{ id: cloudBatchId, businessId, variantId: cloudVariantId, locationId: mainLocationId, batchNumber: "CLOUD-B1", purchasePrice: 30, quantityReceived: 12, quantityRemaining: 12 }],
      serials: [],
    };

    await runSweep(client);

    const { rows: [syncedSubscription] } = await dbClient.query(`SELECT plan_id, pending_plan_id FROM subscriptions WHERE id=$1`, [localSubscription.id]);
    assert.deepEqual(syncedSubscription, { plan_id: localTrial.id, pending_plan_id: localTrial.id });

    assert.ok(cloudCalls.some((c) => c.url.startsWith("/api/sync/catalog")));
    assert.ok(!cloudCalls.some((c) => c.url.startsWith("/api/sync/stock")));

    const cloudUser = await dbClient.query(`SELECT full_name FROM users WHERE id = $1`, [cloudUserId]);
    assert.equal(cloudUser.rows[0].full_name, "Cloud Cashier");
    const cloudVariant = await dbClient.query(`SELECT sku FROM product_variants WHERE id = $1`, [cloudVariantId]);
    assert.equal(cloudVariant.rows[0].sku, "CLOUD-1");
    const stock = await dbClient.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [cloudVariantId, businessId],
    );
    assert.equal(stock.rows.length, 0, "no new balance inserted in an active store");
    const catalogCursor = await dbClient.query(`SELECT cursor FROM sync_state WHERE stream = 'catalog'`);
    assert.equal(catalogCursor.rows[0].cursor, "2026-11-06T00:00:00.000Z");
  });

  it("pauses replacement without stopping uploads or clearing receipts", async () => {
    const previous = env.stockRefreshPaused;
    try {
      Object.assign(env, { stockRefreshPaused: true });
      await ringSale("pause-" + Date.now(), false);
      cloudCalls.length = 0;
      await runSweep(client);
      assert.equal(await pendingSales(), 0);
      assert.ok(cloudCalls.some(c => c.url.endsWith("/ops")));
      assert.ok(!cloudCalls.some(c => /stock|catalog|revisions/.test(c.url)));
      const status = await api("GET", "/api/sync/status");
      assert.match(status.json.data.streams.find((s:{stream:string}) => s.stream === "stock").lastError, /paused/);
    } finally { Object.assign(env, { stockRefreshPaused: previous }); }
  });

  it("S04 keeps the actual checkout deduction when a revision arrives during a sale", async () => {
    const scope = { businessId, locationId: mainLocationId, generation: 1 };
    const stock = async () => (await dbClient.query(
      "SELECT quantity FROM inventory_stock WHERE business_id=$1 AND location_id=$2 AND variant_id=$3",
      [businessId, mainLocationId, variantId])).rows[0].quantity;
    const before = await stock();
    const applied = await pullRevision(scope, async req => {
      const contents = [{ table: "balances" as const, row: { business_id: businessId,
        location_id: mainLocationId, variant_id: variantId, physical: before, assigned: before } }];
      const manifest = { ...scope, stream, requestId: req.requestId, cursor: req.cursor,
        revision: req.cursor+1, repair: req.repair, count: 1, hashes: [sha256OfJson(contents)] };
      await ringSale("mid-download-" + Date.now(), false, 1);
      return { manifest, contents };
    }, async () => assert.fail(), async () => assert.fail());
    assert.equal(applied, false);
    assert.equal(await stock(), before - 1);
    assert.equal(await pendingSales(), 1);
    await pushOnce(client, { ...scope, name: "LAN Server" });
  });

  it("rejects ambiguous replies and settles a matching duplicate with its cloud invoice", async () => {
    const agent = { businessId, locationId: mainLocationId, name: "LAN Server" };
    await ringSale("duplicate-" + Date.now(), false);
    for (const invalid of [{type:"customer.create" as const}, {customerId: 9}, {opId: "unrelated"}, {status:"duplicate" as const,invoiceNumber:""}]) {
      opsHandler = ({ops}) => ({results:[{opId:ops[0].opId,status:"applied",saleId:8,...invalid}]});
      assert.equal((await pushOnce(client, agent)).pending, 1);
    }
    opsHandler = ({ops}) => ({results:[{opId:ops[0].opId,status:"duplicate",saleId:8,invoiceNumber:"INV-8"}]});
    assert.equal((await pushOnce(client, agent)).pending, 0);
  });
});
