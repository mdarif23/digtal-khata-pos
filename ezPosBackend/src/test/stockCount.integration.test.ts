/**
 * Stock-count session integration tests (Module 2: stocktaking + cycle
 * counting). Proves the count lifecycle, partial counts, and the core
 * concurrency invariant: approval applies the measured variance to live stock.
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("stock count sessions integration", { skip: !runIntegration }, () => {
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
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE
       SET limits = NULL,
           features = '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb,
           is_active = true`,
    );
    await client.end();
    const { ensureRbacSeed } = await import("../rbac/seed.js");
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
    `stockcount-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;

  let token = "";
  let businessId = 0;
  let unitId = 0;
  let customerId = 0;
  let variantId = 0;
  let secondVariantId = 0;

  async function api(method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      console.error(
        `API ${method} ${path} -> ${res.status}:`,
        JSON.stringify(await res.clone().json().catch(() => null)),
      );
    }
    return { status: res.status, json: await res.json() };
  }

  async function createProduct(name: string, qty: number, serials: string[] = []): Promise<number> {
    const prodRes = await api("POST", "/api/product", {
      name,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: serials.length ? "serial" : "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "opening",
      variants: [
        {
          sku: "",
          barcode: null,
          sellingPrice: 50,
          alertQuantity: 0,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "",
          purchasePrice: 25,
          quantity: qty,
          serialNumbers: serials.map((serial) => ({ serial })),
          expiryDate: null,
        },
      ],
    });
    assert.equal(prodRes.status, 201);
    const list = await api("GET", "/api/products");
    const found = (list.json as { id: number; name: string }[]).find(
      (p) => p.name === name,
    )!;
    const detail = await api("GET", `/api/product/${found.id}`);
    return (detail.json as { variants: { id: number }[] }).variants[0]!.id;
  }

  async function stockQuantity(variant: number): Promise<number> {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const res = await client.query(
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variant, businessId],
    );
    await client.end();
    return Number(res.rows[0].quantity);
  }

  before(async () => {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Counter", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    token = ((await login.json()) as { accessToken: string }).accessToken;
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: `Count Biz ${Date.now()}` }),
    });
    assert.equal(biz.status, 201);
    businessId = ((await biz.json()) as { business: { id: number } }).business.id;
    const loc = await fetch(`${baseUrl}/api/locations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({ name: "Main Store" }),
    });
    assert.equal(loc.status, 201);
    const unit = await api("POST", "/api/product/unit", {
      unitName: "Piece",
      abbreviation: "Pcs",
    });
    unitId = unit.json.data.value;
    const cust = await api("POST", "/api/customers", {
      name: "Count Customer",
      phone: "1711000013",
    });
    customerId = cust.json.id;
    variantId = await createProduct("Count Product", 50);
    secondVariantId = await createProduct("Count Product B", 20);
  });

  it("creates a whole-location count session and freezes expected quantities", async () => {
    const res = await api("POST", "/api/stock-counts", { note: "Full stocktake" });
    assert.equal(res.status, 201);
    const sessionId = res.json.data.sessionId;
    assert.ok(res.json.data.lineCount >= 2);

    const detail = await api("GET", `/api/stock-counts/${sessionId}`);
    assert.equal(detail.status, 200);
    const lines = detail.json.data.lines as {
      variantId: number;
      expectedQuantity: number;
      countedQuantity: number | null;
    }[];
    const line = lines.find((l) => l.variantId === variantId)!;
    assert.equal(line.expectedQuantity, 50);
    assert.equal(line.countedQuantity, null);
  });

  it("records partial counts and leaves uncounted lines untouched", async () => {
    const create = await api("POST", "/api/stock-counts", {});
    const sessionId = create.json.data.sessionId;
    const res = await api("POST", `/api/stock-counts/${sessionId}/counts`, {
      counts: [{ variantId, countedQuantity: 47 }],
    });
    assert.equal(res.status, 200);

    const detail = await api("GET", `/api/stock-counts/${sessionId}`);
    const lines = detail.json.data.lines as {
      variantId: number;
      countedQuantity: number | null;
    }[];
    assert.equal(
      lines.find((l) => l.variantId === variantId)!.countedQuantity,
      47,
    );
    assert.equal(
      lines.find((l) => l.variantId === secondVariantId)!.countedQuantity,
      null,
    );

    // Approving a fully-uncounted session is refused; this one has a count.
    const approve = await api("POST", `/api/stock-counts/${sessionId}/approve`);
    assert.equal(approve.status, 200);
    assert.equal(approve.json.data.adjustmentsApplied, 1);

    // Stock corrected 50 → 47; the uncounted variant is untouched.
    assert.equal(await stockQuantity(variantId), 47);
    assert.equal(await stockQuantity(secondVariantId), 20);

    // A completed session accepts no further counts.
    const again = await api("POST", `/api/stock-counts/${sessionId}/counts`, {
      counts: [{ variantId, countedQuantity: 99 }],
    });
    assert.equal(again.status, 409);
  });

  it("applies the submitted variance without restoring stock sold before approval", async () => {
    // 1. Open a session; the expected snapshot says 47.
    const create = await api("POST", "/api/stock-counts", {
      variantIds: [variantId],
    });
    assert.equal(create.status, 201);
    const sessionId = create.json.data.sessionId;

    // 2. Count says 50 on the shelf...
    await api("POST", `/api/stock-counts/${sessionId}/counts`, {
      counts: [{ variantId, countedQuantity: 50 }],
    });

    // 3. A sale of 3 brings the system balance to 44 before approval.
    const sale = await api("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId,
      payments: [{ method: "cash", amount: 150, tendered: 150 }],
      discount: null,
      vatPercent: 0,
      items: [{ variantId, quantity: 3, unitPrice: 50, discount: null }],
    });
    assert.equal(sale.status, 201);
    assert.equal(await stockQuantity(variantId), 44);

    // 4. Approval adds the observed +3 to 44 and preserves the sale.
    const approve = await api("POST", `/api/stock-counts/${sessionId}/approve`);
    assert.equal(approve.status, 200);
    assert.equal(await stockQuantity(variantId), 47);

    // Movement trail records the adjustment against the session.
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const movements = await client.query(
      `SELECT quantity FROM inventory_movements
       WHERE reference_type = 'stock_count_session' AND reference_id = $1`,
      [sessionId],
    );
    await client.end();
    assert.equal(Number(movements.rows[0].quantity), 3);
  });

  it("cancels open sessions without touching stock", async () => {
    const create = await api("POST", "/api/stock-counts", {});
    const sessionId = create.json.data.sessionId;
    const cancel = await api("POST", `/api/stock-counts/${sessionId}/cancel`);
    assert.equal(cancel.status, 200);
    assert.equal(await stockQuantity(variantId), 47);
    const cancelAgain = await api("POST", `/api/stock-counts/${sessionId}/cancel`);
    assert.equal(cancelAgain.status, 409);
  });

  it("hides open blind expectations and reports the approved physical variance", async () => {
    const create = await api("POST", "/api/stock-counts", { variantIds: [variantId], blind: true });
    assert.equal(create.status, 201);
    const path = `/api/stock-counts/${create.json.data.sessionId}`;
    assert.equal((await api("GET", path)).json.data.lines[0].expectedQuantity, null);
    assert.equal((await api("POST", `${path}/counts`, { counts: [{ variantId: secondVariantId, countedQuantity: 0 }] })).status, 400);
    assert.equal((await api("POST", `${path}/counts`, { counts: [{ variantId, countedQuantity: 46 }] })).status, 200);
    assert.equal((await api("GET", path)).json.data.lines[0].expectedQuantity, null);
    assert.equal((await api("POST", `${path}/approve`)).status, 200);
    assert.equal((await api("GET", path)).json.data.lines[0].expectedQuantity, 47);
    const report = await api("GET", "/api/inventory-health/reconciliation?view=physical_counts");
    assert.equal(report.status, 200, JSON.stringify(report.json));
    assert.ok(report.json.rows.some((row: { sessionId: number; variance: number }) =>
      row.sessionId === create.json.data.sessionId && row.variance === -1));
  });

  it("binds approval to the adjustment and reports its removed inventory cost", async () => {
    assert.equal((await api("PATCH", "/api/pos-settings", { approvalRequired: { inventory_adjustment: true } })).status, 200);
    try {
      const path = `/api/products/variants/${variantId}/adjust-stock`;
      const request = { newQuantity: 45, reason: "damaged", notes: "One damaged retail unit" };
      const required = await api("POST", path, request);
      assert.equal(required.status, 403);
      assert.equal(required.json.code, "STOCK_ADJUSTMENT_APPROVAL_REQUIRED");
      assert.equal((await api("POST", "/api/manager-approval/pin", { pin: "463820" })).status, 200);
      const minted = await api("POST", "/api/manager-approval/verify", {
        pin: "463820", opType: "inventory.adjustment", payload: { reviewKey: required.json.details.reviewKey },
      });
      assert.equal(minted.status, 200, JSON.stringify(minted.json));
      const approvalToken = minted.json.data.approvalToken;
      assert.equal((await api("POST", path, { ...request, newQuantity: 44, approvalToken })).status, 403);
      const changed = await api("POST", path, { ...request, approvalToken });
      assert.equal(changed.status, 200, JSON.stringify(changed.json));
      assert.equal(await stockQuantity(variantId), 45);
      const report = await api("GET", "/api/inventory-health/reconciliation?view=write_offs");
      assert.equal(report.status, 200, JSON.stringify(report.json));
      assert.equal(report.json.rows[0]?.reason, "damaged");
      assert.equal(report.json.rows[0]?.quantity, 1);
      assert.ok(report.json.rows[0]?.cost > 0);
      assert.ok(report.json.rows[0]?.approvalId > 0);
      const ledger = await api("GET", "/api/inventory-health/reconciliation?view=balances");
      assert.equal(ledger.status, 200, JSON.stringify(ledger.json));
      assert.ok(!ledger.json.rows.some((row: { variantId: number }) => row.variantId === variantId));
    } finally {
      await api("PATCH", "/api/pos-settings", { approvalRequired: { inventory_adjustment: false } });
    }
  });

  it("rejects overlapping corrections for the same counted balance", async () => {
    const before = await stockQuantity(secondVariantId);
    const create = async () => (await api("POST", "/api/stock-counts", { variantIds: [secondVariantId] })).json.data.sessionId;
    const first = await create();
    const second = await create();
    for (const id of [first, second]) {
      const count = await api("POST", `/api/stock-counts/${id}/counts`, { counts: [{ variantId: secondVariantId, countedQuantity: before - 1 }] });
      assert.equal(count.status, 200);
    }
    const approvals = await Promise.all([first, second].map((id) => api("POST", `/api/stock-counts/${id}/approve`)));
    assert.deepEqual(approvals.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(await stockQuantity(secondVariantId), before - 1);
  });

  it("requires an independent recount and approval at configured thresholds", async () => {
    const ownerToken = token;
    const roles = await api("GET", "/api/roles");
    const managerRole = roles.json.data.find((role: { slug: string }) => role.slug === "manager");
    assert.ok(managerRole);
    const locations = await api("GET", "/api/locations");
    const locationId = locations.json.data[0].id;
    const email = uniqueEmail();
    const password = "strong-count-manager-123";
    const invited = await api("POST", "/api/users", {
      fullName: "Count Reviewer", email, password, roleIds: [managerRole.id], locationIds: [locationId],
    });
    assert.equal(invited.status, 201, JSON.stringify(invited.json));
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    const managerToken = (await login.json()).accessToken;
    assert.ok(managerToken);
    const patch = await api("PATCH", "/api/pos-settings", {
      inventoryLossPolicy: { locations: { [locationId]: { recountQuantity: 1, approvalQuantity: 1 } } },
    });
    assert.equal(patch.status, 200);
    try {
      const before = await stockQuantity(secondVariantId);
      const session = await api("POST", "/api/stock-counts", { variantIds: [secondVariantId], blind: true });
      const path = `/api/stock-counts/${session.json.data.sessionId}`;
      const first = { variantId: secondVariantId, countedQuantity: before - 1 };
      assert.equal((await api("POST", `${path}/counts`, { counts: [first] })).status, 200);
      const blocked = await api("POST", `${path}/approve`);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, "STOCK_RECOUNT_REQUIRED");
      const recount = { counts: [{ ...first, recountReason: "Confirmed the missing unit" }] };
      assert.equal((await api("POST", `${path}/counts`, recount)).status, 403);
      token = managerToken;
      const accepted = await api("POST", `${path}/counts`, recount);
      assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
      token = ownerToken;
      const required = await api("POST", `${path}/approve`);
      assert.equal(required.status, 403);
      assert.equal((await api("POST", "/api/manager-approval/pin", { pin: "463820" })).status, 200);
      const minted = await api("POST", "/api/manager-approval/verify", {
        pin: "463820", opType: "inventory.adjustment", payload: { reviewKey: required.json.details.reviewKey },
      });
      assert.equal(minted.status, 200, JSON.stringify(minted.json));
      assert.equal((await api("POST", `${path}/approve`, { approvalToken: minted.json.data.approvalToken })).status, 200);
      assert.equal(await stockQuantity(secondVariantId), before - 1);
      const result = await api("GET", path);
      const [review, original] = result.json.data.history;
      assert.equal(review.previousId, original.id);
      assert.notEqual(review.countedBy, original.countedBy);
      assert.equal(original.countedQuantity, first.countedQuantity);
    } finally {
      token = ownerToken;
      await api("PATCH", "/api/pos-settings", { inventoryLossPolicy: null });
    }
  });

  it("records exactly the missing serial and clears a due count when complete", async () => {
    const serialVariant = await createProduct("Serial count fixture", 2, ["COUNT-KEEP", "COUNT-LOST"]);
    assert.equal((await api("PATCH", "/api/pos-settings", { inventoryLossPolicy: { defaults: { cycleCountDays: 7 } } })).status, 200);
    const duePath = "/api/inventory-health/reconciliation?view=cycle_counts";
    try {
      const due = await api("GET", duePath);
      assert.equal(due.status, 200, JSON.stringify(due.json));
      assert.ok(due.json.rows.some((row: { variantId: number }) => row.variantId === serialVariant));
      const session = await api("POST", "/api/stock-counts", { variantIds: [serialVariant], blind: true });
      assert.equal(session.status, 201);
      const path = `/api/stock-counts/${session.json.data.sessionId}`;
      assert.equal((await api("POST", `${path}/counts`, { counts: [{
        variantId: serialVariant, countedQuantity: 1, presentSerials: ["COUNT-KEEP"],
      }] })).status, 200);
      assert.equal((await api("POST", `${path}/approve`)).status, 200);
      assert.equal(await stockQuantity(serialVariant), 1);
      const { default: pg } = await import("pg");
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        const serials = await client.query(`SELECT serial_number, status FROM serial_numbers
          WHERE business_id = $1 AND variant_id = $2 ORDER BY serial_number`, [businessId, serialVariant]);
        assert.deepEqual(serials.rows, [{ serial_number: "COUNT-KEEP", status: "in_stock" }, { serial_number: "COUNT-LOST", status: "lost" }]);
      } finally {
        await client.end();
      }
      const refreshed = await api("GET", duePath);
      assert.equal(refreshed.status, 200);
      assert.ok(!refreshed.json.rows.some((row: { variantId: number }) => row.variantId === serialVariant));
    } finally {
      await api("PATCH", "/api/pos-settings", { inventoryLossPolicy: null });
    }
  });

  it("creates bounded random and high-value count samples", async () => {
    for (const mode of ["random", "high_value"]) {
      const session = await api("POST", "/api/stock-counts", { sample: { mode, size: 1 }, blind: true });
      assert.equal(session.status, 201, JSON.stringify(session.json));
      assert.equal(session.json.data.lineCount, 1);
    }
  });

  it("reports a movement-ledger difference even when the stock and lot balances agree", async () => {
    const ledgerVariant = await createProduct("Ledger difference fixture", 10);
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const appended = await client.query(`INSERT INTO inventory_movements
        (business_id, location_id, variant_id, movement_type, quantity, reference_type)
        SELECT business_id, location_id, variant_id, 'adjustment', -2, 'test_ledger_difference'
        FROM inventory_stock WHERE business_id = $1 AND variant_id = $2 RETURNING id`, [businessId, ledgerVariant]);
      try {
        const result = await api("GET", "/api/inventory-health/reconciliation?view=balances");
        assert.equal(result.status, 200, JSON.stringify(result.json));
        const discrepancy = result.json.rows.find((row: { variantId: number }) => row.variantId === ledgerVariant);
        assert.deepEqual([discrepancy?.systemQuantity, discrepancy?.batchQuantity, discrepancy?.ledgerQuantity], [10, 10, 8]);
      } finally {
        await client.query("DELETE FROM inventory_movements WHERE id = $1 AND business_id = $2", [appended.rows[0]?.id, businessId]);
      }
    } finally {
      await client.end();
    }
  });
});
