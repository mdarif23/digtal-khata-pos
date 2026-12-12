/**
 * Purchase lifecycle integration tests (Phase 6): the full chain
 * create → partial receive → landed-cost allocation → additional receive →
 * landed-cost delta → partial sale → purchase return → landed-cost
 * reversal → final valuation, plus the concurrency invariants (row locks)
 * for receive-vs-receive, receive-vs-post, and return-vs-sale.
 *
 * Double-guarded like the other suites. Plain `npm test` NEVER runs this.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import {
  createOwnerCtx,
  getJson,
  postJson,
  type OwnerCtx,
} from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("purchase lifecycle integration", { skip: !runIntegration }, () => {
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

  async function seedVariant(businessId: number): Promise<number> {
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'none', 'active') RETURNING id`,
      [businessId, `Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SKU-${Date.now()}-${(counter += 1)}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, 0, 0)`,
      [businessId, variant.rows[0]!.id, location.id],
    );
    return variant.rows[0]!.id as number;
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
    return Number(body?.data?.supplierId);
  }

  async function createPurchase(
    ctx: OwnerCtx,
    supplierId: number | null,
    variantId: number,
    qty: number,
    price: number,
  ): Promise<number> {
    const { status, body } = await postJson(baseUrl, ctx, "/api/purchases", {
      items: [{ variantId, quantity: qty, purchasePrice: price }],
      supplierId,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(status, 201, `purchase create failed: ${JSON.stringify(body)}`);
    return Number(body.data.id);
  }

  async function purchaseItemId(purchaseId: number): Promise<number> {
    const { rows } = await pg!.query(
      "SELECT id FROM purchase_items WHERE purchase_id = $1 ORDER BY id",
      [purchaseId],
    );
    return (rows[0] as { id: number }).id;
  }

  async function receive(
    ctx: OwnerCtx,
    purchaseId: number,
    itemId: number,
    receiveNow: number,
    unitCost: number,
    sellingPrice = 150,
  ) {
    const res = await postJson(baseUrl, ctx, "/api/purchases/receive", {
      purchaseId,
      items: [
        {
          itemId,
          trackingType: "none",
          receiveNow,
          unitCost,
          sellingPrice,
          batches: [],
          serialNumbers: [],
        },
      ],
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(res.status, 201, `receive failed: ${JSON.stringify(res.body)}`);
    return res.body;
  }

  async function sellUnits(owner: OwnerCtx, variantId: number, qty: number, unitPrice = 150) {
    const res = await postJson(baseUrl, owner, "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: qty * unitPrice, tendered: qty * unitPrice }],
      discount: null,
      vatPercent: null,
      items: [{ variantId, quantity: qty, unitPrice, discount: null }],
    });
    assert.equal(res.status, 201, `sale failed: ${JSON.stringify(res.body)}`);
  }

  async function returnUnits(
    owner: OwnerCtx,
    purchaseId: number,
    itemId: number,
    qty: number,
  ) {
    return postJson(baseUrl, owner, "/api/purchase-return", {
      orderId: purchaseId,
      reason: "lifecycle test",
      changedItems: [{ purchaseItemId: itemId, quantity: qty }],
    });
  }

  async function dbRows(query: string, params: unknown[] = []) {
    const { rows } = await pg!.query(query, params as never[]);
    return rows;
  }

  it("commits one purchase for concurrent create retries and binds the key to the order details", async () => {
    const owner = await createOwnerCtx(baseUrl, `Create retry ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const order = {
      idempotencyKey: crypto.randomUUID(),
      supplierId: null,
      purchaseDate: "2026-12-12",
      items: [{ variantId, quantity: 10, purchasePrice: 25 }],
    };
    const requests = await Promise.all([
      postJson(baseUrl, owner, "/api/purchases", order),
      postJson(baseUrl, owner, "/api/purchases", { ...order, idempotencyKey: order.idempotencyKey.toUpperCase() }),
    ]);
    for (const response of requests) assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.deepEqual(requests[0]!.body, requests[1]!.body);

    const changed = await postJson(baseUrl, owner, "/api/purchases", { ...order, purchaseDate: "2026-12-13" });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, "PURCHASE_REQUEST_CONFLICT");
    const rows = await dbRows("SELECT id FROM purchases WHERE business_id = $1", [owner.businessId]);
    assert.deepEqual(rows.map((row) => row.id), [requests[0]!.body.data.id]);
  });

  it("replays a partial receipt once with its payment, rolls back failed attempts, and preserves the response after completion", async () => {
    const owner = await createOwnerCtx(baseUrl, `Receive retry ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, await createSupplier(owner), variantId, 10, 100);
    const itemId = await purchaseItemId(purchaseId);
    const receipt = {
      idempotencyKey: crypto.randomUUID(),
      purchaseId,
      items: [{ itemId, trackingType: "none", receiveNow: 3, unitCost: 100, sellingPrice: 150, batches: [], serialNumbers: [] }],
      paymentAmount: 100,
      paymentMethod: "cash",
    };
    const failed = await postJson(baseUrl, owner, "/api/purchases/receive", { ...receipt, paymentAmount: 999 });
    assert.equal(failed.status, 400, JSON.stringify(failed.body));
    assert.equal((await dbRows("SELECT * FROM purchase_write_requests WHERE purchase_id = $1", [purchaseId])).length, 0);
    const responses = await Promise.all(Array.from({ length: 3 }, () =>
      postJson(baseUrl, owner, "/api/purchases/receive", receipt),
    ));
    for (const response of responses) {
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.deepEqual(response.body, responses[0]!.body);
    }
    const changed = await postJson(baseUrl, owner, "/api/purchases/receive", { ...receipt, paymentAmount: 150 });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, "PURCHASE_REQUEST_CONFLICT");

    const receipts = await dbRows("SELECT accepted_quantity FROM purchase_receiving_records WHERE purchase_id = $1", [purchaseId]);
    assert.deepEqual(receipts.map((row) => Number(row.accepted_quantity)), [3]);
    const payments = await dbRows("SELECT amount FROM purchase_payments WHERE purchase_id = $1", [purchaseId]);
    assert.deepEqual(payments.map((row) => Number(row.amount)), [100]);
    const [stock] = await dbRows("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variantId]);
    assert.equal(Number(stock.quantity), 3);

    await receive(owner, purchaseId, itemId, 7, 100);
    const afterCompletion = await postJson(baseUrl, owner, "/api/purchases/receive", receipt);
    assert.equal(afterCompletion.status, 201);
    assert.deepEqual(afterCompletion.body, responses[0]!.body);
    const [finalStock] = await dbRows("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variantId]);
    assert.equal(Number(finalStock.quantity), 10);
  });

  it("reconciles the 100-unit retail order through partial receipts, sale and refund", async () => {
    const owner = await createOwnerCtx(baseUrl, `Retail stock ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const supplierId = await createSupplier(owner);
    const purchaseId = await createPurchase(owner, supplierId, variantId, 100, 100);
    const itemId = await purchaseItemId(purchaseId);
    const stock = async () => Number((await dbRows(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variantId],
    ))[0].quantity);

    assert.equal(await stock(), 0);
    await receive(owner, purchaseId, itemId, 60, 100);
    assert.equal(await stock(), 60);
    await receive(owner, purchaseId, itemId, 40, 100);
    assert.equal(await stock(), 100);
    await sellUnits(owner, variantId, 15);
    assert.equal(await stock(), 85);

    const [saleItem] = await dbRows(
      "SELECT id FROM sale_items WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variantId],
    );
    const refundRequest = {
      idempotencyKey: crypto.randomUUID(),
      reason: "customer_request",
      disposition: "restock",
      quantities: [{ saleItemId: saleItem.id, quantity: 5 }],
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refund = await postJson(baseUrl, owner, `/api/sold_products/refund/${saleItem.id}`, refundRequest);
      assert.equal(refund.status, 200, JSON.stringify(refund.body));
      assert.equal(await stock(), 90);
    }

    const profit = await getJson(baseUrl, owner, "/api/reports/financial/profit?startDate=2020-01-01&endDate=2030-12-31");
    assert.equal(profit.status, 200, JSON.stringify(profit.body));
    assert.equal(Number(profit.body.data.totals.totalRefundMoney), 750);
    assert.equal(Number(profit.body.data.totals.totalRestockedCost), 500);
    assert.equal(Number(profit.body.data.totals.adjustedGrossProfit), 500);
  });

  it("runs the full chain: create → partial receive → allocate → receive → delta → sale → return → reversal → valuation", async () => {
    const owner = await createOwnerCtx(baseUrl, `Lifecycle ${Date.now()}`);
    // A register is part of the sale flow's environment.
    const register = await postJson(baseUrl, owner, "/api/registers", {
      name: `Lifecycle Counter ${Date.now()}-${(counter += 1)}`,
    });
    assert.equal(register.status, 201);
    await postJson(
      baseUrl,
      owner,
      `/api/registers/${register.body.data.id}/open`,
      { openingCash: 5000 },
    );

    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, supplierId, variantId, 10, 100);
    const itemId = await purchaseItemId(purchaseId);

    // 1. Partial receive: 4 @ 100.
    await receive(owner, purchaseId, itemId, 4, 100);

    // 2. Landed-cost document (quantity method, 200 capitalizable) + post.
    //    Ordered 10, received 4 → received target 80 (20/unit… 80/4 = 20),
    //    pending 120 stays unallocated.
    const doc = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/landed-cost`,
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
    assert.equal(posted.status, 200);

    const [batch1] = await dbRows(
      `SELECT id, purchase_price, quantity_received, quantity_remaining, additional_cost_per_unit
       FROM inventory_batches WHERE purchase_item_id = $1 ORDER BY id`,
      [itemId],
    );
    assert.equal(Number(batch1.additional_cost_per_unit), 20);
    let detail = (await getJson(baseUrl, owner, `/api/landed-costs/${docId}`)).body as any;
    assert.equal(Number(detail.data.document.totalAllocatedAmount), 80);
    assert.equal(Number(detail.data.document.pendingAllocationAmount), 120);

    // 3. Additional receive: 6 @ 200 → cumulative target 200; the delta
    //    posts 120 to the new batch (20/unit), batch1's share is unchanged.
    await receive(owner, purchaseId, itemId, 6, 200);

    const batches = await dbRows(
      `SELECT id, purchase_price, quantity_received, quantity_remaining, additional_cost_per_unit
       FROM inventory_batches WHERE purchase_item_id = $1 ORDER BY id`,
      [itemId],
    );
    assert.equal(batches.length, 2);
    const [b1, b2] = batches as {
      id: number;
      purchase_price: string;
      quantity_received: string;
      quantity_remaining: string;
      additional_cost_per_unit: string;
    }[];
    assert.equal(Number(b1!.additional_cost_per_unit), 20);
    assert.equal(Number(b2!.additional_cost_per_unit), 20);
    detail = (await getJson(baseUrl, owner, `/api/landed-costs/${docId}`)).body as any;
    assert.equal(detail.data.document.status, "adjusted");
    assert.equal(Number(detail.data.document.totalAllocatedAmount), 200);
    assert.equal(Number(detail.data.document.pendingAllocationAmount), 0);
    const deltaAdjustment = (detail.data.adjustments as any[]).find(
      (a) => a.adjustmentType === "receive_delta",
    );
    assert.ok(deltaAdjustment, "receive_delta adjustment missing");
    assert.equal(Number(deltaAdjustment.adjustmentAmount), 120);

    // 4. Partial sale: 5 units (FIFO: 4 from batch1 @ 100, 1 from batch2 @ 200).
    await sellUnits(owner, variantId, 5);
    const consumptions = await dbRows(
      `SELECT c.quantity, c.unit_cost_at_consumption
       FROM sale_item_batch_consumptions c
       JOIN inventory_batches b ON b.id = c.batch_id
       WHERE b.purchase_item_id = $1 ORDER BY c.quantity DESC`,
      [itemId],
    );
    // Consumption costs are LAND-INCLUSIVE (purchase_price + allocated
    // landed per unit): batch1 100+20, batch2 200+20.
    assert.deepEqual(
      consumptions.map((c) => [Number(c.quantity), Number(c.unit_cost_at_consumption)]),
      [
        [4, 120],
        [1, 220],
      ],
    );

    // 5. Purchase return: 3 units (all from batch2 @ 200 → credit 600),
    //    reversal 3 × 20 = 60.
    const ret = await returnUnits(owner, purchaseId, itemId, 3);
    assert.equal(ret.status, 201, `return failed: ${JSON.stringify(ret.body)}`);
    assert.equal(Number(ret.body?.data?.totalAmount), 600);
    assert.deepEqual(ret.body?.data?.landedCost, {
      adjusted: true,
      amount: 60,
      documentId: docId,
      state: "adjusted",
      reason: null,
    });

    // Re-fetch the document — the reversal below happened after the delta.
    detail = (await getJson(baseUrl, owner, `/api/landed-costs/${docId}`)).body as any;

    // 6. Final state — database records, quantities, costs, ledger, history.
    const stock = await dbRows(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variantId],
    );
    assert.equal(Number(stock[0].quantity), 2); // 10 − 5 sold − 3 returned

    const finalBatches = await dbRows(
      `SELECT id, quantity_remaining, purchase_price, additional_cost_per_unit
       FROM inventory_batches WHERE purchase_item_id = $1 ORDER BY id`,
      [itemId],
    );
    assert.deepEqual(
      finalBatches.map((b) => [
        Number(b.quantity_remaining),
        Number(b.purchase_price),
        Number(b.additional_cost_per_unit),
      ]),
      [
        [0, 100, 20],
        [2, 200, 20],
      ],
    );
    // Inventory valuation: remaining units × (purchase + landed per unit).
    const valuation = finalBatches.reduce(
      (sum, b) =>
        sum +
        Number(b.quantity_remaining) *
          (Number(b.purchase_price) + Number(b.additional_cost_per_unit)),
      0,
    );
    assert.equal(valuation, 2 * 220);

    const ledger = await dbRows(
      `SELECT transaction_type, credit FROM supplier_ledger
       WHERE business_id = $1 AND supplier_id = $2 ORDER BY id`,
      [owner.businessId, supplierId],
    );
    assert.deepEqual(
      ledger.map((row) => [row.transaction_type, Number(row.credit)]),
      [["PURCHASE_RETURN", 600]],
    );

    const header = await dbRows(
      "SELECT total_amount, due_amount, paid_amount FROM purchases WHERE id = $1",
      [purchaseId],
    );
    // The accepted receipt costs determine the invoice (4 × 100 + 6 × 200).
    // The third-party landed cost changes stock valuation, not supplier due.
    assert.equal(Number(header[0].total_amount), 1600);
    assert.equal(Number(header[0].paid_amount), 0);
    assert.equal(Number(header[0].due_amount), 1000); // 1600 − 600 credit

    const reversal = (detail.data.adjustments as any[]).find(
      (a) => a.adjustmentType === "reversal",
    );
    assert.ok(reversal, "reversal adjustment missing");
    assert.equal(Number(reversal.adjustmentAmount), -60);
    const postings = (detail.data.postings as any[]).filter(
      (p) => p.postingType === "reversal",
    );
    assert.equal(postings.length, 1);
    assert.equal(Number(postings[0].amount), -60);
  });

  it("allocates shipping and reconciles landed cost, gross profit and inventory valuation", async () => {
    const owner = await createOwnerCtx(baseUrl, `Retail costing ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, await createSupplier(owner), variantId, 100, 80);
    const itemId = await purchaseItemId(purchaseId);
    await receive(owner, purchaseId, itemId, 100, 80, 120);

    const draft = await postJson(baseUrl, owner, `/api/purchases/${purchaseId}/landed-cost`, {
      method: "quantity",
      expenses: [{ expenseType: "shipping", amount: 500, isCapitalizable: true }],
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const post = await postJson(baseUrl, owner, `/api/landed-costs/${draft.body.data.id}/post`, {});
    assert.equal(post.status, 200, JSON.stringify(post.body));

    await sellUnits(owner, variantId, 20, 120);
    const [batch] = await dbRows(
      `SELECT purchase_price, additional_cost_per_unit, quantity_received, quantity_remaining
       FROM inventory_batches WHERE purchase_item_id = $1`,
      [itemId],
    );
    const landedUnitCost = Number(batch.purchase_price) + Number(batch.additional_cost_per_unit);
    assert.equal(landedUnitCost, 85);
    assert.equal(landedUnitCost * Number(batch.quantity_received), 8500);
    assert.equal(Number(batch.quantity_remaining), 80);
    assert.equal(landedUnitCost * Number(batch.quantity_remaining), 6800);

    const profit = await getJson(baseUrl, owner, "/api/reports/financial/profit?startDate=2020-01-01&endDate=2030-12-31");
    assert.equal(profit.status, 200, JSON.stringify(profit.body));
    assert.equal(Number(profit.body.data.totals.adjustedGrossProfit), 700);
    const [sale] = await dbRows("SELECT final_total FROM sales WHERE business_id = $1", [owner.businessId]);
    const [line] = await dbRows("SELECT quantity, cost_at_sale FROM sale_items WHERE business_id = $1", [owner.businessId]);
    assert.equal(Number(sale.final_total), 2400);
    assert.equal(Number(line.quantity) * Number(line.cost_at_sale), 1700);
  });

  it("serializes concurrent receives of the same purchase (row locks)", async () => {
    const owner = await createOwnerCtx(baseUrl, `Concurrent Receive ${Date.now()}`);
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, supplierId, variantId, 4, 100);
    const itemId = await purchaseItemId(purchaseId);

    const attempt = () =>
      postJson(baseUrl, owner, "/api/purchases/receive", {
        purchaseId,
        items: [
          {
            itemId,
            trackingType: "none",
            receiveNow: 4,
            unitCost: 100,
            sellingPrice: 150,
            batches: [],
            serialNumbers: [],
          },
        ],
        paymentAmount: 0,
        paymentMethod: "cash",
      });

    const [first, second] = await Promise.all([attempt(), attempt()]);
    const statuses = [first.status, second.status].sort();
    // Row locks serialize the sessions: exactly one full receive lands.
    // The loser either sees fully-received (409) or over-receives (400),
    // depending on where it waits.
    assert.ok(
      statuses[0] === 201 && (statuses[1] === 400 || statuses[1] === 409),
      `expected one 201 and one rejection, got ${statuses}`,
    );

    const stock = await dbRows(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variantId],
    );
    assert.equal(Number(stock[0].quantity), 4);
    const batches = await dbRows(
      "SELECT id FROM inventory_batches WHERE purchase_item_id = $1",
      [itemId],
    );
    assert.equal(batches.length, 1);
  });

  it("keeps receive-vs-post consistent whichever commits first", async () => {
    const owner = await createOwnerCtx(baseUrl, `Concurrent Post ${Date.now()}`);
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, supplierId, variantId, 10, 100);
    const itemId = await purchaseItemId(purchaseId);
    await receive(owner, purchaseId, itemId, 4, 100);

    const doc = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/landed-cost`,
      {
        method: "quantity",
        expenses: [
          { expenseType: "shipping", amount: 200, isCapitalizable: true },
        ],
      },
    );
    assert.equal(doc.status, 201);
    const docId = Number(doc.body.data.id);

    // Concurrent: post the draft while a second receive triggers the delta.
    // Both take the document row lock — the loser retries behind the winner
    // and the cumulative-target math converges either way.
    // receive() asserts its own 201 internally (and returns the body).
    const [postRes, receiveBody] = await Promise.all([
      postJson(baseUrl, owner, `/api/landed-costs/${docId}/post`, {}),
      receive(owner, purchaseId, itemId, 6, 200),
    ]);
    assert.equal(postRes.status, 200);
    void receiveBody;

    const detail = (await getJson(baseUrl, owner, `/api/landed-costs/${docId}`)).body as any;
    assert.equal(Number(detail.data.document.totalAllocatedAmount), 200);
    assert.equal(Number(detail.data.document.pendingAllocationAmount), 0);
    const batches = await dbRows(
      `SELECT additional_cost_per_unit FROM inventory_batches
       WHERE purchase_item_id = $1 ORDER BY id`,
      [itemId],
    );
    assert.deepEqual(
      batches.map((b) => Number(b.additional_cost_per_unit)),
      [20, 20],
    );
  });

  it("never oversells-or-overreturns: concurrent sale and return conserve stock", async () => {
    const owner = await createOwnerCtx(baseUrl, `Concurrent Return ${Date.now()}`);
    const supplierId = await createSupplier(owner);
    const variantId = await seedVariant(owner.businessId);
    const purchaseId = await createPurchase(owner, supplierId, variantId, 10, 100);
    const itemId = await purchaseItemId(purchaseId);
    await receive(owner, purchaseId, itemId, 10, 100);
    await sellUnits(owner, variantId, 4); // 6 remain

    // 4 units demanded by each op against 6 on hand → at least one must
    // lose; whichever wins, stock is conserved and never negative.
    const [saleRes, returnRes] = await Promise.all([
      postJson(baseUrl, owner, "/api/sales", {
        saleDate: new Date().toISOString(),
        customerId: null,
        payments: [{ method: "cash", amount: 600, tendered: 600 }],
        discount: null,
        vatPercent: null,
        items: [{ variantId, quantity: 4, unitPrice: 150, discount: null }],
      }),
      returnUnits(owner, purchaseId, itemId, 4),
    ]);

    const outcomes = [saleRes.status, returnRes.status];
    // The race loser is refused: the return with 400 (BadRequest) — or the
    // sale with 404, because the sales module still maps its stock
    // shortfalls to NotFoundError (pre-existing inconsistency, documented
    // in the Phase 7 report). Both are valid refusals.
    assert.ok(
      outcomes.every((s) => s === 201 || s === 400 || s === 404),
      `unexpected statuses: ${outcomes}`,
    );
    assert.ok(outcomes.includes(201), "at least one operation must succeed");

    const stock = await dbRows(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variantId],
    );
    const remaining = Number(stock[0].quantity);
    assert.ok(remaining >= 0, "stock must never go negative");

    // Conservation: received 10 = remaining + sold + returned.
    const batches = await dbRows(
      `SELECT quantity_remaining FROM inventory_batches WHERE purchase_item_id = $1`,
      [itemId],
    );
    const batchRemaining = batches.reduce(
      (sum, b) => sum + Number(b.quantity_remaining),
      0,
    );
    assert.equal(batchRemaining, remaining);
  });
});
