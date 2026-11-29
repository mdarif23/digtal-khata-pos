/**
 * Product Demand Tracker — Phase 6 (advanced intelligence + hardening).
 *
 * Verifies the trend read (trailing 14d vs prior 14d) against real
 * request timestamps (backdated via the suite DB) and the supplier price
 * history series across two receiving sessions. The performance pass
 * (migration 0100 indexes) is covered by the full regression suite.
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

describe("demand tracker phase 6 — trends, supplier intelligence, hardening", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let unitId = 0;
  let supplierId = 0;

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

    owner = await createOwnerCtx(baseUrl, `Demand P6 owner ${Date.now()}`);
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
      supplierName: "P6 Supplier",
      phone: "+8801711000099",
      email: null,
      address: null,
    });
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

  async function dbQuery(sqlText: string, params: unknown[] = []): Promise<any[]> {
    return (await pgClient!.query(sqlText, params)).rows;
  }

  const detailOf = async (demandId: number) => {
    const res = await api(owner, "GET", `/api/product-demands/${demandId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  // -----------------------------------------------------------------------
  // 1. Trend read: increasing / decreasing / stable against real windows
  // -----------------------------------------------------------------------
  it("computes the trend from trailing 14d vs prior 14d request windows", async () => {
    // Demand A: 2 requests backdated 20 days (prior window), 2 today.
    for (let i = 0; i < 2; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name: "Trend Climber",
      });
      assert.equal(res.status, 201);
    }
    await dbQuery(
      `UPDATE product_demand_requests
       SET created_at = now() - interval '20 days'
       WHERE demand_id = (SELECT id FROM product_demands WHERE name = 'Trend Climber' AND business_id = $1)
         AND created_at > now() - interval '19 days'
         AND id <= (
           SELECT MIN(id) FROM product_demand_requests
           WHERE demand_id = (SELECT id FROM product_demands WHERE name = 'Trend Climber' AND business_id = $1)
         ) + 1`,
      [owner.businessId],
    );
    // 2 more today → recent 2, prior 2 → stable so far.
    for (let i = 0; i < 2; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name: "Trend Climber",
      });
      assert.equal(res.status, 201);
    }
    const detail = await detailOf(
      (await dbQuery(
        "SELECT id FROM product_demands WHERE name = 'Trend Climber' AND business_id = $1",
        [owner.businessId],
      ))[0]!.id,
    );
    assert.equal(detail.trend, "stable");

    // 2 more today → recent 4 > prior 2 → increasing.
    await api(owner, "POST", "/api/product-demands/requests", { name: "Trend Climber" });
    await api(owner, "POST", "/api/product-demands/requests", { name: "Trend Climber" });
    const rising = await detailOf(
      (await dbQuery(
        "SELECT id FROM product_demands WHERE name = 'Trend Climber' AND business_id = $1",
        [owner.businessId],
      ))[0]!.id,
    );
    assert.equal(rising.trend, "increasing");

    // Demand B: all requests backdated → recent 0 < prior → decreasing.
    for (let i = 0; i < 2; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name: "Trend Fader",
      });
      assert.equal(res.status, 201);
    }
    await dbQuery(
      `UPDATE product_demand_requests
       SET created_at = now() - interval '20 days'
       WHERE demand_id = (SELECT id FROM product_demands WHERE name = 'Trend Fader' AND business_id = $1)`,
      [owner.businessId],
    );
    const fading = await detailOf(
      (await dbQuery(
        "SELECT id FROM product_demands WHERE name = 'Trend Fader' AND business_id = $1",
        [owner.businessId],
      ))[0]!.id,
    );
    assert.equal(fading.trend, "decreasing");

    // The list carries the same trend per row.
    const list = await api(
      owner,
      "GET",
      "/api/product-demands?search=Trend&pageSize=10",
    );
    const rows = list.body.data as { name: string; trend: string }[];
    const climber = rows.find((r) => r.name === "Trend Climber");
    const fader = rows.find((r) => r.name === "Trend Fader");
    assert.equal(climber?.trend, "increasing");
    assert.equal(fader?.trend, "decreasing");
  });

  // -----------------------------------------------------------------------
  // 2. Supplier price history series across two receiving sessions
  // -----------------------------------------------------------------------
  it("builds the per-supplier price history series (oldest → newest)", async () => {
    const demand = await api(owner, "POST", "/api/product-demands/requests", {
      name: "P6 Price Probe",
    });
    const demandId = demand.body.data.demand.id as number;
    await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "under_review",
    });
    await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "approved",
    });
    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-product`,
      { unitId, sellingPrice: 60 },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const variantId = created.body.data.variantId;

    // One PO (the claim guard allows exactly one per demand), received in
    // three sessions at different unit costs — the per-session cost is what
    // the batches (and the price history) record.
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-purchase-order`,
      { variantId, supplierId, quantity: 15, purchasePrice: 40 },
    );
    assert.equal(po.status, 201, JSON.stringify(po.body));
    const purchaseId = po.body.data.purchaseId;

    const receive = async (qty: number, cost: number) => {
      const itemsRes = await api(owner, "GET", "/api/purchases/items");
      const purchaseItems = (itemsRes.body as Array<{
        id: number;
        purchaseId: number;
        trackingType: string;
      }>).filter((i) => i.purchaseId === purchaseId);
      const received = await api(owner, "POST", "/api/purchases/receive", {
        purchaseId,
        items: purchaseItems.map((item) => ({
          itemId: item.id,
          trackingType: item.trackingType,
          receiveNow: qty,
          unitCost: cost,
          sellingPrice: 60,
          batches: [],
          serialNumbers: [],
        })),
        paymentAmount: 0,
        paymentMethod: "cash",
      });
      assert.equal(received.status, 201, JSON.stringify(received.body));
    };

    await receive(5, 40);
    await receive(5, 50);
    await receive(5, 45);

    const detail = await detailOf(demandId);
    const hints = detail.supplierHints as Array<{
      supplierId: number;
      priceHistory: number[];
      lastPurchasePrice: number;
      totalReceived: number;
    }>;
    assert.equal(hints.length, 1);
    assert.equal(hints[0]!.supplierId, supplierId);
    assert.deepEqual(hints[0]!.priceHistory, [40, 50, 45]);
    assert.equal(hints[0]!.lastPurchasePrice, 45);
    assert.equal(hints[0]!.totalReceived, 15);
  });

  // -----------------------------------------------------------------------
  // 3. Hardening: the 0100 indexes exist on the hot analytics tables
  // -----------------------------------------------------------------------
  it("runs with the phase-6 performance indexes in place", async () => {
    const idx = await dbQuery(
      "SELECT indexname FROM pg_indexes WHERE indexname IN ('sale_items_business_variant_idx','sale_refund_items_sale_item_idx','inventory_movements_business_variant_idx')",
    );
    assert.equal(idx.length, 3, JSON.stringify(idx));
  });
});
