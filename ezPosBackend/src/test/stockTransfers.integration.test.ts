/**
 * Inter-location stock transfer integration tests (Phase 3).
 *
 * They exercise the transfer workflow — draft → shipped → (partially)
 * received, in-transit semantics, per-location stock deduction, batch cost
 * carry-over, and location-assignment enforcement — against a REAL
 * PostgreSQL database. Double-guarded like the other suites: runs ONLY with
 * INTEGRATION_TESTS=1 AND DATABASE_URL pointing at ezpos_test (fail-closed).
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { db } from "../db/schema/index.js";
import { readTransferCustodyValue } from "../modules/stockTransfers/transferValuation.js";
import { expireTransferReservations } from "../modules/stockTransfers/stockTransfers.service.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("stock transfers integration", { skip: !runIntegration }, () => {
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
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true,
        '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb)
       ON CONFLICT (slug) DO UPDATE
       -- Test-env normalization: the shared trial plan is unlimited and
       -- full-featured so POS suites exercise POS logic. Plan-limit and
       -- feature gates are covered by dedicated plans in
       -- subscriptionCore.integration.test.ts.
       SET limits = NULL,
           features = EXCLUDED.features,
           is_active = true`,
    );
    await client.end();

    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const uniqueEmail = () =>
    `trf-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  async function api(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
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

  async function registerAndCreateBusiness(
    email: string,
    businessName: string,
  ): Promise<Ctx> {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Transfer Test",
        email,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: businessName }),
    });
    assert.equal(biz.status, 201);
    const bizBody = (await biz.json()) as { business: { id: number } };
    return {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
  }

  async function createLocation(ctx: Ctx, name: string): Promise<number> {
    const res = await api(ctx, "POST", "/api/locations", { name });
    assert.equal(res.status, 201);
    return (res.body as { data: { id: number } }).data.id;
  }

  async function createStockedProduct(
    ctx: Ctx,
    name: string,
    quantity: number,
    sourceLocationId: number,
    soldByWeight = false,
  ): Promise<{ productId: number; variantId: number }> {
    const unitRes = await api(ctx, "POST", "/api/product/unit", {
      unitName: `Piece ${name}`,
      abbreviation: "Pcs",
    });
    assert.equal(unitRes.status, 201);
    const unitId = (unitRes.body as { data: { value: number } }).data.value;

    const res = await api(ctx, "POST", "/api/product", {
      name,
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
          sku: `TRF-${name.replace(/\s+/g, "")}-${Date.now()}`,
          barcode: null,
          sellingPrice: 100,
          soldByWeight,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `BATCH-${name}`,
          purchasePrice: 40,
          quantity,
          expiryDate: null,
        },
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    const listRes = await api(ctx, "GET", "/api/products");
    assert.equal(listRes.status, 200);
    const list = listRes.body as {
      id: number;
      name: string;
      variants: { id: number }[];
    }[];
    const created = list.find((p) => p.name === name);
    assert.ok(created);
    return { productId: created.id, variantId: created.variants[0]!.id };
  }

  async function getStock(
    ctx: Ctx,
    variantId: number,
    locationId: number,
  ): Promise<number | null> {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const res = await client.query(
      "SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2 AND location_id = $3",
      [variantId, ctx.businessId, locationId],
    );
    await client.end();
    return res.rows[0] ? Number(res.rows[0].quantity) : null;
  }

  const stamp = Date.now();
  let owner: Ctx;
  let locationA = 0;
  let locationB = 0;
  let variantId = 0;

  before(async () => {
    owner = await registerAndCreateBusiness(
      `trf-owner-${stamp}@example.test`,
      `Transfer Biz ${stamp}`,
    );
    locationA = await createLocation(owner, `Transfer Source ${stamp}`);
    locationB = await createLocation(owner, `Transfer Dest ${stamp}`);
    // Product with 100 units opening stock at the DEFAULT location. The
    // first location (A) became the default.
    const product = await createStockedProduct(
      owner,
      "Cola Crate",
      100,
      locationA,
    );
    variantId = product.variantId;
  });

  it("opening stock landed at the default (source) location only", async () => {
    const atA = await getStock(owner, variantId, locationA);
    const atB = await getStock(owner, variantId, locationB);
    assert.equal(atA, 100);
    assert.equal(atB, null);
  });

  it("creates a draft transfer and rejects invalid routes", async () => {
    const same = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationA,
      items: [{ variantId, quantity: 10 }],
    });
    assert.equal(same.status, 400);

    const created = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 50 }],
    });
    assert.equal(created.status, 201);
    const detail = (created.body as { data: { status: string; items: unknown[] } })
      .data;
    assert.equal(detail.status, "draft");
    assert.match(
      (created.body as { data: { transferNumber: string } }).data.transferNumber,
      /^TRF-\d{6}$/,
    );
    assert.equal(detail.items.length, 1);
  });

  it("shipping deducts source stock but destination stays empty (in transit)", async () => {
    const list = await api(owner, "GET", "/api/stock-transfers");
    const transfer = (list.body as { data: { id: number; status: string }[] })
      .data.find((t) => t.status === "draft");
    assert.ok(transfer);
    const premature = await api(owner, "POST", `/api/stock-transfers/${transfer.id}/ship`);
    assert.equal(premature.status, 409);
    const approved = await api(owner, "POST", `/api/stock-transfers/${transfer.id}/authorize`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((approved.body as { data: { items: { quantityReserved: number }[] } }).data.items[0]?.quantityReserved, 50);
    assert.equal(await getStock(owner, variantId, locationA), 100);

    const shipped = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transfer.id}/ship`,
    );
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
    assert.equal(
      (shipped.body as { data: { status: string } }).data.status,
      "shipped",
    );

    const atA = await getStock(owner, variantId, locationA);
    const atB = await getStock(owner, variantId, locationB);
    assert.equal(atA, 50); // 100 - 50 shipped
    assert.equal(atB, null); // not received yet — in transit

    // Double-ship is blocked.
    const again = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transfer.id}/ship`,
    );
    assert.equal(again.status, 409);
  });

  it("receiving adds destination stock with the shipped cost basis", async () => {
    const list = await api(owner, "GET", "/api/stock-transfers");
    const transfer = (list.body as { data: { id: number }[] }).data[0]!;
    const received = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transfer.id}/receive`,
      {},
    );
    assert.equal(received.status, 200, JSON.stringify(received.body));
    assert.equal(
      (received.body as { data: { status: string } }).data.status,
      "received",
    );

    const atB = await getStock(owner, variantId, locationB);
    assert.equal(atB, 50);

    // Fully received transfers cannot be received again.
    const twice = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transfer.id}/receive`,
      {},
    );
    assert.equal(twice.status, 409);
  });

  it("approving more than available is rejected and rolls back", async () => {
    const created = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 999 }],
    });
    assert.equal(created.status, 201);
    const id = (created.body as { data: { id: number } }).data.id;

    const approved = await api(owner, "POST", `/api/stock-transfers/${id}/authorize`);
    assert.equal(approved.status, 400);

    // The failed ship must not have deducted anything (transaction rollback).
    const atA = await getStock(owner, variantId, locationA);
    assert.equal(atA, 50);
  });

  it("supports partial receiving and records the shortfall", async () => {
    const created = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 20 }],
    });
    assert.equal(created.status, 201);
    const detail = (created.body as { data: { id: number; items: { id: number }[] } })
      .data;
    const itemId = detail.items[0]!.id;
    assert.equal((await api(owner, "POST", `/api/stock-transfers/${detail.id}/authorize`)).status, 200);

    const shipped = await api(
      owner,
      "POST",
      `/api/stock-transfers/${detail.id}/ship`,
    );
    assert.equal(shipped.status, 200);

    // Receive only 12 of 20.
    const partial = await api(
      owner,
      "POST",
      `/api/stock-transfers/${detail.id}/receive`,
      { items: [{ itemId, quantity: 12, expectedReceived: 0 }] },
    );
    assert.equal(partial.status, 200);
    assert.equal(
      (partial.body as { data: { status: string } }).data.status,
      "partially_received",
    );
    const atB = await getStock(owner, variantId, locationB);
    assert.equal(atB, 62); // 50 + 12
    const stale = await api(owner, "POST", `/api/stock-transfers/${detail.id}/receive`, {
      items: [{ itemId, quantity: 1, expectedReceived: 0 }],
    });
    assert.equal(stale.status, 409);
    assert.equal(await getStock(owner, variantId, locationB), 62);

    // Over-receiving is rejected.
    const over = await api(
      owner,
      "POST",
      `/api/stock-transfers/${detail.id}/receive`,
      { items: [{ itemId, quantity: 20 }] },
    );
    assert.equal(over.status, 400);

    // Receive the remainder (8) → fully received.
    const rest = await api(
      owner,
      "POST",
      `/api/stock-transfers/${detail.id}/receive`,
      { items: [{ itemId, quantity: 8 }] },
    );
    assert.equal(rest.status, 200);
    assert.equal(
      (rest.body as { data: { status: string } }).data.status,
      "received",
    );
    const atBFinal = await getStock(owner, variantId, locationB);
    assert.equal(atBFinal, 70);
    const atAFinal = await getStock(owner, variantId, locationA);
    assert.equal(atAFinal, 30);
  });

  it("draft transfers can be cancelled; shipped ones cannot", async () => {
    const created = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 5 }],
    });
    const draftId = (created.body as { data: { id: number } }).data.id;
    const cancelled = await api(
      owner,
      "POST",
      `/api/stock-transfers/${draftId}/cancel`,
    );
    assert.equal(cancelled.status, 200);
    assert.equal(
      (cancelled.body as { data: { status: string } }).data.status,
      "cancelled",
    );

    const shippedList = await api(owner, "GET", "/api/stock-transfers");
    const shipped = (shippedList.body as { data: { id: number; status: string }[] })
      .data.find((t) => t.status === "shipped");
    if (shipped) {
      const denied = await api(
        owner,
        "POST",
        `/api/stock-transfers/${shipped.id}/cancel`,
      );
      assert.equal(denied.status, 409);
    }
  });

  it("requires both route assignments for configuration and the receiving assignment for receipt", async () => {
    // Create a cashier assigned ONLY to the source location.
    const roles = await api(owner, "GET", "/api/roles");
    const cashierRole = (roles.body as { data: { id: number; slug: string }[] })
      .data.find((r) => r.slug === "cashier");
    assert.ok(cashierRole);

    // Cashier lacks inventory.transfer — grant a custom role WITH it.
    const customRole = await api(owner, "POST", "/api/roles", {
      name: `Transfer Clerk ${stamp}`,
      permissionKeys: ["inventory.transfer", "inventory.view", "products.view", "products.view_cost", "locations.manage"],
    });
    assert.equal(customRole.status, 201);
    const roleId = (customRole.body as { data: { id: number } }).data.id;

    const email = `trf-clerk-${stamp}@example.test`;
    const created = await api(owner, "POST", "/api/users", {
      fullName: "Transfer Clerk",
      email,
      password: "strong-password-123",
      roleIds: [roleId],
      locationIds: [locationA],
    });
    assert.equal(created.status, 201);
    const userId = (created.body as { data: { userId: number } }).data.userId;

    const clerk: Ctx = {
      token: "",
      businessId: owner.businessId,
      userId,
      email,
    };
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    clerk.token = ((await login.json()) as { accessToken: string }).accessToken;

    const lanePath = "/api/stock-transfers/lanes";
    const lane = { sourceId: locationA, destinationId: locationB, enabled: true, autoDraft: false,
      leadDays: 2, fixedCost: 10, variableCost: 0, minimumQuantity: 0, maximumQuantity: null };
    assert.equal((await api(owner, "PUT", lanePath, lane)).status, 200);
    assert.equal((await api(clerk, "PUT", lanePath, { ...lane, fixedCost: 1 })).status, 403);
    const clerkLanes = await api(clerk, "GET", lanePath);
    assert.equal(clerkLanes.status, 200);
    assert.deepEqual(clerkLanes.body.data, []);

    // A regular draft requires assignment to both endpoints.
    const deniedDraft = await api(clerk, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 1 }],
    });
    assert.equal(deniedDraft.status, 403);

    const warehouse = await api(owner, "POST", "/api/locations", { name: "Main replenishment warehouse", locationType: "central_warehouse" });
    assert.equal(warehouse.status, 201, JSON.stringify(warehouse.body));
    const warehouseId = warehouse.body.data.id;
    const options = await api(clerk, "GET", `/api/stock-transfers/replenishment-warehouses?destinationId=${locationA}`);
    assert.equal(options.status, 200, JSON.stringify(options.body));
    assert.ok(options.body.data.some((location: { id: number }) => location.id === warehouseId));
    const request = { fromLocationId: warehouseId, toLocationId: locationA, warehouseRequest: true,
      requestId: randomUUID(), items: [{ variantId, quantity: 2 }] };
    const replenishment = await api(clerk, "POST", "/api/stock-transfers", request);
    assert.equal(replenishment.status, 201, JSON.stringify(replenishment.body));
    const replay = await api(clerk, "POST", "/api/stock-transfers", request);
    assert.equal(replay.body.data.id, replenishment.body.data.id);
    const mismatchedRetry = await api(clerk, "POST", "/api/stock-transfers", { ...request, items: [{ variantId, quantity: 3 }] });
    assert.equal(mismatchedRetry.status, 409);

    // The clerk can dispatch an approved transfer from the assigned source.
    const owned = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 2 }],
    });
    const ownedId = (owned.body as { data: { id: number } }).data.id;
    assert.equal((await api(clerk, "POST", `/api/stock-transfers/${ownedId}/authorize`)).status, 403);
    assert.equal((await api(owner, "POST", `/api/stock-transfers/${ownedId}/authorize`)).status, 200);
    const clerkShips = await api(
      clerk,
      "POST",
      `/api/stock-transfers/${ownedId}/ship`,
    );
    assert.equal(clerkShips.status, 200);

    // But the clerk cannot RECEIVE at the unassigned destination.
    const clerkReceives = await api(
      clerk,
      "POST",
      `/api/stock-transfers/${ownedId}/receive`,
      {},
    );
    assert.equal(clerkReceives.status, 403);

    // List scoping: the clerk sees the transfer (touches assigned source).
    const clerkList = await api(clerk, "GET", "/api/stock-transfers");
    assert.equal(clerkList.status, 200);
    const visible = (clerkList.body as { data: { id: number }[] }).data.find(
      (t) => t.id === ownedId,
    );
    assert.ok(visible);
  });

  it("cross-business transfer ids are invisible", async () => {
    const other = await registerAndCreateBusiness(
      `trf-other-${stamp}@example.test`,
      `Transfer Other ${stamp}`,
    );
    const list = await api(owner, "GET", "/api/stock-transfers");
    const anyId = (list.body as { data: { id: number }[] }).data[0]!.id;
    const res = await api(other, "GET", `/api/stock-transfers/${anyId}`);
    assert.equal(res.status, 404);
  });

  it("reserves the approved subset, supports distinct shipments, and values unresolved custody", async () => {
    const product = await createStockedProduct(owner, `Partial shipment ${stamp}`, 20, locationA);
    const variantId = product.variantId;
    const initialValue = await readTransferCustodyValue(db, owner.businessId);
    const create = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA, toLocationId: locationB, items: [{ variantId, quantity: 15 }],
    });
    assert.equal(create.status, 201, JSON.stringify(create.body));
    const { id, items: [{ id: itemId }] } = create.body.data;
    const approve = await api(owner, "POST", `/api/stock-transfers/${id}/authorize`, { items: [{ itemId, quantity: 10 }] });
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    assert.equal(approve.body.data.items[0].quantityReserved, 10);
    assert.equal(await getStock(owner, variantId, locationA), 20);

    const dispatch = (quantity: number) => ({ requestId: randomUUID(), items: [{ itemId, quantity }] });
    const firstPayload = dispatch(4);
    const first = await api(owner, "POST", `/api/stock-transfers/${id}/ship`, firstPayload);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstShipmentId = first.body.data.shipments[0].id;
    const replay = await api(owner, "POST", `/api/stock-transfers/${id}/ship`, firstPayload);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.data.shipments.length, 1);
    assert.equal(await getStock(owner, variantId, locationA), 16);

    const second = await api(owner, "POST", `/api/stock-transfers/${id}/ship`, dispatch(6));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondShipmentId = second.body.data.shipments[1].id;
    const unitCost = Number(second.body.data.items[0].unitCost);
    assert.equal(Number((await readTransferCustodyValue(db, owner.businessId)).inTransit), Number(initialValue.inTransit) + 10 * unitCost);
    const ambiguous = await api(owner, "POST", `/api/stock-transfers/${id}/receive`, {});
    assert.equal(ambiguous.status, 400);
    const receivedSecond = await api(owner, "POST", `/api/stock-transfers/${id}/receive`, {
      shipmentId: secondShipmentId, requestId: randomUUID(), items: [{ itemId, quantity: 6 }],
    });
    assert.equal(receivedSecond.status, 200, JSON.stringify(receivedSecond.body));
    assert.equal(receivedSecond.body.data.status, "partially_received");
    const exception = await api(owner, "POST", `/api/stock-transfers/${id}/receive`, {
      shipmentId: firstShipmentId, requestId: randomUUID(), items: [{ itemId, quantity: 3, damaged: 1 }],
      forceComplete: true, reasons: { [itemId]: "Damaged case" },
    });
    assert.equal(exception.status, 200, JSON.stringify(exception.body));
    assert.equal(await getStock(owner, variantId, locationB), 9);
    assert.equal(Number((await readTransferCustodyValue(db, owner.businessId)).exceptions), Number(initialValue.exceptions) + unitCost);
    const resolved = await api(owner, "POST", `/api/stock-transfers/${id}/exceptions/${exception.body.data.exceptions[0].id}/write-off`, {
      reason: "Damage verified and approved",
    });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    assert.equal(Number((await readTransferCustodyValue(db, owner.businessId)).exceptions), Number(initialValue.exceptions));
  });

  it("does not transfer the last unit held by an expired disconnected counter",async()=>{
    const {pool}=await import("../db/schema/index.js");
    const product=await createStockedProduct(owner,"Offline transfer "+stamp,1,locationA);
    const draft=await api(owner,"POST","/api/stock-transfers",{fromLocationId:locationA,toLocationId:locationB,
      items:[{variantId:product.variantId,quantity:1}]});
    assert.equal(draft.status,201);
    await pool.query(`WITH terminal AS (INSERT INTO pos_terminals(business_id,location_id,name)
      VALUES($1,$2,'Disconnected transfer test') RETURNING id)
      INSERT INTO offline_allocations(business_id,location_id,terminal_id,variant_id,allocated_qty,expires_at)
      SELECT $1,$2,id,$3,1,now()-interval '1 minute' FROM terminal`,[owner.businessId,locationA,product.variantId]);
    const response=await api(owner,"POST","/api/stock-transfers/"+draft.body.data.id+"/authorize",{});
    assert.equal(response.status,400,JSON.stringify(response.body));
    assert.match(response.body.message,/unreserved stock/);
    assert.equal(await getStock(owner,product.variantId,locationA),1);
  });

  it("serializes competing approvals and releases a cancelled reservation", async () => {
    const product = await createStockedProduct(owner, `Competing approvals ${stamp}`, 10, locationA);
    const draft = () => api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA, toLocationId: locationB, items: [{ variantId: product.variantId, quantity: 8 }],
    });
    const created = await Promise.all([draft(), draft()]);
    for (const response of created) assert.equal(response.status, 201, JSON.stringify(response.body));
    const ids: number[] = created.map((response) => response.body.data.id);
    const approve = (id: number) => api(owner, "POST", `/api/stock-transfers/${id}/authorize`);
    const approvals = await Promise.all(ids.map(approve));
    assert.deepEqual(approvals.map((result) => result.status).sort(), [200, 400]);
    const winner = ids[approvals.findIndex((result) => result.status === 200)]!;
    const loser = ids.find((id) => id !== winner)!;
    const cancelled = await api(owner, "POST", `/api/stock-transfers/${winner}/cancel`);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.data.items[0].quantityReserved, 0);
    assert.equal((await approve(loser)).status, 200);
    assert.equal(await getStock(owner, product.variantId, locationA), 10);
  });

  it("traces a fractional package through picking, late recovery and a linked reversal", async () => {
    const product = await createStockedProduct(owner, `Weighted transfer ${stamp}`, 8, locationA, true);
    const pack = await api(owner, "POST", "/api/product/unit", { unitName: `Small carton ${stamp}`, abbreviation: "carton" });
    assert.equal(pack.status, 201, JSON.stringify(pack.body));
    const conversion = await api(owner, "POST", `/api/product/${product.productId}/uom`, {
      unitId: pack.body.data.value, conversionFactor: 1.2, isSaleEnabled: true,
    });
    assert.equal(conversion.status, 201, JSON.stringify(conversion.body));
    const lane = await api(owner, "PUT", "/api/stock-transfers/lanes", { sourceId: locationA, destinationId: locationB,
      enabled: true, autoDraft: false, leadDays: 2, fixedCost: 3, variableCost: 0.5, minimumQuantity: 0, maximumQuantity: 3 });
    assert.equal(lane.status, 200, JSON.stringify(lane.body));
    const draft = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA, toLocationId: locationB,
      items: [{ variantId: product.variantId, uomConversionId: conversion.body.data.id, quantity: 1 }],
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const transfer = draft.body.data;
    const itemId = transfer.items[0].id;
    const path = `/api/stock-transfers/${transfer.id}`;
    assert.equal(transfer.items[0].quantity, 1.2);
    const approve = await api(owner, "POST", `${path}/authorize`, {});
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    const pick = await api(owner, "POST", `${path}/pick`, { packages: 1, items: [{ itemId, quantity: 0.75 }] });
    assert.equal(pick.status, 200, JSON.stringify(pick.body));
    assert.equal(await getStock(owner, product.variantId, locationA), 8);
    const ship = await api(owner, "POST", `${path}/ship`, { pickId: pick.body.data.pendingPick.id });
    assert.equal(ship.status, 200, JSON.stringify(ship.body));
    assert.ok(ship.body.data.shipments[0].expectedDate);
    assert.equal(ship.body.data.items[0].quantityReserved, 0.45);
    assert.equal(await getStock(owner, product.variantId, locationA), 7.25);
    const cancelled = await api(owner, "POST", `${path}/cancel`, {});
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const receive = await api(owner, "POST", `${path}/receive`, { items: [{ itemId, quantity: 0.25 }],
      forceComplete: true, reasons: { [itemId]: "Part of the package was missing" } });
    assert.equal(receive.status, 200, JSON.stringify(receive.body));
    assert.equal(receive.body.data.exceptions[0].quantity, 0.5);
    const recovered = await api(owner, "POST", `${path}/exceptions/${receive.body.data.exceptions[0].id}/recover`, {
      target: "destination", reason: "Found the remainder during reconciliation",
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.data.exceptions[0].resolutionKind, "received");
    assert.equal(await getStock(owner, product.variantId, locationB), 0.75);
    const reverse = await api(owner, "POST", `${path}/reverse`, { requestId: randomUUID(), reason: "Return original lot",
      items: [{ itemId, quantity: 0.5 }] });
    assert.equal(reverse.status, 201, JSON.stringify(reverse.body));
    assert.equal(reverse.body.data.reversalOfTransferId, transfer.id);
    const reversePath = `/api/stock-transfers/${reverse.body.data.id}`;
    assert.equal((await api(owner, "POST", `${reversePath}/authorize`, {})).status, 200);
    assert.equal((await api(owner, "POST", `${reversePath}/ship`, {})).status, 200);
    assert.equal((await api(owner, "POST", `${reversePath}/receive`, {})).status, 200);
    assert.equal(await getStock(owner, product.variantId, locationA), 7.75);
    assert.equal(await getStock(owner, product.variantId, locationB), 0.25);
  });

  it("expires only unshipped stock and reports the retained shipment evidence", async () => {
    const product = await createStockedProduct(owner, `Expiring hold ${stamp}`, 8, locationA);
    const route = await api(owner, "PUT", "/api/stock-transfers/lanes", { sourceId: locationA, destinationId: locationB,
      enabled: true, autoDraft: false, leadDays: 2, fixedCost: 0, variableCost: 0, minimumQuantity: 0,
      maximumQuantity: null, reservationHours: 6 });
    assert.equal(route.status, 200, JSON.stringify(route.body));
    const draft = await api(owner, "POST", "/api/stock-transfers", { fromLocationId: locationA, toLocationId: locationB,
      items: [{ variantId: product.variantId, quantity: 4 }] });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const id = draft.body.data.id;
    const path = `/api/stock-transfers/${id}`;
    const itemId = draft.body.data.items[0].id;
    const reserved = await api(owner, "POST", `${path}/authorize`, {});
    assert.equal(reserved.status, 200, JSON.stringify(reserved.body));
    assert.equal(Date.parse(reserved.body.data.reservationExpiresAt) - Date.parse(reserved.body.data.authorizedAt), 6 * 3_600_000);
    const shipped = await api(owner, "POST", `${path}/ship`, { items: [{ itemId, quantity: 2 }] });
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));

    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("UPDATE stock_transfers SET reservation_expires_at=now()-interval '1 minute' WHERE business_id=$1 AND id=$2",
        [owner.businessId, id]);
      const { rows: [stock] } = await client.query(
        "SELECT quantity, stock_transfer_held_quantity(id) AS held FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",
        [owner.businessId, product.variantId, locationA]);
      assert.deepEqual(stock, { quantity: 6, held: 0 });
      assert.equal((await api(owner, "POST", `${path}/ship`, {})).status, 409);
      await Promise.all([expireTransferReservations(), expireTransferReservations()]);
      const current = await api(owner, "GET", path);
      assert.equal(current.body.data.items[0].quantityReserved, 0);
      assert.equal(current.body.data.shipments[0].lines[0].outstanding, 2);
      const { rows: [audit] } = await client.query("SELECT count(*)::int FROM audit_log WHERE business_id=$1 AND entity_id=$2 AND action='stock_transfer.reservation_expired'",
        [owner.businessId, id]);
      assert.equal(audit.count, 1);
      const receipt = await api(owner, "POST", `${path}/receive`, { shipmentId: shipped.body.data.shipments[0].id, items: [{ itemId, quantity: 2 }] });
      assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
      assert.equal(receipt.body.data.status, "received");
      assert.equal(await getStock(owner, product.variantId, locationB), 2);
      const { rows: [clock] } = await client.query("SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM businesses WHERE id=$1",
        [owner.businessId]);
      const report = await api(owner, "GET", `/api/stock-transfers/performance?from=${clock.today}&to=${clock.today}`);
      assert.equal(report.status, 200, JSON.stringify(report.body));
      assert.ok(report.body.data.summary.completed > 0 && report.body.data.summary.received >= 2);
      assert.ok(report.body.data.summary.datedDeliveries >= 1);
      assert.ok(report.body.data.routes.some((row: { sourceId: number; destinationId: number }) => row.sourceId === locationA && row.destinationId === locationB));

      const unshipped = await api(owner, "POST", "/api/stock-transfers", { fromLocationId: locationA, toLocationId: locationB,
        items: [{ variantId: product.variantId, quantity: 1 }] });
      assert.equal(unshipped.status, 201);
      const unshippedId = unshipped.body.data.id;
      const approvalPath = `/api/stock-transfers/${unshippedId}/authorize`;
      assert.equal((await api(owner, "POST", approvalPath, {})).status, 200);
      await client.query("UPDATE stock_transfers SET reservation_expires_at=now()-interval '1 minute' WHERE business_id=$1 AND id=$2",
        [owner.businessId, unshippedId]);
      const renewed = await api(owner, "POST", approvalPath, {});
      assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
      assert.equal(renewed.body.data.items[0].quantityReserved, 1);
      assert.ok(Date.parse(renewed.body.data.reservationExpiresAt) > Date.now());
      assert.equal(await getStock(owner, product.variantId, locationA), 6);
    } finally {
      await client.end();
    }
  });

  it("serial-tracked units travel with their serials (in_transit → re-pointed on receive)", async () => {
    // C1-02: shipped serials used to stay 'in_stock' at the SOURCE while the
    // destination counted units whose serials were elsewhere.
    const unitRes = await api(owner, "POST", "/api/product/unit", {
      unitName: `Serial Piece ${stamp}`,
      abbreviation: "SPc",
    });
    assert.equal(unitRes.status, 201);
    const unitId = (unitRes.body as { data: { value: number } }).data.value;
    const serials = Array.from(
      { length: 3 },
      (_, i) => `TRF-SN-${stamp}-${i}`,
    );
    const prodRes = await api(owner, "POST", "/api/product", {
      name: `Serial Transfer Product ${stamp}`,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "serial",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "opening",
      variants: [
        {
          sku: `TRF-SER-${stamp}`,
          barcode: null,
          sellingPrice: 100,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "",
          purchasePrice: 40,
          quantity: 3,
          expiryDate: null,
          serialNumbers: serials.map((serial) => ({ serial })),
        },
      ],
    });
    assert.equal(prodRes.status, 201, JSON.stringify(prodRes.body));
    const listRes = await api(owner, "GET", "/api/products");
    const serialProduct = (
      listRes.body as unknown as {
        id: number;
        name: string;
        variants: { id: number }[];
      }[]
    ).find((p) => p.name === `Serial Transfer Product ${stamp}`)!;
    const serialVariantId = serialProduct.variants[0]!.id;

    const created = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId: serialVariantId, quantity: 2 }],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const transferId = (created.body as { data: { id: number } }).data.id;
    assert.equal((await api(owner, "POST", `/api/stock-transfers/${transferId}/authorize`)).status, 200);

    const shipped = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transferId}/ship`,
    );
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));

    // Ship records the moved serials on the item and marks them in_transit.
    const detail = (
      shipped.body as {
        data: { items: { serialNumbers: string[] | null }[] };
      }
    ).data;
    assert.deepEqual(detail.items[0]!.serialNumbers, serials.slice(0, 2));

    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const midShip = await client.query(
      `SELECT status, location_id FROM serial_numbers
       WHERE business_id = $1 AND variant_id = $2 AND serial_number = ANY($3)
       ORDER BY id`,
      [owner.businessId, serialVariantId, serials.slice(0, 2)],
    );
    assert.equal(midShip.rows.length, 2);
    for (const row of midShip.rows) {
      assert.equal(row.status, "in_transit");
      assert.equal(row.location_id, locationA);
    }

    const received = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transferId}/receive`,
      {},
    );
    assert.equal(received.status, 200, JSON.stringify(received.body));

    const after = await client.query(
      `SELECT sn.status, sn.location_id, sn.batch_id,
              ib.batch_number LIKE 'TRF-%' AS trf_batch
       FROM serial_numbers sn
       LEFT JOIN inventory_batches ib ON ib.id = sn.batch_id
       WHERE sn.business_id = $1 AND sn.variant_id = $2
         AND sn.serial_number = ANY($3)
       ORDER BY sn.id`,
      [owner.businessId, serialVariantId, serials.slice(0, 2)],
    );
    const leftBehind = await client.query(
      `SELECT status FROM serial_numbers
       WHERE business_id = $1 AND variant_id = $2 AND serial_number = $3`,
      [owner.businessId, serialVariantId, serials[2]],
    );
    await client.end();

    for (const row of after.rows) {
      assert.equal(row.status, "in_stock");
      assert.equal(row.location_id, locationB);
      assert.equal(row.trf_batch, true);
    }
    // The unit that stayed home is untouched.
    assert.equal(leftBehind.rows[0].status, "in_stock");
  });
});
