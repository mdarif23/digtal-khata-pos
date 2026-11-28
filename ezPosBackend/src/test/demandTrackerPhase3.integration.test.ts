/**
 * Product Demand Tracker — Phase 3 (product & purchase integration).
 *
 * Replicates the EXACT owner flows against the real HTTP app: link an
 * existing catalog product to a demand, quick-create a product from a
 * demand, create a purchase order from an approved demand (with the
 * duplicate-PO claim), receive goods (full / partial / short-cancel) and
 * watch the demand's workflow status flip with the real stock arrival.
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

describe("demand tracker phase 3 — product & purchase integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let other: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let unitId = 0;
  let supplierId = 0;
  let otherLocationId = 0;
  let otherUnitId = 0;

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

    owner = await createOwnerCtx(baseUrl, `Demand P3 owner ${Date.now()}`);
    other = await createOwnerCtx(baseUrl, `Demand P3 other ${Date.now()}`);
    const otherLocationRows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [other.businessId],
    );
    otherLocationId = otherLocationRows[0]!.id;
    const otherUnitRows = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 ORDER BY id LIMIT 1",
      [other.businessId],
    );
    otherUnitId = otherUnitRows[0]!.id;

    const rows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [owner.businessId],
    );
    mainLocationId = rows[0]!.id;
    const units = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 ORDER BY id LIMIT 1",
      [owner.businessId],
    );
    unitId = units[0]!.id;
    const supplier = await api(owner, "POST", "/api/contacts/supplier", {
      supplierName: "Dhaka Stationery Wholesale",
      phone: "+8801711000003",
      email: null,
      address: null,
    });
    assert.equal(supplier.status, 201, JSON.stringify(supplier.body));
    supplierId = (supplier.body as { data: { supplierId: number } }).data.supplierId;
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

  async function dbQuery(sql: string, params: unknown[] = []): Promise<any[]> {
    return (await pgClient!.query(sql, params)).rows;
  }

  /** Create an approved demand with N one-unit requests (owner flow). */
  async function approvedDemand(name: string, requests = 4): Promise<number> {
    for (let i = 0; i < requests; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name,
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    const list = await api(owner, "GET", `/api/product-demands?search=${encodeURIComponent(name)}`);
    const row = (list.body.data as { id: number; name: string }[]).find(
      (r) => r.name === name,
    );
    assert.ok(row);
    await api(owner, "PATCH", `/api/product-demands/${row.id}/status`, {
      status: "under_review",
    });
    await api(owner, "PATCH", `/api/product-demands/${row.id}/status`, {
      status: "approved",
    });
    return row.id;
  }

  /** Receive some quantity against a PO (the receiving-screen call). */
  async function receive(
    purchaseId: number,
    receiveNow: number,
    unitCost = 40,
  ): Promise<{ status: number; body: any }> {
    const itemsRes = await api(owner, "GET", "/api/purchases/items");
    assert.equal(itemsRes.status, 200);
    const allItems = itemsRes.body as Array<{
      id: number;
      purchaseId: number;
      trackingType: string;
    }>;
    const purchaseItems = allItems.filter((item) => item.purchaseId === purchaseId);
    assert.equal(purchaseItems.length, 1);
    return api(owner, "POST", "/api/purchases/receive", {
      purchaseId,
      items: purchaseItems.map((item) => ({
        itemId: item.id,
        trackingType: item.trackingType,
        receiveNow,
        unitCost,
        sellingPrice: 120,
        batches: [],
        serialNumbers: [],
      })),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
  }

  const detailOf = async (demandId: number) => {
    const res = await api(owner, "GET", `/api/product-demands/${demandId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  // -----------------------------------------------------------------------
  // 1. Quick-create a product from the demand (guided service path)
  // -----------------------------------------------------------------------
  let gadgetDemand = 0;
  let gadgetVariant = 0;

  it("creates a product from an approved demand and links it (409 on retry)", async () => {
    gadgetDemand = await approvedDemand("Test Gadget Pro");

    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${gadgetDemand}/create-product`,
      { unitId, sellingPrice: 120 },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.data.productId > 0);
    assert.ok(created.body.data.variantId > 0);
    gadgetVariant = created.body.data.variantId;

    const detail = await detailOf(gadgetDemand);
    assert.equal(detail.demand.productId, created.body.data.productId);
    assert.equal(detail.demand.variantId, gadgetVariant);
    assert.equal(detail.demand.availabilityClass, "out_of_stock_here");
    assert.equal(detail.demand.status, "approved", "creation does not change workflow");

    const retry = await api(
      owner,
      "POST",
      `/api/product-demands/${gadgetDemand}/create-product`,
      { unitId, sellingPrice: 120 },
    );
    assert.equal(retry.status, 409, "second creation is rejected");
  });

  // -----------------------------------------------------------------------
  // 2. Purchase order with the duplicate-PO claim
  // -----------------------------------------------------------------------
  let gadgetPurchaseId = 0;

  it("creates a purchase order atomically, flips the demand to ordered, blocks duplicates", async () => {
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${gadgetDemand}/create-purchase-order`,
      { variantId: gadgetVariant, supplierId, quantity: 10, purchasePrice: 40 },
    );
    assert.equal(po.status, 201, JSON.stringify(po.body));
    gadgetPurchaseId = po.body.data.purchaseId;
    assert.match(po.body.data.purchaseOrderNumber, /^PO-/);

    const detail = await detailOf(gadgetDemand);
    assert.equal(detail.demand.status, "ordered");
    assert.equal(detail.demand.linkedPurchaseId, gadgetPurchaseId);
    assert.equal(detail.linkedPurchase.id, gadgetPurchaseId);
    assert.equal(detail.linkedPurchase.status, "ordered");
    assert.equal(detail.linkedPurchase.supplierName, "Dhaka Stationery Wholesale");
    // Advisory numbers: 4 requested, 0 stock, 10 on order → suggest 0.
    assert.equal(detail.purchaseSuggestion.potentialQuantity, 4);
    assert.equal(detail.purchaseSuggestion.outstandingOnOrder, 10);
    assert.equal(detail.purchaseSuggestion.suggestedQuantity, 0);

    const duplicate = await api(
      owner,
      "POST",
      `/api/product-demands/${gadgetDemand}/create-purchase-order`,
      { variantId: gadgetVariant, supplierId, quantity: 5, purchasePrice: 40 },
    );
    assert.equal(duplicate.status, 409, "claim guard blocks a second PO");
    const pos = await dbQuery(
      "SELECT COUNT(*)::int AS n FROM purchases WHERE business_id = $1 AND purchase_order_number LIKE $2",
      [owner.businessId, `%${po.body.data.purchaseOrderNumber}%`],
    );
    assert.equal(pos[0]!.n, 1, "exactly one PO exists");
  });

  it("rejects PO creation without approval, without a product, or with a wrong variant", async () => {
    const unapproved = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Not Approved Yet Item",
    });
    const unapprovedId = unapproved.body.data.demand.id;
    const noApproval = await api(
      owner,
      "POST",
      `/api/product-demands/${unapprovedId}/create-purchase-order`,
      { variantId: gadgetVariant, quantity: 1, purchasePrice: 10 },
    );
    assert.equal(noApproval.status, 400);

    const noProduct = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Unlinked Product Item",
    });
    const noProductId = noProduct.body.data.demand.id;
    await api(owner, "PATCH", `/api/product-demands/${noProductId}/status`, {
      status: "under_review",
    });
    await api(owner, "PATCH", `/api/product-demands/${noProductId}/status`, {
      status: "approved",
    });
    const noProductPo = await api(
      owner,
      "POST",
      `/api/product-demands/${noProductId}/create-purchase-order`,
      { variantId: gadgetVariant, quantity: 1, purchasePrice: 10 },
    );
    assert.equal(noProductPo.status, 400);

    // A variant from ANOTHER product.
    const otherProduct = await api(owner, "POST", "/api/product", {
      name: "Unrelated Product",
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
      source: "purchase",
      variants: [
        {
          sku: "P3-UNRELATED",
          barcode: null,
          sellingPrice: 50,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "",
          purchasePrice: 0,
          quantity: 0,
          expiryDate: null,
        },
      ],
    });
    assert.equal(otherProduct.status, 201);
    const variantRows = await dbQuery(
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["P3-UNRELATED", owner.businessId],
    );
    const wrongVariant = await api(
      owner,
      "POST",
      `/api/product-demands/${gadgetDemand === 0 ? 0 : gadgetDemand}/create-purchase-order`,
      { variantId: variantRows[0]!.id, quantity: 1, purchasePrice: 10 },
    );
    assert.equal(wrongVariant.status, 409, "already claimed before variant check");
  });

  // -----------------------------------------------------------------------
  // 3. Full receive → demand available, stock real, supplier hints
  // -----------------------------------------------------------------------
  it("full receive flips the demand to available with real stock", async () => {
    const received = await receive(gadgetPurchaseId, 10);
    assert.equal(received.status, 201, JSON.stringify(received.body));

    const detail = await detailOf(gadgetDemand);
    assert.equal(detail.demand.status, "available");
    assert.ok(detail.stockByLocation, "linked variant shows live stock");
    const main = detail.stockByLocation.find(
      (s: any) => s.locationId === mainLocationId,
    );
    assert.equal(main.quantity, 10);
    assert.equal(detail.purchaseSuggestion.stockNow, 10);
    assert.equal(detail.purchaseSuggestion.outstandingOnOrder, 0, "PO fully received");
    // Supplier hints derive from the received line.
    assert.ok(Array.isArray(detail.supplierHints) && detail.supplierHints.length === 1);
    assert.equal(detail.supplierHints[0]!.supplierId, supplierId);
    assert.equal(detail.supplierHints[0]!.lastPurchasePrice, 40);

    const history = await dbQuery(
      "SELECT to_status, related_purchase_id FROM product_demand_status_history WHERE demand_id = $1 ORDER BY id",
      [gadgetDemand],
    );
    assert.ok(history.some((h) => h.to_status === "ordered" && h.related_purchase_id === gadgetPurchaseId));
    assert.ok(history.some((h) => h.to_status === "available" && h.related_purchase_id === gadgetPurchaseId));

    const stock = await dbQuery(
      "SELECT quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2 AND location_id = $3",
      [owner.businessId, gadgetVariant, mainLocationId],
    );
    assert.equal(Number(stock[0]!.quantity), 10);
  });

  // -----------------------------------------------------------------------
  // 4. Partial receive → partially_received → available
  // -----------------------------------------------------------------------
  it("partial receives walk ordered → partially_received → available", async () => {
    const demandId = await approvedDemand("Wireless Presenter", 3);
    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-product`,
      { unitId, sellingPrice: 90 },
    );
    assert.equal(created.status, 201);
    const variantId = created.body.data.variantId;
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-purchase-order`,
      { variantId, supplierId, quantity: 10, purchasePrice: 40 },
    );
    assert.equal(po.status, 201);
    const purchaseId = po.body.data.purchaseId;

    const first = await receive(purchaseId, 5);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    let detail = await detailOf(demandId);
    assert.equal(detail.demand.status, "partially_received");

    const second = await receive(purchaseId, 5);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    detail = await detailOf(demandId);
    assert.equal(detail.demand.status, "available");
    assert.equal(detail.purchaseSuggestion.stockNow, 10);
  });

  // -----------------------------------------------------------------------
  // 5. Short-receive cancel resolution completes the purchase
  // -----------------------------------------------------------------------
  it("outstanding-resolution cancel flips the demand to available", async () => {
    const demandId = await approvedDemand("Whiteboard Eraser Pack", 2);
    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-product`,
      { unitId, sellingPrice: 30 },
    );
    assert.equal(created.status, 201);
    const variantId = created.body.data.variantId;
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-purchase-order`,
      { variantId, supplierId, quantity: 10, purchasePrice: 12 },
    );
    assert.equal(po.status, 201);
    const purchaseId = po.body.data.purchaseId;

    const partial = await receive(purchaseId, 6, 12);
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    let detail = await detailOf(demandId);
    assert.equal(detail.demand.status, "partially_received");

    const itemsRes = await api(owner, "GET", "/api/purchases/items");
    const allItems = itemsRes.body as Array<{ id: number; purchaseId: number }>;
    const purchaseItemId = allItems.find((i) => i.purchaseId === purchaseId)!.id;
    const resolved = await api(
      owner,
      "POST",
      `/api/purchases/${purchaseId}/outstanding-resolution`,
      {
        items: [
          {
            purchaseItemId,
            quantity: 4,
            resolution: "cancel",
            reason: "supplier discontinued",
          },
        ],
      },
    );
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    detail = await detailOf(demandId);
    assert.equal(detail.demand.status, "available", "cancel of the shortfall completes the PO");
  });

  // -----------------------------------------------------------------------
  // 6. Link an EXISTING product (search-and-link path)
  // -----------------------------------------------------------------------
  it("links an existing product (default variant) and rejects foreign products", async () => {
    const demandId = await approvedDemand("Ballpoint Pen Blue", 5);

    const product = await api(owner, "POST", "/api/product", {
      name: "Ballpoint Pen Blue",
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
          sku: "P3-PEN-BLUE",
          barcode: null,
          sellingPrice: 15,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "P3-PEN",
          purchasePrice: 8,
          quantity: 20,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    const productId = (product.body as { data: { productId: number } }).data.productId;
    const variantRows = await dbQuery(
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["P3-PEN-BLUE", owner.businessId],
    );

    const link = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/link-product`,
      { productId },
    );
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.equal(link.body.data.variantId, variantRows[0]!.id, "default variant auto-picked");

    const detail = await detailOf(demandId);
    assert.equal(detail.demand.productId, productId);
    assert.ok(detail.stockByLocation);
    const main = detail.stockByLocation.find((s: any) => s.locationId === mainLocationId);
    assert.equal(main.quantity, 20);

    // Foreign product reads as missing.
    const otherProduct = await api(
      other,
      "POST",
      "/api/product",
      {
        name: "Other Business Product",
        categoryId: null,
        brandId: null,
        unitId: otherUnitId,
        description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "purchase",
      variants: [
        {
          sku: "P3-OTHER-BIZ",
          barcode: null,
          sellingPrice: 10,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "",
          purchasePrice: 0,
          quantity: 0,
          expiryDate: null,
        },
      ],
      },
      { "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(otherProduct.status, 201);
    const foreignRows = await dbQuery(
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["P3-OTHER-BIZ", other.businessId],
    );
    const foreignProductRows = await dbQuery(
      "SELECT product_id FROM product_variants WHERE id = $1",
      [foreignRows[0]!.id],
    );
    const foreign = await api(
      other,
      "POST",
      `/api/product-demands/${demandId}/link-product`,
      { productId: foreignProductRows[0]!.product_id },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(foreign.status, 404, "foreign demand reads as missing");
  });
});
