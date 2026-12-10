import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const catalog = (supplierId: number) => `/api/procurement/suppliers/${supplierId}`;

describe("Supplier catalog foundation", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let foreignOwner: OwnerCtx;
  let supplier: number;
  let alternative: number;
  let main: number;
  let branch: number;
  let variant: number;
  let product: number;
  let foreignVariant: number;
  let conversion: number;
  let foreignConversion: number;
  let today: string;
  let promised: string;
  let revised: string;

  async function insertId(query: string, params: unknown[]) {
    return (await client.query<{ id: number }>(query, params)).rows[0]!.id;
  }

  async function seedProduct(ctx: OwnerCtx, label: string) {
    const unit = await insertId("INSERT INTO units(business_id,name,abbreviation) VALUES($1,'Piece','pc') RETURNING id", [ctx.businessId]);
    const box = await insertId("INSERT INTO units(business_id,name,abbreviation) VALUES($1,'Box','box') RETURNING id", [ctx.businessId]);
    const productId = await insertId("INSERT INTO products(business_id,name,unit_id,status) VALUES($1,$2,$3,'active') RETURNING id", [ctx.businessId, label, unit]);
    const variantId = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,$3,150,'active') RETURNING id", [ctx.businessId, productId, label]);
    const uomId = await insertId("INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor) VALUES($1,$2,$3,$4,12) RETURNING id",
      [ctx.businessId, productId, variantId, box]);
    return { productId, variantId, uomId };
  }

  before(async () => {
    await client.connect();
    const target = await client.query<{ name: string }>("SELECT current_database() AS name");
    assert.equal(target.rows[0]?.name, "ezpos_test");
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Supplier catalog owner");
    foreignOwner = await createOwnerCtx(server.baseUrl, "Other supplier catalog tenant");
    main = (await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    branch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Second shop') RETURNING id", [owner.businessId]);
    supplier = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Primary offer','active') RETURNING id", [owner.businessId]);
    alternative = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Alternative offer','active') RETURNING id", [owner.businessId]);
    const local = await seedProduct(owner, "Notebook");
    const foreign = await seedProduct(foreignOwner, "Foreign notebook");
    ({ productId: product, variantId: variant, uomId: conversion } = local);
    ({ variantId: foreignVariant, uomId: foreignConversion } = foreign);
    const dates = await client.query<{ today: string; promised: string; revised: string }>(`
      SELECT day::text AS today, (day+7)::text AS promised, (day+8)::text AS revised
      FROM (SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date AS day) AS dates`);
    ({ today, promised, revised } = dates.rows[0]!);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  async function api(path: string, method = "GET", data?: unknown, ctx = owner, locationId?: number) {
    const response = await fetch(server.baseUrl + path, {
      method,
      headers: authHeaders(ctx, locationId === undefined ? {} : { "X-Location-Id": String(locationId) }),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  }

  const offer = (uomConversionId: number | null, quotedPrice: number) => ({
    uomConversionId, quotedPrice, quotedOn: today, validThrough: promised, minimumQuantity: 2, orderIncrement: 1,
  });
  const entry = () => ({
    supplierCode: "NB-A", supplierName: "Supplier notebook", supplierBarcode: null, availability: "available",
    availabilityCheckedOn: today, leadTimeDays: 3, notes: null, offers: [offer(null, 95), offer(conversion, 1080)],
  });

  it("links competing suppliers and preserves unit factors, quote terms, and the original entry on duplicate creation", async () => {
    const path = `${catalog(supplier)}/products/${variant}`;
    const created = await api(path, "POST", entry());
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await api(`${catalog(alternative)}/products/${variant}`, "POST", { ...entry(), offers: [offer(null, 99)] })).status, 201);
    assert.equal((await api(path, "POST", { ...entry(), supplierCode: "overwrite" })).status, 409);
    assert.equal((await api(path, "PUT", { ...entry(), offers: [offer(foreignConversion, 10)] })).status, 404);
    assert.equal((await api(`${catalog(supplier)}/products/${foreignVariant}`, "POST", entry())).status, 404);
    assert.equal((await api(`${catalog(supplier)}/products`, "GET", undefined, foreignOwner)).status, 404);
    const result = await api(`${catalog(supplier)}/products`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const [saved] = result.body.data.entries;
    assert.equal(saved.supplierCode, "NB-A");
    assert.equal(saved.availabilityCheckedOn, today);
    assert.equal(saved.leadTimeDays, 3);
    assert.deepEqual(saved.offers.map((row: { unitName: string; conversionFactor: number; quotedPrice: number; currency: string }) =>
      [row.unitName, row.conversionFactor, row.quotedPrice, row.currency]), [["Piece", 1, 95, "BDT"], ["Box", 12, 1080, "BDT"]]);
    assert.equal((await api(path, "PUT", { ...entry(), leadTimeDays: 4 })).status, 200);
  });

  it("keeps service locations and manual preferences at their selected scopes", async () => {
    const terms = await api(`${catalog(supplier)}/commercial-terms`, "PUT", {
      paymentTermDays: 30, standardDeliveryFee: 300, freeDeliveryMinimum: 4000,
      advancePaymentPercent: 10, returnPolicy: "Seven days", servesCurrentLocation: true,
    }, owner, branch);
    assert.equal(terms.status, 200, JSON.stringify(terms.body));
    const prefer = (id: number, scope: string, targetId: number | null, atLocation: boolean, preferred = true) =>
      api(`${catalog(id)}/preference`, "PUT", { scope, targetId, atLocation, preferred }, owner, branch);
    assert.equal((await prefer(supplier, "business", null, false)).status, 200);
    assert.equal((await prefer(supplier, "product", product, false)).status, 200);
    assert.equal((await prefer(alternative, "variant", variant, true)).status, 200);
    assert.equal((await prefer(supplier, "variant", variant, true, false)).status, 200);
    const inBranch = await api(`${catalog(alternative)}/products`, "GET", undefined, owner, branch);
    const inMain = await api(`${catalog(alternative)}/products`, "GET", undefined, owner, main);
    assert.deepEqual(inBranch.body.data.preferences, [{ productId: null, variantId: variant, locationId: branch }]);
    assert.deepEqual(inMain.body.data.preferences, []);
    const supplierBranch = await api(`${catalog(supplier)}/products`, "GET", undefined, owner, branch);
    const supplierMain = await api(`${catalog(supplier)}/products`, "GET", undefined, owner, main);
    assert.equal(supplierBranch.body.data.servesCurrentLocation, true);
    assert.equal(supplierMain.body.data.servesCurrentLocation, false);
    assert.equal(supplierMain.body.data.terms.paymentTermDays, 30);
    assert.equal(supplierMain.body.data.preferences.length, 2);
  });

  it("records idempotent delivery revisions and links differently priced partial receipts to their own batches", async () => {
    const order = await api("/api/purchases", "POST", {
      supplierId: supplier, purchaseDate: new Date().toISOString(),
      items: [{ variantId: variant, quantity: 10, purchasePrice: 100 }],
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const purchaseId = order.body.data.id;
    const deliveryPath = `/api/purchases/${purchaseId}/delivery-commitments`;
    const itemId = (await client.query<{ id: number }>("SELECT id FROM purchase_items WHERE purchase_id=$1", [purchaseId])).rows[0]!.id;
    const original = { promisedDate: promised, confirmedOn: today, source: "email", evidenceNote: "Supplier confirmed by email", requestId: randomUUID() };
    const duplicate = await Promise.all([api(deliveryPath, "POST", original), api(deliveryPath, "POST", original)]);
    assert.deepEqual(duplicate.map((result) => result.status).sort(), [200, 201], JSON.stringify(duplicate));
    assert.equal((await api(deliveryPath, "POST", { ...original, promisedDate: revised })).status, 409);
    assert.equal((await api(deliveryPath, "POST", { ...original, promisedDate: revised, requestId: randomUUID() })).status, 201);
    assert.equal((await api(deliveryPath, "GET", undefined, foreignOwner)).status, 404);
    const history = await api(deliveryPath);
    assert.equal(history.body.data.original.promisedDate, promised);
    assert.deepEqual(history.body.data.original.orderedLines, [{ purchaseItemId: itemId, variantId: variant, orderedBaseQuantity: 10 }]);
    assert.deepEqual(history.body.data.recent.map((row: { promisedDate: string }) => row.promisedDate), [revised, promised]);
    assert.equal((await api("/api/procurement/alert-settings", "PUT", { enabled: true, increaseThresholdPercent: 10 })).status, 200);
    for (const [receiveNow, unitCost] of [[4, 90], [6, 110]]) {
      const received = await api("/api/purchases/receive", "POST", {
        purchaseId, paymentAmount: 0, paymentMethod: "cash",
        items: [{ itemId, receiveNow, unitCost, trackingType: "none", sellingPrice: 150, batches: [], serialNumbers: [] }],
      });
      assert.equal(received.status, 201, JSON.stringify(received.body));
    }
    const state = await client.query(`
      SELECT p.location_id, p.expected_delivery_date::text AS promised, p.currency AS order_currency, r.currency AS receipt_currency,
        pi.unit_cost::float8 AS agreed, r.unit_cost::float8 AS actual, b.purchase_price::float8 AS "batchCost",
        r.accepted_quantity::float8 AS accepted
      FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id
      JOIN purchase_receiving_records r ON r.purchase_item_id=pi.id
      JOIN inventory_batches b ON b.receiving_record_id=r.id WHERE pi.id=$1 ORDER BY r.id`, [itemId]);
    assert.deepEqual(state.rows, [
      { location_id: main, promised: revised, order_currency: "BDT", receipt_currency: "BDT", agreed: 100, actual: 90, batchCost: 90, accepted: 4 },
      { location_id: main, promised: revised, order_currency: "BDT", receipt_currency: "BDT", agreed: 100, actual: 110, batchCost: 110, accepted: 6 },
    ]);
    const prices = await api(`/api/procurement/variants/${variant}/price-history`, "GET", undefined, owner, main);
    assert.equal(prices.status, 200, JSON.stringify(prices.body));
    assert.equal(prices.body.data.summary.purchaseCount, 1);
    assert.equal(prices.body.data.summary.latestPrice, 110);
    assert.equal(prices.body.data.summary.previousPrice, 90);
    assert.equal(prices.body.data.summary.averagePrice, 102);
    assert.deepEqual(prices.body.data.records.data.map((row: { unitCost: number; agreedUnitCost: number }) =>
      [row.unitCost, row.agreedUnitCost]), [[110, 100], [90, 100]]);
    const otherLocation = await api(`/api/procurement/variants/${variant}/price-history`, "GET", undefined, owner, branch);
    assert.equal(otherLocation.body.data.records.total, 0);
    const alerts = await client.query<{ previous: number; current: number }>(`
      SELECT (payload->>'previousPrice')::float8 AS previous, (payload->>'currentPrice')::float8 AS current
      FROM notifications WHERE business_id=$1 AND kind='price_increase'`, [owner.businessId]);
    assert.deepEqual(alerts.rows, [{ previous: 90, current: 110 }]);

    const document = await api(`/api/purchases/${purchaseId}/landed-cost`, "POST", {
      method: "quantity", expenses: [{ expenseType: "shipping", amount: 50, isCapitalizable: true }],
    });
    assert.equal(document.status, 201, JSON.stringify(document.body));
    const posted = await api(`/api/landed-costs/${document.body.data.id}/post`, "POST", {});
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const comparison = await api("/api/procurement/supplier-comparison", "POST", { lines: [{ variantId: variant, quantity: 2 }] });
    assert.equal(comparison.status, 200, JSON.stringify(comparison.body));
    const recorded = comparison.body.data.suppliers.find((row: { supplierId: number }) => row.supplierId === supplier).lines[0].historical;
    assert.equal(recorded.actualUnitCost, 110);
    assert.equal(recorded.landedUnitCost, 115);
    assert.equal(recorded.landedStatus, "posted");
  });

  it("ranks comparable landed estimates, applies tiers and packaging, and allocates basket charges once", async () => {
    const { variantId: first, uomId } = await seedProduct(owner, "Tier notebook");
    const { variantId: second } = await seedProduct(owner, "Tier pen");
    const cheap = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Lower quote','active') RETURNING id", [owner.businessId]);
    const lowerLanded = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Lower landed','active') RETURNING id", [owner.businessId]);
    const expired = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Expired offer','active') RETURNING id", [owner.businessId]);
    const base = { ...entry(), availability: "unknown", availabilityCheckedOn: null };
    const price = (unitPrice: number) => ({ ...offer(null, unitPrice), minimumQuantity: null, orderIncrement: 1 });
    const create = (id: number, variantId: number, offers: unknown[]) =>
      api(`${catalog(id)}/products/${variantId}`, "POST", { ...base, offers });
    const comparison = (lines: { variantId: number; quantity: number }[], options: Record<string, unknown> = {}) =>
      api("/api/procurement/supplier-comparison", "POST", { lines, ...options });
    const setup = await Promise.all([
      create(cheap, first, [{ ...price(100), priceTiers: [{ minimumQuantity: 100, unitPrice: 90 }] }, offer(uomId, 1080)]),
      create(lowerLanded, first, [price(98)]),
      create(cheap, second, [price(100)]),
      create(lowerLanded, second, [price(100)]),
      create(expired, first, [{ ...price(1), quotedOn: "2020-01-01", validThrough: "2020-01-02" }]),
    ]);
    for (const result of setup) assert.equal(result.status, 201, JSON.stringify(result.body));
    for (const [id, fee] of [[cheap, 1500], [lowerLanded, 300]] as const) {
      const result = await api(`${catalog(id)}/commercial-terms`, "PUT", {
        paymentTermDays: null, standardDeliveryFee: fee, freeDeliveryMinimum: null, advancePaymentPercent: null,
        returnPolicy: null, servesCurrentLocation: true,
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const invalid = await api(`${catalog(cheap)}/products/${first}`, "PUT", {
      ...base, offers: [{ ...price(100), priceTiers: [{ minimumQuantity: 100, unitPrice: 90 }, { minimumQuantity: 100, unitPrice: 89 }] }],
    });
    assert.equal(invalid.status, 400);
    const single = await comparison([{ variantId: first, quantity: 100 }]);
    assert.equal(single.status, 200, JSON.stringify(single.body));
    const [best, higher, expiredOffer] = single.body.data.suppliers;
    assert.equal(best.supplierId, lowerLanded);
    assert.equal(best.estimatedLandedTotal, 10100);
    assert.equal(best.lines[0].estimatedLandedUnitCost, 101);
    assert.equal(higher.supplierId, cheap);
    assert.equal(higher.estimatedLandedTotal, 10500);
    assert.equal(higher.lines[0].estimatedLandedUnitCost, 105);
    assert.equal(higher.lines[0].offers.find((row: { tierMinimum: number | null }) => row.tierMinimum === 100).unitPrice, 90);
    assert.equal(higher.lines[0].offers.find((row: { unitName: string }) => row.unitName === "Box").orderBaseQuantity, 108);
    assert.ok(expiredOffer.lines[0].offers[0].issues.includes("Quote expired"));
    const basket = await comparison([{ variantId: first, quantity: 100 }, { variantId: second, quantity: 1 }], {
      adjustments: [{ supplierId: lowerLanded, orderDiscount: 10, capitalizableCharges: 20, recoverableTax: 50 }],
    });
    assert.equal(basket.status, 200, JSON.stringify(basket.body));
    const multi = basket.body.data.suppliers.find((row: { supplierId: number }) => row.supplierId === lowerLanded);
    assert.equal(multi.estimatedLandedTotal, 10210);
    assert.equal(multi.lines.reduce((sum: number, row: { allocatedCharges: number }) => sum + Math.round(row.allocatedCharges * 100), 0), 32000);
    assert.equal(multi.lines.reduce((sum: number, row: { estimatedLandedTotal: number }) => sum + Math.round(row.estimatedLandedTotal * 100), 0), 1021000);
    assert.equal((await comparison([{ variantId: foreignVariant, quantity: 100 }])).status, 404);
  });
});
