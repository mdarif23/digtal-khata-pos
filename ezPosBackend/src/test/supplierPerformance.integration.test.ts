import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const period = { from: "2026-01-01", to: "2026-01-31" };
const day = (number: number) => `2026-01-${String(number).padStart(2, "0")}`;

describe("Supplier performance", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let foreignOwner: OwnerCtx;
  let supplier: number;
  let main: number;
  let branch: number;
  let firstVariant: number;
  let secondVariant: number;
  let inspected: { purchaseId: number; receiptId: number };
  let latePurchaseId: number;
  let shortPurchaseId: number;
  let buyerPurchaseId: number;

  async function insertId(query: string, params: unknown[]) {
    return (await client.query<{ id: number }>(query, params)).rows[0]!.id;
  }

  async function api(path: string, method = "GET", body?: unknown, ctx = owner, locationId?: number) {
    const response = await fetch(server.baseUrl + path, {
      method,
      headers: authHeaders(ctx, locationId === undefined ? {} : { "X-Location-Id": String(locationId) }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  const root = () => `/api/procurement/suppliers/${supplier}/performance`;
  const reviewPath = ({ purchaseId, receiptId }: typeof inspected) => `/api/purchases/${purchaseId}/supplier-quality/${receiptId}`;
  const report = () => api(`${root()}?from=${period.from}&to=${period.to}`);

  async function variant(name: string, unitName: string) {
    const unitId = await insertId("INSERT INTO units(business_id,name,abbreviation) VALUES($1,$2,$2) RETURNING id", [owner.businessId, unitName]);
    const productId = await insertId("INSERT INTO products(business_id,name,status,unit_id) VALUES($1,$2,'active',$3) RETURNING id", [owner.businessId, name, unitId]);
    return insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,$3,50,'active') RETURNING id",
      [owner.businessId, productId, name]);
  }

  async function order(items: { variantId: number; quantity: number }[], promise: number | null, supplierId = supplier) {
    const created = await api("/api/purchases", "POST", {
      supplierId, purchaseDate: `${day(2)}T10:00:00Z`,
      items: items.map((line) => ({ ...line, purchasePrice: 20 })),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id: number = created.body.data.id;
    await client.query("UPDATE purchases SET created_at=$2::timestamp WHERE id=$1", [id, `${day(2)}T10:00:00`]);
    await client.query(`INSERT INTO purchase_communications(business_id,purchase_id,supplier_id,channel,status,created_by_user_id,sent_at)
      VALUES($1,$2,$3,'email','sent',$4,$5)`, [owner.businessId, id, supplierId, owner.userId, `${day(2)}T11:00:00`]);
    await client.query(`INSERT INTO purchase_supplier_responses(business_id,purchase_id,response_status,responded_at,created_by_user_id)
      VALUES($1,$2,'accepted',$3,$4)`, [owner.businessId, id, `${day(3)}T10:00:00`, owner.userId]);
    if (promise !== null) {
      const recorded = await api(`/api/purchases/${id}/delivery-commitments`, "POST", {
        promisedDate: day(promise), confirmedOn: day(3), requestId: randomUUID(), source: "email", evidenceNote: "Supplier order confirmation",
      });
      assert.equal(recorded.status, 201, JSON.stringify(recorded.body));
    }
    const { rows } = await client.query<{ id: number }>("SELECT id FROM purchase_items WHERE purchase_id=$1 ORDER BY id", [id]);
    return { id, itemIds: rows.map((row) => row.id) };
  }

  async function receive(purchaseId: number, on: number, lines: { itemId: number; accepted: number; rejected?: number; unitCost?: number }[]) {
    const result = await api("/api/purchases/receive", "POST", {
      purchaseId, paymentAmount: 0, paymentMethod: "cash",
      items: lines.map((line) => ({
        itemId: line.itemId, trackingType: "none", receiveNow: line.accepted, unitCost: line.unitCost ?? 20, sellingPrice: 50, batches: [], serialNumbers: [],
        overReceiveReason: "Verified overdelivery", ...(line.rejected ? {
          rejectedQuantity: line.rejected, rejectionCategory: "damaged", rejectionReason: "Damaged packaging from supplier",
        } : {}),
      })),
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const { rows } = await client.query<{ id: number }>(`
      WITH recent AS (SELECT id FROM purchase_receiving_records WHERE purchase_id=$1 ORDER BY id DESC LIMIT $3)
      UPDATE purchase_receiving_records SET created_at=$2::timestamptz WHERE id IN (SELECT id FROM recent) RETURNING id
    `, [purchaseId, `${day(on)}T11:00:00Z`, lines.length]);
    return rows.map((row) => row.id);
  }

  async function cancel(purchaseId: number, purchaseItemId: number, quantity: number, cause: string, on: number) {
    const result = await api(`/api/purchases/${purchaseId}/outstanding-resolution`, "POST", {
      items: [{ purchaseItemId, quantity, resolution: "cancel", cancellationCause: cause, reason: "Approved documented resolution" }],
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await client.query("UPDATE purchase_discrepancies SET resolved_at=$2::timestamptz WHERE purchase_id=$1 AND resolution='cancel'",
      [purchaseId, `${day(on)}T11:00:00Z`]);
  }

  const inspection = (inspectedQuantity: number, supplierDefects = 0, expectedRevision = 0, unattributedDefects = 0) => ({
    inspectedQuantity, supplierDefects, otherDefects: 0, unattributedDefects, expectedRevision, evidence: "Reviewed delivery inspection evidence",
  });

  before(async () => {
    await client.connect();
    assert.equal((await client.query("SELECT current_database() AS name")).rows[0]?.name, "ezpos_test");
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Supplier scorecard owner");
    foreignOwner = await createOwnerCtx(server.baseUrl, "Other performance tenant");
    main = (await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    branch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Other shop') RETURNING id", [owner.businessId]);
    supplier = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Quality supplier','active') RETURNING id", [owner.businessId]);
    [firstVariant, secondVariant] = await Promise.all([variant("Performance notebook", "Piece"), variant("Performance grain", "Kg")]);

    const full = await order([{ variantId: firstVariant, quantity: 100 }], 10);
    const fullReceipt = (await receive(full.id, 8, [{ itemId: full.itemIds[0]!, accepted: 100 }]))[0]!;
    assert.equal((await api(reviewPath({ purchaseId: full.id, receiptId: fullReceipt }), "POST", inspection(100))).status, 201);

    const late = await order([{ variantId: firstVariant, quantity: 1000 }], 10);
    latePurchaseId = late.id;
    const revision = await api(`/api/purchases/${late.id}/delivery-commitments`, "POST", {
      promisedDate: day(14), confirmedOn: day(7), source: "email", requestId: randomUUID(), revisionCause: "supplier_delay",
      evidenceNote: "Supplier requested a later date",
    });
    assert.equal(revision.status, 201, JSON.stringify(revision.body));
    inspected = { purchaseId: late.id, receiptId: (await receive(late.id, 9, [{ itemId: late.itemIds[0]!, accepted: 975, rejected: 25 }]))[0]! };
    const replacement = (await receive(late.id, 13, [{ itemId: late.itemIds[0]!, accepted: 25 }]))[0]!;
    assert.equal((await api(reviewPath({ purchaseId: late.id, receiptId: replacement }), "POST", inspection(25))).status, 201);

    const short = await order([{ variantId: firstVariant, quantity: 100 }, { variantId: secondVariant, quantity: 20 }], 10);
    shortPurchaseId = short.id;
    await receive(short.id, 9, [{ itemId: short.itemIds[0]!, accepted: 110 }, { itemId: short.itemIds[1]!, accepted: 10 }]);
    await cancel(short.id, short.itemIds[1]!, 10, "supplier_shortage", 12);

    const open = await order([{ variantId: firstVariant, quantity: 100 }], 12);
    await receive(open.id, 11, [{ itemId: open.itemIds[0]!, accepted: 20 }]);

    const buyer = await order([{ variantId: firstVariant, quantity: 100 }], 10);
    buyerPurchaseId = buyer.id;
    await receive(buyer.id, 7, [{ itemId: buyer.itemIds[0]!, accepted: 50 }]);
    await cancel(buyer.id, buyer.itemIds[0]!, 50, "buyer_requested", 8);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  it("uses the original promise, caps fulfillment per line, and keeps open overdue orders visible", async () => {
    const result = await report();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { delivery, score } = result.body.data;
    assert.equal(delivery.eligibleCompleted, 4);
    assert.equal(delivery.firstOnTimeRate, 100);
    assert.equal(delivery.onTimeRate, 75);
    assert.equal(delivery.otifRate, 50);
    assert.equal(delivery.meanFillRate, 93.75);
    assert.equal(delivery.overdueOpen, 1);
    assert.equal(delivery.leadTime.full.samples, 2);
    assert.equal(delivery.leadTime.full.median, 8.5);
    const late = delivery.recentOrders.find((row: { purchaseId: number }) => row.purchaseId === latePurchaseId);
    assert.equal(late.originalPromise, day(10));
    assert.equal(late.revisedPromise, day(14));
    assert.equal(late.revisionCause, "supplier_delay");
    assert.equal(late.otif, false);
    assert.equal(late.revisedOtif, true);
    assert.equal(delivery.recentOrders.find((row: { purchaseId: number }) => row.purchaseId === shortPurchaseId).fillRate, 75);
    assert.equal(delivery.recentOrders.find((row: { purchaseId: number }) => row.purchaseId === buyerPurchaseId).otif, true);
    assert.equal(score.score, null);
    assert.equal(score.confidence, "insufficient");
  });

  it("requires verified attribution and preserves corrections without counting rejected or repeated evidence twice", async () => {
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1001, 25))).status, 400);
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1000, 25), owner, branch)).status, 404);
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1000, 25), foreignOwner)).status, 404);
    const written = await api(reviewPath(inspected), "POST", inspection(1000, 25));
    assert.equal(written.status, 201, JSON.stringify(written.body));
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1000, 25))).status, 200);
    const result = await report();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { quality, score } = result.body.data;
    const notebook = quality.variants.find((row: { variantId: number }) => row.variantId === firstVariant);
    assert.equal(notebook.supplierDefects, 25);
    assert.equal(notebook.inspected, 1125);
    assert.equal(notebook.defectRate, 2.22);
    assert.equal(quality.reviewedReceipts, 3);
    assert.equal(score.coverage, 65);
    assert.equal(score.confidence, "preliminary");
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1000, 24, 1, 1))).status, 201);
    assert.equal((await api(reviewPath(inspected), "POST", inspection(1000, 32))).status, 409);
    const corrected = await report();
    assert.equal(corrected.body.data.quality.variants.find((row: { variantId: number }) => row.variantId === firstVariant).supplierDefects, 24);
  });

  it("keeps snapshots immutable when weights change and isolates locations and suppliers", async () => {
    const capture = `${root()}/snapshots`;
    const saved = await Promise.all([api(capture, "POST", period), api(capture, "POST", period)]);
    assert.deepEqual(saved.map((row) => row.status).sort(), [200, 201], JSON.stringify(saved));
    const policy = "/api/procurement/supplier-score-settings";
    const weights = { pricing: 10, delivery: 40, quality: 20, fulfillment: 20, commercial: 10 };
    const rules = { expectedRevision: 0, weights, lateToleranceDays: 3, targetPaymentDays: 30, targetAdvancePercent: 20 };
    assert.equal((await api(policy, "PUT", { ...rules, weights: { ...weights, pricing: 11 } })).status, 400);
    const configured = await api(policy, "PUT", rules);
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    assert.equal((await api(policy, "PUT", rules)).status, 409);
    assert.equal((await api(capture, "POST", period)).status, 201);
    const result = await report();
    assert.equal(result.body.data.delivery.otifRate, 75);
    assert.equal(result.body.data.snapshots.length, 2);
    assert.equal(result.body.data.snapshots[1].settingsRevision, 0);
    assert.equal(result.body.data.snapshots[1].outdated, true);
    assert.equal(result.body.data.snapshots[1].score.dimensions.find((dim: { key: string }) => dim.key === "delivery").weight, 25);
    const otherLocation = await api(`${root()}?from=${period.from}&to=${period.to}`, "GET", undefined, owner, branch);
    assert.equal(otherLocation.body.data.delivery.ordersInPeriod, 0);
    assert.equal(otherLocation.body.data.snapshots.length, 0);
    assert.equal((await api(root(), "GET", undefined, foreignOwner)).status, 404);
  });

  it("uses only same-variant posted landed costs from peer suppliers as a pricing benchmark", async () => {
    const peer = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Peer benchmark','active') RETURNING id", [owner.businessId]);
    const variantId = await variant("Benchmark notebook", "Piece");
    const own = await order([{ variantId, quantity: 100 }], 10);
    const benchmark = await order([{ variantId, quantity: 100 }], 10, peer);
    for (const quantity of [30, 30, 40]) {
      await receive(own.id, 9, [{ itemId: own.itemIds[0]!, accepted: quantity }]);
    }
    await receive(benchmark.id, 9, [{ itemId: benchmark.itemIds[0]!, accepted: 100, unitCost: 18 }]);
    for (const id of [own.id, benchmark.id]) {
      const doc = await api(`/api/purchases/${id}/landed-cost`, "POST", {
        method: "quantity", expenses: [{ expenseType: "shipping", amount: 100, isCapitalizable: true }],
      });
      assert.equal(doc.status, 201, JSON.stringify(doc.body));
      const posted = await api(`/api/landed-costs/${doc.body.data.id}/post`, "POST", {});
      assert.equal(posted.status, 200, JSON.stringify(posted.body));
    }
    const result = await report();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.data.pricing.variants, [{
      variantId, sku: "Benchmark notebook", name: "Benchmark notebook", currency: "BDT",
      samples: 3, supplierAverage: 21, benchmark: 19, peers: 1, score: 90.48,
    }]);
    assert.equal(result.body.data.score.dimensions.find((dimension: { key: string }) => dimension.key === "pricing").usable, true);
  });
});
