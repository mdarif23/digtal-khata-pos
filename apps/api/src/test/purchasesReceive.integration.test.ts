/**
 * Purchase receive integration tests (audit gap: receiving was never
 * exercised end-to-end): PO creation, partial/full receiving, stock + batch
 * + movement side effects, payment caps, location locking — against a REAL
 * PostgreSQL database. Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import {
  authHeaders,
  createOwnerCtx,
  getJson,
  postJson,
  type OwnerCtx,
} from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("purchase receive integration", { skip: !runIntegration }, () => {
  let closeServer: (() => Promise<void>) | null = null;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  before(async () => {
    pg = await connectTestDb();
    await ensureRbacSeed();
    const server = startTestServer();
    baseUrl = server.baseUrl;
    closeServer = server.close;
  });

  after(async () => {
    await closeServer?.();
    await pg?.end();
    pg = null;
  });

  let counter = 0;

  async function seedVariant(
    businessId: number,
    qty = 0,
    trackingType = "none",
  ): Promise<number> {
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', $3, 'active') RETURNING id`,
      [businessId, `Product ${Date.now()}-${(counter += 1)}`, trackingType],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 100, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SKU-${Date.now()}-${(counter += 1)}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    return variant.rows[0]!.id as number;
  }

  async function stockRow(businessId: number, variantId: number) {
    const { rows } = await pg!.query(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [businessId, variantId],
    );
    return rows[0] as { quantity: number } | undefined;
  }

  async function createSupplier(ctx: OwnerCtx): Promise<number> {
    const { status, body } = await postJson(
      baseUrl,
      ctx,
      "/api/contacts/supplier",
      {
        supplierName: `Supplier ${Date.now()}-${(counter += 1)}`,
        phone: "+8801711000000",
        email: `supplier-${Date.now()}-${(counter += 1)}@example.test`,
        address: "Test address",
      },
    );
    assert.equal(status, 201, `supplier create failed: ${JSON.stringify(body)}`);
    const id = body?.data?.supplierId;
    assert.ok(id, "supplierId missing from response");
    return Number(id);
  }

  async function createPurchase(
    ctx: OwnerCtx,
    supplierId: number | null,
    variantId: number,
    qty: number,
    price: number,
  ): Promise<{ id: number; poNumber: string }> {
    const { status, body } = await postJson(baseUrl, ctx, "/api/purchases", {
      items: [{ variantId, quantity: qty, purchasePrice: price }],
      supplierId,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(status, 201, `purchase create failed: ${JSON.stringify(body)}`);
    assert.ok(body?.data?.id, "purchase id missing");
    return {
      id: Number(body.data.id),
      poNumber: body.data.purchaseOrderNumber,
    };
  }

  async function purchaseItemRows(purchaseId: number) {
    const { rows } = await pg!.query(
      `SELECT id, variant_id, quantity, received_quantity
       FROM purchase_items WHERE purchase_id = $1 ORDER BY id`,
      [purchaseId],
    );
    return rows as {
      id: number;
      variant_id: number;
      quantity: string;
      received_quantity: string;
    }[];
  }

  function receivePlan(
    rows: { id: number }[],
    plan: { receiveNow: number; unitCost: number; sellingPrice: number }[],
    trackingType = "none",
    batchesByItem: Record<
      number,
      { batchNumber: string; quantity: number }[]
    > = {},
    overReceiveReason?: string,
  ) {
    return rows.map((row, i) => ({
      itemId: row.id,
      trackingType,
      receiveNow: plan[i]?.receiveNow ?? 0,
      unitCost: plan[i]?.unitCost ?? 0,
      sellingPrice: plan[i]?.sellingPrice ?? 0,
      batches: (batchesByItem[row.id] ?? []).map((b) => ({
        ...b,
        manufacturedDate: "2026-01-01",
        expiryDate: "2027-01-01",
      })),
      serialNumbers: [],
      ...(overReceiveReason ? { overReceiveReason } : {}),
    }));
  }

  it("creates a purchase order with a per-business PO number", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive PO Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 5, 60);

    assert.match(purchase.poNumber, /^PO-\d{4}-\d{6}$/);

    const header = (await pg!.query(
      `SELECT total_amount, due_amount, paid_amount, status
       FROM purchases WHERE id = $1`,
      [purchase.id],
    )).rows[0] as {
      total_amount: string;
      due_amount: string;
      paid_amount: string;
      status: string;
    };
    assert.equal(Number(header.total_amount), 300);
    assert.equal(Number(header.due_amount), 300);
    assert.equal(Number(header.paid_amount), 0);
    assert.equal(header.status, "ordered");
  });

  it("receives in full: stock up, movement, AUTO batch, price overwrite, payment", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Full Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 5, 60);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 5, unitCost: 60, sellingPrice: 150 },
        ]),
        paymentAmount: 300,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 201, `receive failed: ${JSON.stringify(body)}`);
    assert.equal(body?.data?.status, "received");
    assert.equal(Number(body?.data?.paidAmount), 300);
    assert.equal(Number(body?.data?.dueAmount), 0);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock?.quantity, 5);

    const movement = (await pg!.query(
      `SELECT quantity FROM inventory_movements
       WHERE movement_type = 'purchase' AND reference_type = 'purchase'
         AND reference_id = $1`,
      [purchase.id],
    )).rows[0] as { quantity: number } | undefined;
    assert.ok(movement, "purchase movement row missing");
    assert.equal(Number(movement.quantity), 5);

    const batch = (await pg!.query(
      `SELECT batch_number, quantity_received, quantity_remaining
       FROM inventory_batches WHERE variant_id = $1 AND business_id = $2`,
      [variantId, owner.businessId],
    )).rows[0] as {
      batch_number: string;
      quantity_received: string;
      quantity_remaining: string;
    } | undefined;
    assert.ok(batch, "inventory batch missing after receive");
    assert.match(batch.batch_number, /^AUTO-/);
    assert.equal(Number(batch.quantity_received), 5);

    const price = (await pg!.query(
      "SELECT selling_price FROM product_variants WHERE id = $1",
      [variantId],
    )).rows[0] as { selling_price: string };
    assert.equal(Number(price.selling_price), 150);
  });

  it("supports partial receiving", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Partial Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 4, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 2, unitCost: 50, sellingPrice: 100 },
        ]),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 201, `receive failed: ${JSON.stringify(body)}`);
    assert.equal(body?.data?.status, "partially_received");
    assert.ok(Number(body?.data?.dueAmount) > 0, "due amount should remain");

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock?.quantity, 2);

    const [item] = rows;
    const refreshed = (await pg!.query(
      "SELECT received_quantity FROM purchase_items WHERE id = $1",
      [item!.id],
    )).rows[0] as { received_quantity: string };
    assert.equal(Number(refreshed.received_quantity), 2);
  });

  it("pins current behavior: an empty receive payload is a no-op", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Empty Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    // A receive with no item rows succeeds and touches nothing. The 404
    // "Missing receiving information" guard only fires when SOME items are
    // provided but a purchase item is left out of a non-empty payload.
    const { status } = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, []),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(status, 201);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock?.quantity ?? 0, 0);
  });

  it("rejects payments above the received value (no silent cap)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Cap Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 2, unitCost: 50, sellingPrice: 100 },
        ]),
        paymentAmount: 500, // way above the 100 received value
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.match(String(body?.message), /Payment cannot be greater/);

    // The exact received value is accepted.
    const ok = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 2, unitCost: 50, sellingPrice: 100 },
      ]),
      paymentAmount: 100,
      paymentMethod: "cash",
    });
    assert.equal(ok.status, 201, `receive failed: ${JSON.stringify(ok.body)}`);
    assert.equal(Number(ok.body?.data?.paidAmount), 100);
    assert.equal(Number(ok.body?.data?.dueAmount), 0);
  });

  // Give only these fixtures a second branch. Never depend on a different
  // suite overwriting the shared free trial's limits.
  async function multiBranchOwner(name: string) {
    const owner = await createOwnerCtx(baseUrl, name);
    const result = await pg!.query(
      `WITH plan AS (
         INSERT INTO subscription_plans (name, slug, interval, price, currency, features, is_active)
         VALUES ('Receiving test', $1, 'monthly', 500, 'BDT', '{"multiLocation":true}', true)
         RETURNING id
       )
       UPDATE subscriptions SET plan_id=plan.id FROM plan
       WHERE business_id=$2 AND status IN ('trialing','active')`,
      ["receiving-" + owner.businessId, owner.businessId],
    );
    assert.equal(result.rowCount, 1);
    return owner;
  }

  it("locks the purchase to the first receiving location", async () => {
    const owner = await multiBranchOwner("Receive Lock Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const branch = await postJson(baseUrl, owner, "/api/locations", {
      name: "Branch",
    });
    assert.equal(branch.status, 201);
    const branchId =
      branch.body?.data?.id ?? branch.body?.data?.location?.id;
    assert.ok(branchId, "branch location id missing");

    const first = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 1, unitCost: 50, sellingPrice: 100 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(first.status, 201);

    const second = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 1, unitCost: 50, sellingPrice: 100 },
        ]),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
      { "X-Location-Id": String(branchId) },
    );
    assert.equal(second.status, 409);
    assert.match(String(second.body?.message), /another location/);
  });

  it("requires batch quantities to sum to receiveNow", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Batch Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 3, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(
          rows,
          [{ receiveNow: 3, unitCost: 50, sellingPrice: 100 }],
          "batch",
          {
            [rows[0]!.id]: [{ batchNumber: "BATCH-A", quantity: 2 }],
          },
        ),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.equal(body?.message, "Invalid Purchase Data");
  });

  it("receives batch-tracked items into named batches", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Batches Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 3, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(
          rows,
          [{ receiveNow: 3, unitCost: 50, sellingPrice: 100 }],
          "batch",
          {
            [rows[0]!.id]: [
              { batchNumber: "BATCH-A", quantity: 2 },
              { batchNumber: "BATCH-B", quantity: 1 },
            ],
          },
        ),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 201, `receive failed: ${JSON.stringify(body)}`);

    const batches = (await pg!.query(
      `SELECT batch_number, quantity_remaining FROM inventory_batches
       WHERE variant_id = $1 AND business_id = $2 ORDER BY batch_number`,
      [variantId, owner.businessId],
    )).rows as { batch_number: string; quantity_remaining: string }[];
    assert.deepEqual(
      batches.map((b) => b.batch_number),
      ["BATCH-A", "BATCH-B"],
    );
    assert.deepEqual(
      batches.map((b) => Number(b.quantity_remaining)),
      [2, 1],
    );
  });

  it("rejects an expired or short-dated layer before changing stock or receiving any other layer", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Shelf Life Co");
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, null, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);
    const response = await fetch(`${baseUrl}/api/inventory/expiry-policy`, {
      method: "PUT",
      headers: authHeaders(owner),
      body: JSON.stringify({ requireExpiry: null, minReceiveDays: 60, minSaleDays: null }),
    });
    assert.equal(response.status, 200, await response.text());
    const { rows: [dates] } = await pg!.query(`SELECT
      ((now() AT TIME ZONE timezone)::date - 1)::text AS expired,
      ((now() AT TIME ZONE timezone)::date + 20)::text AS short,
      ((now() AT TIME ZONE timezone)::date + 60)::text AS minimum,
      ((now() AT TIME ZONE timezone)::date + 120)::text AS long
      FROM businesses WHERE id = $1`, [owner.businessId]);
    const receive = (expiryDate: string) => postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: [{
        ...receivePlan(rows, [{ receiveNow: 2, unitCost: 50, sellingPrice: 100 }], "batch")[0],
        batches: [
          { batchNumber: "LONG", quantity: 1, expiryDate: dates.long },
          { batchNumber: "CHECK", quantity: 1, expiryDate },
        ],
      }],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    const expired = await receive(dates.expired);
    assert.equal(expired.status, 400);
    assert.match(expired.body.message, /expired/);
    const short = await receive(dates.short);
    assert.equal(short.status, 400);
    assert.match(short.body.message, /20 days remaining.*60 days are required/);
    assert.equal((await stockRow(owner.businessId, variantId))?.quantity, 0);
    assert.equal(Number((await purchaseItemRows(purchase.id))[0]?.received_quantity), 0);
    const accepted = await receive(dates.minimum);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal((await stockRow(owner.businessId, variantId))?.quantity, 2);
  });

  it("preserves manufacturer lot identity across valued cost layers and a branch transfer", async () => {
    const owner = await multiBranchOwner("Manufacturer Lot Co");
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const { rows: [dates] } = await pg!.query(`SELECT
      ((now() AT TIME ZONE timezone)::date + 10)::text AS early,
      ((now() AT TIME ZONE timezone)::date + 90)::text AS late,
      ((now() AT TIME ZONE timezone)::date + 91)::text AS conflict
      FROM businesses WHERE id = $1`, [owner.businessId]);
    async function receive(label: string, lotNumber: string, count: number, unitCost: number, expiryDate: string) {
      const purchase = await createPurchase(owner, null, variantId, count, unitCost);
      const [item] = await purchaseItemRows(purchase.id);
      return postJson(baseUrl, owner, "/api/purchases/receive", {
        purchaseId: purchase.id,
        items: [{
          itemId: item!.id, trackingType: "batch", receiveNow: count, unitCost, sellingPrice: 100,
          batches: [{
            batchNumber: label, quantity: count, expiryDate, manufacturerLot: { manufacturer: "Test Manufacturer", lotNumber },
          }],
          serialNumbers: [],
        }],
        paymentAmount: 0, paymentMethod: "cash",
      });
    }
    const first = await receive("SUPPLIER-A", "PRINTED-A", 50, 60, dates.early);
    const second = await receive("SUPPLIER-B", "PRINTED-B", 100, 65, dates.late);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const sale = await postJson(baseUrl, owner, "/api/sales", {
      saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: 0,
      payments: [{ method: "cash", amount: 7000, tendered: 7000 }],
      items: [{ variantId, quantity: 70, unitPrice: 100, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const { rows: draws } = await pg!.query(`SELECT b.batch_number, c.quantity,
      (c.quantity * c.unit_cost_at_consumption)::float8 AS cost, b.quantity_remaining
      FROM sale_item_batch_consumptions c JOIN inventory_batches b
        ON b.id = c.batch_id AND b.business_id = c.business_id
      WHERE c.business_id = $1 AND c.sale_id = $2 ORDER BY c.id`, [owner.businessId, sale.body.data.sale.id]);
    assert.deepEqual(draws, [
      { batch_number: "SUPPLIER-A", quantity: 50, cost: 3000, quantity_remaining: 0 },
      { batch_number: "SUPPLIER-B", quantity: 20, cost: 1300, quantity_remaining: 80 },
    ]);

    assert.equal((await receive("SECOND-RECEIPT", "PRINTED-B", 10, 70, dates.late)).status, 201);
    const conflict = await receive("WRONG-EXPIRY", "PRINTED-B", 10, 70, dates.conflict);
    assert.equal(conflict.status, 409);
    assert.match(conflict.body.message, /dates conflict with manufacturer lot PRINTED-B/);
    assert.equal((await stockRow(owner.businessId, variantId))?.quantity, 90);
    const { rows: layers } = await pg!.query(`SELECT manufacturer_lot_id, purchase_price::float8 AS cost, purchase_item_id
      FROM inventory_batches WHERE business_id = $1 AND variant_id = $2 AND quantity_remaining > 0
      ORDER BY id`, [owner.businessId, variantId]);
    assert.equal(layers.length, 2);
    assert.equal(layers[0].manufacturer_lot_id, layers[1].manufacturer_lot_id);
    assert.notEqual(layers[0].purchase_item_id, layers[1].purchase_item_id);
    assert.deepEqual(layers.map((layer) => layer.cost), [65, 70]);

    const { rows: [source] } = await pg!.query("SELECT id FROM locations WHERE business_id = $1 AND is_default", [owner.businessId]);
    const destination = await postJson(baseUrl, owner, "/api/locations", { name: "Destination" });
    assert.equal(destination.status, 201);
    const transfer = await postJson(baseUrl, owner, "/api/stock-transfers", {
      fromLocationId: source.id, toLocationId: destination.body.data.id, items: [{ variantId, quantity: 1 }],
    });
    assert.equal(transfer.status, 201, JSON.stringify(transfer.body));
    const transferPath = `/api/stock-transfers/${transfer.body.data.id}`;
    for (const action of ["authorize", "ship", "receive"]) {
      const result = await postJson(baseUrl, owner, `${transferPath}/${action}`, {});
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const { rows: [destinationLayer] } = await pg!.query(`SELECT manufacturer_lot_id, expiry_date::text, landed_cost_per_unit::float8 AS cost
      FROM inventory_batches WHERE business_id = $1 AND variant_id = $2 AND location_id = $3`,
      [owner.businessId, variantId, destination.body.data.id]);
    assert.deepEqual(destinationLayer, { manufacturer_lot_id: layers[0].manufacturer_lot_id, expiry_date: dates.late, cost: 65 });
  });

  it("enforces the batch date requirements configured for the product", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Batch Date Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);
    const itemId = rows[0]!.id;
    const batch: {
      batchNumber: string;
      quantity: number;
      manufacturedDate: string | null;
      expiryDate: string | null;
    } = {
      batchNumber: "SUPPLIER-LOT",
      quantity: 1,
      manufacturedDate: null,
      expiryDate: null,
    };
    const submit = (batchData: typeof batch, trackingType = "batch") =>
      postJson(baseUrl, owner, "/api/purchases/receive", {
        purchaseId: purchase.id,
        items: [{
          itemId,
          trackingType,
          receiveNow: 1,
          unitCost: 50,
          sellingPrice: 100,
          batches: trackingType === "batch" ? [batchData] : [],
          serialNumbers: [],
        }],
        paymentAmount: 0,
        paymentMethod: "cash",
      });

    const missingExpiry = await submit(batch);
    assert.equal(missingExpiry.status, 400);
    assert.match(String(missingExpiry.body?.message), /Expiry date is required/);
    assert.equal((await submit(batch, "none")).status, 400);

    const expiryOnly = await submit({ ...batch, expiryDate: "2028-12-31" });
    assert.equal(expiryOnly.status, 201, JSON.stringify(expiryOnly.body));
    await pg!.query(
      `UPDATE products SET batch_manufacture_date_required = true, batch_expiry_date_required = false
       WHERE business_id = $1 AND id = (SELECT product_id FROM product_variants WHERE id = $2)`,
      [owner.businessId, variantId],
    );
    const items = await getJson(baseUrl, owner, "/api/purchases/items");
    assert.equal(items.status, 200);
    const receiveLine = items.body.find((item: { id: number }) => item.id === itemId);
    assert.equal(receiveLine.batchManufactureDateRequired, true);
    assert.equal(receiveLine.batchExpiryDateRequired, false);

    const secondBatch = { ...batch, batchNumber: "SUPPLIER-LOT-2" };
    const missingManufacture = await submit(secondBatch);
    assert.equal(missingManufacture.status, 400);
    assert.match(String(missingManufacture.body?.message), /Manufacture date is required/);
    const manufactureOnly = await submit({ ...secondBatch, manufacturedDate: "2026-01-15" });
    assert.equal(manufactureOnly.status, 201, JSON.stringify(manufactureOnly.body));

    const stored = await pg!.query(
      `SELECT manufactured_date::text AS manufacture, expiry_date::text AS expiry
       FROM inventory_batches WHERE purchase_item_id = $1 ORDER BY id`,
      [itemId],
    );
    assert.deepEqual(stored.rows, [
      { manufacture: null, expiry: "2028-12-31" },
      { manufacture: "2026-01-15", expiry: null },
    ]);
  });

  it("keeps the line cost at the PO cost across sessions with different receive costs (D1)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive D1 Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    // 10 ordered @ 100 → total 1000
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);

    // Session 1: 4 units @ 100, pay 400.
    const first = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 4, unitCost: 100, sellingPrice: 150 },
      ]),
      paymentAmount: 400,
      paymentMethod: "cash",
    });
    assert.equal(first.status, 201, `receive 1 failed: ${JSON.stringify(first.body)}`);
    assert.equal(Number(first.body?.data?.paidAmount), 400);
    assert.equal(Number(first.body?.data?.receivedAmount), 400);

    // Session 2 adds 6 × 200. The remaining payable is 1600 − 400.
    const capped = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 6, unitCost: 200, sellingPrice: 150 },
      ]),
      paymentAmount: 1200.01,
      paymentMethod: "cash",
    });
    assert.equal(capped.status, 400);
    assert.match(String(capped.body?.message), /Payment cannot be greater/);

    // Session 2, actual: 6 units @ 200, no payment.
    const second = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 6, unitCost: 200, sellingPrice: 150 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(second.status, 201, `receive 2 failed: ${JSON.stringify(second.body)}`);
    // Batch-authoritative received value: 4×100 + 6×200 = 1600.
    assert.equal(Number(second.body?.data?.receivedAmount), 1600);
    assert.equal(Number(second.body?.data?.dueAmount), 1200);
    assert.equal(second.body?.data?.status, "received");
    // Landed-cost feedback is always present (no document → not adjusted).
    assert.deepEqual(second.body?.data?.landedCost, {
      adjusted: false,
      amount: 0,
      documentId: null,
    });

    // The LINE cost stays the PO cost (100) — never overwritten.
    const line = (await pg!.query(
      "SELECT unit_cost, received_quantity FROM purchase_items WHERE id = $1",
      [rows[0]!.id],
    )).rows[0] as { unit_cost: string; received_quantity: string };
    assert.equal(Number(line.unit_cost), 100);
    assert.equal(Number(line.received_quantity), 10);

    // Per-session costs live on the batches: 4 @ 100 and 6 @ 200.
    const batches = (await pg!.query(
      `SELECT purchase_price, quantity_received FROM inventory_batches
       WHERE purchase_item_id = $1 AND business_id = $2 ORDER BY id`,
      [rows[0]!.id, owner.businessId],
    )).rows as { purchase_price: string; quantity_received: string }[];
    assert.deepEqual(
      batches.map((b) => Number(b.purchase_price)),
      [100, 200],
    );
    assert.deepEqual(
      batches.map((b) => Number(b.quantity_received)),
      [4, 6],
    );

    const catalog = await getJson(baseUrl, owner, "/api/products");
    assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
    const catalogVariant = catalog.body
      .flatMap((product: { variants: { id: number }[] }) => product.variants)
      .find((variant: { id: number }) => variant.id === variantId);
    assert.equal(catalogVariant?.lastPurchasePrice, 200);
    assert.equal(catalogVariant?.purchaseCost, 160);

    // A fully received purchase no longer accepts receives (payments for it
    // go through due-management, which shares the same limit math).
    const paymentOnly = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 0, unitCost: 0, sellingPrice: 0 },
      ]),
      paymentAmount: 600,
      paymentMethod: "cash",
    });
    assert.equal(paymentOnly.status, 409);

    // Same limit on the due-management supplier-payment path (shared
    // calculatePayments): reject anything above 1200 and allow exact settlement.
    const over = await postJson(
      baseUrl,
      owner,
      "/api/due-management/supplier-payment",
      { purchaseId: purchase.id, amount: 1200.01, method: "cash" },
    );
    assert.equal(over.status, 400);
    assert.match(String(over.body?.message), /Payment cannot be greater/);

    const settle = await postJson(
      baseUrl,
      owner,
      "/api/due-management/supplier-payment",
      { purchaseId: purchase.id, amount: 1200, method: "cash" },
    );
    assert.equal(settle.status, 201, `settle failed: ${JSON.stringify(settle.body)}`);
    assert.equal(Number(settle.body?.data?.outstandingAfter), 0);
  });

  it("accepts full payment using the edited receipt price", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Override Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 1, 149.05);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 1, unitCost: 200, sellingPrice: 250 },
        ]),
        paymentAmount: 200,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body?.data?.dueAmount, 0);
    const list = await getJson(baseUrl, owner, "/api/purchases/list");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = list.body?.data?.find((row: { id: number }) => row.id === purchase.id);
    assert.equal(listed?.totalAmount, 200);
    assert.equal(listed?.paidAmount, 200);
  });

  it("invoices zero-price lines at their accepted receipt costs", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Unpriced Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 5, 0);
    const rows = await purchaseItemRows(purchase.id);

    const firstReceipt = {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 2, unitCost: 25, sellingPrice: 150 },
      ]),
      paymentMethod: "cash",
    };
    const excess = await postJson(baseUrl, owner, "/api/purchases/receive", {
      ...firstReceipt,
      paymentAmount: 50.01,
    });
    assert.equal(excess.status, 400);
    assert.match(String(excess.body?.message), /available received balance \(50\.00\)/);

    const first = await postJson(baseUrl, owner, "/api/purchases/receive", {
      ...firstReceipt,
      paymentAmount: 20,
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body?.data?.dueAmount, 30);

    const second = await postJson(baseUrl, owner, "/api/purchases/receive", {
      ...firstReceipt,
      items: receivePlan(rows, [
        { receiveNow: 3, unitCost: 40, sellingPrice: 150 },
      ]),
      paymentAmount: 100,
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body?.data?.receivedAmount, 170);
    assert.equal(second.body?.data?.dueAmount, 50);

    const list = await getJson(baseUrl, owner, "/api/purchases/list");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = list.body?.data?.find((row: { id: number }) => row.id === purchase.id);
    assert.equal(listed?.subtotal, 170);
    assert.equal(listed?.totalAmount, 170);
    assert.equal(listed?.paidAmount, 120);
    assert.equal(listed?.dueAmount, 50);
  });

  it("rejects serial numbers that already exist in the business", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive SerialDup Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "serial");

    const serialItem = (row: { id: number }, serials: string[]) => ({
      itemId: row.id,
      trackingType: "serial",
      receiveNow: serials.length,
      unitCost: 50,
      sellingPrice: 100,
      batches: [],
      serialNumbers: serials,
    });

    const first = await createPurchase(owner, supplierId, variantId, 1, 50);
    const firstRows = await purchaseItemRows(first.id);
    const ok = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: first.id,
      items: [serialItem(firstRows[0]!, ["SN-DUP-1"])],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(ok.status, 201, `first serial receive failed: ${JSON.stringify(ok.body)}`);

    const second = await createPurchase(owner, supplierId, variantId, 2, 50);
    const secondRows = await purchaseItemRows(second.id);
    const dup = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: second.id,
      items: [serialItem(secondRows[0]!, ["SN-NEW-2", "SN-DUP-1"])],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(dup.status, 400);
    assert.match(String(dup.body?.message), /already exist/);
  });

  it("rejects the same serial listed for two lines sharing one variant", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive SerialX Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "serial");

    // Two purchase lines sharing the same variant on one PO.
    const { status: poStatus, body: poBody } = await postJson(
      baseUrl,
      owner,
      "/api/purchases",
      {
        items: [
          { variantId, quantity: 1, purchasePrice: 50 },
          { variantId, quantity: 1, purchasePrice: 50 },
        ],
        supplierId,
        purchaseDate: new Date().toISOString(),
      },
    );
    assert.equal(poStatus, 201, `purchase create failed: ${JSON.stringify(poBody)}`);
    const purchaseId = Number(poBody.data.id);
    const rows = await purchaseItemRows(purchaseId);
    assert.equal(rows.length, 2);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId,
        items: rows.map((row) => ({
          itemId: row.id,
          trackingType: "serial",
          receiveNow: 1,
          unitCost: 50,
          sellingPrice: 100,
          batches: [],
          serialNumbers: ["SN-SHARED"],
        })),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.match(String(body?.message), /more than one item/);
  });

  it("rejects duplicate batch numbers within a single receive", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive BatchDup Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 4, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(
          rows,
          [{ receiveNow: 4, unitCost: 50, sellingPrice: 100 }],
          "batch",
          {
            [rows[0]!.id]: [
              { batchNumber: "BATCH-DUP", quantity: 2 },
              { batchNumber: "BATCH-DUP", quantity: 2 },
            ],
          },
        ),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.match(String(body?.message), /Duplicate batch numbers/);
  });

  it("rejects an expiry date before the manufacturing date", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Expiry Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status } = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: [
        {
          itemId: rows[0]!.id,
          trackingType: "batch",
          receiveNow: 2,
          unitCost: 50,
          sellingPrice: 100,
          batches: [
            {
              batchNumber: "BATCH-EXP",
              quantity: 2,
              manufacturedDate: "2026-06-01",
              expiryDate: "2025-06-01",
            },
          ],
          serialNumbers: [],
        },
      ],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(status, 400);
  });

  it("answers 409 when receiving an already fully received purchase", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Again Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const full = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 2, unitCost: 50, sellingPrice: 100 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(full.status, 201);

    const again = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 1, unitCost: 50, sellingPrice: 100 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(again.status, 409);
    assert.match(String(again.body?.message), /already been completely received/);
  });

  it("rejects over-receiving beyond tolerance without the permission and rolls back", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Over Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(rows, [
          { receiveNow: 3, unitCost: 50, sellingPrice: 100 },
        ]),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    // Owner wildcard (*) has over_receive... EXCEPT the reason is missing:
    // beyond-tolerance + permission but no reason is still a 400.
    assert.equal(status, 400);
    assert.match(String(body?.message), /over-receiving reason is required/);

    // Rollback proof: nothing was written.
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity ?? 0), 0);
    const line = (await pg!.query(
      "SELECT received_quantity FROM purchase_items WHERE id = $1",
      [rows[0]!.id],
    )).rows[0] as { received_quantity: string };
    assert.equal(Number(line.received_quantity), 0);
    const batches = await pg!.query(
      "SELECT id FROM inventory_batches WHERE purchase_item_id = $1",
      [rows[0]!.id],
    );
    assert.equal(batches.rows.length, 0);
  });

  it("rolls back the whole receive when one item of several is invalid", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive MultiRoll Co");
    const supplierId = await createSupplier(owner);
    // Two lines sharing one variant.
    const variantId = await seedVariant(owner.businessId);
    const { status: poStatus, body: poBody } = await postJson(
      baseUrl,
      owner,
      "/api/purchases",
      {
        items: [
          { variantId, quantity: 10, purchasePrice: 50 },
          { variantId, quantity: 10, purchasePrice: 50 },
        ],
        supplierId,
        purchaseDate: new Date().toISOString(),
      },
    );
    assert.equal(poStatus, 201);
    const purchaseId = Number(poBody.data.id);
    const rows = await purchaseItemRows(purchaseId);
    assert.equal(rows.length, 2);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId,
        items: receivePlan(rows, [
          { receiveNow: 5, unitCost: 50, sellingPrice: 100 },
          { receiveNow: 11, unitCost: 50, sellingPrice: 100 },
        ]),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.match(String(body?.message), /over-receiving reason is required/);

    // The VALID first item must not have been written either — one tx.
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity ?? 0), 0);
    for (const row of rows) {
      const line = (await pg!.query(
        "SELECT received_quantity FROM purchase_items WHERE id = $1",
        [row.id],
      )).rows[0] as { received_quantity: string };
      assert.equal(Number(line.received_quantity), 0);
      const batches = await pg!.query(
        "SELECT id FROM inventory_batches WHERE purchase_item_id = $1",
        [row.id],
      );
      assert.equal(batches.rows.length, 0);
    }
  });

  it("rejects a serial-tracked receive whose serial count mismatches", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive SerialCount Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "serial");
    const purchase = await createPurchase(owner, supplierId, variantId, 2, 50);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: [
          {
            itemId: rows[0]!.id,
            trackingType: "serial",
            receiveNow: 2,
            unitCost: 50,
            sellingPrice: 100,
            batches: [],
            serialNumbers: ["SN-ONLY-ONE"],
          },
        ],
        paymentAmount: 0,
        paymentMethod: "cash",
      },
    );
    assert.equal(status, 400);
    assert.equal(body?.message, "Invalid Purchase Data");
    const errors = (body?.errors as { fieldErrors?: Record<string, string[]> })
      ?.fieldErrors;
    assert.match(
      JSON.stringify(errors?.items ?? ""),
      /you provided 1 serial numbers/,
    );
  });

  it("serves the purchase detail endpoint (header + items + landed-cost status)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Detail Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 3, 50);
    const rows = await purchaseItemRows(purchase.id);

    const detail = await getJson(baseUrl, owner, `/api/purchases/${purchase.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const body = detail.body as {
      purchase: {
        id: number;
        purchaseOrderNumber: string;
        supplierName: string | null;
        landedCostStatus: string | null;
      };
      items: {
        id: number;
        variantId: number;
        unitCost: string;
        trackingType: string;
        variantName?: string;
      }[];
    };
    assert.equal(body.purchase.id, purchase.id);
    assert.equal(body.purchase.purchaseOrderNumber, purchase.poNumber);
    // No landed-cost document → no indicator (only applicable states show).
    assert.equal(body.purchase.landedCostStatus, null);
    assert.equal(body.items.length, 1);
    assert.equal(Number(body.items[0]!.unitCost), 50);
    assert.equal(body.items[0]!.trackingType, "none");

    const missing = await getJson(baseUrl, owner, "/api/purchases/999999");
    assert.equal(missing.status, 404);
  });

  /** Manager has purchases.receive but NOT purchases.over_receive (RBAC default). */
  async function createManagerCtx(owner: OwnerCtx): Promise<OwnerCtx> {
    const role = (await pg!.query(
      "SELECT id FROM roles WHERE business_id = $1 AND slug = 'manager'",
      [owner.businessId],
    )).rows[0] as { id: number };
    const loc = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [owner.businessId],
    )).rows[0] as { id: number };
    const email = `mgr-${Date.now()}-${(counter += 1)}@example.test`;
    const created = await postJson(baseUrl, owner, "/api/users", {
      fullName: "Receiving Manager",
      email,
      password: "strong-password-123",
      roleIds: [Number(role.id)],
      locationIds: [Number(loc.id)],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    const body = (await login.json()) as { accessToken: string; user: { id: number } };
    return {
      token: body.accessToken,
      businessId: owner.businessId,
      userId: body.user.id,
      email,
    };
  }

  it("accepts more than ordered with the over_receive permission and records the audit trail", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive OverOK Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    // Ordered 10, delivered 15, accepted 15, over-received 5.
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);

    const { status, body } = await postJson(
      baseUrl,
      owner,
      "/api/purchases/receive",
      {
        purchaseId: purchase.id,
        items: receivePlan(
          rows,
          [{ receiveNow: 15, unitCost: 100, sellingPrice: 150 }],
          "none",
          {},
          "Supplier shipped full case",
        ),
        paymentAmount: 0,
        paymentMethod: "cash",
      } as never,
    );
    assert.equal(status, 201, `over-receive failed: ${JSON.stringify(body)}`);
    assert.equal(body?.data?.status, "received");
    assert.deepEqual(body?.data?.discrepancies, [
      {
        purchaseItemId: rows[0]!.id,
        type: "over_receival",
        overQuantity: 5,
        withinTolerance: false,
      },
    ]);

    // Accepted goods are ALL in stock, one batch at the session cost.
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity), 15);
    const batch = (await pg!.query(
      "SELECT quantity_received, quantity_remaining, purchase_price FROM inventory_batches WHERE purchase_item_id = $1",
      [rows[0]!.id],
    )).rows[0] as { quantity_received: string; quantity_remaining: string; purchase_price: string };
    assert.equal(Number(batch.quantity_received), 15);
    assert.equal(Number(batch.purchase_price), 100);

    // The ordered quantity on the line is preserved; split recorded.
    const line = (await pg!.query(
      `SELECT quantity, received_quantity, delivered_quantity, rejected_quantity
       FROM purchase_items WHERE id = $1`,
      [rows[0]!.id],
    )).rows[0] as { quantity: string; received_quantity: string; delivered_quantity: string; rejected_quantity: string };
    assert.equal(Number(line.quantity), 10);
    assert.equal(Number(line.received_quantity), 15);
    assert.equal(Number(line.delivered_quantity), 15);
    assert.equal(Number(line.rejected_quantity), 0);

    // Audit trail: receiving record with approver + resolved discrepancy.
    const record = (await pg!.query(
      `SELECT delivered_quantity, accepted_quantity, over_received, approval_reason,
              received_by_user_id, approved_by_user_id
       FROM purchase_receiving_records WHERE purchase_item_id = $1`,
      [rows[0]!.id],
    )).rows[0] as Record<string, unknown>;
    assert.equal(Number(record.accepted_quantity), 15);
    assert.equal(Number(record.delivered_quantity), 15);
    assert.equal(record.over_received, true);
    assert.equal(record.approval_reason, "Supplier shipped full case");
    assert.equal(Number(record.approved_by_user_id), owner.userId);

    const discrepancy = (await pg!.query(
      `SELECT type, quantity, status, resolved_by_user_id FROM purchase_discrepancies
       WHERE purchase_item_id = $1`,
      [rows[0]!.id],
    )).rows[0] as Record<string, unknown>;
    assert.equal(discrepancy.type, "over_receival");
    assert.equal(Number(discrepancy.quantity), 5);
    assert.equal(discrepancy.status, "resolved");
  });

  it("answers 403 for over-receiving beyond tolerance without the permission", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive Over403 Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);
    const manager = await createManagerCtx(owner);

    const denied = await postJson(baseUrl, manager, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 11, unitCost: 100, sellingPrice: 150 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
      overReceiveReason: "one extra unit",
    } as never);
    assert.equal(denied.status, 403);
    assert.match(
      String(denied.body?.message),
      /requires the "purchases.over_receive" permission/,
    );

    // Nothing was written.
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity ?? 0), 0);
  });

  it("allows over-receiving within the configured tolerance without the permission", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive OverTol Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);
    const manager = await createManagerCtx(owner);

    // Tolerance 50% of ordered 10 = 5 units of slack.
    const put = await fetch(
      `${baseUrl}/api/purchases/receiving-settings`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.token}`,
          "X-Business-Id": String(owner.businessId),
        },
        body: JSON.stringify({ overReceiveTolerancePercent: 50 }),
      },
    );
    const putBody = (await put.json()) as { success: boolean };
    assert.equal(put.status, 200, JSON.stringify(putBody));

    const ok = await postJson(baseUrl, manager, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(
        rows,
        [{ receiveNow: 15, unitCost: 100, sellingPrice: 150 }],
        "none",
        {},
        "case pack rounding",
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    } as never);
    assert.equal(ok.status, 201, `tolerance receive failed: ${JSON.stringify(ok.body)}`);
    assert.deepEqual(ok.body?.data?.discrepancies, [
      {
        purchaseItemId: rows[0]!.id,
        type: "over_receival",
        overQuantity: 5,
        withinTolerance: true,
      },
    ]);
    // Beyond 5 would still be refused for a manager.
    const purchase2 = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows2 = await purchaseItemRows(purchase2.id);
    const denied = await postJson(baseUrl, manager, "/api/purchases/receive", {
      purchaseId: purchase2.id,
      items: receivePlan(
        rows2,
        [{ receiveNow: 16, unitCost: 100, sellingPrice: 150 }],
        "none",
        {},
        "still too many",
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    } as never);
    assert.equal(denied.status, 403);
  });

  it("keeps landed-cost allocation correct after over-receiving (full allocation, no pending)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive OverLC Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);

    const over = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(
        rows,
        [{ receiveNow: 15, unitCost: 100, sellingPrice: 150 }],
        "none",
        {},
        "full case",
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    } as never);
    assert.equal(over.status, 201);

    // 200 capitalizable over 15 accepted units → everything allocates.
    const doc = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/landed-cost`,
      {
        method: "quantity",
        expenses: [
          { expenseType: "shipping", amount: 200, isCapitalizable: true },
        ],
      },
    );
    assert.equal(doc.status, 201, JSON.stringify(doc.body));
    const docId = Number(doc.body.data.id);
    const posted = await postJson(
      baseUrl,
      owner,
      `/api/landed-costs/${docId}/post`,
      {},
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.body));

    const detail = (await getJson(baseUrl, owner, `/api/landed-costs/${docId}`)).body as any;
    assert.equal(Number(detail.data.document.totalAllocatedAmount), 200);
    assert.equal(Number(detail.data.document.pendingAllocationAmount), 0);
    const batch = (await pg!.query(
      "SELECT additional_cost_per_unit FROM inventory_batches WHERE purchase_item_id = $1",
      [rows[0]!.id],
    )).rows[0] as { additional_cost_per_unit: string };
    // 200 / 15 accepted units.
    assert.ok(
      Math.abs(Number(batch.additional_cost_per_unit) - 200 / 15) < 0.0001,
      `unexpected additional cost ${batch.additional_cost_per_unit}`,
    );
  });

  /* ------------------------------------------------------------------
   * Phase 8 (test matrix) gap fills:
   * #7  multi-session receive crossing into over-receiving,
   * #10 partial batch-tracked receiving,
   * #11 serial-tracked receiving with rejected quantities.
   * ------------------------------------------------------------------ */

  it("accepts a later session that crosses the ordered amount (8 then 5 of 10)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive MultiOver Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, supplierId, variantId, 10, 100);
    const rows = await purchaseItemRows(purchase.id);

    // Session 1: 8 @ 100 (within the order).
    const first = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(rows, [
        { receiveNow: 8, unitCost: 100, sellingPrice: 150 },
      ]),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body?.data?.status, "partially_received");

    // Session 2: 5 @ 200 — 2 complete the order, 3 are OVER-received.
    const second = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(
        rows,
        [{ receiveNow: 5, unitCost: 200, sellingPrice: 150 }],
        "none",
        {},
        "truck had extra pallets",
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body?.data?.status, "received");
    assert.deepEqual(second.body?.data?.discrepancies, [
      {
        purchaseItemId: rows[0]!.id,
        type: "over_receival",
        overQuantity: 3,
        withinTolerance: false,
      },
    ]);

    // Inventory: 13 accepted across two batches at their session costs.
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity), 13);
    const batches = (await pg!.query(
      `SELECT purchase_price, quantity_received FROM inventory_batches
       WHERE purchase_item_id = $1 ORDER BY id`,
      [rows[0]!.id],
    )).rows as { purchase_price: string; quantity_received: string }[];
    assert.deepEqual(
      batches.map((b) => [Number(b.purchase_price), Number(b.quantity_received)]),
      [
        [100, 8],
        [200, 5],
      ],
    );

    // Line: ordered preserved, received 13, delivered 13, cost = PO cost.
    const line = (await pg!.query(
      `SELECT quantity, received_quantity, delivered_quantity, unit_cost
       FROM purchase_items WHERE id = $1`,
      [rows[0]!.id],
    )).rows[0] as Record<string, string>;
    assert.equal(Number(line.quantity), 10);
    assert.equal(Number(line.received_quantity), 13);
    assert.equal(Number(line.delivered_quantity), 13);
    assert.equal(Number(line.unit_cost), 100);

    // The two ordered units add 2 × 200 to the 800 already accepted.
    const header = (await pg!.query(
      "SELECT due_amount FROM purchases WHERE id = $1",
      [purchase.id],
    )).rows[0] as Record<string, string>;
    assert.equal(Number(header.due_amount), 1200);
    const settle = await postJson(
      baseUrl,
      owner,
      "/api/due-management/supplier-payment",
      { purchaseId: purchase.id, amount: 1200.01, method: "cash" },
    );
    assert.equal(settle.status, 400);
    assert.match(String(settle.body?.message), /Payment cannot be greater/);
  });

  it("receives batch-tracked items partially, then completes them", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive PartialBatch Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "batch");
    const purchase = await createPurchase(owner, supplierId, variantId, 3, 50);
    const rows = await purchaseItemRows(purchase.id);

    // Partial: 2 of 3 into one named batch.
    const first = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(
        rows,
        [{ receiveNow: 2, unitCost: 50, sellingPrice: 100 }],
        "batch",
        { [rows[0]!.id]: [{ batchNumber: "BATCH-P1", quantity: 2 }] },
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body?.data?.status, "partially_received");
    const stock1 = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock1?.quantity), 2);

    // Complete: 1 more into a second batch.
    const second = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: receivePlan(
        rows,
        [{ receiveNow: 1, unitCost: 50, sellingPrice: 100 }],
        "batch",
        { [rows[0]!.id]: [{ batchNumber: "BATCH-P2", quantity: 1 }] },
      ),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body?.data?.status, "received");

    const batches = (await pg!.query(
      `SELECT batch_number, quantity_remaining FROM inventory_batches
       WHERE purchase_item_id = $1 ORDER BY batch_number`,
      [rows[0]!.id],
    )).rows as { batch_number: string; quantity_remaining: string }[];
    assert.deepEqual(
      batches.map((b) => [b.batch_number, Number(b.quantity_remaining)]),
      [
        ["BATCH-P1", 2],
        ["BATCH-P2", 1],
      ],
    );
    const stock2 = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock2?.quantity), 3);
  });

  it("tracks accepted serials through receiving, checkout and a restocked refund", async () => {
    const owner = await createOwnerCtx(baseUrl, "Receive SerialReject Co");
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId, 0, "serial");
    const purchase = await createPurchase(owner, supplierId, variantId, 3, 50);
    const rows = await purchaseItemRows(purchase.id);

    const res = await postJson(baseUrl, owner, "/api/purchases/receive", {
      purchaseId: purchase.id,
      items: [
        {
          itemId: rows[0]!.id,
          trackingType: "serial",
          receiveNow: 2,
          rejectedQuantity: 1,
          rejectionCategory: "damaged",
          rejectionReason: "broken seal on one unit",
          unitCost: 50,
          sellingPrice: 100,
          batches: [],
          serialNumbers: ["SN-ACC-1", "SN-ACC-2"],
        },
      ],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    // Two serials for the two accepted units; the rejected unit never
    // entered stock, batches, or serials.
    const serials = (await pg!.query(
      "SELECT serial_number, status FROM serial_numbers WHERE purchase_item_id = $1 ORDER BY serial_number",
      [rows[0]!.id],
    )).rows as { serial_number: string; status: string }[];
    assert.deepEqual(
      serials.map((s) => [s.serial_number, s.status]),
      [
        ["SN-ACC-1", "in_stock"],
        ["SN-ACC-2", "in_stock"],
      ],
    );
    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(Number(stock?.quantity), 2);
    const batches = (await pg!.query(
      "SELECT quantity_received FROM inventory_batches WHERE purchase_item_id = $1",
      [rows[0]!.id],
    )).rows as { quantity_received: string }[];
    assert.equal(Number(batches[0]!.quantity_received), 2); // AUTO batch = accepted only

    const line = (await pg!.query(
      "SELECT received_quantity, delivered_quantity, rejected_quantity FROM purchase_items WHERE id = $1",
      [rows[0]!.id],
    )).rows[0] as Record<string, string>;
    assert.equal(Number(line.received_quantity), 2);
    assert.equal(Number(line.delivered_quantity), 3);
    assert.equal(Number(line.rejected_quantity), 1);

    const salePayload = {
      saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null,
      payments: [{ method: "cash", amount: 100 }],
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null, serialNumbers: ["SN-ACC-2"] }],
    };
    const sale = await postJson(baseUrl, owner, "/api/sales", salePayload);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const soldItem = sale.body.data.receipt.items[0].id;
    const serialState = async () => (await pg!.query(
      "SELECT serial_number, status, sale_item_id FROM serial_numbers WHERE purchase_item_id = $1 ORDER BY serial_number",
      [rows[0]!.id],
    )).rows.map((serial) => [serial.serial_number, serial.status, serial.sale_item_id]);
    assert.deepEqual(await serialState(), [["SN-ACC-1", "in_stock", null], ["SN-ACC-2", "sold", soldItem]]);
    assert.equal(Number((await stockRow(owner.businessId, variantId))?.quantity), 1);

    const refund = await postJson(baseUrl, owner, `/api/sold_products/refund/${soldItem}`, {
      reason: "customer_request", disposition: "restock",
    });
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.deepEqual(await serialState(), [["SN-ACC-1", "in_stock", null], ["SN-ACC-2", "in_stock", soldItem]]);
    assert.equal(Number((await stockRow(owner.businessId, variantId))?.quantity), 2);

    const resale = await postJson(baseUrl, owner, "/api/sales", salePayload);
    assert.equal(resale.status, 201, JSON.stringify(resale.body));
    const resaleItem = resale.body.data.receipt.items[0].id;
    assert.notEqual(resaleItem, soldItem);
    assert.deepEqual(await serialState(), [["SN-ACC-1", "in_stock", null], ["SN-ACC-2", "sold", resaleItem]]);
    assert.equal(Number((await stockRow(owner.businessId, variantId))?.quantity), 1);
  });
});


