/**
 * Manual supplier response integration tests (Phase P5): record → current
 * status + append-only history, latest-wins, guards, tenancy — and the
 * CRITICAL invariant that recording a response has ZERO side effects on
 * the purchase lifecycle (status, amounts), receiving records, or stock.
 * Double-guarded like the other suites — plain `npm test` NEVER runs this.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { createOwnerCtx, getJson, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("purchase supplier response integration", { skip: !runIntegration }, () => {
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
    const location = (
      await pg!.query(
        "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
        [businessId],
      )
    ).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'none', 'active') RETURNING id`,
      [businessId, `Resp Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `RESPSKU-${Date.now()}-${(counter += 1)}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, 7, 0)`,
      [businessId, variant.rows[0]!.id, location.id],
    );
    return variant.rows[0]!.id as number;
  }

  async function snapshotPurchase(purchaseId: number) {
    const { rows } = await pg!.query(
      `SELECT status, subtotal, discount, tax, shipping_cost, total_amount,
              paid_amount, due_amount, payment_status
         FROM purchases WHERE id = $1`,
      [purchaseId],
    );
    return rows[0] as Record<string, unknown>;
  }

  let owner: OwnerCtx;
  let otherOwner: OwnerCtx;
  let purchaseId = 0;
  let walkInId = 0;

  before(async () => {
    owner = await createOwnerCtx(baseUrl, `Resp Biz A ${Date.now()}`);
    otherOwner = await createOwnerCtx(baseUrl, `Resp Biz B ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const supplier = await postJson(baseUrl, owner, "/api/contacts/supplier", {
      supplierName: `Resp Supplier ${Date.now()}-${(counter += 1)}`,
      phone: "01711000000",
      email: `respsupplier-${Date.now()}@example.test`,
      address: "Response test address",
    });
    assert.equal(supplier.status, 201);
    const supplierId = Number(supplier.body?.data?.supplierId);
    const purchase = await postJson(baseUrl, owner, "/api/purchases", {
      items: [{ variantId, quantity: 10, purchasePrice: 100 }],
      supplierId,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));
    purchaseId = Number(purchase.body.data.id);
    const walkIn = await postJson(baseUrl, owner, "/api/purchases", {
      items: [{ variantId, quantity: 5, purchasePrice: 50 }],
      supplierId: null,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(walkIn.status, 201);
    walkInId = Number(walkIn.body.data.id);
  });

  it("records a response: history row + current status, honoring a custom respondedAt", async () => {
    const respondedAt = "2026-11-25T09:30:00.000Z";
    const { status, body } = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/supplier-response`,
      {
        responseStatus: "accepted",
        notes: "Confirmed full availability by phone.",
        respondedAt,
      },
    );
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.data.responseStatus, "accepted");

    // Detail payload carries the current status + response time.
    const detail = await getJson(baseUrl, owner, `/api/purchases/${purchaseId}`);
    assert.equal(detail.body.purchase.supplierResponseStatus, "accepted");
    assert.ok(detail.body.purchase.supplierResponseAt);

    // History stores the user-entered supplier response time.
    const history = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/supplier-responses`,
    );
    assert.equal(history.body.data.total, 1);
    assert.equal(history.body.data.responses[0].responseStatus, "accepted");
    assert.equal(
      new Date(history.body.data.responses[0].respondedAt).toISOString(),
      respondedAt,
    );
    assert.match(history.body.data.responses[0].notes, /phone/);
  });

  it("latest response wins for the current status; history is append-only", async () => {
    const second = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/supplier-response`,
      { responseStatus: "changes_requested", notes: "Wants a price change." },
    );
    assert.equal(second.status, 201);
    // respondedAt omitted → current response time defaulted to now.
    assert.ok(second.body.data.createdAt);

    const detail = await getJson(baseUrl, owner, `/api/purchases/${purchaseId}`);
    assert.equal(detail.body.purchase.supplierResponseStatus, "changes_requested");

    const history = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/supplier-responses`,
    );
    assert.equal(history.body.data.total, 2, "append-only: both responses kept");
    // Latest first.
    assert.equal(history.body.data.responses[0].responseStatus, "changes_requested");
    assert.equal(history.body.data.responses[1].responseStatus, "accepted");
    assert.ok(history.body.data.responses[1].respondedAt, "first row's respondedAt untouched");
  });

  it("has ZERO side effects on the purchase lifecycle, receiving records and stock", async () => {
    const before = await snapshotPurchase(purchaseId);
    const stockBefore = (
      await pg!.query(
        `SELECT isum.quantity FROM (
           SELECT COALESCE(SUM(quantity), 0) AS quantity FROM inventory_stock
            WHERE business_id = $1
         ) isum`,
        [owner.businessId],
      )
    ).rows[0].quantity;
    const receivingBefore = (
      await pg!.query(
        "SELECT COUNT(*)::int AS n FROM purchase_receiving_records WHERE purchase_id = $1",
        [purchaseId],
      )
    ).rows[0].n;

    await postJson(baseUrl, owner, `/api/purchases/${purchaseId}/supplier-response`, {
      responseStatus: "accepted",
    });

    const after = await snapshotPurchase(purchaseId);
    assert.deepEqual(after, before, "purchase header untouched by a response");
    const stockAfter = (
      await pg!.query(
        `SELECT isum.quantity FROM (
           SELECT COALESCE(SUM(quantity), 0) AS quantity FROM inventory_stock
            WHERE business_id = $1
         ) isum`,
        [owner.businessId],
      )
    ).rows[0].quantity;
    assert.equal(stockAfter, stockBefore, "no stock movement from a response");
    const receivingAfter = (
      await pg!.query(
        "SELECT COUNT(*)::int AS n FROM purchase_receiving_records WHERE purchase_id = $1",
        [purchaseId],
      )
    ).rows[0].n;
    assert.equal(receivingAfter, receivingBefore, "no receiving records from a response");
    // The lifecycle status stays exactly as it was.
    assert.equal(after.status, before.status);
  });

  it("rejects an invalid response status", async () => {
    const bad = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/supplier-response`,
      { responseStatus: "awaiting_response" },
    );
    assert.equal(bad.status, 400, "awaiting_response is never a history row");
  });

  it("refuses walk-in purchases without a supplier", async () => {
    const response = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${walkInId}/supplier-response`,
      { responseStatus: "accepted" },
    );
    assert.equal(response.status, 400);
  });

  it("blocks cross-business access with 404", async () => {
    const record = await postJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/supplier-response`,
      { responseStatus: "accepted" },
    );
    assert.equal(record.status, 404);
    const history = await getJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/supplier-responses`,
    );
    assert.equal(history.status, 404);
  });

  it("requires authentication", async () => {
    const res = await fetch(`${baseUrl}/api/purchases/${purchaseId}/supplier-responses`);
    assert.equal(res.status, 401);
  });
});
