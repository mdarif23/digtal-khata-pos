/**
 * UOM sales integration (Phase 3): the master-prompt §7 worked example.
 * Available: 60 pcs. 1 Box = 12 pcs @ ৳1,500/box; piece @ ৳130.
 *
 *   Sale 1: 1 Box   → −12 pcs, lineTotal ৳1,500, COGS 12 × per-base cost
 *   Sale 2: 3 pcs   → −3 pcs, lineTotal ৳390
 *   Combined cart (Box + Piece lines of the SAME variant) → −15 pcs
 *   6 Box against 60 pcs → rejected (72 > 60)
 *   Quote endpoint matches the checkout total for the same cart
 *   Held cart keeps the entered unit and resumes into a UOM checkout
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { saleRequestV1, saleResponseV1, saleErrorV1 } from "@ezpos/contracts";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("uom sales integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";

  before(async () => {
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
    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const stamp = `uoms-${Date.now()}-${Math.round(Math.random() * 1e6)}`;

  async function api(
    token: string,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    payload?: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId || 0),
        ...extraHeaders,
      },
      ...(method === "GET" || method === "DELETE"
        ? {}
        : { body: JSON.stringify(payload ?? {}) }),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  let ownerToken = "";
  let ownerId = 0;
  let businessId = 0;
  let pcUnitId = 0;
  let boxUnitId = 0;
  let variantId = 0;
  let conversionId = 0;

  before(async () => {
    const email = `${stamp}-owner@example.test`;
    await api("", "POST", "/api/auth/register", {
      fullName: "UOM Sales Owner",
      email,
      password: "strong-password-123",
    });
    const login = await api("", "POST", "/api/auth/login", {
      email,
      password: "strong-password-123",
    });
    ownerToken = login.body.accessToken;
    ownerId = login.body.user.id;
    const biz = await api(ownerToken, "POST", "/api/businesses", {
      name: `UOM Sales ${stamp}`,
    });
    businessId = biz.body.business.id;
    await api(ownerToken, "POST", "/api/locations", { name: "Main" });

    await api(ownerToken, "POST", "/api/product/unit", { unitName: "Piece", abbreviation: "pc" });
    await api(ownerToken, "POST", "/api/product/unit", { unitName: `Box ${stamp}`, abbreviation: "box" });
    const opts = await api(ownerToken, "GET", "/api/product/select-options");
    pcUnitId = (opts.body.units ?? []).find((u: any) => u.label === "Piece").value;
    boxUnitId = (opts.body.units ?? []).find((u: any) => u.label === `Box ${stamp}`).value;

    const product = await api(ownerToken, "POST", "/api/product", {
      name: `Toy Car ${stamp}`,
      categoryId: null,
      brandId: null,
      unitId: pcUnitId,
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
          sku: `TCS-${stamp}`,
          barcode: null,
          sellingPrice: 130,
          purchasePrice: 100,
          quantity: 60,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          batchNumber: `TCS-${stamp}`,
          expiryDate: null,
          options: [],
          weight: null,
          weightUnit: "kg",
          imageUrl: null,
          imageFile: null,
        },
      ],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    const detail = await api(ownerToken, "GET", `/api/product/${product.body.data.productId}`);
    variantId = detail.body.variants[0].id;

    const conv = await api(ownerToken, "POST", `/api/product/${product.body.data.productId}/uom`, {
      unitId: boxUnitId,
      conversionFactor: 12,
      isPurchaseEnabled: true,
      isSaleEnabled: true,
      purchasePrice: 1200,
      salePrice: 1500,
    });
    conversionId = conv.body.data.id;
  });

  function salePayload(items: unknown[], total: number, extra: Record<string, unknown> = {}) {
    return {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: total }],
      discount: null,
      vatPercent: 0,
      items,
      ...extra,
    };
  }

  async function baseStock(): Promise<number> {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const rows = await client.query(
      `SELECT COALESCE(SUM(quantity), 0) AS qty FROM inventory_stock
       WHERE business_id = $1 AND variant_id = $2`,
      [businessId, variantId],
    );
    client.end();
    return Number(rows.rows[0].qty);
  }

  it("sells 1 Box: −12 base stock, exact line money, snapshots intact", async () => {
    const before = await baseStock();
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [
        {
          variantId,
          quantity: 1,
          unitPrice: 1500,
          discount: null,
          uomConversionId: conversionId,
        },
      ],
      1500,
      { idempotencyKey: `${stamp}-box-1` },
    ));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saleId = res.body.data.sale.id;

    assert.equal(await baseStock(), before - 12);

    const detail = await api(ownerToken, "GET", `/api/sales/${saleId}/receipt`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const line = detail.body.items[0];
    assert.equal(Number(line.quantity), 12); // base units
    assert.equal(Number(line.unitPrice), 125); // 1500 / 12 per base
    assert.equal(Number(line.lineTotal), 1500); // exact
    assert.equal(Number(line.enteredQuantity), 1);
    assert.equal(Number(line.enteredUnitPrice), 1500);
    assert.equal(Number(line.conversionFactor), 12);
    assert.equal(line.enteredUnitAbbreviation, "box");
    // COGS: FIFO at the opening batch's 100/pc landed cost → 12 × 100
    // (cost is permission-gated off the receipt, so read the snapshot).
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    const costRow = await c.query(
      `SELECT cost_at_sale FROM sale_items WHERE id = $1`,
      [line.id],
    );
    c.end();
    assert.equal(Number(costRow.rows[0].cost_at_sale), 100);
  });

  it("sells 3 pieces from the same stock pool", async () => {
    const before = await baseStock();
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [{ variantId, quantity: 3, unitPrice: 130, discount: null }],
      390,
      { idempotencyKey: `${stamp}-pcs-3` },
    ));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(await baseStock(), before - 3);
    const line = (await api(ownerToken, "GET", `/api/sales/${res.body.data.sale.id}/receipt`)).body.items[0];
    assert.equal(Number(line.quantity), 3);
    assert.equal(Number(line.lineTotal), 390);
    assert.equal(line.enteredQuantity, null); // legacy identity line
  });

  it("sells a mixed cart (Box + Piece of the same variant) and deducts 15", async () => {
    const before = await baseStock();
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [
        { variantId, quantity: 1, unitPrice: 1500, discount: null, uomConversionId: conversionId },
        { variantId, quantity: 3, unitPrice: 130, discount: null },
      ],
      1890,
      { idempotencyKey: `${stamp}-mixed-1` },
    ));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(await baseStock(), before - 15);
    assert.equal(res.body.data.sale.finalTotal, 1890);
  });

  it("rejects selling 6 Box when only 60 pieces remain", async () => {
    const stock = await baseStock();
    const boxes = Math.floor(stock / 12) + 1; // one more than available
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [
        {
          variantId,
          quantity: boxes,
          unitPrice: 1500,
          discount: null,
          uomConversionId: conversionId,
        },
      ],
      boxes * 1500,
      { idempotencyKey: `${stamp}-over-${boxes}` },
    ));
    assert.ok(res.status >= 400, JSON.stringify(res.body));
    assert.match(res.body.message, /Insufficient stock/);
  });

  it("rejects a UOM line that does not convert to whole base units", async () => {
    // A decimal factor variant: 1 Half = 0.5? Instead use 1 Box with a
    // fractional entered quantity 0.5 → 6 pcs (whole, legal); 0.1 → 1.2
    // (not whole) must be rejected.
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [
        {
          variantId,
          quantity: 0.1,
          unitPrice: 1500,
          discount: null,
          uomConversionId: conversionId,
        },
      ],
      150,
      { idempotencyKey: `${stamp}-frac` },
    ));
    assert.ok(res.status >= 400, JSON.stringify(res.body));
    assert.match(res.body.message, /whole number/);
  });

  it("quotes the same cart identically to checkout", async () => {
    const res = await api(ownerToken, "POST", "/api/sales/quote", {
      items: [
        { variantId, quantity: 1, uomConversionId: conversionId },
        { variantId, quantity: 3 },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.finalTotal, 1890);
  });

  it("holds a UOM cart and returns the entered unit on resume", async () => {
    const hold = await api(ownerToken, "POST", "/api/held-sales", {
      name: `UOM hold ${stamp}`,
      items: [
        {
          variantId,
          quantity: 2,
          productName: `Toy Car ${stamp}`,
          uomConversionId: conversionId,
        },
      ],
    });
    assert.equal(hold.status, 201, JSON.stringify(hold.body));
    const holdId = hold.body.data.id;

    const list = await api(ownerToken, "GET", "/api/held-sales");
    const row = list.body.data.find((h: any) => h.id === holdId);
    assert.ok(row);
    const line = row.items[0];
    assert.equal(line.quantity, 2);
    assert.equal(line.uomConversionId, conversionId);
    assert.equal(line.enteredQuantity, 2);

    // Resume = the register rebuilds the checkout payload from the hold;
    // the checkout must accept it and deduct 24 base units.
    const perBaseUnit = await api(ownerToken, "POST", "/api/commission/rules", {
      name: "Commission on base units", calcMethod: "fixed_per_unit", rate: 5,
    });
    assert.equal(perBaseUnit.status, 201, JSON.stringify(perBaseUnit.body));
    const before = await baseStock();
    const res = await api(ownerToken, "POST", "/api/sales", salePayload(
      [
        {
          variantId,
          quantity: line.quantity,
          unitPrice: 1500,
          discount: null,
          uomConversionId: line.uomConversionId,
        },
      ],
      3000,
      { idempotencyKey: `${stamp}-hold-resume`, salespersonUserId: ownerId },
    ));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(await baseStock(), before - 24);
    const earnings = await api(ownerToken, "GET", "/api/commission/me");
    const commission = earnings.body.data.rows.find((row: { saleId: number }) => row.saleId === res.body.data.sale.id);
    assert.equal(commission.amount, 120);
    await api(ownerToken, "DELETE", `/api/held-sales/${holdId}`);
  });

  it("returns the v1 validation error for a malformed sale", async () => {
    const result = await api(ownerToken, "POST", "/api/sales", { items: [] });
    assert.equal(result.status, 400);
    assert.ok(saleErrorV1.parse(result.body).errors?.fieldErrors.items?.length);
  });

  it("uses Dhaka midnight for sale tax, receipt and journal even on later replay",async()=>{
    const {pool}=await import("../db/schema/index.js");
    const activation=await api(ownerToken,"POST","/api/finance/activation",{
      accounts:[{name:"Checkout cash",type:"cash",openingBalance:100}],entryDate:"2026-01-01",
    });
    assert.equal(activation.status,201,JSON.stringify(activation.body));
    await pool.query("UPDATE businesses SET timezone='Asia/Dhaka' WHERE id=$1",[businessId]);
    await pool.query(`WITH rate AS (INSERT INTO tax_rates(business_id,name,rate,is_inclusive,is_active,valid_from,valid_to)
      VALUES($1,'Dhaka midnight',10,false,true,'2026-02-02','2026-02-02') RETURNING id)
      INSERT INTO product_taxes(product_id,tax_rate_id) SELECT v.product_id,r.id FROM product_variants v CROSS JOIN rate r
        WHERE v.id=$2`,[businessId,variantId]);
    for(const [saleDate,day,total] of [
      ["2026-02-01T17:59:59.999Z","2026-02-01",130],
      ["2026-02-01T18:00:00.000Z","2026-02-02",143],
      ["2026-02-02T18:00:00.000Z","2026-02-03",130],
    ] as const) {
      const key=stamp+"-midnight-"+day;
      const payload=salePayload([{variantId,quantity:1,unitPrice:130,discount:null}],total,{saleDate,idempotencyKey:key});
      const sale=await api(ownerToken,"POST","/api/sales",payload);
      assert.equal(sale.status,201,JSON.stringify(sale.body));
      const retry=await api(ownerToken,"POST","/api/sales",payload);
      assert.equal(retry.body.data.sale.id,sale.body.data.sale.id);
      const {rows}=await pool.query(`SELECT s.final_total::float8 total,s.vat::float8 vat,
        r.business_day::text receipt,j.entry_date::text journal,s.purchase_date AT TIME ZONE 'UTC' AS instant
        FROM sales s JOIN accepted_receipts r ON r.sale_id=s.id JOIN journal_entries j
          ON j.business_id=s.business_id AND j.source_type='sale' AND j.source_id=s.id
        WHERE s.business_id=$1 AND s.idempotency_key=$2`,[businessId,key]);
      assert.deepEqual(rows,[{total,vat:total-130,receipt:day,journal:day,instant:new Date(saleDate)}]);
    }
  });

  it("reconciles the 30-pen control receipt, drawer and stock after replay", async () => {
    const { pool } = await import("../db/schema/index.js");
    const post = async (path: string, body: unknown) => {
      const r = await api(ownerToken, "POST", path, body);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    };
    const register = await post("/api/registers", { name: "Pen counter" });
    const session = await post(`/api/registers/${register.data.id}/open`, { openingCash: 0 });
    const customer = await post("/api/customers", { name: "Pen buyer", phone: "1744000044" });
    for (const cash of [144, 100]) {
      const product = await post("/api/product", {
        name: `Pens ${cash}`, unitId: pcUnitId, categoryId: null, brandId: null, description: "",
        productType: "physical", hasVariants: false, trackingType: "none", supplierId: null,
        status: "active", imageUrl: null, imageFile: null, source: "opening",
        variants: [{ sku: `PEN-${cash}`, barcode: null, sellingPrice: 12, purchasePrice: 5,
          quantity: 30, alertQuantity: 0, isDefault: true, status: "active", batchNumber: "",
          expiryDate: null, imageUrl: null, imageFile: null }],
      });
      const path = `/api/product/${product.data.productId}`;
      const pen = (await api(ownerToken, "GET", path)).body.variants[0].id;
      const box = await post(path + "/uom", {
        unitId: boxUnitId, conversionFactor: 12, isPurchaseEnabled: true, isSaleEnabled: true,
        purchasePrice: 60, salePrice: 120,
      });
      const key = `${stamp}-pens-${cash}`;
      const payload = salePayload([
        { variantId: pen, quantity: 1, unitPrice: 120, uomConversionId: box.data.id, discount: null },
        { variantId: pen, quantity: 2, unitPrice: 12, discount: null },
      ], cash, {
        idempotencyKey: key,
        ...(cash === 100 ? { customerId: customer.id, payments: [
          { method: "cash", amount: 100 }, { method: "due", amount: 44 },
        ] } : {}),
      });
      assert.deepEqual(saleRequestV1.parse(payload), payload);
      if(cash===100) {
        // Scope failure injection to this synthetic business. NOT VALID avoids
        // scanning other test data and still checks all new writes.
        const tables=["sales","sale_items","sale_item_batch_consumptions","inventory_batches","inventory_stock",
          "inventory_movements","sale_payments","register_transactions","journal_entries","accepted_receipts"];
        const snapshot=async()=> (await pool.query(`SELECT
          ${tables.map(table=>"(SELECT count(*) FROM "+table+" WHERE business_id=$1) AS "+table).join(",")},
          (SELECT sum(due_amount) FROM sales WHERE business_id=$1 AND customer_id=$2) due,
          (SELECT sum(quantity) FROM inventory_stock WHERE business_id=$1 AND variant_id=$3) stock,
          (SELECT sum(quantity_remaining) FROM inventory_batches WHERE business_id=$1 AND variant_id=$3) batches,
          (SELECT sum(amount) FROM register_transactions WHERE business_id=$1 AND session_id=$4) drawer`,
          [businessId,customer.id,pen,session.data.id])).rows;
        const before=await snapshot();
        for(const table of tables){
          const name="fail_checkout_"+businessId;
          await pool.query("ALTER TABLE "+table+" ADD CONSTRAINT "+name+" CHECK (business_id<>"+businessId+") NOT VALID");
          try {
            const failed=await api(ownerToken,"POST","/api/sales",payload);
            assert.ok(failed.status>=400,table+" did not interrupt checkout");
            assert.deepEqual(await snapshot(),before,table+" left partial postings");
          } finally {
            await pool.query("ALTER TABLE "+table+" DROP CONSTRAINT "+name);
          }
        }
      }
      const reply = await post("/api/sales", payload);
      assert.equal(saleErrorV1.safeParse(reply).success, false);
      const sale = saleResponseV1.parse(reply).data.sale;
      const retry = await api(ownerToken, "POST", "/api/sales", payload);
      assert.equal(saleResponseV1.parse(retry.body).data.sale.id, sale.id);
      assert.ok(sale.invoiceNumber);
      assert.equal(Number(sale.finalTotal), 144);
      const receipt = await api(ownerToken, "GET", `/api/sales/${sale.id}/receipt`);
      assert.equal(receipt.status, 200);
      assert.deepEqual(receipt.body.items.map((i: { lineTotal: number }) => Number(i.lineTotal)).sort((a:number,b:number)=>a-b), [24,120]);
      const { rows } = await pool.query(`SELECT s.due_amount::int AS due,
        (SELECT sum(quantity*cost_at_sale) FROM sale_items WHERE sale_id=s.id) AS cost,
        (SELECT sum(line_total-quantity*cost_at_sale) FROM sale_items WHERE sale_id=s.id) AS margin,
        (SELECT quantity FROM inventory_stock WHERE business_id=s.business_id AND variant_id=$3 AND location_id=s.location_id) AS stock,
        (SELECT sum(quantity) FROM inventory_movements WHERE business_id=s.business_id AND variant_id=$3
          AND reference_type='sale' AND reference_id=s.id) AS moved,
        (SELECT sum(amount)::int FROM sale_payments WHERE sale_id=s.id AND payment_method='cash') AS paid,
        (SELECT amount::int FROM register_transactions WHERE session_id=$4 AND reference_type='sale' AND reference_id=s.id) AS drawer
        FROM sales s WHERE s.business_id=$1 AND s.idempotency_key=$2`,
        [businessId, key, pen, session.data.id]);
      assert.deepEqual(rows, [{ due: 144-cash, stock: 16, moved: 14, paid: cash, drawer: cash, cost:70, margin:74 }]);
    }
  });
});
