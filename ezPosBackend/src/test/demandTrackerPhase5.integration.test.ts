/**
 * Product Demand Tracker — Phase 5 (analytics).
 *
 * Replicates the EXACT owner flow against the real HTTP app: run the full
 * demand program (requests across two locations → approve → create product
 * → purchase → receive → SELL through the real POS sale endpoint → refund
 * one unit with restock), then verify the analytics endpoint against KNOWN
 * fixture values — including ACTUAL profitability from sale_items.cost_at_sale
 * and the refund netting.
 *
 * Fixture economics (main location, sale price 100, received cost 40):
 *   receive 10 → sell 4 → refund 1 (restock)
 *   unitsSold = 3, revenue = 4×100 − 1×100 = 300, cost = 3×40 = 120,
 *   grossProfit = 300 − 120 + 40 (restocked cost back) = 220,
 *   remainingStock = 10 − 4 + 1 = 7, sellThrough = 3/10 = 0.3
 *
 * Double-guarded: runs ONLY with INTEGRATION_TESTS=1 AND DATABASE_URL
 * pointing at ezpos_test.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("demand tracker phase 5 — analytics & conversion", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let other: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let secondLocationId = 0;
  let unitId = 0;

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
    pgClient = client;
    await ensureRbacSeed();
    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    owner = await createOwnerCtx(baseUrl, `Demand P5 owner ${Date.now()}`);
    other = await createOwnerCtx(baseUrl, `Demand P5 other ${Date.now()}`);

    const rows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [owner.businessId],
    );
    mainLocationId = rows[0]!.id;
    const loc = await api(owner, "POST", "/api/locations", { name: "P5 Second Outlet" });
    secondLocationId = (loc.body as { data: { id: number } }).data.id;
    const units = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 ORDER BY id LIMIT 1",
      [owner.businessId],
    );
    unitId = units[0]!.id;
  });

  after(async () => {
    server?.close();
    await pgClient?.end();
  });

  async function api(
    ctx: OwnerCtx,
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
        "X-Location-Id": String(mainLocationId),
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

  async function dbQuery(sqlText: string, params: unknown[] = []): Promise<any[]> {
    return (await pgClient!.query(sqlText, params)).rows;
  }

  // -----------------------------------------------------------------------
  // Seed: volume across locations/categories + one introduced product sold
  // -----------------------------------------------------------------------
  let introducedDemand = 0;
  let introducedVariant = 0;
  let buyerCustomer = 0;

  before(async () => {
    const category = await api(owner, "POST", "/api/product/category", {
      categoryName: "P5 Stationery",
      parentCategoryId: null,
      description: "",
      status: "active",
    });
    assert.equal(category.status, 201, JSON.stringify(category.body));
    const categoryId = (category.body as { data: { value: number } }).data?.value;

    // Volume: 3 requests at Main + 1 at Second Outlet for the introduced
    // product; 2 requests for a side product (different category).
    for (let i = 0; i < 3; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name: "Analytics Marker Set",
        categoryId: categoryId ?? undefined,
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    const fourth = await api(
      owner,
      "POST",
      "/api/product-demands/requests",
      { name: "analytics marker set", quantity: 2 },
      { "X-Location-Id": String(secondLocationId) },
    );
    assert.equal(fourth.status, 201);
    introducedDemand = fourth.body.data.demand.id as number;
    for (let i = 0; i < 2; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name: "Analytics Sticky Notes",
      });
      assert.equal(res.status, 201);
    }

    // Approve → product → PO (cost 40) → receive 10.
    await api(owner, "PATCH", `/api/product-demands/${introducedDemand}/status`, {
      status: "under_review",
    });
    await api(owner, "PATCH", `/api/product-demands/${introducedDemand}/status`, {
      status: "approved",
    });
    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${introducedDemand}/create-product`,
      { unitId, sellingPrice: 100, categoryId: categoryId ?? undefined },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    introducedVariant = created.body.data.variantId;
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${introducedDemand}/create-purchase-order`,
      { variantId: introducedVariant, quantity: 10, purchasePrice: 40 },
    );
    assert.equal(po.status, 201, JSON.stringify(po.body));
    const itemsRes = await api(owner, "GET", "/api/purchases/items");
    const purchaseItems = (itemsRes.body as Array<{
      id: number;
      purchaseId: number;
      trackingType: string;
    }>).filter((i) => i.purchaseId === po.body.data.purchaseId);
    const received = await api(owner, "POST", "/api/purchases/receive", {
      purchaseId: po.body.data.purchaseId,
      items: purchaseItems.map((item) => ({
        itemId: item.id,
        trackingType: item.trackingType,
        receiveNow: 10,
        unitCost: 40,
        sellingPrice: 100,
        batches: [],
        serialNumbers: [],
      })),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(received.status, 201, JSON.stringify(received.body));

    // SELL 4 units through the real POS sale endpoint (with a customer so
    // request→purchase conversion has data), then refund 1 with restock.
    const customer = await api(owner, "POST", "/api/customers", {
      name: "P5 Buyer",
      phone: "01711000020",
    });
    buyerCustomer = (customer.body as { id: number }).id;
    // The buyer first asked for the product (interested), then bought.
    const ask = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Analytics Marker Set",
      customerId: buyerCustomer,
      interestStatus: "interested",
    });
    assert.equal(ask.status, 201);

    const sale = await api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: buyerCustomer,
      payments: [{ method: "cash", amount: 400, tendered: 400 }],
      discount: null,
      vatPercent: 0,
      items: [
        { variantId: introducedVariant, quantity: 4, unitPrice: 100, discount: null },
      ],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.data.sale.id as number;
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
        quantities: [{ saleItemId: itemRows[0]!.id, quantity: 1 }],
      },
    );
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
  });

  // -----------------------------------------------------------------------
  // Volume analytics
  // -----------------------------------------------------------------------
  it("reports volume: totals, top products, by-location, timeline", async () => {
    const res = await api(owner, "GET", "/api/product-demands/analytics");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const data = res.body.data;

    // Requests: 3 + 1 + 2 (side) + 1 (interested buyer) = 7
    assert.equal(data.totals.requests, 7);
    assert.equal(data.totals.uniqueDemands, 2);
    assert.equal(data.totals.uniqueCustomers, 1);
    assert.equal(data.totals.potentialQuantity, 8); // 3×1 + 2 + 2×1 + 1
    assert.equal(data.totals.confirmedInterest, 1);

    const top = data.topProducts as { name: string; requests: number; quantity: number }[];
    assert.equal(top[0]!.name, "Analytics Marker Set");
    assert.equal(top[0]!.requests, 5); // 3 + 1 + buyer
    assert.equal(top[0]!.quantity, 6); // 3 + 2 + 1

    const byLocation = data.byLocation as {
      locationId: number;
      requests: number;
    }[];
    const main = byLocation.find((l) => l.locationId === mainLocationId);
    const second = byLocation.find((l) => l.locationId === secondLocationId);
    assert.equal(main?.requests, 6);
    assert.equal(second?.requests, 1);

    const today = new Date().toISOString().slice(0, 10);
    assert.ok(
      (data.timeline as { bucket: string }[]).some((b) => b.bucket <= today),
      "timeline has a bucket up to today",
    );
  });

  it("groups demand by category and reports the workflow funnel", async () => {
    const res = await api(owner, "GET", "/api/product-demands/analytics");
    const data = res.body.data;

    const categories = data.topCategories as {
      categoryName: string | null;
      requests: number;
    }[];
    const stationery = categories.find((c) => c.categoryName === "P5 Stationery");
    assert.ok(stationery);
    // All 5 marker-set requests count (the buyer's request aggregates into
    // the same categorized demand).
    assert.equal(stationery.requests, 5);

    const workflow = data.workflow;
    assert.equal(workflow.available, 1, "the introduced demand is available");
    assert.equal(workflow.approvedNotOrdered, 0);
    const list = await api(owner, "GET", "/api/product-demands?pageSize=100");
    const sticky = (list.body.data as { name: string; status: string }[]).find(
      (r) => r.name === "Analytics Sticky Notes",
    );
    assert.equal(sticky?.status, "new");
    assert.ok(workflow.new >= 1);
  });

  // -----------------------------------------------------------------------
  // Conversion + ACTUAL profitability vs fixture values
  // -----------------------------------------------------------------------
  it("reports conversion and actual profitability (cost_at_sale, refund-netted)", async () => {
    const res = await api(owner, "GET", "/api/product-demands/analytics");
    const conversion = res.body.data.conversion;

    // introduced 1 / everApproved 1
    assert.equal(conversion.everApproved, 1);
    assert.equal(conversion.introduced, 1);
    assert.equal(conversion.introducedRate, 1);

    // Received 10, sold 4, refunded 1 (restock) → net sold 3.
    assert.equal(conversion.unitsReceived, 10);
    assert.equal(conversion.unitsSold, 3);
    assert.equal(conversion.remainingStock, 7);
    assert.equal(conversion.sellThroughRate, 0.3);

    // Money: revenue 4×100 − 1×100 = 300; cost 3×40 = 120;
    // profit = 300 − 120 + 40 (restocked cost back) = 220.
    assert.equal(conversion.revenue, 300);
    assert.equal(conversion.cost, 120);
    assert.equal(conversion.grossProfit, 220);

    // request→purchase: 1 interested customer (the buyer), who purchased.
    assert.equal(conversion.interestedCustomers, 1);
    assert.equal(conversion.customersWhoPurchased, 1);
    assert.equal(conversion.requestToPurchaseRate, 1);

    const perProduct = conversion.perProduct as {
      productName: string;
      requests: number;
      unitsReceived: number;
      unitsSold: number;
      revenue: number;
      cost: number;
      grossProfit: number;
      remainingStock: number;
      sellThroughRate: number;
    }[];
    assert.equal(perProduct.length, 1);
    assert.equal(perProduct[0]!.productName, "Analytics Marker Set");
    assert.equal(perProduct[0]!.requests, 5);
    assert.equal(perProduct[0]!.unitsReceived, 10);
    assert.equal(perProduct[0]!.unitsSold, 3);
    assert.equal(perProduct[0]!.revenue, 300);
    assert.equal(perProduct[0]!.cost, 120);
    assert.equal(perProduct[0]!.grossProfit, 220);
    assert.equal(perProduct[0]!.remainingStock, 7);
    assert.equal(perProduct[0]!.sellThroughRate, 0.3);
  });

  it("filters analytics by location", async () => {
    const res = await api(
      owner,
      "GET",
      `/api/product-demands/analytics?locationId=${secondLocationId}`,
    );
    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.totals.requests, 1);
    assert.equal(data.totals.potentialQuantity, 2);

    // Sales are main-location only → conversion side empty under this filter.
    assert.equal(data.conversion.unitsSold, 0);
    assert.equal(data.conversion.introduced, 1, "workflow states are business-wide");
  });

  it("isolates analytics per business and rejects invalid params", async () => {
    const foreign = await api(
      other,
      "GET",
      "/api/product-demands/analytics",
      undefined,
      { "X-Business-Id": String(other.businessId) },
    );
    assert.equal(foreign.status, 200);
    assert.equal(foreign.body.data.totals.requests, 0);

    const bad = await api(
      owner,
      "GET",
      "/api/product-demands/analytics?granularity=year",
    );
    assert.equal(bad.status, 400);
    const badDate = await api(
      owner,
      "GET",
      "/api/product-demands/analytics?dateFrom=not-a-date",
    );
    assert.equal(badDate.status, 400);
  });
});
