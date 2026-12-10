import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { db } from "../db/schema/index.js";
import { assertProcurementPurchaseTotals } from "../modules/purchases/purchasePrecision.js";
import { createPurchaseInTx } from "../modules/purchases/purchases.service.js";
import { amountToMicros } from "../modules/landed-cost/landed-cost.money.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createOwnerCtx, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const path = "/api/inventory-intelligence/purchase-plans";

describe("Inventory Intelligence purchase planning", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let branch: number;
  let otherBranch: number;
  let quick: number;
  let slow: number;
  let first: number;
  let second: number;
  const header = (locationId = branch) => ({ "X-Location-Id": String(locationId) });

  async function insertId(statement: string, values: unknown[]) {
    return (await client.query<{ id: number }>(statement, values)).rows[0]!.id;
  }

  async function variant(name: string, stock: number) {
    const productId = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,$2,'active') RETURNING id", [owner.businessId, name]);
    const id = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,$3,30,'active') RETURNING id",
      [owner.businessId, productId, name]);
    const values = [owner.businessId, branch, id, stock];
    await client.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,$4)", values);
    await client.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES($1,$2,$3,$4,$4,10,'planning fixture')`, values);
    await client.query(`INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,created_at)
      VALUES($1,$2,$3,$4::float8+400,'adjustment','product_opening',current_date - 41 + time '12:00')`, values);
    await client.query(`
      WITH seeded AS (
        INSERT INTO sales(business_id,location_id,status,channel,created_at)
        SELECT $1,$2,'completed','pos',(current_date - day + time '12:00') AT TIME ZONE 'Asia/Dhaka'
        FROM generate_series(1,40) day RETURNING id,created_at
      ), lines AS (
        INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
        SELECT $1,id,$3,10,30,10,300 FROM seeded
      )
      INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,reference_id,created_at)
      SELECT $1,$2,$3,10,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM seeded`, values.slice(0, 3));
    for (const [supplier, days, price] of [[quick, 2, 12], [slow, 10, 10]] as const) {
      await client.query("INSERT INTO supplier_lead_times(business_id,supplier_id,variant_id,lead_time_days) VALUES($1,$2,$3,$4)",
        [owner.businessId, supplier, id, days]);
      await client.query(`INSERT INTO price_observations(business_id,variant_id,supplier_id,quoted_price,observation_date,created_by_user_id)
        VALUES($1,$2,$3,$4,(now() AT TIME ZONE 'Asia/Dhaka')::date-1,$5)`, [owner.businessId, id, supplier, price, owner.userId]);
    }
    return id;
  }

  before(async () => {
    await client.connect();
    const target = await client.query<{ name: string }>("SELECT current_database() AS name");
    assert.match(target.rows[0]?.name ?? "", /^(ezpos_test|ezpos_phase5_[a-f0-9]+)$/);
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Planning test business");
    branch = (await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    otherBranch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Other branch') RETURNING id", [owner.businessId]);
    quick = await insertId(`INSERT INTO suppliers(business_id,name,status,order_settings_enabled,minimum_order_value)
      VALUES($1,'Fast supplier','active',true,500) RETURNING id`, [owner.businessId]);
    slow = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Slow supplier','active') RETURNING id", [owner.businessId]);
    first = await variant("Tea", 40);
    second = await variant("Coffee", 70);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  async function countOrders() {
    return (await client.query<{ count: number }>("SELECT count(*)::int FROM purchases WHERE business_id=$1", [owner.businessId])).rows[0]!.count;
  }
  const post = (name: string, input: unknown, locationId = branch) =>
    postJson(server.baseUrl, owner, path + name, input, header(locationId));

  it("compares the faster supplier with a cheaper quote and respects a merchandise budget", async () => {
    const result = await post("/compare", { variantIds: [first, second], budget: 1600 });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const tested = result.body.data.variants[0];
    assert.equal(tested.recommendedSupplierId, quick);
    assert.equal(tested.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === slow).unitPrice, 10);
    assert.equal(tested.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === quick).priceSource, "observed_quote");
    const budget = result.body.data.scenarios.find(({ name }: { name: string }) => name === "budget");
    assert.equal(budget.total, 1440);
    assert.equal(budget.remainingBudget, 160);
    assert.deepEqual(budget.deferredVariantIds, [second]);
    assert.equal(await countOrders(), 0);
  });

  it("rejects changed evidence, unsigned approval, the wrong branch, and drafts over budget", async () => {
    const line = { variantId: first, supplierId: quick };
    const overBudget = await post("/preview", { lines: [line], budget: 100 });
    assert.equal(overBudget.status, 400);
    const draft = await post("/preview", { lines: [line], budget: 1500 });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const draftToken = draft.body.data.draftToken;
    assert.equal(await countOrders(), 0);
    assert.equal((await post("/approve", { draftToken, approve: false })).status, 400);
    assert.equal((await post("/approve", { draftToken, approve: true }, otherBranch)).status, 404);
    await client.query("UPDATE price_observations SET quoted_price=12.01 WHERE business_id=$1 AND supplier_id=$2 AND variant_id=$3",
      [owner.businessId, quick, first]);
    const rejected = await post("/approve", { draftToken, approve: true });
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(await countOrders(), 0);
  });

  it("creates a grouped, unsent PO once under concurrent approval and replays its result", async () => {
    const review = await post("/preview", {
      lines: [{ variantId: first, supplierId: quick, unitPrice: 12 }, { variantId: second, supplierId: quick }],
      budget: 2700,
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.data.total, 2520);
    assert.equal(await countOrders(), 0);
    const body = { draftToken: review.body.data.draftToken, approve: true };
    const results = await Promise.all([post("/approve", body), post("/approve", body)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201], JSON.stringify(results));
    assert.equal(await countOrders(), 1);
    assert.deepEqual(results[0]!.body.data.purchases, results[1]!.body.data.purchases);
    const purchaseId = results[0]!.body.data.purchases[0].id;
    const state = await client.query(`SELECT p.status, p.location_id, p.expected_delivery_date::text AS eta,
      p.total_amount::float8 AS total, p.paid_amount::float8 AS paid,
      (SELECT count(*)::int FROM purchase_communications c WHERE c.business_id=p.business_id AND c.purchase_id=p.id) AS sent,
      (SELECT count(*)::int FROM purchase_items i WHERE i.business_id=p.business_id AND i.purchase_id=p.id) AS lines,
      (SELECT COALESCE(sum(i.received_quantity),0)::float8 FROM purchase_items i WHERE i.business_id=p.business_id AND i.purchase_id=p.id) AS received
      FROM purchases p WHERE p.id=$1 AND p.business_id=$2`, [purchaseId, owner.businessId]);
    assert.deepEqual({ ...state.rows[0], eta: Boolean(state.rows[0]?.eta) },
      { status: "ordered", location_id: branch, eta: true, total: 2520, paid: 0, sent: 0, lines: 2, received: 0 });
    const audit = await client.query("SELECT count(*)::int AS count FROM audit_log WHERE action='purchase_plan.approved' AND business_id=$1", [owner.businessId]);
    assert.equal(audit.rows[0]?.count, 1);
    assert.equal((await post("/approve", body)).body.data.replayed, true);
    assert.equal((await post("/preview", { lines: [{ variantId: first, supplierId: quick }] })).status, 400);
  });

  it("rechecks location, available evidence, quote validity, tiers, order minimum and final freight budget", async () => {
    const id = await variant("Planning tier fixture", 40);
    const quickProduct = await insertId(`INSERT INTO supplier_products(business_id,supplier_id,variant_id,availability,availability_checked_on)
      VALUES($1,$2,$3,'available',(now() AT TIME ZONE 'Asia/Dhaka')::date) RETURNING id`, [owner.businessId, quick, id]);
    const slowProduct = await insertId(`INSERT INTO supplier_products(business_id,supplier_id,variant_id)
      VALUES($1,$2,$3) RETURNING id`, [owner.businessId, slow, id]);
    const quickOffer = await insertId(`INSERT INTO supplier_purchase_units
      (business_id,supplier_product_id,unit_name,conversion_factor,minimum_quantity,order_increment,quoted_price,quoted_on,valid_through,currency,price_tiers)
      VALUES($1,$2,'Base',1,25,1,12,current_date-2,current_date+2,'BDT','[{"minimumQuantity":100,"unitPrice":8}]') RETURNING id`,
    [owner.businessId, quickProduct]);
    await client.query(`INSERT INTO supplier_purchase_units
      (business_id,supplier_product_id,unit_name,conversion_factor,quoted_price,quoted_on,valid_through,currency)
      VALUES($1,$2,'Base',1,2,current_date-3,current_date-2,'BDT')`, [owner.businessId, slowProduct]);
    await client.query(`INSERT INTO supplier_commercial_terms (business_id,supplier_id,currency,standard_delivery_fee,advance_payment_percent)
      VALUES($1,$2,'BDT',25,25),($1,$3,'BDT',15,0)`, [owner.businessId, quick, slow]);
    await client.query("INSERT INTO supplier_service_locations (business_id,supplier_id,location_id) VALUES($1,$2,$3)",
      [owner.businessId, slow, otherBranch]);
    try {
      const compared = await post("/compare", { variantIds: [id], requireAvailable: true });
      assert.equal(compared.status, 200, JSON.stringify(compared.body));
      const suggestion = compared.body.data.variants[0];
      assert.equal(suggestion.recommendedSupplierId, quick);
      const fastOffer = suggestion.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === quick);
      const slowOffer = suggestion.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === slow);
      assert.equal(fastOffer.unitPrice, 8);
      assert.equal(fastOffer.priceSource, "catalog_quote");
      assert.equal(fastOffer.suggestedQuantity, 120);
      assert.equal(fastOffer.estimatedTotal, 985);
      assert.equal(slowOffer.unitPrice, 10);
      assert.equal(slowOffer.hasExpiredCatalogQuote, true);
      assert.ok(slowOffer.exclusions.includes("supplier_location_restricted"));
      assert.ok(slowOffer.exclusions.includes("availability_unverified"));
      assert.equal(slowOffer.suggestedQuantity, null);
      const missedDeadline = await post("/compare", { variantIds: [id], deliveryDeadline: suggestion.today });
      assert.equal(missedDeadline.status, 200, JSON.stringify(missedDeadline.body));
      assert.ok(missedDeadline.body.data.variants[0].alternatives[0].exclusions.includes("misses_delivery_deadline"));
      const base = { variantId: id, supplierId: quick };
      assert.equal((await post("/preview", { lines: [base], budget: 980 })).status, 400);
      const smaller = await post("/preview", { lines: [{ ...base, quantity: 90 }], budget: 1120 });
      assert.equal(smaller.status, 200, JSON.stringify(smaller.body));
      assert.equal(smaller.body.data.groups[0].items[0].unitPrice, 12);
      assert.equal(smaller.body.data.groups[0].estimatedAdvance, 276.25);
      assert.equal(smaller.body.data.total, 1105);
      const approved = await post("/approve", { draftToken: smaller.body.data.draftToken, approve: true });
      assert.equal(approved.status, 201, JSON.stringify(approved.body));
      const order = await client.query("SELECT total_amount::float8 AS total, shipping_cost::float8 AS freight FROM purchases WHERE id=$1",
        [approved.body.data.purchases[0].id]);
      assert.deepEqual(order.rows[0], { total: 1105, freight: 25 });
      await client.query("UPDATE supplier_purchase_units SET minimum_quantity=400 WHERE id=$1", [quickOffer]);
      const overstock = await post("/compare", { variantIds: [id] });
      assert.equal(overstock.status, 200, JSON.stringify(overstock.body));
      assert.equal(overstock.body.data.variants[0].recommendedSupplierId, null);
    } finally {
      await client.query("DELETE FROM supplier_service_locations WHERE business_id=$1 AND supplier_id=$2 AND location_id=$3", [owner.businessId, slow, otherBranch]);
    }
  });

  it("keeps branch demand separate and shows a split only when both freight costs fit the budget", async () => {
    const id = await variant("Planning split fixture", 40);
    const demandId = await insertId(`INSERT INTO product_demands (business_id,name,normalized_key,variant_id,created_by)
      VALUES($1,'Planning split fixture','planning split fixture',$2,$3) RETURNING id`, [owner.businessId, id, owner.userId]);
    await client.query(`INSERT INTO product_demand_requests (business_id,demand_id,location_id,quantity,interest_status,recorded_by)
      VALUES($1,$2,$3,3,'interested',$5),($1,$2,$3,4,'none',$5),($1,$2,$4,90,'interested',$5)`,
      [owner.businessId, demandId, branch, otherBranch, owner.userId]);
    const rfq = await postJson(server.baseUrl, owner, "/api/procurement/quotation-requests", {
      title: "Existing negotiated quotation", supplierIds: [slow], items: [{ variantId: id, quantity: 120 }],
    }, header());
    assert.equal(rfq.status, 201, JSON.stringify(rfq.body));
    const requestId: number = rfq.body.data.id;
    const supplierQuoteId = (await client.query("SELECT id FROM supplier_quotations WHERE request_id=$1 AND business_id=$2", [
      requestId, owner.businessId,
    ])).rows[0]!.id;
    const today = (await client.query("SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date::text AS today")).rows[0]!.today;
    const quoteResult = await postJson(server.baseUrl, owner, `/api/procurement/supplier-quotations/${supplierQuoteId}/revisions`, {
      version: 0, reference: "RFQ-TEST-SLOW", quotedOn: today, validThrough: today,
      items: [{ variantId: id, quantity: 120, unitPrice: 7.5 }],
    }, header());
    assert.equal(quoteResult.status, 201, JSON.stringify(quoteResult.body));
    const result = await post("/compare", { variantIds: [id], budget: 1600 });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const compared = result.body.data.variants[0];
    assert.deepEqual(compared.demandSignal, { requests: 2, requestedUnits: 7, interestedRequests: 1 });
    assert.equal(compared.forecastDemand, 600);
    const linked = compared.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === slow);
    assert.equal(linked.quotation.requestId, requestId);
    assert.equal(linked.unitPrice, 10);
    assert.ok(compared.health);
    assert.ok(compared.split, JSON.stringify(compared.alternatives));
    assert.equal(compared.split.immediateBaseUnits + compared.split.routineBaseUnits, 120);
    assert.ok(compared.split.total < compared.split.fastOnlyTotal);
    const tight = await post("/compare", { variantIds: [id], budget: compared.split.total - 1 });
    assert.equal(tight.status, 200, JSON.stringify(tight.body));
    assert.equal(tight.body.data.variants[0].split, null);
  });

  it("rolls back when package conversion changes the amount stored on the order line", async () => {
    const productId = (await client.query("SELECT product_id FROM product_variants WHERE id=$1", [first])).rows[0]!.product_id;
    const boxUnit = await insertId("INSERT INTO units (business_id,name,abbreviation) VALUES($1,'Case of three','cs3') RETURNING id", [owner.businessId]);
    const conversion = await insertId(`INSERT INTO product_unit_conversions (business_id,product_id,variant_id,unit_id,conversion_factor,is_purchase_enabled)
      VALUES ($1,$2,$3,$4,3,true) RETURNING id`, [owner.businessId, productId, first, boxUnit]);
    const before = await countOrders();
    await assert.rejects(db.transaction(async (tx) => {
      const purchase = await createPurchaseInTx(tx, owner.businessId, {
        supplierId: quick, purchaseDate: new Date(), notes: null, discount: 0, discountBasis: "fixed", tax: 0, shippingCost: 0,
        items: [{ variantId: first, quantity: 15000, uomConversionId: conversion, purchasePrice: 100, discount: 0, tax: 0 }],
      }, { locationId: branch, expectedDeliveryDate: null });
      await assertProcurementPurchaseTotals(tx, { businessId: owner.businessId, locationId: branch }, purchase.id,
        1500000, new Map([[first, amountToMicros(1500000)]]));
    }), /Stored purchase quantities or prices/);
    assert.equal(await countOrders(), before);
  });
});
