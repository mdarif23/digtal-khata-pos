/**
 * P3 Phase 2: batch management + FEFO at the POS register — the acceptance
 * matrix from the approved plan (§F.8): FEFO ordering with NULL expiry last
 * and expired exclusion, manual selection precedence + D9 no-top-up,
 * mandatory expiry checks even with a legacy approval token,
 * provenance-restoring returns (original batches, RETURN- only as fallback),
 * concurrent batch sales, offline expired-selection conflict, transfers
 * FEFO alignment, non-batch behavior unchanged. Against a REAL PostgreSQL
 * database. Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { computeReorderRows } from "../modules/procurement/reorderPlanning.service.js";
import { readProjectionInventory } from "../modules/replenishment/replenishment.query.js";
import { db } from "../db/schema/index.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("batchFefo integration", { skip: !runIntegration }, () => {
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
    server?.close();
    await pg?.end();
    pg = null;
  });

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  let counter = 0;
  const uniqueEmail = () => `bfe-${Date.now()}-${(counter += 1)}@example.test`;

  async function api(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
        ...extraHeaders,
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

  async function dbQuery(sql: string, params: unknown[] = []): Promise<any[]> {
    const rows = await pg!.query(sql, params);
    return rows.rows;
  }

  function payload<T>(res: { body: unknown }): T {
    return (res.body as { data: T }).data;
  }

  let owner: Ctx;
  let locationId = 0;
  let secondLocationId = 0;
  let batchVariantId = 0;
  let plainVariantId = 0;

  /** Live quantityRemaining of a batch by batchNumber. */
  async function batchQty(batchNumber: string): Promise<number> {
    const rows = await dbQuery(
      "SELECT quantity_remaining FROM inventory_batches WHERE batch_number = $1 AND business_id = $2",
      [batchNumber, owner.businessId],
    );
    return Number(rows[0]!.quantity_remaining);
  }

  /** Per-batch consumption for a sale. */
  async function saleConsumption(
    saleId: number,
  ): Promise<{ batchId: number; quantity: number }[]> {
    const rows = await dbQuery(
      `SELECT c.batch_id, c.quantity FROM sale_item_batch_consumptions c
       WHERE c.sale_id = $1 ORDER BY c.batch_id`,
      [saleId],
    );
    return rows.map((r) => ({ batchId: Number(r.batch_id), quantity: Number(r.quantity) }));
  }

  async function createSale(
    items: { variantId: number; quantity: number; unitPrice?: number; batchScan?: string; batchId?: number }[],
    overrides: Record<string, unknown> = {},
  ): Promise<{ status: number; body: any }> {
    return api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [
        {
          method: "cash",
          amount: items.reduce(
            (s, i) => s + (i.unitPrice ?? 10) * i.quantity,
            0,
          ),
          tendered: items.reduce(
            (s, i) => s + (i.unitPrice ?? 10) * i.quantity,
            0,
          ),
        },
      ],
      discount: null,
      vatPercent: 0,
      items: items.map((i) => ({
        variantId: i.variantId,
        quantity: i.quantity,
        unitPrice: i.unitPrice ?? 10,
        discount: null,
        ...(i.batchId !== undefined ? { batchId: i.batchId } : {}),
          batchScan: i.batchScan,
      })),
      ...overrides,
    });
  }

  before(async () => {
    const ownerEmail = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "FEFO Owner",
        email: ownerEmail,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ownerEmail, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    owner = {
      token: loginBody.accessToken,
      businessId: 0,
      userId: loginBody.user.id,
      email: ownerEmail,
    };
    const biz = await api(owner, "POST", "/api/businesses", {
      name: `FEFO Co ${stamp}`,
    });
    assert.equal(biz.status, 201);
    owner.businessId = biz.body.business.id;
    // This fixture needs two locations, even when the seeded trial allows only one.
    await selectTestBillingPlan(pg!, owner.businessId);
    await pg!.query(
      `UPDATE subscription_plans p SET features='{"multiLocation":true}'::jsonb,
        limits='{"maxLocations":2}'::jsonb FROM subscriptions s
       WHERE s.business_id=$1 AND s.plan_id=p.id AND p.slug LIKE 'test-billing-%'`,
      [owner.businessId],
    );

    const locRes = await api(owner, "POST", "/api/locations", {
      name: `FEFO Main ${stamp}`,
    });
    assert.equal(locRes.status, 201);
    locationId = payload<{ id: number }>(locRes).id;
    const loc2 = await api(owner, "POST", "/api/locations", {
      name: `FEFO Second ${stamp}`,
    });
    assert.equal(loc2.status, 201);
    secondLocationId = payload<{ id: number }>(loc2).id;

    const unitRes = await api(owner, "POST", "/api/product/unit", {
      unitName: `FEFO Piece ${stamp}`,
      abbreviation: "Pcs",
    });
    const unitId = payload<{ value: number }>(unitRes).value;

    // Batch-tracked product (opening stock empty — batches are inserted
    // directly below with controlled expiry dates).
    const product = await api(owner, "POST", "/api/product", {
      name: `FEFO Milk ${stamp}`,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "batch",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "opening",
      variants: [
        {
          sku: `FEFO-${stamp}`,
          barcode: null,
          sellingPrice: 10,
          alertQuantity: 1,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `OPEN-${stamp}`,
          purchasePrice: 4,
          quantity: 5,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    const list = await api(owner, "GET", "/api/products");
    const created = (
      list.body as { name: string; variants: { id: number }[] }[]
    ).find((p) => p.name === `FEFO Milk ${stamp}`);
    assert.ok(created);
    batchVariantId = created.variants[0]!.id;

    // Non-batch control product.
    const plain = await api(owner, "POST", "/api/product", {
      name: `FEFO Plain ${stamp}`,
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
          sku: `FPLN-${stamp}`,
          barcode: null,
          sellingPrice: 10,
          alertQuantity: 1,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `FPLNB-${stamp}`,
          purchasePrice: 4,
          quantity: 50,
          expiryDate: null,
        },
      ],
    });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    const plainList = await api(owner, "GET", "/api/products");
    const plainCreated = (
      plainList.body as { name: string; variants: { id: number }[] }[]
    ).find((p) => p.name === `FEFO Plain ${stamp}`);
    assert.ok(plainCreated);
    plainVariantId = plainCreated.variants[0]!.id;

    // Controlled batches: the EXPIRED batch is inserted FIRST (lowest id) so
    // id-based FIFO would pick it — proving FEFO ordering is expiry-driven.
    const day = (offset: number) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'B-EXPIRED', 4, 5, 5, $4)`,
      [owner.businessId, batchVariantId, locationId, day(-1)],
    );
    await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'B-10D', 4, 5, 5, $4)`,
      [owner.businessId, batchVariantId, locationId, day(10)],
    );
    await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'B-30D', 4, 5, 5, $4)`,
      [owner.businessId, batchVariantId, locationId, day(30)],
    );
    await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'B-NULL', 4, 5, 5, NULL)`,
      [owner.businessId, batchVariantId, locationId],
    );
    // Variant-level stock the validator reads (opening 5 + direct batches 20).
    await dbQuery(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity)
       VALUES ($1, $2, $3, 20)
       ON CONFLICT (business_id, variant_id, location_id)
       DO UPDATE SET quantity = 20`,
      [owner.businessId, batchVariantId, locationId],
    );
  });

  it("the batch picker lists batches FEFO with expiry status, hiding expired under 'block'", async () => {
    const res = await api(
      owner,
      "GET",
      `/api/variants/${batchVariantId}/batches`,
    );
    assert.equal(res.status, 200);
    const batches = payload<
      { id: number; batchNumber: string; quantityRemaining: number; expiryStatus: string }[]
    >(res);
    const bulk = "/api/variants/batch-snapshots";
    const snapshot = await api(owner, "POST", bulk, { variantIds: [batchVariantId, batchVariantId, 2147483647] });
    assert.equal(snapshot.status, 200);
    assert.deepEqual(snapshot.body.data, batches.map(batch => ({ variantId: batchVariantId, ...batch })));
    for (const variantIds of [[], [0], [1.5], ["1"], Array(251).fill(batchVariantId)]) {
      assert.equal((await api(owner, "POST", bulk, { variantIds })).status, 400);
    }
    const numbers = batches.map((b) => b.batchNumber);
    // FEFO: earliest valid expiry first, NULLS LAST (the OPEN- batch sits
    // with B-NULL among the never-expiring rows, id order); expired hidden.
    assert.deepEqual(numbers.slice(0, 2), ["B-10D", "B-30D"]);
    assert.ok(!numbers.includes("B-EXPIRED"), `got ${numbers}`);
    const nullTail = numbers.slice(2);
    assert.equal(nullTail.length, 2);
    assert.ok(nullTail.every((n) => n === "B-NULL" || n.startsWith("OPEN-")));
    assert.equal(batches[0]!.expiryStatus, "expiring_soon");
    assert.ok(batches.slice(2).every((b) => b.expiryStatus === "no_expiry"));
  });

  it("reports scope-wide counts and preserves partial quantities on every page", async () => {
    const reportPath = `/api/reports/inventory/batches?locationId=${locationId}&limit=1`;
    const first = await api(owner, "GET", reportPath);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.data[0].batchNumber, "B-EXPIRED");
    assert.equal(first.body.data.summary.expired, 1);
    assert.ok(first.body.data.summary.expiringSoon >= 1);
    const second = await api(owner, "GET", `${reportPath}&page=2`);
    assert.equal(second.body.data.data[0].batchNumber, "B-10D");
    assert.deepEqual(second.body.data.summary, first.body.data.summary);
    const day = second.body.data.data[0].expiryDate;
    const filtered = await api(owner, "GET", reportPath + `&calendarDay=${day}&expiryFrom=${day}&expiryTo=${day}&search=B-10D`);
    assert.equal(filtered.body.data.total, 1);
    assert.equal(filtered.body.data.calendar[0].day, day);
    assert.equal(filtered.body.data.calendar[0].quantity, 5);
    assert.equal((await api(owner, "GET", reportPath + "&expiryFrom=2026-12-31&expiryTo=2026-12-01")).status, 400);
    const { sweepExpiringInventory } = await import("../jobs/commerceJobs.js");
    assert.ok(await sweepExpiringInventory(owner.businessId) >= 1);
    assert.equal(await sweepExpiringInventory(owner.businessId), 0);
    const [notice] = await dbQuery("SELECT payload FROM notifications WHERE business_id=$1 AND kind='expired_inventory'", [owner.businessId]);
    assert.equal(notice.payload.batchId, first.body.data.data[0].id);
    assert.equal(notice.payload.locationId, locationId);

    const [fractional] = await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number,
         purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'FRACTIONAL', 4, 1.375, 0.375, CURRENT_DATE) RETURNING id`,
      [owner.businessId, batchVariantId, secondLocationId],
    );
    try {
      const other = await api(owner, "GET", `/api/reports/inventory/batches?locationId=${secondLocationId}`);
      assert.equal(other.status, 200);
      const row = other.body.data.data.find((batch: { id: number }) => batch.id === fractional.id);
      assert.equal(row.quantityReceived, 1.375);
      assert.equal(row.quantityRemaining, 0.375);
      assert.equal(other.body.data.summary.expired, 0);
    } finally {
      await dbQuery("DELETE FROM inventory_batches WHERE business_id = $1 AND id = $2", [owner.businessId, fractional.id]);
    }
  });

  it("applies the sale policy to the picker and authoritative checkout", async () => {
    const path = "/api/inventory/expiry-policy";
    const [variant] = await dbQuery("SELECT product_id FROM product_variants WHERE business_id = $1 AND id = $2",
      [owner.businessId, batchVariantId]);
    const [near] = await dbQuery(
      "SELECT id FROM inventory_batches WHERE business_id = $1 AND batch_number = 'B-10D'",
      [owner.businessId],
    );
    const policy = { requireExpiry: true, minReceiveDays: null, minSaleDays: 20 };
    const applied = await api(owner, "PUT", path, policy);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    try {
      const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
      assert.deepEqual(payload<{ batchNumber: string }[]>(picker).map((row) => row.batchNumber), ["B-30D"]);
      const sale = await createSale([{ variantId: batchVariantId, quantity: 1, batchId: near.id }]);
      assert.equal(sale.status, 409, JSON.stringify(sale.body));
      assert.equal(await batchQty("B-10D"), 5);

      const override = await api(owner, "PUT", `${path}?productId=${variant.product_id}`, {
        requireExpiry: null, minReceiveDays: null, minSaleDays: 0,
      });
      assert.equal(override.status, 200, JSON.stringify(override.body));
      const overridden = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
      assert.deepEqual(payload<{ batchNumber: string }[]>(overridden).map((row) => row.batchNumber), ["B-10D", "B-30D"]);
    } finally {
      const inherit = { requireExpiry: null, minReceiveDays: null, minSaleDays: null };
      assert.equal((await api(owner, "PUT", `${path}?productId=${variant.product_id}`, inherit)).status, 200);
      assert.equal((await api(owner, "PUT", path, inherit)).status, 200);
    }
  });

  it("FEFO consumption takes the earliest valid expiry first and never expired stock", async () => {
    const sale = await createSale([{ variantId: batchVariantId, quantity: 6 }]);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.data.sale.id as number;
    const consumed = await saleConsumption(saleId);
    // 6 units: B-10D fully (5) + B-30D (1) — NOT the expired batch (lowest
    // id) and NOT the NULL-expiry batch.
    assert.deepEqual(consumed, [
      { batchId: consumed[0]!.batchId, quantity: 5 },
      { batchId: consumed[1]!.batchId, quantity: 1 },
    ]);
    const tenD = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-10D' AND business_id = $1",
      [owner.businessId],
    );
    assert.equal(consumed[0]!.batchId, tenD[0]!.id);
    assert.equal(await batchQty("B-10D"), 0);
    assert.equal(await batchQty("B-30D"), 4);
    assert.equal(await batchQty("B-EXPIRED"), 5); // untouched
    assert.equal(await batchQty("B-NULL"), 5); // untouched
    // Last sale id retained for the provenance-return test.
    (globalThis as any).__fefoSaleId = saleId;
  });

  it("manual batch selection takes precedence and consumes only that batch", async () => {
    const thirty = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-30D' AND business_id = $1",
      [owner.businessId],
    );
    const sale = await createSale([
      { variantId: batchVariantId, quantity: 2, batchId: thirty[0]!.id },
    ]);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const consumed = await saleConsumption(sale.body.data.sale.id);
    assert.equal(consumed.length, 1);
    assert.equal(consumed[0]!.batchId, thirty[0]!.id);
    assert.equal(consumed[0]!.quantity, 2);
    assert.equal(await batchQty("B-30D"), 2);
  });

  it("a manual selection short by more units is REJECTED, never FEFO-topped-up (D9)", async () => {
    const thirty = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-30D' AND business_id = $1",
      [owner.businessId],
    );
    const sale = await createSale([
      { variantId: batchVariantId, quantity: 10, batchId: thirty[0]!.id },
    ]);
    assert.equal(sale.status, 409, JSON.stringify(sale.body));
    assert.match(sale.body.message, /Batch B-30D has \d+ of the 10 unit\(s\)/);
    // No partial consumption leaked.
    assert.equal(await batchQty("B-30D"), 2);
  });

  it("an expired batch cannot be sold under the default 'block' policy", async () => {
    const expired = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-EXPIRED' AND business_id = $1",
      [owner.businessId],
    );
    const sale = await createSale([
      { variantId: batchVariantId, quantity: 1, batchId: expired[0]!.id },
    ]);
    assert.equal(sale.status, 409, JSON.stringify(sale.body));
    assert.match(sale.body.message, /Expired batch B-EXPIRED cannot be sold/);
    assert.equal(await batchQty("B-EXPIRED"), 5);
  });

  it("blocks expired manual selections even with a legacy manager approval", async () => {
    const patch = await api(owner, "PATCH", "/api/pos-settings", {
      expiredBatchPolicy: "allow_with_approval",
    });
    assert.equal(patch.status, 400);
    await dbQuery(`INSERT INTO pos_settings (business_id, expired_batch_policy)
      VALUES ($1, 'allow_with_approval') ON CONFLICT (business_id)
      DO UPDATE SET expired_batch_policy = EXCLUDED.expired_batch_policy`, [owner.businessId]);
    const settings = await api(owner, "GET", "/api/pos-settings");
    assert.equal(settings.body.data.expiredBatchPolicy, "block");
    const expired = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-EXPIRED' AND business_id = $1",
      [owner.businessId],
    );
    const batchId = expired[0]!.id;

    // Both old policy values now block expired physical inventory.
    const noToken = await createSale([
      { variantId: batchVariantId, quantity: 1, batchId },
    ]);
    assert.equal(noToken.status, 409, JSON.stringify(noToken.body));
    assert.match(noToken.body.message, /Expired batch B-EXPIRED cannot be sold/);

    // Mint a token (owner holds inventory.adjust — the op's authority).
    await api(owner, "POST", "/api/manager-approval/pin", { pin: "246810" });
    const verify = await api(owner, "POST", "/api/manager-approval/verify", {
      pin: "246810",
      opType: "sale.expired_batch",
      reason: "customer pre-ordered, batch expired this morning",
    });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    const approvalToken = payload<{ approvalToken: string }>(verify).approvalToken;

    const sale = await createSale(
      [{ variantId: batchVariantId, quantity: 1, batchId }],
      { approvalToken },
    );
    assert.equal(sale.status, 409, JSON.stringify(sale.body));
    assert.match(sale.body.message, /Expired batch B-EXPIRED cannot be sold/);
    assert.equal(await batchQty("B-EXPIRED"), 5);

    const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
    assert.equal(picker.status, 200);
    assert.ok(!payload<{ id: number }[]>(picker).some((row) => row.id === batchId));    // Restore the default policy.
    const restore = await api(owner, "PATCH", "/api/pos-settings", {
      expiredBatchPolicy: "block",
    });
    assert.equal(restore.status, 200);
  });

  it("a partial return restores the ORIGINAL batches (provenance), RETURN- only as fallback", async () => {
    const saleId = (globalThis as any).__fefoSaleId as number;
    assert.ok(saleId, "FEFO sale from the earlier test");
    // Consumption was B-10D 5 + B-30D 1. Return 3 → B-10D gets all 3
    // (largest consumption first). refunds_all defaults to a FULL return,
    // so the partial case names the line quantity explicitly.
    const itemRows = await dbQuery(
      "SELECT id FROM sale_items WHERE sale_id = $1",
      [saleId],
    );
    const refund = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${saleId}`,
      {
        reason: "customer_request",
        disposition: "restock",
        refundMethod: "cash",
        quantities: [{ saleItemId: itemRows[0]!.id, quantity: 3 }],
      },
    );
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal(await batchQty("B-10D"), 3);
    assert.equal(await batchQty("B-30D"), 2);
    const fallback = await dbQuery(
      "SELECT count(*)::int AS n FROM inventory_batches WHERE batch_number LIKE 'RETURN-%' AND business_id = $1",
      [owner.businessId],
    );
    assert.equal(fallback[0]!.n, 0);

    // Full return of the remaining 3 units → both lots back to 5.
    const refund2 = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${saleId}`,
      {
        reason: "customer_request",
        disposition: "restock",
        refundMethod: "cash",
        quantities: [{ saleItemId: itemRows[0]!.id, quantity: 3 }],
      },
    );
    assert.equal(refund2.status, 200, JSON.stringify(refund2.body));
    assert.equal(await batchQty("B-10D"), 5);
    // B-30D was never fully drained: FEFO took 1 + manual took 2 → the full
    // return restores its last outstanding unit → 3.
    assert.equal(await batchQty("B-30D"), 3);
    const fallback2 = await dbQuery(
      "SELECT count(*)::int AS n FROM inventory_batches WHERE batch_number LIKE 'RETURN-%' AND business_id = $1",
      [owner.businessId],
    );
    assert.equal(fallback2[0]!.n, 0);
  });

  it("concurrent manual-batch sales cannot oversell the selected batch", async () => {
    const day = (offset: number) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    await dbQuery(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
       VALUES ($1, $2, $3, 'B-RACE', 4, 5, 5, $4)`,
      [owner.businessId, batchVariantId, locationId, day(60)],
    );
    await dbQuery(
      "UPDATE inventory_stock SET quantity = quantity + 10 WHERE business_id = $1 AND variant_id = $2 AND location_id = $3",
      [owner.businessId, batchVariantId, locationId],
    );
    const race = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-RACE' AND business_id = $1",
      [owner.businessId],
    );
    const results = await Promise.allSettled([
      createSale([
        { variantId: batchVariantId, quantity: 5, batchId: race[0]!.id },
      ]),
      createSale([
        { variantId: batchVariantId, quantity: 5, batchId: race[0]!.id },
      ]),
    ]);
    const statuses = results.map((r) =>
      r.status === "fulfilled" ? r.value.status : 0,
    );
    const bodies = results.map((r) =>
      r.status === "fulfilled" ? r.value.body : String(r.reason),
    );
    assert.equal(statuses.filter((s) => s === 201).length, 1, JSON.stringify(bodies));
    assert.equal(statuses.filter((s) => s === 409).length, 1, JSON.stringify(bodies));
    // Exactly 5 consumed from the winning sale.
    assert.equal(await batchQty("B-RACE"), 0);
  });

  it("offline sync flags an expired selection as an expired_batch_selected conflict and applies nothing", async () => {
    const expired = await dbQuery(
      "SELECT id FROM inventory_batches WHERE batch_number = 'B-EXPIRED' AND business_id = $1",
      [owner.businessId],
    );
    const terminalId = (
      await dbQuery(
        `INSERT INTO pos_terminals (business_id, location_id, name) VALUES ($1, $2, 'FEFO Offline Counter') RETURNING id`,
        [owner.businessId, locationId],
      )
    )[0].id;
    const key = `fefo-offline-${Date.now()}`;
    const op = {
      opId: key,
      type: "sale.create",
      payload: {
        sale: {
          saleDate: new Date().toISOString(),
          customerId: null,
          payments: [{ method: "cash", amount: 10, tendered: 10 }],
          discount: null,
          vatPercent: 0,
          idempotencyKey: key,
          items: [
            {
              variantId: batchVariantId,
              quantity: 1,
              unitPrice: 10,
              discount: null,
              batchId: expired[0]!.id,
            },
          ],
        },
      },
    };
    const sync = await api(
      owner,
      "POST",
      "/api/offline/sync",
      { ops: [op] },
      { "X-Terminal-Id": String(terminalId) },
    );
    assert.equal(sync.status, 200, JSON.stringify(sync.body));
    assert.equal(sync.body.data.results[0].status, "failed");
    const conflicts = await dbQuery(
      "SELECT reason FROM sync_conflicts WHERE op_id = $1",
      [key],
    );
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]!.reason, "expired_batch_selected");
    // The sale was NOT applied.
    const sales = await dbQuery(
      "SELECT count(*)::int AS n FROM sales WHERE idempotency_key = $1",
      [key],
    );
    assert.equal(sales[0]!.n, 0);
    assert.equal(await batchQty("B-EXPIRED"), 5);
  });

  it("non-batch products keep single-batch consumption unchanged", async () => {
    const sale = await createSale([{ variantId: plainVariantId, quantity: 2 }]);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const consumed = await saleConsumption(sale.body.data.sale.id);
    // One opening-stock batch covers the line (id-order, no expiry).
    assert.equal(consumed.length, 1);
    const batch = await dbQuery(
      "SELECT batch_number, expiry_date FROM inventory_batches WHERE id = $1",
      [consumed[0]!.batchId],
    );
    assert.match(batch[0]!.batch_number, /^FPLNB-/);
    assert.equal(batch[0]!.expiry_date, null);
  });

  it("stock transfers consume FEFO at the source and never ship expired stock", async () => {
    // Earlier rejected sales left all five expired units on hand.
    const create = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationId,
      toLocationId: secondLocationId,
      items: [{ variantId: batchVariantId, quantity: 2 }],
    });
    assert.equal(create.status, 201, JSON.stringify(create.body));
    const transferId = payload<{ id: number }>(create).id;
    const authorize = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transferId}/authorize`,
      {},
    );
    assert.equal(authorize.status, 200, JSON.stringify(authorize.body));
    const ship = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transferId}/ship`,
      {},
    );
    assert.equal(ship.status, 200, JSON.stringify(ship.body));
    // The two shipped units came from B-10D (earliest expiry), not B-EXPIRED.
    assert.equal(await batchQty("B-10D"), 3);
    assert.equal(await batchQty("B-EXPIRED"), 5);
  });

  it("uses the business day when the UTC and business dates disagree", async () => {
    const [settings] = await dbQuery(`
      SELECT timezone AS original,
        CASE WHEN EXTRACT(hour FROM (now() AT TIME ZONE 'UTC')) < 10
          THEN 'Pacific/Honolulu' ELSE 'Pacific/Kiritimati' END AS chosen
      FROM businesses WHERE id = $1`, [owner.businessId]);
    try {
      await dbQuery("UPDATE businesses SET timezone = $2 WHERE id = $1", [owner.businessId, settings.chosen]);
      const ids = await dbQuery(`INSERT INTO inventory_batches (business_id, variant_id, location_id,
           batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
         SELECT b.id, $2, $3, label, 4, 1, 1, (now() AT TIME ZONE b.timezone)::date + offset_days
         FROM businesses b CROSS JOIN (VALUES ('LOCAL-YESTERDAY', -1), ('LOCAL-TODAY', 0)) AS d(label, offset_days)
         WHERE b.id = $1 RETURNING id, batch_number`, [owner.businessId, batchVariantId, locationId]);
      const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
      const visible = payload<{ batchNumber: string }[]>(picker).map((row) => row.batchNumber);
      assert.ok(visible.includes("LOCAL-TODAY"));
      assert.ok(!visible.includes("LOCAL-YESTERDAY"));
      const expired = ids.find((row) => row.batch_number === "LOCAL-YESTERDAY");
      const sale = await createSale([{ variantId: batchVariantId, quantity: 1, batchId: expired.id }]);
      assert.equal(sale.status, 409);
      assert.match(sale.body.message, /Expired batch LOCAL-YESTERDAY/);
    } finally {
      await dbQuery("UPDATE businesses SET timezone = $2 WHERE id = $1", [owner.businessId, settings.original]);
      await dbQuery("DELETE FROM inventory_batches WHERE business_id = $1 AND batch_number IN ('LOCAL-YESTERDAY', 'LOCAL-TODAY')",
        [owner.businessId]);
    }
  });

  it("keeps quarantined stock physical and disposes an approved case at carrying cost exactly once", async () => {
    const [batch] = await dbQuery(`INSERT INTO inventory_batches (business_id, variant_id, location_id,
      batch_number, purchase_price, additional_cost_per_unit, quantity_received, quantity_remaining, expiry_date)
      VALUES ($1, $2, $3, 'QUALITY-CASE', 45, 5, 40, 40, CURRENT_DATE + 90) RETURNING id`,
      [owner.businessId, batchVariantId, locationId]);
    await dbQuery("UPDATE inventory_stock SET quantity = quantity + 40 WHERE business_id = $1 AND variant_id = $2 AND location_id = $3",
      [owner.businessId, batchVariantId, locationId]);
    const activation = await api(owner, "POST", "/api/finance/activation", {
      accounts: [{ name: "Quality test cash", type: "cash", openingBalance: 100 }],
    });
    assert.ok(activation.status < 300, JSON.stringify(activation.body));
    const path = `/api/inventory/batches/${batch.id}/quality`;
    await dbQuery("UPDATE product_variants SET reorder_point=10 WHERE business_id=$1 AND id=$2", [owner.businessId, batchVariantId]);
    const planned = async () => (await computeReorderRows(owner.businessId, locationId)).find((row) => row.variantId === batchVariantId)!;
    const beforeHold = await planned();
    const quarantine = await api(owner, "POST", path, {
      action: "quarantine", quantity: 32, reason: "Broken packaging", requestKey: randomUUID(),
    });
    assert.equal(quarantine.status, 200, JSON.stringify(quarantine.body));
    assert.equal(await batchQty("QUALITY-CASE"), 40);
    const afterHold = await planned();
    assert.equal(afterHold.currentStock, beforeHold.currentStock);
    assert.equal(afterHold.availableQuantity, beforeHold.availableQuantity - 32);
    const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
    assert.equal(payload<{ id: number; quantityRemaining: number }[]>(picker).find((row) => row.id === batch.id)?.quantityRemaining, 8);
    const blocked = await createSale([{ variantId: batchVariantId, quantity: 9, batchId: batch.id }]);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));

    const reportUrl = `/api/reports/inventory/batches?locationId=${locationId}&search=QUALITY-CASE&batchView=`;
    const held = await api(owner, "GET", reportUrl + "held");
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(held.body.data.total, 1);
    assert.equal(held.body.data.data[0].eligible, 8);
    assert.equal(held.body.data.summary.held, 1);
    const caseId = quarantine.body.data.caseId;
    const release = await api(owner, "POST", path, { action: "release", caseId, quantity: 2,
      reason: "Passed inspection", requestKey: randomUUID() });
    assert.equal(release.status, 200, JSON.stringify(release.body));
    const input = { action: "dispose", caseId, quantity: 30, reason: "Approved packaging loss", requestKey: randomUUID() };
    const [first, retry] = await Promise.all([api(owner, "POST", path, input), api(owner, "POST", path, input)]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body, retry.body);
    assert.equal(await batchQty("QUALITY-CASE"), 10);
    const posting = await dbQuery(`SELECT a.code, l.debit::float8 AS debit, l.credit::float8 AS credit
      FROM journal_entries j JOIN journal_entry_lines l ON l.entry_id = j.id
      JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE j.business_id = $1 AND j.source_type = 'batch_disposal' AND j.source_id = $2 ORDER BY a.code`,
      [owner.businessId, first.body.data.eventId]);
    assert.deepEqual(posting, [{ code: "1050", debit: 0, credit: 1500 }, { code: "5070", debit: 1500, credit: 0 }]);
    const trace = await api(owner, "GET", `/api/reports/inventory/batches/${batch.id}`);
    assert.equal(trace.status, 200, JSON.stringify(trace.body));
    assert.equal(trace.body.data.batch.quarantinedQuantity, 0);
    assert.equal((await api(owner,"GET",reportUrl+"held")).body.data.total, 0);
    const disposed = await api(owner,"GET",reportUrl+"disposed");
    assert.equal(disposed.body.data.data[0].disposed, 30);
    assert.equal(disposed.body.data.summary.disposalCost, 1500);
    assert.deepEqual(trace.body.data.history.map((row: { kind: string }) => row.kind), ["dispose", "release", "quarantine"]);
  });

  it("blocks a recalled lot across locations and revalidates an authorized transfer", async () => {
    const [lot] = await dbQuery(`INSERT INTO inventory_manufacturer_lots (business_id, variant_id, manufacturer, lot_number)
      VALUES ($1, $2, 'Test Manufacturer', 'QUALITY-RECALL') RETURNING id`, [owner.businessId, batchVariantId]);
    const [origin, destination] = await dbQuery(`INSERT INTO inventory_batches
      (business_id, variant_id, location_id, manufacturer_lot_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
      VALUES ($1, $2, $3, $5, 'RECALL-MAIN', 50, 4, 4, CURRENT_DATE+5),
             ($1, $2, $4, $5, 'RECALL-OTHER', 50, 4, 4, CURRENT_DATE+5) RETURNING id`,
      [owner.businessId, batchVariantId, locationId, secondLocationId, lot.id]);
    for (const branch of [locationId, secondLocationId]) {
      await dbQuery(`INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity) VALUES ($1,$2,$3,4)
        ON CONFLICT (business_id, variant_id, location_id) DO UPDATE SET quantity = inventory_stock.quantity + 4`,
        [owner.businessId, batchVariantId, branch]);
    }
    const transfer = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationId, toLocationId: secondLocationId, items: [{ variantId: batchVariantId, quantity: 1 }],
    });
    assert.equal(transfer.status, 201);
    const transferPath = `/api/stock-transfers/${transfer.body.data.id}`;
    assert.equal((await api(owner, "POST", `${transferPath}/authorize`, {})).status, 200);
    const transit = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationId, toLocationId: secondLocationId, items: [{ variantId: batchVariantId, quantity: 1 }],
    });
    assert.equal(transit.status, 201);
    const transitPath = `/api/stock-transfers/${transit.body.data.id}`;
    assert.equal((await api(owner, "POST", `${transitPath}/authorize`, {})).status, 200);
    assert.equal((await api(owner, "POST", `${transitPath}/ship`, {})).status, 200);
    assert.equal(await batchQty("RECALL-MAIN"), 3);
    const inboundPlan = async () => (await computeReorderRows(owner.businessId, secondLocationId)).find((row) => row.variantId === batchVariantId)!;
    const beforeRecall = await inboundPlan();
    const recallPath = `/api/inventory/manufacturer-lots/${lot.id}/recall`;
    const recall = { reason: "Manufacturer notice", requestKey: randomUUID() };
    const activated = await api(owner, "POST", recallPath, recall);
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    const afterRecall = await inboundPlan();
    const followUp = `/api/inventory/batches/${origin.id}/reviews`;
    assert.equal((await api(owner,"GET",followUp)).body.data.impact.transit,true);
    assert.equal((await api(owner,"POST",followUp,{kind:"close",reason:"Shipment outstanding"})).status,409);
    assert.equal(afterRecall.inTransitQuantity, beforeRecall.inTransitQuantity);
    assert.equal(afterRecall.availableQuantity, beforeRecall.availableQuantity - 5);
    const now = new Date().toISOString();
    const projection = await readProjectionInventory(db, owner.businessId, secondLocationId, batchVariantId, now, now.slice(0, 10));
    assert.ok(projection?.inbound.some((line) => line.kind === "transfer" && line.restricted === 1));
    assert.deepEqual((await api(owner, "POST", recallPath, recall)).body, activated.body);
    for (const [branch, batch] of [[locationId, origin], [secondLocationId, destination]] as const) {
      const headers = { "X-Location-Id": String(branch) };
      const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`, undefined, headers);
      assert.equal(picker.status, 200);
      assert.ok(!payload<{ id: number }[]>(picker).some((row) => row.id === batch.id));
      const trace = await api(owner, "GET", `/api/reports/inventory/batches/${batch.id}`);
      assert.equal(trace.body.data.batch.recalled, true);
      const scoped = await api(owner, "GET", `/api/reports/inventory/batches/${batch.id}?locationId=${branch}`);
      assert.equal(scoped.body.data.distribution.length, 1);
      assert.equal(scoped.body.data.distribution[0].quantity, branch === locationId ? 3 : 4);
      assert.equal(trace.body.data.batch.quantityRemaining, branch === locationId ? 3 : 4);
    }
    const sale = await createSale([{ variantId: batchVariantId, quantity: 1, batchId: origin.id }]);
    assert.equal(sale.status, 409);
    const shipped = await api(owner, "POST", `${transferPath}/ship`, {});
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
    assert.equal(await batchQty("RECALL-MAIN"), 3);
    const received = await api(owner, "POST", `${transitPath}/receive`, {});
    assert.equal(received.status, 200, JSON.stringify(received.body));
    const [arrived] = await dbQuery(`SELECT id, manufacturer_lot_id FROM inventory_batches
      WHERE business_id = $1 AND location_id = $2 AND source_batch_id = $3`,
      [owner.businessId, secondLocationId, origin.id]);
    assert.equal(arrived.manufacturer_lot_id, lot.id);
    const arrivedTrace = await api(owner, "GET", `/api/reports/inventory/batches/${arrived.id}`);
    assert.equal(arrivedTrace.body.data.batch.recalled, true);
    assert.equal((await api(owner,"GET",followUp)).body.data.impact.transit,false);
    const destinationPicker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`, undefined,
      { "X-Location-Id": String(secondLocationId) });
    assert.ok(!payload<{ id: number }[]>(destinationPicker).some((row) => row.id === arrived.id));
  });

  it("requires a batch selection when exact checkout is enabled", async () => {
    await api(owner, "PUT", "/api/inventory/expiry-policy", {
      requireExpiry: null, minReceiveDays: null, minSaleDays: null, requireExactBatch: true,
    });
    const sale = await createSale([{ variantId: batchVariantId, quantity: 1 }]);
    assert.equal(sale.status, 409, JSON.stringify(sale.body));
    assert.match(sale.body.message, /Select the physical batch/);
    const picker = await api(owner, "GET", `/api/variants/${batchVariantId}/batches`);
    const [batch] = payload<{ id: number; requiresConnectedCheckout: boolean }[]>(picker);
    assert.equal(batch?.requiresConnectedCheckout, true);
    const [terminal] = await dbQuery(`INSERT INTO pos_terminals (business_id, location_id, name)
      VALUES ($1, $2, 'Exact match offline test') RETURNING id`, [owner.businessId, locationId]);
    const opId = randomUUID();
    const replay = await api(owner, "POST", "/api/offline/sync", {
      ops: [{ opId, type: "sale.create", payload: { sale: {
        saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: 0, idempotencyKey: opId,
        payments: [{ method: "cash", amount: 10, tendered: 10 }],
        items: [{ variantId: batchVariantId, quantity: 1, unitPrice: 10, discount: null, batchId: batch!.id }],
      } } }],
    }, { "X-Terminal-Id": String(terminal.id) });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.results[0].status, "failed");
    assert.deepEqual(await dbQuery("SELECT id FROM sales WHERE business_id = $1 AND idempotency_key = $2",
      [owner.businessId, opId]), []);
    const line = { variantId: batchVariantId, quantity: 1, batchId: batch!.id };
    assert.equal((await createSale([line])).status, 409);
    assert.equal((await createSale([{ ...line, batchScan: randomUUID() }])).status, 409);
    const [label] = await dbQuery("SELECT scan_code FROM inventory_batches WHERE id=$1 AND business_id=$2", [batch!.id,owner.businessId]);
    const exact = await createSale([{ ...line, batchScan: label.scan_code }]);
    assert.equal(exact.status, 201, JSON.stringify(exact.body));
  });

  it("requires live approval and exact allocation for a non-stacking batch price", async () => {
    const [batch, other] = await dbQuery(`INSERT INTO inventory_batches (business_id,variant_id,location_id,
      batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
      VALUES ($1,$2,$3,'OFFER',4,5,5,CURRENT_DATE+12), ($1,$2,$3,'NORMAL',4,5,5,CURRENT_DATE+80) RETURNING id, scan_code`,
      [owner.businessId,batchVariantId,locationId]);
    await dbQuery("UPDATE inventory_stock SET quantity=quantity+10 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",
      [owner.businessId,batchVariantId,locationId]);
    const path = `/api/inventory/batches/${batch.id}/markdowns`;
    const review = await api(owner, "GET", path);
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const { today, until, suggestion } = review.body.data;
    assert.equal(suggestion.price, 9);
    const proposal = { action: "propose", price: 9, startsOn: today, endsOn: until, reason: "Short dated stock" };
    assert.equal((await api(owner, "POST", path, { ...proposal, price: 3 })).status, 409);
    const proposed = await api(owner, "POST", path, proposal);
    assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
    const id = proposed.body.data.id;
    const item = { variantId: batchVariantId, quantity: 2, batchId: batch.id, batchScan: batch.scan_code, markdownId: id, discount: null, unitPrice: 9 };
    const quote = (line: object) => api(owner, "POST", "/api/sales/quote", { items: [line] });
    assert.equal((await quote(item)).status, 409);
    assert.equal((await api(owner, "POST", path, proposal)).status, 409);
    const wrongScope = await api(owner, "POST", `${path}?locationId=${secondLocationId}`, { action: "approve", id });
    assert.equal(wrongScope.status, 404);
    assert.equal((await api(owner, "POST", path, { action: "approve", id })).status, 200);
    assert.equal((await quote({ ...item, batchId: other.id })).status, 409);
    await dbQuery("UPDATE product_variants SET min_selling_price=9.5 WHERE id=$1 AND business_id=$2", [batchVariantId, owner.businessId]);
    assert.equal((await createSale([item], { items: [item] })).status, 409);
    await dbQuery("UPDATE product_variants SET min_selling_price=null WHERE id=$1 AND business_id=$2", [batchVariantId, owner.businessId]);
    assert.equal((await quote({ ...item, discount: { type: "fixed", value: 1 } })).status, 409);
    assert.equal((await quote({ ...item, markdownId: null, batchId: other.id })).body.data.finalTotal, 20);
    const approved = await quote(item);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.finalTotal, 18);
    const sale = await createSale([item], { items: [item], reviewedTotal: 18 });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(await batchQty("OFFER"), 3);
    assert.equal(await batchQty("NORMAL"), 5);
    const evidence = (await api(owner, "GET", path)).body.data.offers[0];
    assert.equal(evidence.units, 2);
    assert.equal(evidence.marginPercent,55.56);
    assert.deepEqual(evidence.recovery, { revenue: 18, reduction: 2, profit: 10 });
    assert.equal((await api(owner, "POST", path, { action: "cancel", id })).status, 200);
    assert.equal((await createSale([item], { items: [item] })).status, 409);
    assert.equal(await batchQty("OFFER"), 3);
    const saleId = sale.body.data.sale.id;
    const [sold] = await dbQuery("SELECT id FROM sale_items WHERE sale_id=$1 AND business_id=$2", [saleId, owner.businessId]);
    const refund = await api(owner, "POST", `/api/sold_products/refunds_all/${saleId}`, {
      reason: "customer_request", disposition: "restock", refundMethod: "cash",
      quantities: [{ saleItemId: sold.id, quantity: 1 }],
    });
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal(await batchQty("OFFER"), 4);
    assert.equal((await api(owner,"GET",path)).body.data.offers[0].retainedPercent,50);
    assert.deepEqual((await api(owner, "GET", path)).body.data.offers[0].recovery,
      { revenue: 9, reduction: 1, profit: 5 });
  });

  it("ties quarantine and irreversible disposal to one in-stock serial", async () => {
    const [b] = await dbQuery("SELECT id,quantity_remaining FROM inventory_batches WHERE business_id=$1 AND variant_id=$2 AND location_id=$3 AND quantity_remaining>=2 LIMIT 1",[owner.businessId,plainVariantId,locationId]);
    await dbQuery("UPDATE products SET tracking_type='serial' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1 AND business_id=$2)", [plainVariantId, owner.businessId]);
    await dbQuery("INSERT INTO serial_numbers (business_id,location_id,variant_id,batch_id,serial_number) VALUES ($1,$2,$3,$4,'HOLD-A'),($1,$2,$3,$4,'HOLD-B')",[owner.businessId,locationId,plainVariantId,b.id]);
    const change = (action: string, serialNumber: string, caseId?: number) => api(owner,"POST",`/api/inventory/batches/${b.id}/quality`,
      { action,serialNumber,quantity:1,reason:"Serial inspection",requestKey:randomUUID(),caseId });
    const hold = await change("quarantine","HOLD-A");
    assert.equal(hold.status,200,JSON.stringify(hold.body));
    assert.equal((await change("quarantine","HOLD-A")).status,409);
    assert.equal((await change("release","HOLD-B",hold.body.data.caseId)).status,409);
    assert.equal((await change("release","HOLD-A",hold.body.data.caseId)).status,200);
    const again = await change("quarantine","HOLD-A");
    assert.equal((await change("dispose","HOLD-A",again.body.data.caseId)).status,200);
    assert.equal((await change("quarantine","HOLD-A")).status,409);
    assert.deepEqual((await dbQuery("SELECT status FROM serial_numbers WHERE business_id=$1 AND batch_id=$2 ORDER BY serial_number",[owner.businessId,b.id])).map(r=>r.status),["disposed","in_stock"]);
  });

  it("closes recall follow-up only after the exposed invoice is resolved", async () => {
    const [lot] = await dbQuery("INSERT INTO inventory_manufacturer_lots(business_id,variant_id,manufacturer,lot_number) VALUES($1,$2,'Maker','CALL') RETURNING id",[owner.businessId,batchVariantId]);
    const [b] = await dbQuery("INSERT INTO inventory_batches(business_id,variant_id,location_id,manufacturer_lot_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date) VALUES ($1,$2,$3,$4,'CALL',4,1,1,CURRENT_DATE+60) RETURNING id,scan_code",[owner.businessId,batchVariantId,locationId,lot.id]);
    await dbQuery("UPDATE inventory_stock SET quantity=quantity+1 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",[owner.businessId,batchVariantId,locationId]);
    const sold=await createSale([{variantId:batchVariantId,quantity:1,batchId:b.id,batchScan:b.scan_code}]);
    assert.equal(sold.status,201,JSON.stringify(sold.body));
    const path=`/api/inventory/batches/${b.id}/reviews`;
    const activate=await api(owner,"POST",`/api/inventory/manufacturer-lots/${lot.id}/recall`,{reason:"Product notice",requestKey:randomUUID()});
    assert.equal(activate.status,200);
    const review=await api(owner,"GET",path);
    assert.equal(review.status,200,JSON.stringify(review.body));
    const saleId=sold.body.data.sale.id;
    assert.equal(review.body.data.impact.sales[0].saleId,saleId);
    const change=(kind:string)=>api(owner,"POST",path,{kind,reason:"Recorded by owner",...(kind==="close"?{}:{saleId})});
    assert.equal((await change("close")).status,409);
    assert.equal((await change("acknowledge")).status,409);
    assert.equal((await change("contact")).status,200);
    assert.equal((await change("acknowledge")).status,200);
    assert.equal((await change("close")).status,200);
    assert.equal((await api(owner,"GET",path)).body.data.impact.closed,true);
    const metrics=await api(owner,"GET","/api/inventory/batch-recovery");
    assert.equal(metrics.status,200,JSON.stringify(metrics.body));
    assert.equal(metrics.body.data.months[0].profit,5);
  });

  it("serializes twelve competing live checkouts against six scanned units", async () => {
    const rounds = process.env.STRESS_BATCH === "1" ? 20 : 1;
    const times: number[] = [];
    const balance = async () => (await dbQuery("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",[owner.businessId,batchVariantId,locationId]))[0].quantity;
    const initial = await balance();
    for (let i = 0; i < rounds; i++) {
      const [b] = await dbQuery("INSERT INTO inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date) VALUES ($1,$2,$3,$4,4,6,6,CURRENT_DATE+60) RETURNING id,scan_code",[owner.businessId,batchVariantId,locationId,"LOAD"+i]);
      await dbQuery("UPDATE inventory_stock SET quantity=quantity+6 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",[owner.businessId,batchVariantId,locationId]);
      const responses = await Promise.all(Array.from({length:12},async()=>{
        const start = performance.now();
        const result = await createSale([{variantId:batchVariantId,quantity:1,batchId:b.id,batchScan:b.scan_code}]);
        times.push(performance.now()-start);
        return result;
      }));
      const statuses = responses.map(r=>r.status).sort();
      assert.deepEqual(statuses,[201,201,201,201,201,201,409,409,409,409,409,409]);
      assert.equal(await batchQty("LOAD"+i),0);
      const [sold] = await dbQuery("SELECT SUM(quantity)::float8 AS qty FROM sale_item_batch_consumptions WHERE batch_id=$1 AND business_id=$2",[b.id,owner.businessId]);
      assert.equal(sold.qty,6);
      assert.equal(await balance(), initial);
    }
    const unbalanced = await dbQuery(`SELECT j.id FROM journal_entries j
      LEFT JOIN journal_entry_lines l ON l.entry_id=j.id WHERE j.business_id=$1
      GROUP BY j.id HAVING count(l.entry_id)<2 OR sum(l.debit)<>sum(l.credit)`,[owner.businessId]);
    assert.deepEqual(unbalanced,[]);
    times.sort((a,b)=>a-b);
    if (rounds > 1) {
      const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
      console.log("Checkout stress", times.length, percentile(0.5), percentile(0.95), times.at(-1));
    }
  });

  if (process.env.BENCH_BATCH_REPORT === "1") it("measures the scoped batch workspace at scale", async () => {
    const { getBatchExpiryReport } = await import("../modules/reports/reports.service.js");
    const { sql } = await import("drizzle-orm");
    const rollback = new Error("discard benchmark fixtures");
    for (const count of [1000, 10000, 100000]) {
      await assert.rejects(db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO inventory_batches
          (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining, expiry_date)
          SELECT ${owner.businessId},${batchVariantId},${locationId},${randomUUID()}::text || n,4,5,5,
            CURRENT_DATE + (n % 180) FROM generate_series(1,${count}::int) n`);
        const durations: number[] = [];
        for (let i = 0; i <= 20; i++) {
          const start = performance.now();
          const page = await getBatchExpiryReport(owner.businessId, { page: 1, limit: 50, period: "this_month", sortDir: "asc" }, locationId, true, true, tx);
          assert.ok(page.total >= count);
          if (i) durations.push(Math.round(performance.now() - start));
        }
        durations.sort((a,b) => a-b);
        console.log("Batch benchmark", { count, p50: durations[9], p95: durations[18], max: durations[19] });
        throw rollback;
      }), (error) => error === rollback);
    }
  });
});
