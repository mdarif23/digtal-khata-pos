/**
 * Sale payment intent integration tests — the electronic payment layer
 * (Phase 1 payment architecture). Exercises the full
 * intent → gateway → server-side verify → sale_payments row flow against
 * the REAL database and the REAL HTTP app, with the mock provider's
 * deterministic val_id contract (MOCK-VALID-<amount>).
 *
 * Double-guarded like every integration suite: INTEGRATION_TESTS=1 AND
 * DATABASE_URL pointing at ezpos_test. Plain `npm test` never runs this.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("sale payment intents integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";

  before(async () => {
    // Fail closed: refuse to write to anything but ezpos_test.
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    await client.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE
       SET limits = NULL,
           features = '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb,
           is_active = true`,
    );
    await client.end();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const uniqueEmail = () =>
    `saleintent-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;
  const uniqueKey = (tag: string) =>
    `itest-${tag}-${Date.now()}-${Math.round(Math.random() * 1e6)}`;

  let token = "";
  let businessId = 0;

  async function api(
    token: string | null,
    bizId: number | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (bizId !== null) headers["X-Business-Id"] = String(bizId);
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(`${baseUrl}${path}`, init);
    if (!res.ok) {
      console.error(
        `API ${method} ${path} -> ${res.status}:`,
        JSON.stringify(await res.clone().json().catch(() => null)),
      );
    }
    return res;
  }

  async function registerAndCreateBusiness(
    email: string,
    businessName: string,
  ): Promise<{ token: string; businessId: number }> {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Intent Test", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    const loginBody = (await login.json()) as { accessToken: string };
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

    // Every business fixture gets a default location: location-scoped
    // endpoints refuse to operate otherwise (same as the other suites).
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

    return { token: loginBody.accessToken, businessId: bizBody.business.id };
  }

  /** Creates a fully-credit sale of `price` (due = price) and returns its id. */
  async function createDueSale(
    tok: string,
    bizId: number,
    productName: string,
    price: number,
  ): Promise<number> {
    const unitRes = await api(tok, bizId, "POST", "/api/product/unit", {
      unitName: "Piece",
      abbreviation: "Pcs",
    });
    assert.equal(unitRes.status, 201);
    const unitId = ((await unitRes.json()) as { data: { value: number } }).data.value;

    const prodRes = await api(tok, bizId, "POST", "/api/product", {
      name: productName,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "opening",
      variants: [
        {
          sku: "",
          barcode: null,
          sellingPrice: price,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "",
          purchasePrice: Math.round(price / 2),
          quantity: 5,
          expiryDate: null,
        },
      ],
    });
    assert.equal(prodRes.status, 201);
    const listRes = await api(tok, bizId, "GET", "/api/products");
    const list = (await listRes.json()) as { id: number; name: string }[];
    const productId = list.find((p) => p.name === productName)!.id;
    const prodRes2 = await api(tok, bizId, "GET", `/api/product/${productId}`);
    const variantId = ((await prodRes2.json()) as { variants: { id: number }[] })
      .variants[0]!.id;

    // Due payments require a customer (receivables must attach somewhere).
    const custRes = await api(tok, bizId, "POST", "/api/customers", {
      name: `Intent Customer ${Date.now()}`,
      phone: "1711000000",
    });
    assert.equal(custRes.status, 201);
    const customerId = (await custRes.json()) as { id: number };

    const saleRes = await api(tok, bizId, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: customerId.id,
      payments: [{ method: "due", amount: price }],
      discount: null,
      vatPercent: 0,
      items: [{ variantId, quantity: 1, unitPrice: price, discount: null }],
    });
    assert.equal(saleRes.status, 201);
    return ((await saleRes.json()) as { data: { sale: { id: number } } }).data.sale.id;
  }

  function intentBody(amount: number, key: string) {
    return {
      provider: "mock",
      method: "bangla_qr",
      amount,
      idempotencyKey: key,
      redirectUrls: {
        success: "http://localhost:5173/payment/success",
        fail: "http://localhost:5173/payment/failed",
        cancel: "http://localhost:5173/payment/canceled",
      },
    };
  }

  async function saleRow(saleId: number) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const res = await client.query(
      `SELECT due_amount, payment_status FROM sales WHERE id = $1`,
      [saleId],
    );
    await client.end();
    assert.equal(res.rows.length, 1);
    return res.rows[0] as { due_amount: string; payment_status: string };
  }

  async function intentRow(intentId: number) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const res = await client.query(
      `SELECT status, provider_txn_id, captured_sale_payment_id FROM sale_payment_intents WHERE id = $1`,
      [intentId],
    );
    await client.end();
    assert.equal(res.rows.length, 1);
    return res.rows[0] as {
      status: string;
      provider_txn_id: string | null;
      captured_sale_payment_id: number | null;
    };
  }

  async function createIntent(
    tok: string,
    bizId: number,
    saleId: number,
    amount: number,
    key: string,
  ): Promise<{ status: number; intentId: number; gatewayUrl: string | null; replayed: boolean }> {
    const res = await api(tok, bizId, "POST", `/api/sales/${saleId}/payment-intents`, intentBody(amount, key));
    const body = (await res.json()) as {
      data?: { intentId: number; gatewayUrl: string | null; replayed: boolean };
      message?: string;
    };
    if (res.status !== 201 && res.status !== 200) {
      console.error("createIntent failed:", res.status, JSON.stringify(body));
    }
    return {
      status: res.status,
      intentId: body.data?.intentId ?? 0,
      gatewayUrl: body.data?.gatewayUrl ?? null,
      replayed: body.data?.replayed ?? false,
    };
  }

  async function verifyIntent(
    tok: string,
    bizId: number,
    intentId: number,
    valId: string,
  ): Promise<{ status: number; verified: boolean; alreadyCaptured: boolean; reason?: string }> {
    const res = await api(tok, bizId, "POST", `/api/sales/payment-intents/${intentId}/verify`, { valId });
    const body = (await res.json()) as {
      success: boolean;
      data?: { verified: boolean; alreadyCaptured: boolean; reason?: string };
    };
    return {
      status: res.status,
      verified: body.data?.verified ?? false,
      alreadyCaptured: body.data?.alreadyCaptured ?? false,
      ...(body.data?.reason !== undefined ? { reason: body.data.reason } : {}),
    };
  }

  it("creates an intent, verifies server-side, and captures against the sale", async () => {
    const a = await registerAndCreateBusiness(uniqueEmail(), `Intent A ${Date.now()}`);
    token = a.token;
    businessId = a.businessId;
    const saleId = await createDueSale(token, businessId, "Intent Product A", 200);

    const created = await createIntent(token, businessId, saleId, 150, uniqueKey("capture"));
    assert.equal(created.status, 201);
    assert.ok(created.intentId > 0);
    assert.match(created.gatewayUrl!, /payment\/success/);
    assert.equal(created.replayed, false);

    const verified = await verifyIntent(
      token,
      businessId,
      created.intentId,
      "MOCK-VALID-150",
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.verified, true);
    assert.equal(verified.alreadyCaptured, false);

    const sale = await saleRow(saleId);
    assert.equal(Number(sale.due_amount), 50);
    assert.equal(sale.payment_status, "partial");
    const intent = await intentRow(created.intentId);
    assert.equal(intent.status, "captured");
    assert.equal(intent.provider_txn_id, "MOCK-VALID-150");
    assert.ok(intent.captured_sale_payment_id);
  });

  it("replays the same intent for a repeated idempotency key (no second charge)", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product B", 100);
    const key = uniqueKey("replay");

    const first = await createIntent(token, businessId, saleId, 100, key);
    assert.equal(first.status, 201);

    const second = await createIntent(token, businessId, saleId, 100, key);
    assert.equal(second.status, 200); // replay → 200, not a new 201
    assert.equal(second.intentId, first.intentId);
    assert.equal(second.replayed, true);
  });

  it("keeps a callback that arrives before session initiation returns and starts only once",async t=>{
    const {mockProvider}=await import("../services/payments/mockProvider.js");
    const saleId=await createDueSale(token,businessId,"Early callback",77);
    const key=uniqueKey("early");
    let calls=0;
    let entered!:()=>void,finish!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const resume=new Promise<void>(resolve=>{finish=resolve;});
    t.mock.method(mockProvider,"initiateSession",async()=>{
      calls++;
      entered();
      await resume;
      return {sessionId:"early",gatewayUrl:"https://example.test/payment"};
    });
    const first=createIntent(token,businessId,saleId,77,key);
    await started;
    try {
      const replay=await createIntent(token,businessId,saleId,77,key);
      assert.equal(replay.replayed,true);
      assert.equal(replay.gatewayUrl,null);
      const [a,b]=await Promise.all([1,2].map(()=>verifyIntent(token,businessId,replay.intentId,"MOCK-VALID-77")));
      assert.deepEqual([a!.alreadyCaptured,b!.alreadyCaptured].sort(),[false,true]);
    } finally {finish();}
    const result=await first;
    assert.equal(calls,1);
    assert.equal(result.gatewayUrl,null);
    assert.equal((await intentRow(result.intentId)).status,"captured");
    assert.equal(Number((await saleRow(saleId)).due_amount),0);
  });

  it("keeps an unknown provider result pending and detects a changed invoice balance",async t=>{
    const {mockProvider}=await import("../services/payments/mockProvider.js");
    const {pool}=await import("../db/schema/index.js");
    const saleId=await createDueSale(token,businessId,"Unknown session",78);
    const key=uniqueKey("lost");
    const hook=t.mock.method(mockProvider,"initiateSession",async()=>{throw new Error("connection lost");});
    const intent=await createIntent(token,businessId,saleId,78,key);
    assert.equal((await intentRow(intent.intentId)).status,"pending");
    assert.equal((await createIntent(token,businessId,saleId,78,key)).intentId,intent.intentId);
    assert.equal(hook.mock.callCount(),1);
    const path="/api/sales/"+saleId+"/payment-intents";
    assert.equal((await api(token,businessId,"POST",path,intentBody(78,uniqueKey("new")))).status,409);
    const recover=async()=> (await (await api(token,businessId,"POST",path+"/recover")).json()).data;
    assert.equal((await recover()).intentId,intent.intentId);
    await pool.query("UPDATE sales SET due_amount=20 WHERE business_id=$1 AND id=$2",[businessId,saleId]);
    assert.equal((await verifyIntent(token,businessId,intent.intentId,"MOCK-VALID-78")).verified,false);
    assert.equal((await recover()).status,"review");
    assert.equal((await intentRow(intent.intentId)).captured_sale_payment_id,null);
    assert.equal(Number((await saleRow(saleId)).due_amount),20);
    const {listPaymentDiscrepancies}=await import("../modules/finance/paymentDiscrepancies.service.js");
    const review=await listPaymentDiscrepancies(businessId,null,{kind:"capture_mismatch",days:1,page:1});
    assert.ok(review.rows.some(r=>"intentId" in r && r.intentId===intent.intentId));
  });

  it("keeps the last poisha due and sends a confirmed but unpostable collection to review", async () => {
    const { pool } = await import("../db/schema/index.js");
    const saleId = await createDueSale(token, businessId, "Last poisha", 45);
    const path = "/api/sales/" + saleId + "/payment-intents";
    const excess = await api(token, businessId, "POST", path, intentBody(45.01, uniqueKey("excess")));
    assert.equal(excess.status, 400);
    const first = await createIntent(token, businessId, saleId, 44.99, uniqueKey("partial"));
    assert.ok((await verifyIntent(token, businessId, first.intentId, "MOCK-VALID-44.99")).verified);
    const partial = await saleRow(saleId);
    assert.equal(Number(partial.due_amount), 0.01);
    assert.equal(partial.payment_status, "partial");

    const last = await createIntent(token, businessId, saleId, 0.01, uniqueKey("last"));
    const constraint = "test_block_capture_" + last.intentId;
    await pool.query(`ALTER TABLE sale_payment_intents ADD CONSTRAINT ${constraint}
      CHECK (id <> ${last.intentId} OR status <> 'captured') NOT VALID`);
    try {
      const failed = await verifyIntent(token, businessId, last.intentId, "MOCK-VALID-0.01");
      assert.match(failed.reason ?? "", /settlement review/i);
    } finally {
      await pool.query("ALTER TABLE sale_payment_intents DROP CONSTRAINT " + constraint);
    }
    assert.deepEqual(await saleRow(saleId), partial);
    const row = await intentRow(last.intentId);
    assert.equal(row.provider_txn_id, "MOCK-VALID-0.01");
    assert.equal(row.captured_sale_payment_id, null);
    assert.equal((await verifyIntent(token, businessId, last.intentId, "MOCK-VALID-0.01")).verified, false);
    assert.equal((await pool.query("SELECT id FROM sale_payments WHERE sale_id=$1 AND amount=0.01", [saleId])).rowCount, 0);
  });

  it("double verification captures exactly once", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product C", 60);
    const created = await createIntent(token, businessId, saleId, 60, uniqueKey("dup"));
    assert.equal(created.status, 201);

    const first = await verifyIntent(token, businessId, created.intentId, "MOCK-VALID-60");
    assert.equal(first.verified, true);
    assert.equal(first.alreadyCaptured, false);

    const second = await verifyIntent(token, businessId, created.intentId, "MOCK-VALID-60");
    assert.equal(second.status, 200);
    assert.equal(second.verified, true);
    assert.equal(second.alreadyCaptured, true);

    const sale = await saleRow(saleId);
    assert.equal(Number(sale.due_amount), 0);
    assert.equal(sale.payment_status, "paid");
  });

  it("rejects amounts exceeding the outstanding due", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product D", 100);
    const res = await api(
      token,
      businessId,
      "POST",
      `/api/sales/${saleId}/payment-intents`,
      intentBody(300, uniqueKey("over")),
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as { message?: string };
    assert.match(body.message ?? "", /exceeds the outstanding due/);
  });

  it("fails the intent and leaves the sale untouched when the gateway invalidates", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product E", 80);
    const created = await createIntent(token, businessId, saleId, 80, uniqueKey("invalid"));
    assert.equal(created.status, 201);

    const verified = await verifyIntent(
      token,
      businessId,
      created.intentId,
      "NOT-A-VALID-VAL-ID",
    );
    assert.equal(verified.status, 409);
    assert.equal(verified.verified, false);

    const sale = await saleRow(saleId);
    assert.equal(Number(sale.due_amount), 80); // unchanged
    const intent = await intentRow(created.intentId);
    assert.equal(intent.status, "failed");
  });

  it("another business cannot verify or cancel a foreign intent (404, not 403)", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product F", 40);
    const created = await createIntent(token, businessId, saleId, 40, uniqueKey("foreign"));

    const b = await registerAndCreateBusiness(uniqueEmail(), `Intent Foreign ${Date.now()}`);
    const verifyRes = await api(
      b.token,
      b.businessId,
      "POST",
      `/api/sales/payment-intents/${created.intentId}/verify`,
      { valId: "MOCK-VALID-40" },
    );
    assert.equal(verifyRes.status, 404);
    const cancelRes = await api(
      b.token,
      b.businessId,
      "POST",
      `/api/sales/payment-intents/${created.intentId}/cancel`,
      {},
    );
    assert.equal(cancelRes.status, 404);
  });

  it("cancels a pending intent; a captured intent refuses cancellation", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product G", 30);
    const pending = await createIntent(token, businessId, saleId, 30, uniqueKey("cancel"));
    const cancelRes = await api(
      token,
      businessId,
      "POST",
      `/api/sales/payment-intents/${pending.intentId}/cancel`,
      {},
    );
    assert.equal(cancelRes.status, 200);
    assert.equal((await intentRow(pending.intentId)).status, "cancelled");

    // Captured intents are immutable.
    const capture = await createIntent(token, businessId, saleId, 30, uniqueKey("cancel2"));
    await verifyIntent(token, businessId, capture.intentId, "MOCK-VALID-30");
    const cancelCaptured = await api(
      token,
      businessId,
      "POST",
      `/api/sales/payment-intents/${capture.intentId}/cancel`,
      {},
    );
    assert.equal(cancelCaptured.status, 409);
  });

  it("S06 repeated IPNs and a late invalid callback leave one confirmed payment", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product H", 25);
    const key = uniqueKey("ipn");
    const created = await createIntent(token, businessId, saleId, 25, key);
    assert.equal(created.status, 201);

    // Gateways POST form-urlencoded; no Authorization header at all.
    const callback = (validation: string) => fetch(`${baseUrl}/api/sales/payment-intents/ipn`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tran_id: key, val_id: validation }).toString(),
    });
    const pair = await Promise.all([callback("MOCK-VALID-25"), callback("MOCK-VALID-25")]);
    assert.deepEqual(pair.map(r => r.status), [200, 200]);
    const accepted = await intentRow(created.intentId);
    assert.ok(accepted.captured_sale_payment_id);
    assert.equal((await callback("MOCK-INVALID")).status, 200);
    assert.equal((await callback("MOCK-VALID-25")).status, 200);

    const sale = await saleRow(saleId);
    assert.equal(Number(sale.due_amount), 0);
    assert.equal(sale.payment_status, "paid");
    const intent = await intentRow(created.intentId);
    assert.equal(intent.status, "captured");
    assert.deepEqual(intent, accepted);
    const { pool } = await import("../db/schema/index.js");
    const payments = await pool.query(
      "SELECT id,amount::float8 paid FROM sale_payments WHERE business_id=$1 AND sale_id=$2",
      [businessId, saleId],
    );
    assert.deepEqual(payments.rows, [{ id: accepted.captured_sale_payment_id, paid: 25 }]);
  });

  it("verifies by tran_id (the provider redirect path used by the POS return page)", async () => {
    const saleId = await createDueSale(token, businessId, "Intent Product I", 45);
    const key = uniqueKey("tran");
    const created = await createIntent(token, businessId, saleId, 45, key);
    assert.equal(created.status, 201);

    const verifyRes = await api(
      token,
      businessId,
      "POST",
      "/api/sales/payment-intents/verify",
      { tranId: key, valId: "MOCK-VALID-45" },
    );
    assert.equal(verifyRes.status, 200);
    const outcome = (await verifyRes.json()) as {
      data: { verified: boolean; alreadyCaptured: boolean };
    };
    assert.equal(outcome.data.verified, true);
    assert.equal(outcome.data.alreadyCaptured, false);

    const sale = await saleRow(saleId);
    assert.equal(Number(sale.due_amount), 0);
    assert.equal(sale.payment_status, "paid");

    // Replay by tranId is idempotent.
    const replay = await api(
      token,
      businessId,
      "POST",
      "/api/sales/payment-intents/verify",
      { tranId: key, valId: "MOCK-VALID-45" },
    );
    assert.equal(replay.status, 200);
    const replayBody = (await replay.json()) as {
      data: { verified: boolean; alreadyCaptured: boolean };
    };
    assert.equal(replayBody.data.verified, true);
    assert.equal(replayBody.data.alreadyCaptured, true);
  });

  it("an unknown tran_id in the IPN does not error the gateway", async () => {
    const ipnRes = await fetch(`${baseUrl}/api/sales/payment-intents/ipn`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        tran_id: "no-such-tran-id",
        val_id: "MOCK-VALID-1",
      }).toString(),
    });
    assert.equal(ipnRes.status, 200); // answered, state unchanged
  });

  it("holds stock for hosted card checkout and takes verified exceptions through finance review", async (t) => {
    const merchant = await registerAndCreateBusiness(uniqueEmail(), "Hosted Card Pilot");
    const sourceSale = await createDueSale(merchant.token, merchant.businessId, "Hosted card item", 100);
    const { pool } = await import("../db/schema/index.js");
    const { rows: [zone] } = await pool.query(
      `WITH storefront AS (
        INSERT INTO storefronts (business_id, name, subdomain, theme_id)
        VALUES ($1, 'Card delivery store', $2, 'fashion-aura') RETURNING id
      )
      INSERT INTO storefront_delivery_zones (storefront_id, name, areas, rate)
      SELECT id, 'Dhaka', '{Dhaka}', 30 FROM storefront RETURNING id`,
      [merchant.businessId, `card-zone-${merchant.businessId}`],
    );
    const { encryptSecret } = await import("../utils/encryption.js");
    const { env } = await import("../config/env.js");
    const variant = await pool.query<{ variant_id: number }>(
      "SELECT variant_id FROM sale_items WHERE sale_id = $1",
      [sourceSale],
    );
    await pool.query(
      "INSERT INTO payment_provider_configs (business_id, provider, credentials_encrypted) VALUES ($1, 'sslcommerz', $2)",
      [merchant.businessId, encryptSecret(JSON.stringify({ storeId: "test", storePassword: "test", posHostedCard: "true" }))],
    );

    const realFetch = globalThis.fetch;
    let loseResponse = false;
    let recoveringDue = false;
    let gatewayStarts = 0;
    let transactionId = "";
    let gatewayAmount = "100.00";
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "sandbox.sslcommerz.com") return realFetch(input, init);
      if (url.pathname === "/gwprocess/v4/api.php") {
        gatewayStarts += 1;
        const form = new URLSearchParams(String(init?.body));
        gatewayAmount = gatewayStarts === 1 ? "130.00" : "100.00";
        assert.equal(form.get("total_amount"), gatewayAmount);
        if (!recoveringDue) assert.equal(form.get("multi_card_name"), "mastercard,visacard,amexcard");
        transactionId = form.get("tran_id")!;
        if(loseResponse) throw new Error("Gateway accepted but the response was lost");
        return Response.json({ status: "SUCCESS", GatewayPageURL: "https://sandbox.sslcommerz.com/checkout" });
      }
      if (url.pathname === "/validator/api/merchantTransIDvalidationAPI.php") {
        if (recoveringDue) {
          assert.equal(url.searchParams.get("tran_id"), transactionId);
          return Response.json({ APIConnect: "DONE", element: [
            { tran_id: transactionId, status: "VALID", val_id: "verified-due" },
          ] });
        }
        if (loseResponse) return Response.json({ APIConnect: "DONE", element: [] });
        return Response.json({ APIConnect: "DONE", element: [{ tran_id: transactionId, status: "CANCEL" }] });
      }
      assert.equal(url.pathname, "/validator/api/validationserverAPI.php");
      const wrongTransaction = url.searchParams.get("val_id") === "wrong-transaction";
      return Response.json({
        val_id: url.searchParams.get("val_id") === "missing-reference" ? undefined : url.searchParams.get("val_id"),
        status: "VALID", tran_id: wrongTransaction ? "some-other-transaction" : transactionId,
        amount: url.searchParams.get("val_id") === "wrong-amount" ? "101.00" : gatewayAmount,
        currency: "BDT", card_brand: "VISA", risk_level: "0", bank_tran_id: `BANK${transactionId}`,
      });
    });

    const key = randomUUID();
    const path = `${baseUrl}/api/sales/card-checkout`;
    const start = (amount: number, checkoutId = key, quantity = 1) => fetch(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${merchant.token}`, "X-Business-Id": String(merchant.businessId),
        "Content-Type": "application/json", Origin: env.corsOrigins[0]!,
      },
      body: JSON.stringify({
        idempotencyKey: checkoutId, saleDate: new Date().toISOString(), customerId: null,
        payments: [{ method: "card", amount }], discount: null, vatPercent: 0,
        ...(checkoutId === key && {
          delivery: { zoneId: zone!.id, name: "Card delivery test", phone: "01700000001", address: "12/A Road, Dhaka" },
        }),
        items: [{ variantId: variant.rows[0]!.variant_id, quantity, unitPrice: 100, discount: null }],
      }),
    });
    const staleQuote = await start(100);
    assert.equal(staleQuote.status, 409, await staleQuote.text());
    const attempt = await start(130);
    assert.equal(attempt.status, 200, await attempt.clone().text());
    assert.equal((await attempt.json()).status, "pending");
    assert.equal((await start(130)).status, 200);
    const holdCount = async (id: string) => (await pool.query(
      "SELECT 1 FROM pos_card_stock_holds WHERE business_id = $1 AND checkout_id = $2",
      [merchant.businessId, id],
    )).rowCount;
    assert.equal(await holdCount(key), 1);
    assert.equal((await start(400, randomUUID(), 4)).status, 409);
    const blockedCash = await api(merchant.token, merchant.businessId, "POST", "/api/sales", {
      saleDate: new Date().toISOString(), customerId: null,
      payments: [{ method: "cash", amount: 400, tendered: 400 }], discount: null, vatPercent: 0,
      items: [{ variantId: variant.rows[0]!.variant_id, quantity: 4, unitPrice: 100, discount: null }],
    });
    assert.equal(blockedCash.status, 409);
    assert.equal((await blockedCash.json()).code, "POS_CARD_STOCK_HELD");
    assert.equal(gatewayStarts, 1);
    const callback = (validationId: string) => fetch(`${path}/callback`, {
      method: "POST",
      body: new URLSearchParams({ tran_id: transactionId, val_id: validationId }),
    });
    const findSales = (checkoutId = key) => pool.query<{ id: number }>(
      "SELECT id FROM sales WHERE business_id = $1 AND idempotency_key = $2",
      [merchant.businessId, checkoutId],
    );
    assert.equal((await callback("missing-reference")).status, 200);
    assert.equal((await findSales()).rows.length, 0);
    assert.equal((await callback("wrong-transaction")).status, 200);
    assert.equal((await findSales()).rows.length, 0);
    await pool.query("UPDATE storefront_delivery_zones SET rate = 50 WHERE id = $1", [zone!.id]);
    const [ipn, browserReturn] = await Promise.all([
      callback("verified"),
      fetch(`${path}/callback?tran=${transactionId}`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ tran_id: transactionId, val_id: "verified" }),
      }),
    ]);
    assert.equal(ipn.status, 200);
    assert.equal(browserReturn.status, 303);
    assert.equal(new URL(browserReturn.headers.get("location")!).searchParams.get("cardCheckout"), key);
    const { rows } = await findSales();
    assert.equal(rows.length, 1);
    assert.equal((await saleRow(rows[0]!.id)).payment_status, "paid");
    const shipping = await api(merchant.token, merchant.businessId, "GET", `/api/businesses/${merchant.businessId}/orders/${rows[0]!.id}`);
    assert.equal(shipping.status, 200);
    const { data: order } = await shipping.json();
    assert.equal(order.shippingAddress, "12/A Road, Dhaka");
    assert.equal(order.fulfillmentStatus, "confirmed");
    assert.equal(order.deliveryFee, 30);
    const payments = await pool.query(
      "SELECT reference FROM sale_payments WHERE sale_id = $1",
      [rows[0]!.id],
    );
    assert.deepEqual(payments.rows, [{ reference: `BANK${transactionId}` }]);
    const recovered = await api(merchant.token, merchant.businessId, "POST", `/api/sales/card-checkout/${key}/status`);
    assert.equal(recovered.status, 200);
    const recoveredCheckout = await recovered.json();
    assert.equal(recoveredCheckout.status, "completed");
    assert.equal(recoveredCheckout.receipt.deliveryFee, 30);
    assert.equal(recoveredCheckout.receipt.finalTotal, 130);
    assert.equal(await holdCount(key), 0);

    const expiredKey = randomUUID();
    assert.equal((await start(100, expiredKey)).status, 200);
    await pool.query("UPDATE pos_card_checkouts SET hold_expires_at = now() - interval '1 minute' WHERE business_id = $1 AND checkout_id = $2", [merchant.businessId, expiredKey]);
    await pool.query("UPDATE pos_card_stock_holds SET expires_at = now() - interval '1 minute' WHERE business_id = $1 AND checkout_id = $2", [merchant.businessId, expiredKey]);
    const { sweepExpiredCardHolds } = await import("../modules/sales/posCardStockHolds.js");
    await sweepExpiredCardHolds(new Date());
    assert.equal(await holdCount(expiredKey), 0);
    assert.equal((await callback("verified")).status, 200);
    assert.equal((await findSales(expiredKey)).rows.length, 0);

    const reviewPath = "/api/finance/card-checkout-reviews";
    const list = await api(merchant.token, merchant.businessId, "GET", reviewPath);
    assert.equal(list.status, 200);
    const review = (await list.json()).rows[0];
    assert.equal(review.checkoutId, expiredKey);
    assert.equal(review.reason, "hold_expired");
    assert.equal(review.providerAmount, 100);
    assert.equal("payload" in review, false);
    const otherMerchant = await registerAndCreateBusiness(uniqueEmail(), "Other Card Merchant");
    const foreign = await api(otherMerchant.token, otherMerchant.businessId, "POST", `${reviewPath}/${expiredKey}/retry`);
    assert.equal(foreign.status, 404);
    const retried = await api(merchant.token, merchant.businessId, "POST", `${reviewPath}/${expiredKey}/retry`);
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.equal((await retried.json()).status, "completed");
    assert.equal((await findSales(expiredKey)).rows.length, 1);
    assert.equal(gatewayStarts, 2);

    const cancelledKey = randomUUID();
    assert.equal((await start(100, cancelledKey)).status, 200);
    assert.equal(await holdCount(cancelledKey), 1);
    const cancelIpn = await fetch(`${path}/callback`, {
      method: "POST",
      body: new URLSearchParams({ tran_id: transactionId, status: "CANCEL" }),
    });
    assert.equal(cancelIpn.status, 200);
    assert.equal(await holdCount(cancelledKey), 0);
    const cancelled = await api(merchant.token, merchant.businessId, "POST", `/api/sales/card-checkout/${cancelledKey}/status`);
    assert.equal((await cancelled.json()).status, "cancelled");

    const refundKey = randomUUID();
    assert.equal((await start(100, refundKey)).status, 200);
    assert.equal((await callback("wrong-amount")).status, 200);
    assert.equal(await holdCount(refundKey), 0);
    const refund = await api(merchant.token, merchant.businessId, "POST", `${reviewPath}/${refundKey}/external-refund`, {
      reference: "EXTERNAL-REFUND-1", note: "Full refund confirmed in the merchant portal",
    });
    assert.equal(refund.status, 200);
    assert.equal((await callback("verified")).status, 200);
    assert.equal((await findSales(refundKey)).rows.length, 0);
    const history = await api(merchant.token, merchant.businessId, "GET", `${reviewPath}?view=resolved`);
    const historyRows = (await history.json()).rows;
    loseResponse=true;
    const lostKey=randomUUID();
    assert.equal((await (await start(100,lostKey)).json()).status,"pending");
    const starts=gatewayStarts;
    await pool.query("UPDATE pos_card_checkouts SET created_at=now()-interval '2 minutes' WHERE checkout_id=$1",[lostKey]);
    assert.equal((await (await start(100,lostKey)).json()).status,"pending");
    assert.equal(gatewayStarts,starts);
    const unknown=await api(merchant.token,merchant.businessId,"POST","/api/sales/card-checkout/"+lostKey+"/status");
    assert.equal((await unknown.json()).status,"pending");
    assert.equal(await holdCount(lostKey),1);
    await Promise.all([callback("confirmed-late"),callback("confirmed-late")]);
    assert.equal((await findSales(lostKey)).rowCount,1);
    assert.equal(await holdCount(lostKey), 0);

    // No redirect or IPN arrives. Recover the invoice by the persisted
    // merchant reference and race two status checks against one another.
    recoveringDue = true;
    const duePath = "/api/sales/" + sourceSale + "/payment-intents";
    const post = (url: string, body?: object) => api(merchant.token, merchant.businessId, "POST", url, body);
    const dueKey = uniqueKey("recover");
    const pending = await post(duePath, { ...intentBody(100, dueKey), provider: "sslcommerz", method: "card" });
    const dueIntent = (await pending.json()).data;
    assert.equal(dueIntent.status, "pending");
    assert.equal(transactionId, dueKey);
    const checks = await Promise.all([post(duePath + "/recover"), post(duePath + "/recover")]);
    for (const check of checks) assert.equal(check.status, 200);
    const captured = await intentRow(dueIntent.intentId);
    assert.equal(captured.status, "captured");
    assert.equal(captured.provider_txn_id, "BANK" + dueKey);
    assert.equal(Number((await saleRow(sourceSale)).due_amount), 0);
    assert.equal((await pool.query("SELECT id FROM sale_payments WHERE sale_id=$1 AND reference=$2",
      [sourceSale, captured.provider_txn_id])).rowCount, 1);
    assert.equal(gatewayStarts, starts + 1);
    assert.equal(historyRows.find((row: { checkoutId: string }) => row.checkoutId === refundKey)?.status, "refunded");
    assert.equal(historyRows.find((row: { checkoutId: string }) => row.checkoutId === expiredKey)?.status, "completed");
  });

  it("verifies native Bangla QR invoices and sends late captures to the shared review", async (t) => {
    const merchant = await registerAndCreateBusiness(uniqueEmail(), "Bangla QR Pilot");
    const activation = await api(merchant.token, merchant.businessId, "POST", "/api/finance/activation", {
      accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 1 }],
    });
    assert.equal(activation.status, 201, await activation.text());
    const sourceSale = await createDueSale(merchant.token, merchant.businessId, "Bangla QR item", 100);
    const { pool } = await import("../db/schema/index.js");
    const { encryptSecret } = await import("../utils/encryption.js");
    const { env } = await import("../config/env.js");
    const { rows: variants } = await pool.query<{ variant_id: number }>(
      "SELECT variant_id FROM sale_items WHERE sale_id = $1", [sourceSale],
    );
    const credentials = {
      storeId: "test", storePassword: "test", posBanglaQrEnabled: "true",
      posBanglaQrInvoiceRefer: "TEST-BANGLA-QR", posCheckoutPhone: "01700000000",
      posCheckoutEmail: "qr@example.test",
    };
    await pool.query(
      "INSERT INTO payment_provider_configs (business_id, provider, credentials_encrypted) VALUES ($1, 'sslcommerz', $2)",
      [merchant.businessId, encryptSecret(JSON.stringify(credentials))],
    );

    const makeQr = (amount: string) => `000201010212530305054${String(amount.length).padStart(2, "0")}${amount}5802BD63049D32`;
    const realFetch = globalThis.fetch;
    let transactionId = "";
    let invoiceId = "";
    let invoiceCount = 0;
    let completed = false;
    let correctAmount = false;
    let wrongInvoice = false;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "sandbox.sslcommerz.com") return realFetch(input, init);
      const form = new URLSearchParams(String(init?.body));
      if (url.pathname === "/gwprocess/v4/invoice.php") {
        assert.equal(form.get("refer"), credentials.posBanglaQrInvoiceRefer);
        assert.equal(form.get("total_amount"), "100.00");
        assert.equal(form.get("currency"), "BDT");
        assert.equal(form.get("is_bangla_qr_enabled"), "YES");
        assert.equal(form.get("ipn_url")?.endsWith("/api/sales/card-checkout/callback"), true);
        transactionId = form.get("tran_id")!;
        invoiceId = `TEST-QR-${++invoiceCount}`;
        return Response.json({
          status: "success", invoice_refer: credentials.posBanglaQrInvoiceRefer, invoice_id: invoiceId,
          qr_image_pay_url: "https://sandbox.sslcommerz.com/hosted-payment-link",
          bangla_qr_code: makeQr(correctAmount ? "100.00" : "99.00"),
        });
      }
      if (url.pathname === "/validator/api/v4/") {
        assert.equal(form.get("action"), "invoicePaymentStatus");
        assert.equal(form.get("invoice_id"), invoiceId);
        return Response.json({
          APIConnect: "DONE", status: "success", refer: credentials.posBanglaQrInvoiceRefer,
          invoice_id: wrongInvoice ? "ANOTHER-INVOICE" : invoiceId,
          payment_status: completed ? "VALID" : "PENDING",
          transaction: completed ? [{ status: "VALID", tran_id: transactionId, val_id: "QR-VALID" }] : [],
        });
      }
      assert.equal(url.pathname, "/validator/api/validationserverAPI.php");
      return Response.json({
        status: "VALID",
        tran_id: url.searchParams.get("val_id") === "OTHER-TRANSACTION" ? "another-txn" : transactionId,
        val_id: "QR-VALID", amount: "100.00", currency: "BDT", risk_level: "0",
        card_brand: "MOBILE BANKING", bank_tran_id: `BANK${transactionId}`,
      });
    });

    const path = "/api/sales/card-checkout";
    const availability = await api(merchant.token, merchant.businessId, "GET", path);
    assert.deepEqual(await availability.json(), { enabled: false, banglaQr: true });
    const start = (key: string) => fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${merchant.token}`, "X-Business-Id": String(merchant.businessId),
        "Content-Type": "application/json", Origin: env.corsOrigins[0]!,
      },
      body: JSON.stringify({
        idempotencyKey: key, saleDate: new Date().toISOString(), customerId: null,
        payments: [{ method: "bangla_qr", amount: 100 }], discount: null, vatPercent: 0,
        items: [{ variantId: variants[0]!.variant_id, quantity: 1, unitPrice: 100, discount: null }],
      }),
    });
    const refresh = async (key: string) => {
      const response = await api(merchant.token, merchant.businessId, "POST", `${path}/${key}/status`);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const notify = (validationId: string) => fetch(`${baseUrl}${path}/callback`, {
      method: "POST", body: new URLSearchParams({ tran_id: transactionId, val_id: validationId }),
    });
    const badQrKey = randomUUID();
    const failed = await start(badQrKey);
    assert.equal(failed.status, 200);
    const badQr = await failed.json();
    assert.equal(badQr.status, "failed");
    assert.equal(badQr.qrPayload, null);
    assert.equal((await pool.query("SELECT 1 FROM pos_card_stock_holds WHERE checkout_id = $1", [badQrKey])).rowCount, 0);

    correctAmount = true;
    const key = randomUUID();
    const started = await start(key);
    assert.equal(started.status, 200, await started.clone().text());
    const pending = await started.json();
    assert.equal(pending.status, "pending");
    assert.equal(pending.qrPayload, makeQr("100.00"));
    assert.equal(pending.gatewayUrl, null);
    assert.equal((await pool.query("SELECT 1 FROM pos_card_stock_holds WHERE checkout_id = $1", [key])).rowCount, 1);
    assert.equal((await notify("OTHER-TRANSACTION")).status, 200);
    assert.equal((await refresh(key)).status, "pending");
    completed = wrongInvoice = true;
    assert.equal((await refresh(key)).status, "pending");
    wrongInvoice = false;
    // Invoice polling and a concurrent IPN share the same transactional
    // finalization and cannot create two sales from the same payment.
    const [, notification] = await Promise.all([refresh(key), notify("QR-VALID")]);
    assert.equal(notification.status, 200);
    const status = await refresh(key);
    assert.equal(status.status, "completed");
    assert.equal(status.qrPayload, null);
    const capture = await pool.query(
      "SELECT method, provider_txn_id, provider_session_id FROM sale_payment_intents WHERE business_id = $1 AND idempotency_key = $2",
      [merchant.businessId, transactionId],
    );
    assert.deepEqual(capture.rows, [{ method: "bangla_qr", provider_txn_id: `BANK${transactionId}`, provider_session_id: invoiceId }]);
    const clearing = await pool.query(
      `SELECT account.code, line.debit::text FROM pos_card_checkouts checkout
       JOIN journal_entries entry ON entry.business_id = checkout.business_id AND entry.source_id = checkout.sale_id
       JOIN journal_entry_lines line ON line.entry_id = entry.id
       JOIN chart_of_accounts account ON account.id = line.account_id
       WHERE checkout.business_id = $1 AND checkout.checkout_id = $2 AND entry.source_type = 'sale'
         AND line.description = 'Sale payment (bangla_qr)'`,
      [merchant.businessId, key],
    );
    assert.deepEqual(clearing.rows, [{ code: "1048-SSL", debit: "100.00" }]);
    assert.equal((await pool.query("SELECT 1 FROM pos_card_stock_holds WHERE checkout_id = $1", [key])).rowCount, 0);

    const lateKey = randomUUID();
    assert.equal((await start(lateKey)).status, 200);
    await pool.query("UPDATE pos_card_checkouts SET hold_expires_at = now() - interval '1 minute' WHERE checkout_id = $1", [lateKey]);
    await pool.query("UPDATE pos_card_stock_holds SET expires_at = now() - interval '1 minute' WHERE checkout_id = $1", [lateKey]);
    const late = await refresh(lateKey);
    assert.equal(late.status, "review");
    assert.equal(late.qrPayload, null);
    const review = await api(merchant.token, merchant.businessId, "GET", "/api/finance/card-checkout-reviews");
    assert.equal(review.status, 200);
    const [reviewItem] = (await review.json()).rows;
    assert.equal(reviewItem.checkoutId, lateKey);
    assert.equal(reviewItem.reason, "hold_expired");
    assert.equal(reviewItem.paymentMethod, "bangla_qr");
    assert.equal(reviewItem.providerInvoiceId, invoiceId);
  });

  it("reconciles settlement events from mapped workbooks and posts approved split deposits once", async () => {
    const merchant = await registerAndCreateBusiness(uniqueEmail(), "SSLCommerz Payout Merchant");
    const { db, pool } = await import("../db/schema/index.js");
    const { postDueCollectionLedgerEntry, postRefundLedgerEntry } = await import("../modules/sales/sales.ledger.js");
    const { ensureOpenPeriodInTx } = await import("../services/ledger.js");
    const { businessId } = merchant;
    const activation = await api(merchant.token, businessId, "POST", "/api/finance/activation", {
      accounts: [{ name: "Merchant Bank", type: "bank", openingBalance: 0 }, { name: "Second Bank", type: "bank", openingBalance: 0 }],
      inventoryValue: 1,
    });
    assert.equal(activation.status, 201, await activation.text());
    const cardSale = await createDueSale(merchant.token, merchant.businessId, "Card settlement item", 1000);
    const qrSale = await createDueSale(merchant.token, merchant.businessId, "QR settlement item", 500);
    async function seedCapture(saleId: number, method: "card" | "bangla_qr", amount: number, merchantRef: string, bankRef: string) {
      const { rows } = await pool.query<{ id: number }>(
        "INSERT INTO sale_payments (business_id, sale_id, amount, payment_method, reference) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [merchant.businessId, saleId, amount, method, bankRef],
      );
      await pool.query(
        "INSERT INTO sale_payment_intents (business_id, sale_id, provider, method, amount, idempotency_key, status, provider_txn_id, captured_sale_payment_id) VALUES ($1,$2,'sslcommerz',$3,$4,$5,'captured',$6,$7)",
        [merchant.businessId, saleId, method, amount, merchantRef, bankRef, rows[0]!.id],
      );
      await pool.query("UPDATE sales SET due_amount = 0, payment_status = 'paid' WHERE business_id = $1 AND id = $2", [merchant.businessId, saleId]);
      return rows[0]!.id;
    }
    const cardPayment = await seedCapture(cardSale, "card", 1000, "CARD-GATEWAY-01", "CARD-BANK-01");
    const qrPayment = await seedCapture(qrSale, "bangla_qr", 500, "QR-GATEWAY-01", "QR-BANK-01");
    const refund = await pool.query<{ id: number }>(
      "INSERT INTO sale_refunds (business_id, sale_id, refund_total, refund_method, provider_refund_id) VALUES ($1,$2,100,'original_payment','REFUND-01') RETURNING id",
      [merchant.businessId, cardSale],
    );
    await db.transaction(async (tx) => {
      await postDueCollectionLedgerEntry(tx, {
        businessId, paymentId: cardPayment, amount: 1000, method: "card", locationId: null, actorUserId: null,
      });
      await postRefundLedgerEntry(tx, {
        businessId, saleId: cardSale, refundId: refund.rows[0]!.id, refundTotal: 100, cashOut: 0,
        nonCashMethod: "original_payment", restockedCost: 0, locationId: null, actorUserId: null,
      });
    });

    const path = "/api/finance/sslcommerz-payouts";
    const settlementHeader = "payout_reference,type,reference,gross_bdt,fee_bdt,currency";
    const eventHeader = `${settlementHeader},related_reference`;
    const depositHeader = "payout_reference,deposit_reference,amount_bdt,deposit_date,currency";
    const importFile = (kind: "settlement" | "deposit", csv: string) => api(merchant.token, merchant.businessId, "POST", `${path}/imports`, {
      kind, filename: `${kind}.csv`, csv,
    });
    const listPayouts = async () => {
      const res = await api(merchant.token, merchant.businessId, "GET", path);
      assert.equal(res.status, 200);
      return (await res.json()).rows as { id: number; reference: string; status: string }[];
    };
    const detail = async (id: number) => {
      const res = await api(merchant.token, merchant.businessId, "GET", `${path}/${id}`);
      assert.equal(res.status, 200);
      return res.json();
    };
    const settlementRows = [
      "PAYOUT-01,payment,CARD-BANK-01,1000.00,20.00,BDT,",
      "PAYOUT-01,payment,QR-GATEWAY-01,500.00,10.00,BDT,",
      "PAYOUT-01,refund,REFUND-01,100.00,0.00,BDT,",
      "PAYOUT-01,fee,BATCH-FEE-01,0.00,5.00,BDT,",
      "PAYOUT-01,adjustment_debit,ADJ-01,30.00,0.00,BDT,",
      "PAYOUT-01,adjustment_credit,ADJ-02,10.00,0.00,BDT,",
      "PAYOUT-01,chargeback,CB-01,100.00,0.00,BDT,CARD-GATEWAY-01",
      "PAYOUT-01,chargeback_reversal,REV-01,25.00,0.00,BDT,CB-01",
    ];

    assert.equal((await importFile("settlement", `${settlementHeader}\nPAYOUT-01,payment,CARD-BANK-01,1000,0,"BDT`)).status, 400);
    assert.equal((await importFile("deposit", `${depositHeader}\nPAYOUT-01,DEPOSIT-01,1365,2026-12-08,USD`)).status, 400);
    assert.deepEqual(await listPayouts(), []);
    assert.equal((await importFile("deposit", `${depositHeader}\nPAYOUT-01,DEPOSIT-01,600.00,2026-11-30,BDT`)).status, 201);
    const [unmatched] = await listPayouts();
    assert.equal(unmatched?.status, "awaiting_settlement");
    const { default: ExcelJS } = await import("exceljs-community");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Settlement details");
    sheet.addRow(["Merchant settlement report"]);
    const headers = ["Settlement ID", "Transaction Type", "Bank Transaction ID", "Refund ID", "Transaction Amount", "Merchant Fee", "Currency", "Customer", "Chargeback Ref Id", "Original ID"];
    sheet.addRows([
      headers,
      ["PAYOUT-01", "Sale", "CARD-BANK-01", "", "1,000.00", 20, "BDT", "private customer detail"],
      ["PAYOUT-01", "Capture", "QR-GATEWAY-01", "", 500, 10, "BDT"],
      ["PAYOUT-01", "Refund", "CARD-BANK-01", "REFUND-01", -100, 0, "BDT"],
      ["PAYOUT-01", "Fee", "BATCH-FEE-01", "", "", 5, "BDT"],
      ["PAYOUT-01", "Adjustment", "ADJ-01", "", -30, 0, "BDT"],
      ["PAYOUT-01", "Credit Adjustment", "ADJ-02", "", 10, 0, "BDT"],
      ["PAYOUT-01", "Charge Back", "", "", -100, 0, "BDT", "", "CB-01", "CARD-GATEWAY-01"],
      ["PAYOUT-01", "Chargeback Reversal", "REV-01", "", 25, 0, "BDT", "", "", "CB-01"],
      ["Total"],
    ]);
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
    const native = (mapping?: object) => {
      const params = new URLSearchParams({ filename: "settlement.xlsx", headerRow: "2", lastRow: "10", worksheet: sheet.name });
      if (mapping) params.set("mapping", JSON.stringify(mapping));
      return fetch(`${baseUrl}${path}/native-settlement?${params}`, {
        method: "POST", body: bytes, headers: {
          "Content-Type": "application/octet-stream", Authorization: `Bearer ${merchant.token}`, "X-Business-Id": String(businessId),
        },
      });
    };
    const preview = await native();
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.deepEqual((await preview.json()).headers, headers);
    const mapping = { payout: headers[0], type: headers[1], reference: headers[2], refundReference: headers[3], gross: headers[4], fee: headers[5], currency: headers[6],
      chargebackReference: headers[8], relatedReference: headers[9] };
    assert.equal((await native({ ...mapping, gross: headers[5] })).status, 400);
    const uploads = await Promise.all([native(mapping), native(mapping)]);
    assert.deepEqual(uploads.map((res) => res.status).sort(), [200, 201]);
    const source = await pool.query("SELECT csv_text FROM sslcommerz_payout_imports WHERE business_id = $1 AND kind = 'settlement'", [businessId]);
    assert.doesNotMatch(source.rows[0]!.csv_text, /Customer|private customer detail/);

    const payoutId = unmatched!.id;
    const action = (id: number, operation: string, body?: unknown) => api(merchant.token, businessId, "POST", `${path}/${id}/${operation}`, body);
    assert.equal((await detail(payoutId)).status, "partial_deposit");
    const calendarPath = "/api/finance/calendar?kind=settlement&from=2026-11-30&to=2026-12-08";
    const calendar = () => api(merchant.token,businessId,"GET",calendarPath);
    const scheduled = await api(merchant.token,businessId,"PATCH",`/api/finance/calendar/settlement/${payoutId}/due-date`,
      { dueDate: "2026-12-08", evidence: "Provider remittance notice" });
    assert.equal(scheduled.status,200,await scheduled.clone().text());
    const openSchedule = await calendar();
    assert.equal(openSchedule.status,200,await openSchedule.clone().text());
    const beforeDeposit = (await openSchedule.json()).dated.filter((row: { sourceId: number }) => row.sourceId === payoutId);
    assert.deepEqual(beforeDeposit.map((row: { remaining: string }) => row.remaining), ["600.00","670.00"]);
    assert.equal((await action(payoutId, "approval", { approved: true })).status, 409);
    const split = `${depositHeader}\nPAYOUT-01,DEPOSIT-01,600.00,2026-11-30,BDT\nPAYOUT-01,DEPOSIT-02,670.00,2026-12-08,BDT`;
    assert.equal((await importFile("deposit", split)).status, 201);
    assert.equal((await importFile("deposit", split)).status, 200);
    const afterDeposit = (await (await calendar()).json()).dated.filter((row: { sourceId: number }) => row.sourceId === payoutId);
    assert.equal(afterDeposit.length,2);
    assert.ok(afterDeposit.every((row: { id: string }) => row.id.startsWith("settlement:deposit:")));
    const reconciled = await detail(payoutId);
    assert.equal(reconciled.status, "matched");
    assert.equal(reconciled.paymentsPoisha, 150_000);
    assert.equal(reconciled.refundsPoisha, 10_000);
    assert.equal(reconciled.feesPoisha, 3_500);
    assert.equal(reconciled.adjustmentDebitsPoisha, 3_000);
    assert.equal(reconciled.adjustmentCreditsPoisha, 1_000);
    assert.equal(reconciled.chargebacksPoisha, 10_000);
    assert.equal(reconciled.recoveriesPoisha, 2_500);
    assert.equal(reconciled.expectedPoisha, 127_000);
    assert.equal(reconciled.depositPoisha, 127_000);
    assert.equal(reconciled.differencePoisha, 0);
    assert.deepEqual(reconciled.deposits.map((deposit: { amountPoisha: number }) => deposit.amountPoisha), [60_000, 67_000]);
    assert.deepEqual(reconciled.lines.map((line: { matchStatus: string }) => line.matchStatus),
      ["matched", "matched", "matched", "reported_fee", "reported_adjustment", "reported_adjustment", "matched", "matched"]);
    assert.equal(reconciled.lines[6].saleId, cardSale);
    assert.equal(reconciled.lines[7].relatedReference, "CB-01");
    const reordered = await importFile("settlement", [eventHeader, ...settlementRows.toReversed()].join("\n"));
    assert.equal((await reordered.json()).unchangedPayouts, 1);
    assert.equal((await importFile("settlement", `${settlementHeader}\nPAYOUT-01,payment,CARD-BANK-01,999.00,20.00,BDT`)).status, 409);
    assert.equal((await importFile("deposit", `${depositHeader}\nPAYOUT-02,DEPOSIT-01,1365.00,2026-12-08,BDT`)).status, 409);
    assert.equal((await importFile("settlement", `${eventHeader}\nDUP-CB,chargeback,CB-01,1.00,0.00,BDT,CARD-BANK-01`)).status, 409);
    assert.equal((await importFile("settlement", `${eventHeader}\nDUP-CB,adjustment_debit,ADJ-01,1.00,0.00,BDT,`)).status, 409);
    assert.equal((await importFile("settlement", `${eventHeader}\nBAD-CB,chargeback,CB-02,1.00,0.00,BDT,`)).status, 400);
    assert.equal((await importFile("settlement", `${eventHeader}\nRECOVERY-01,chargeback_reversal,REV-02,40.00,0.00,BDT,CB-01`)).status, 201);
    assert.equal((await importFile("deposit", `${depositHeader}\nRECOVERY-01,RECOVERY-BANK,40.00,2026-12-08,BDT`)).status, 201);
    const recovery = (await listPayouts()).find((row) => row.reference === "RECOVERY-01")!;
    assert.equal((await detail(recovery.id)).lines[0].matchStatus, "missing");
    assert.equal((await action(recovery.id, "approval", { approved: true })).status, 409);

    const postingAccounts = await api(merchant.token, businessId, "GET", `${path}/posting-accounts`);
    assert.equal(postingAccounts.status, 200);
    const [bank, secondBank] = await postingAccounts.json();
    assert.equal(bank?.name, "Merchant Bank");
    assert.equal(secondBank?.name, "Second Bank");
    const assignment = reconciled.deposits.map((deposit: { id: number }, i: number) => ({ depositId: deposit.id, bankAccountId: i === 0 ? bank.id : secondBank.id }));
    const post = () => action(payoutId, "post", { deposits: assignment });
    assert.equal((await post()).status, 409);
    assert.equal((await action(payoutId, "approval", { approved: true })).status, 200);
    assert.ok((await detail(payoutId)).approvedBy);
    assert.equal((await importFile("deposit", `${depositHeader}\nPAYOUT-01,DEPOSIT-03,1.00,2026-12-08,BDT`)).status, 409);
    assert.equal((await action(payoutId, "post", { deposits: assignment.slice(0, 1) })).status, 409);
    assert.equal((await action(payoutId, "rematch")).status, 409);
    assert.equal((await action(payoutId, "approval", { approved: false })).status, 200);
    assert.equal((await action(payoutId, "rematch")).status, 200);
    const approvals = await Promise.all([action(payoutId, "approval", { approved: true }), action(payoutId, "approval", { approved: true })]);
    assert.deepEqual(approvals.map((res) => res.status), [200, 200]);
    const missingJournal = await post();
    assert.equal(missingJournal.status, 409);
    assert.match(await missingJournal.text(), /Cannot verify the original ledger line/);
    assert.equal((await detail(payoutId)).postedJournalId, null);

    await db.transaction((tx) => postDueCollectionLedgerEntry(tx, {
      businessId, paymentId: qrPayment, amount: 500, method: "bangla_qr", sslcommerzClearing: true,
      locationId: null, actorUserId: null,
    }));
    const period = await db.transaction((tx) => ensureOpenPeriodInTx(tx, businessId, "2026-12-08"));
    const periodPath = `/api/finance/periods/${period.id}`;
    assert.equal((await api(merchant.token, businessId, "POST", `${periodPath}/close`)).status, 200);
    const blocked = await post();
    assert.equal(blocked.status, 409);
    assert.match(await blocked.text(), /Accounting period 2026-12 is closed/);
    assert.equal((await pool.query("SELECT 1 FROM journal_entries WHERE business_id = $1 AND source_type = 'sslcommerz_payout' AND source_id = $2", [businessId, payoutId])).rowCount, 0);
    assert.equal((await api(merchant.token, businessId, "POST", `${periodPath}/reopen`)).status, 200);
    const postings = await Promise.all([post(), post()]);
    const posted = await Promise.all(postings.map(async (res) => {
      assert.equal(res.status, 200, await res.clone().text());
      return res.json();
    }));
    const journalId = posted[0].postedJournalId;
    assert.ok(journalId);
    assert.equal(posted[1].postedJournalId, journalId);
    assert.equal((await action(payoutId, "approval", { approved: false })).status, 409);
    const journal = await pool.query(
      `SELECT j.id, j.entry_date::text, d.bank_account_id FROM journal_entries j
       JOIN sslcommerz_payout_deposits d ON d.journal_id = j.id AND d.business_id = j.business_id
       WHERE d.business_id = $1 AND d.payout_id = $2 ORDER BY j.entry_date`, [businessId, payoutId],
    );
    assert.deepEqual(journal.rows, [
      { id: journalId, entry_date: "2026-11-30", bank_account_id: bank.id },
      { id: posted[0].deposits[1].journalId, entry_date: "2026-12-08", bank_account_id: secondBank.id },
    ]);
    assert.deepEqual(posted[1].deposits, posted[0].deposits);
    const completedSchedule = (await (await calendar()).json()).dated.filter((row: { sourceId: number }) => row.sourceId===payoutId);
    assert.equal(completedSchedule.length,2);
    assert.ok(completedSchedule.every((row: { status: string; remaining: string }) => row.status==="settled" && Number(row.remaining)===0));
    const scopedSchedule = await api(merchant.token,businessId,"GET",`${calendarPath}&paymentAccountId=${secondBank.id}`);
    assert.deepEqual((await scopedSchedule.json()).dated.map((row: { applied: string }) => row.applied),["670.00"]);
    const balances = await pool.query(
      `SELECT coa.id, coa.code, SUM(line.debit - line.credit)::text AS net FROM journal_entry_lines line
       JOIN chart_of_accounts coa ON coa.id = line.account_id
       JOIN journal_entries entry ON entry.id = line.entry_id
       WHERE line.business_id = $1 AND entry.status = 'posted'
         AND (coa.code IN ('1048-SSL', '1049-SSL', '5080', '5081-SSL')
           OR coa.id IN (SELECT gl_account_id FROM payment_accounts WHERE business_id=$1 AND id IN ($2,$3)))
       GROUP BY coa.id ORDER BY coa.code`,
      [businessId, bank.id, secondBank.id],
    );
    assert.equal(Number(balances.rows.find((row) => row.code === "1048-SSL")?.net), 0);
    assert.equal(Number(balances.rows.find((row) => row.code === "5080")?.net), 35);
    assert.equal(Number(balances.rows.find((row) => row.code === "1049-SSL")?.net), 20);
    assert.equal(Number(balances.rows.find((row) => row.code === "5081-SSL")?.net), 75);
    const bankLedgers = await pool.query("SELECT id, gl_account_id FROM payment_accounts WHERE business_id=$1 AND id IN ($2,$3)",
      [businessId,bank.id,secondBank.id]);
    for (const [accountId, amount] of [[bank.id,600],[secondBank.id,670]]) {
      const ledgerId = bankLedgers.rows.find((row) => row.id===accountId)?.gl_account_id;
      assert.equal(Number(balances.rows.find((row) => row.id===ledgerId)?.net),amount);
    }
    const audit = await pool.query(
      `SELECT action FROM audit_log WHERE business_id = $1 AND entity_type = 'sslcommerz_payout' AND entity_id = $2
       AND action IN ('finance.sslcommerz_payout_approved', 'finance.sslcommerz_payout_approval_reopened', 'finance.sslcommerz_payout_posted') ORDER BY id`,
      [businessId, payoutId],
    );
    assert.deepEqual(audit.rows.map((row) => row.action), [
      "finance.sslcommerz_payout_approved", "finance.sslcommerz_payout_approval_reopened",
      "finance.sslcommerz_payout_approved", "finance.sslcommerz_payout_posted",
    ]);
    assert.equal((await action(recovery.id, "rematch")).status, 200);
    assert.equal((await detail(recovery.id)).status, "matched");
    assert.equal((await action(recovery.id, "approval", { approved: true })).status, 200);
    const recoveryPosting = await action(recovery.id, "post", { bankAccountId: bank.id });
    assert.equal(recoveryPosting.status, 200);
    const recoveryJournal = (await recoveryPosting.json()).postedJournalId;
    assert.equal((await importFile("settlement", `${eventHeader}\nEXCESS-REV,chargeback_reversal,REV-03,36.00,0.00,BDT,CB-01`)).status, 201);
    const excess = (await listPayouts()).find((row) => row.reference === "EXCESS-REV")!;
    assert.equal((await detail(excess.id)).lines[0].matchStatus, "amount_mismatch");
    assert.equal((await detail(excess.id)).lines[0].localPoisha, 3_500);
    assert.equal((await importFile("settlement", `${eventHeader}\nEXCESS-CB,chargeback,CB-03,901.00,0.00,BDT,CARD-BANK-01`)).status, 201);
    const excessCharge = (await listPayouts()).find((row) => row.reference === "EXCESS-CB")!;
    assert.equal((await detail(excessCharge.id)).lines[0].localPoisha, 90_000);
    assert.equal((await detail(excessCharge.id)).lines[0].matchStatus, "amount_mismatch");
    const reverse = (id: number) => api(merchant.token, businessId, "POST", `/api/finance/journal-entries/${id}/reverse`, { reason: "Test correction" });
    assert.equal((await reverse(journalId)).status, 409);
    assert.equal((await reverse(recoveryJournal)).status, 201);
    const reversed = await reverse(journalId);
    assert.equal(reversed.status, 201, await reversed.text());
    const afterReversal = await post();
    assert.equal(afterReversal.status, 200);
    assert.equal((await afterReversal.json()).postedJournalId, journalId);

    assert.equal((await importFile("settlement", `${settlementHeader}\nPAYOUT-02,payment,CARD-GATEWAY-01,1000.00,0.00,BDT`)).status, 201);
    const duplicate = (await listPayouts()).find((row) => row.reference === "PAYOUT-02")!;
    assert.equal((await detail(duplicate.id)).lines[0].matchStatus, "duplicate");

    const lateSale = await createDueSale(merchant.token, merchant.businessId, "Late match settlement item", 80);
    assert.equal((await importFile("settlement", `${settlementHeader}\nPAYOUT-03,payment,LATE-BANK-01,80.00,2.00,BDT`)).status, 201);
    const late = (await listPayouts()).find((row) => row.reference === "PAYOUT-03")!;
    assert.equal((await detail(late.id)).lines[0].matchStatus, "missing");
    await seedCapture(lateSale, "bangla_qr", 80, "LATE-GATEWAY-01", "LATE-BANK-01");
    const retried = await api(merchant.token, merchant.businessId, "POST", `${path}/${late.id}/rematch`);
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).status, "awaiting_deposit");
    assert.equal((await importFile("deposit", `${depositHeader}\nPAYOUT-03,DEPOSIT-03,77.50,2026-12-08,BDT`)).status, 201);
    const discrepancy = await detail(late.id);
    assert.equal(discrepancy.status, "partial_deposit");
    assert.equal(discrepancy.differencePoisha, -50);
    assert.equal((await action(late.id, "approval", { approved: true })).status, 409);

    // A late verified payment can be refunded without creating a sale.
    await pool.query(
      `INSERT INTO pos_card_checkouts (
        business_id, checkout_id, transaction_id, location_id, cashier_id, origin, payload,
        amount, status, payment_method, provider_reference, provider_amount, refund_reference
      ) SELECT business_id, $1, $2, location_id, cashier_user_id, 'http://localhost', '{}',
        50, 'refunded', 'bangla_qr', 'REVIEW-BANK-01', 50, 'REVIEW-REFUND-01'
      FROM sales WHERE business_id = $3 AND id = $4`,
      [randomUUID(), `TEST${randomUUID().replaceAll("-", "").slice(0, 23)}`, merchant.businessId, qrSale],
    );
    assert.equal((await importFile("settlement", [
      settlementHeader,
      "ZERO-01,payment,REVIEW-BANK-01,50.00,0.00,BDT",
      "ZERO-01,refund,REVIEW-REFUND-01,50.00,0.00,BDT",
    ].join("\n"))).status, 201);
    const zero = (await listPayouts()).find((row) => row.reference === "ZERO-01")!;
    const zeroDetail = await detail(zero.id);
    assert.equal(zeroDetail.status, "zero_net");
    assert.equal(zeroDetail.expectedPoisha, 0);
    assert.deepEqual(zeroDetail.lines.map((line: { matchStatus: string }) => line.matchStatus), ["matched", "matched"]);
    assert.equal((await action(zero.id, "approval", { approved: true })).status, 409);
    const zeroApproval = { approved: true, nonBank: { kind: "zero_net", settlementDate: "2026-12-08" } };
    assert.equal((await action(zero.id, "approval", zeroApproval)).status, 200);
    assert.equal((await action(zero.id, "post", { bankAccountId: bank.id })).status, 409);
    const zeroPosts = await Promise.all([action(zero.id, "post", { deposits: [] }), action(zero.id, "post", { deposits: [] })]);
    assert.deepEqual(zeroPosts.map((result) => result.status), [200, 200]);
    const completedZero = await detail(zero.id);
    assert.ok(completedZero.completedAt);
    assert.equal(completedZero.postedJournalId, null);
    assert.equal((await action(zero.id, "approval", { approved: false })).status, 409);
    assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.sslcommerz_payout_posted'", [businessId, zero.id])).rowCount, 1);

    const foreign = await registerAndCreateBusiness(uniqueEmail(), "Other Payout Merchant");
    assert.equal((await api(foreign.token, foreign.businessId, "GET", `${path}/${payoutId}`)).status, 404);
    const otherPayouts = await api(foreign.token, foreign.businessId, "GET", path);
    assert.deepEqual((await otherPayouts.json()).rows, []);
  });

  it("posts negative bank movements and carries a confirmed deficit through later settlements", async () => {
    const { token, businessId } = await registerAndCreateBusiness(uniqueEmail(), "SSLCommerz Negative Settlement Merchant");
    const { pool } = await import("../db/schema/index.js");
    const base = "/api/finance/sslcommerz-payouts";
    const request = (method: string, route: string, body?: unknown) => api(token, businessId, method, route, body);
    const activation = await request("POST", "/api/finance/activation", {
      accounts: [{ name: "Merchant settlement bank", type: "bank", openingBalance: 0 }], inventoryValue: 1,
    });
    assert.equal(activation.status, 201, await activation.text());
    const [bank] = await (await request("GET", `${base}/posting-accounts`)).json();
    const settlementHeader = "payout_reference,type,reference,gross_bdt,fee_bdt,currency,related_reference";
    const bankHeader = "payout_reference,deposit_reference,amount_bdt,deposit_date,currency";
    const importRows = (kind: "settlement" | "deposit", ...rows: string[]) => request("POST", `${base}/imports`, {
      kind, filename: `${kind}.csv`, csv: [kind === "settlement" ? settlementHeader : bankHeader, ...rows].join("\n"),
    });
    const payouts = async () => (await (await request("GET", base)).json()).rows as { id: number; reference: string }[];
    const get = async (reference: string) => {
      const payout = (await payouts()).find((row) => row.reference === reference)!;
      return (await request("GET", `${base}/${payout.id}`)).json();
    };
    const approve = (id: number, nonBank?: object) => request("POST", `${base}/${id}/approval`, { approved: true, ...(nonBank && { nonBank }) });
    const post = (payout: { id: number; deposits: { id: number }[] }) => request("POST", `${base}/${payout.id}/post`, {
      deposits: payout.deposits.map(({ id }) => ({ depositId: id, bankAccountId: bank.id })),
    });

    assert.equal((await importRows("settlement", "NEG-01,adjustment_debit,ADJ-N1,80.00,5.00,BDT,")).status, 201);
    let debit = await get("NEG-01");
    assert.equal(debit.status, "awaiting_debit");
    assert.equal(debit.expectedPoisha, -8500);
    assert.equal((await approve(debit.id)).status, 409);
    assert.equal((await importRows("deposit", "NEG-01,ZERO-BANK,0,2026-12-08,BDT")).status, 400);
    assert.equal((await importRows("deposit", "NEG-01,DEBIT-N1,-30.00,2026-12-07,BDT")).status, 201);
    assert.equal((await get("NEG-01")).status, "partial_debit");
    assert.equal((await approve(debit.id, { kind: "carry_forward", settlementDate: "2026-12-08", reference: "CONF-N1" })).status, 409);
    assert.equal((await importRows("deposit", "NEG-01,DEBIT-N2,-55.00,2026-12-08,BDT")).status, 201);
    debit = await get("NEG-01");
    assert.equal(debit.status, "matched");
    assert.equal(debit.depositPoisha, -8500);
    assert.equal((await approve(debit.id)).status, 200);
    const [debitPost, retry] = await Promise.all([post(debit), post(debit)]);
    assert.deepEqual([debitPost.status, retry.status], [200, 200]);
    const posted = await debitPost.json();
    assert.deepEqual((await retry.json()).deposits, posted.deposits);
    const bankLines = await pool.query(
      `SELECT j.entry_date::text AS date, sum(l.credit - l.debit)::text AS amount FROM journal_entries j
        JOIN journal_entry_lines l ON l.entry_id = j.id JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE j.business_id = $1 AND j.id = ANY($2::int[]) AND a.is_cash GROUP BY date ORDER BY date`,
      [businessId, posted.deposits.map((row: { journalId: number }) => row.journalId)],
    );
    assert.deepEqual(bankLines.rows, [{ date: "2026-12-07", amount: "30.00" }, { date: "2026-12-08", amount: "55.00" }]);

    assert.equal((await importRows("settlement", "CARRY-01,adjustment_debit,ADJ-C1,40.00,0,BDT,")).status, 201);
    assert.equal((await importRows("settlement", "OFFSET-01,adjustment_credit,ADJ-C2,35.00,0,BDT,", "OFFSET-01,balance_offset,OFFSET-EVENT-01,15.00,0,BDT,CARRY-01")).status, 201);
    assert.equal((await importRows("deposit", "OFFSET-01,BANK-O1,20.00,2026-12-08,BDT")).status, 201);
    const offset = await get("OFFSET-01");
    assert.equal(offset.status, "review");
    assert.equal(offset.lines[1].matchStatus, "missing");
    const carry = await get("CARRY-01");
    const disposition = { kind: "carry_forward", settlementDate: "2026-12-08", reference: "SSL-CONFIRM-01" };
    assert.equal((await approve(carry.id, disposition)).status, 200);
    assert.equal((await approve(carry.id, { ...disposition, reference: "CHANGED" })).status, 409);
    assert.equal((await importRows("deposit", "CARRY-01,CARRY-DEBIT,-40.00,2026-12-08,BDT")).status, 409);
    const carryResult = await post(carry);
    assert.equal(carryResult.status, 200, await carryResult.clone().text());
    const carried = await carryResult.json();
    assert.equal(carried.carriedPoisha, 4000);
    assert.equal(carried.postedBankAccountId, null);

    assert.equal((await request("POST", `${base}/${offset.id}/rematch`)).status, 200);
    assert.equal((await approve(offset.id)).status, 200);
    const applied = await post(offset);
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.equal((await importRows("settlement", "EXCESS-01,balance_offset,OFFSET-EXCESS,26.00,0,BDT,CARRY-01")).status, 201);
    assert.equal((await get("EXCESS-01")).lines[0].matchStatus, "amount_mismatch");
    assert.equal((await get("EXCESS-01")).lines[0].localPoisha, 2500);
    assert.equal((await importRows("settlement", "OFFSET-02,adjustment_credit,ADJ-C3,25.00,0,BDT,", "OFFSET-02,balance_offset,OFFSET-EVENT-02,25.00,0,BDT,CARRY-01")).status, 201);
    const balance = await get("OFFSET-02");
    assert.equal(balance.status, "zero_net");
    assert.equal((await approve(balance.id, { kind: "zero_net", settlementDate: "2026-12-08" })).status, 200);
    const zero = await post(balance);
    assert.equal(zero.status, 200, await zero.clone().text());
    assert.ok((await zero.json()).postedJournalId);
    const payable = await pool.query(
      `SELECT sum(l.credit - l.debit)::text AS balance FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE l.business_id = $1 AND a.code = '2085-SSL'`, [businessId],
    );
    assert.equal(payable.rows[0]!.balance, "0.00");
    assert.equal((await request("POST", `/api/finance/journal-entries/${carried.postedJournalId}/reverse`, { reason: "Test dependent offset" })).status, 409);

    assert.equal((await importRows("settlement", "BANK-ZERO,adjustment_credit,ADJ-Z1,12,0,BDT,", "BANK-ZERO,adjustment_debit,ADJ-Z2,12,0,BDT,")).status, 201);
    assert.equal((await importRows("deposit", "BANK-ZERO,BANK-ZERO-CREDIT,12,2026-12-07,BDT")).status, 201);
    assert.equal((await get("BANK-ZERO")).status, "review");
    assert.equal((await importRows("deposit", "BANK-ZERO,BANK-ZERO-DEBIT,-12,2026-12-08,BDT")).status, 201);
    const netZero = await get("BANK-ZERO");
    assert.equal(netZero.status, "matched");
    assert.equal(netZero.depositPoisha, 0);
    assert.equal((await approve(netZero.id)).status, 200);
    const postedNetZero = await post(netZero);
    assert.equal(postedNetZero.status, 200, await postedNetZero.clone().text());
    assert.equal((await postedNetZero.json()).deposits.filter((row: { journalId: number | null }) => row.journalId !== null).length, 2);
  });
});
