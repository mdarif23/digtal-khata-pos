/**
 * Reporting consistency regression tests (Phase 5 follow-up).
 *
 * They assert the cross-report invariants of the multi-location rollout:
 * dashboard totals match report totals for identical definitions, the
 * location comparison sums to the consolidated reports, register expected
 * cash equals its transaction ledger, refunds never inflate profit, and
 * location scoping cannot be bypassed. Double-guarded like the other
 * suites: runs ONLY with INTEGRATION_TESTS=1 AND DATABASE_URL pointing at
 * ezpos_test (fail-closed).
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("reporting consistency integration", { skip: !runIntegration }, () => {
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
       -- Test-env normalization: the shared trial plan is unlimited and
       -- full-featured so POS suites exercise POS logic. Plan-limit and
       -- feature gates are covered by dedicated plans in
       -- subscriptionCore.integration.test.ts.
       SET limits = NULL,
           features = '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb,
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
    `cons-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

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
    locationId?: number,
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ctx.token}`,
      "X-Business-Id": String(ctx.businessId),
    };
    if (locationId !== undefined) {
      headers["X-Location-Id"] = String(locationId);
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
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

  function payload<T>(res: { body: unknown }): T {
    return res.body as T;
  }

  const RANGE = "startDate=2020-01-01&endDate=2030-12-31";

  const stamp = Date.now();
  let owner: Ctx;
  let locationA = 0;
  let locationB = 0;
  let variantId = 0;

  async function makeSale(
    locationId: number,
    quantity: number,
    discount: { type: "percentage" | "fixed"; value: number } | null,
  ): Promise<void> {
    const gross = quantity * 100;
    const payable =
      discount?.type === "percentage"
        ? gross - (gross * discount.value) / 100
        : discount?.type === "fixed"
          ? gross - discount.value
          : gross;
    const res = await api(
      owner,
      "POST",
      "/api/sales",
      {
        saleDate: new Date().toISOString(),
        customerId: null,
        payments: [{ method: "cash", amount: payable, tendered: payable }],
        discount,
        vatPercent: null,
        items: [{ variantId, quantity, unitPrice: 100, discount: null }],
      },
      locationId,
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }

  before(async () => {
    owner = await registerAndCreateBusiness(
      `cons-owner-${stamp}@example.test`,
      `Consistency Biz ${stamp}`,
    );
    const a = await api(owner, "POST", "/api/locations", { name: `Cons A ${stamp}` });
    locationA = payload<{ data: { id: number } }>(a).data.id;
    const b = await api(owner, "POST", "/api/locations", { name: `Cons B ${stamp}` });
    locationB = payload<{ data: { id: number } }>(b).data.id;

    // Product: cost 40, price 100, opening stock 1000 at A (default).
    const unitRes = await api(owner, "POST", "/api/product/unit", {
      unitName: `Piece ${stamp}`,
      abbreviation: "Pcs",
    });
    const unitId = payload<{ data: { value: number } }>(unitRes).data.value;
    const product = await api(owner, "POST", "/api/product", {
      name: `Consistency Cola ${stamp}`,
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
          sku: `CONS-${stamp}`,
          barcode: null,
          sellingPrice: 100,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `BATCH-${stamp}`,
          purchasePrice: 40,
          quantity: 1000,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201);
    const list = await api(owner, "GET", "/api/products");
    const created = (
      list.body as { name: string; variants: { id: number }[] }[]
    ).find((p) => p.name === `Consistency Cola ${stamp}`);
    assert.ok(created);
    variantId = created.variants[0]!.id;

    // Stock at B for the second location's sale.
    const transfer = await api(owner, "POST", "/api/stock-transfers", {
      fromLocationId: locationA,
      toLocationId: locationB,
      items: [{ variantId, quantity: 200 }],
    });
    const transferId = payload<{ data: { id: number } }>(transfer).data.id;
    assert.equal((await api(owner, "POST", `/api/stock-transfers/${transferId}/authorize`)).status, 200);
    await api(owner, "POST", `/api/stock-transfers/${transferId}/ship`);
    const received = await api(
      owner,
      "POST",
      `/api/stock-transfers/${transferId}/receive`,
      {},
    );
    assert.equal(received.status, 200);

    // Register at A; owner opens with 1000.
    const register = await api(
      owner,
      "POST",
      "/api/registers",
      { name: `Cons Counter ${stamp}` },
      locationA,
    );
    const registerId = payload<{ data: { id: number } }>(register).data.id;
    const opened = await api(
      owner,
      "POST",
      `/api/registers/${registerId}/open`,
      { openingCash: 1000 },
      locationA,
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));

    // Sales:
    // S1 A 5×100 = 500 (cost 200) — plain cash
    // S2 B 3×100 = 300 (cost 120) — plain cash
    // S3 A 2×100 with 10% cart discount = 180 payable (cost 80)
    // S4 A 1×100 = 100 (cost 40) — refunded below
    await makeSale(locationA, 5, null);
    await makeSale(locationB, 3, null);
    await makeSale(locationA, 2, { type: "percentage", value: 10 });
    await makeSale(locationA, 1, null);

    // S3 refunded fully, restocked. S4 refunded fully, NOT restocked
    // (inspection). Refund money: 180 (restocked) and 100 (not restocked).
    const sold = await api(owner, "GET", "/api/sold_products");
    assert.equal(sold.status, 200);
    const rows = sold.body as { saleId: number; quantity: number }[];
    const byQty = (quantity: number) =>
      rows.filter((r) => Number(r.quantity) === quantity);
    // Identify S3/S4 by their invoice totals via receipt lookups instead of
    // guessing: refund the sale whose final total is 180, and the 100 one.
    const saleIds = [...new Set(rows.map((r) => Number(r.saleId)))];
    const totals = new Map<number, number>();
    for (const saleId of saleIds) {
      const receipt = await api(owner, "GET", `/api/sales/${saleId}/receipt`);
      assert.equal(receipt.status, 200);
      const body = receipt.body as { finalTotal: number };
      totals.set(saleId, Number(body.finalTotal));
    }
    const s3 = saleIds.find((id) => totals.get(id) === 180);
    const s4 = saleIds.find((id) => totals.get(id) === 100);
    assert.ok(s3, "discounted sale (180) not found");
    assert.ok(s4, "plain sale (100) not found");

    const refundS3 = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${s3}`,
      { reason: "customer_request", disposition: "restock" },
    );
    assert.equal(refundS3.status, 200, JSON.stringify(refundS3.body));
    const refundS4 = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${s4}`,
      { reason: "damaged", disposition: "inspection" },
    );
    assert.equal(refundS4.status, 200, JSON.stringify(refundS4.body));

    // Manual cash in 100 to the open session.
    const current = await api(owner, "GET", "/api/sessions/current");
    const sessionId = payload<{ data: { id: number } }>(current).data.id;
    const cashIn = await api(
      owner,
      "POST",
      `/api/sessions/${sessionId}/cash-movement`,
      { type: "cash_in", amount: 100, note: "change fund" },
    );
    assert.equal(cashIn.status, 200);
    void byQty;
  });

  async function registerAndCreateBusiness(
    email: string,
    businessName: string,
  ): Promise<Ctx> {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Consistency Test",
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

  it("dashboard net sales equal the sales summary report net sales", async () => {
    const dashboard = await api(
      owner,
      "GET",
      "/api/dashboard_summary?period=365d",
    );
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body).slice(0, 300));
    const currentNetSales = Number(
      (dashboard.body as { salesSummary: { current_net_sales: string }[] })
        .salesSummary[0]!.current_net_sales,
    );

    const report = await api(
      owner,
      "GET",
      `/api/reports/sales/summary?${RANGE}`,
    );
    assert.equal(report.status, 200, "summary status");
    assert.equal(typeof report.body.data.periodBounds.start, "string");
    assert.equal(typeof report.body.data.periodBounds.end, "string");
    const reportData = (
      report.body as {
        data?: { totals?: { total_net_sales?: number } };
      }
    ).data;
    const totalNetSales = Number(reportData?.totals?.total_net_sales ?? -1);

    // Both cover all sales created in this suite; equal definitions must
    // produce equal numbers (1080 gross − 280 refunds = 800).
    assert.equal(totalNetSales, 800);
    assert.equal(currentNetSales, 800);
  });

  it("refunds do not inflate profit (discounted restock + non-restock)", async () => {
    // Item profit: S1 300 + S2 180 + S3 100 + S4 60 = 640.
    // Refund money: 180 + 100 = 280. Restocked cost back: 80 (S3 only).
    // S3's BDT 20 discount must reduce profit once. Its restocked return
    // removes exactly the remaining margin, leaving zero contribution.
    const profit = await api(
      owner,
      "GET",
      `/api/reports/financial/profit?${RANGE}`,
    );
    assert.equal(profit.status, 200);
    const totals = payload<{
      data: {
        totals: {
          totalGrossProfit: number;
          totalRefundMoney: number;
          totalRestockedCost: number;
          adjustedGrossProfit: number;
        };
      };
    }>(profit).data.totals;
    assert.equal(Number(totals.totalGrossProfit), 640);
    assert.equal(Number(totals.totalRefundMoney), 280);
    assert.equal(Number(totals.totalRestockedCost), 80);
    assert.equal(Number(totals.adjustedGrossProfit), 440);

    // Dashboard net profit = profit report − expenses (no expenses here).
    const dashboard = await api(owner, "GET", "/api/dashboard_summary?period=365d");
    const netProfit = Number(
      (dashboard.body as { netProfit: { current_net_profit: string }[] })
        .netProfit[0]!.current_net_profit,
    );
    const expenses = Number(
      (dashboard.body as { expensesSummary: { current_expenses: string }[] })
        .expensesSummary[0]!.current_expenses,
    );
    assert.equal(netProfit + expenses, 440);
  });

  it("keeps inclusive VAT out of product discounts and reconciles profit after returns", async () => {
    const { connectTestDb } = await import("./helpers/db.js");
    const client = await connectTestDb();
    // Model the same 500 net sale as five VAT-inclusive units at 102.
    try {
      const changed = await client.query(`UPDATE sale_items
        SET selling_price=102, tax_detail='[{"isInclusive":true,"amount":10}]', tax_amount=10
        WHERE business_id=$1 AND variant_id=$2 AND quantity=5`, [owner.businessId, variantId]);
      assert.equal(changed.rowCount, 1);
      const products = await api(owner, "GET", `/api/reports/sales/products?${RANGE}`);
      assert.equal(products.status, 200);
      const [product] = products.body.data.data;
      assert.equal(Number(product.totalDiscount), 20);
      assert.equal(Number(product.netSales), 800);
      assert.equal(Number(product.grossProfit), 440);
    } finally {
      await client.query(`UPDATE sale_items SET selling_price=100, tax_detail='[]', tax_amount=0
        WHERE business_id=$1 AND variant_id=$2 AND quantity=5`, [owner.businessId, variantId]);
      await client.end();
    }
  });

  it("counts unpaid expenses on the business calendar day in both dashboard cards", async () => {
    const { connectTestDb } = await import("./helpers/db.js");
    const client = await connectTestDb();
    let id: number | undefined;
    try {
      const inserted = await client.query(`INSERT INTO expenses
        (business_id,location_id,title,amount,paid_amount,expense_date,payment_status)
        SELECT id,$2,'Unpaid expense',100,0,(now() AT TIME ZONE timezone)::date,'unpaid'
        FROM businesses WHERE id=$1 RETURNING id`, [owner.businessId, locationA]);
      id = inserted.rows[0].id;
      const today = await api(owner, "GET", "/api/dashboard_summary?period=today");
      assert.equal(today.status, 200);
      assert.equal(Number(today.body.expensesSummary[0].current_expenses), 100);
      assert.equal(Number(today.body.netProfit[0].current_net_profit), 340);
      const yesterday = await api(owner, "GET", "/api/dashboard_summary?period=yesterday");
      assert.equal(Number(yesterday.body.expensesSummary[0].current_expenses), 0);
    } finally {
      if (id !== undefined) await client.query("DELETE FROM expenses WHERE business_id=$1 AND id=$2", [owner.businessId, id]);
      await client.end();
    }
  });

  it("location comparison totals match the consolidated reports", async () => {
    const comparison = await api(
      owner,
      "GET",
      `/api/reports/locations/comparison?${RANGE}`,
    );
    assert.equal(comparison.status, 200, JSON.stringify(comparison.body).slice(0, 300));
    const data = (
      comparison.body as {
        data?: {
          rows: { locationId: number; net: number }[];
          totals: { net: number; invoiceCount: number };
        };
      }
    ).data!;

    const report = await api(
      owner,
      "GET",
      `/api/reports/sales/summary?${RANGE}`,
    );
    const totalNetSales = Number(
      (
        report.body as { data?: { totals?: { total_net_sales?: number } } }
      ).data?.totals?.total_net_sales ?? -1,
    );

    assert.equal(Number(data.totals.net), totalNetSales);
    const rowA = data.rows.find((r) => r.locationId === locationA);
    const rowB = data.rows.find((r) => r.locationId === locationB);
    // A: 780 gross − 280 refunds = 500; B: 300.
    assert.equal(rowA!.net, 500);
    assert.equal(rowB!.net, 300);
  });

  it("register expected cash matches its transaction ledger", async () => {
    // Owner's session: opening 1000 + cash sales (500 + 180 + 100 = 780)
    // + cash in 100 − cash refunds (180 + 100 = 280, both counter payouts
    // recorded by the refund path) = 1600 expected. The B-location sale
    // (300) is NOT in this drawer.
    const current = await api(owner, "GET", "/api/sessions/current");
    const session = payload<{ data: { id: number; expectedCash: number } }>(
      current,
    ).data;
    assert.equal(session.expectedCash, 1600);

    const closed = await api(owner, "POST", `/api/sessions/${session.id}/close`, {
      countedCash: 1590,
    });
    assert.equal(closed.status, 200);
    assert.equal(
      payload<{ data: { difference: number } }>(closed).data.difference,
      -10,
    );

    // Z-Report: the session row carries the same ledger numbers.
    const zreport = await api(
      owner,
      "GET",
      `/api/reports/financial/register-close?${RANGE}`,
    );
    assert.equal(zreport.status, 200);
    const zData = payload<{
      data: {
        sessions: {
          sessionId: number;
          cashSales: number;
          openingCash: number;
          expectedCash: number;
          countedCash: number;
          difference: number;
          nonCashSales: number;
          cashRefunds: number;
        }[];
        totals: { difference: number };
      };
    }>(zreport).data;
    const zSession = zData.sessions.find(
      (s) => s.sessionId === session.id,
    );
    assert.ok(zSession);
    assert.equal(zSession.cashSales, 780);
    assert.equal(zSession.openingCash, 1000);
    assert.equal(zSession.cashRefunds, 280);
    assert.equal(zSession.expectedCash, 1600);
    assert.equal(zSession.countedCash, 1590);
    assert.equal(zSession.difference, -10);
    assert.equal(zSession.nonCashSales, 0);
  });

  it("historical transactions are unchanged by refunds", async () => {
    const sold = await api(owner, "GET", "/api/sold_products");
    const rows = sold.body as { saleId: number; quantity: number }[];
    const saleIds = [...new Set(rows.map((r) => Number(r.saleId)))];
    const totals: number[] = [];
    for (const saleId of saleIds) {
      const receipt = await api(owner, "GET", `/api/sales/${saleId}/receipt`);
      totals.push(Number((receipt.body as { finalTotal: number }).finalTotal));
    }
    totals.sort((x, y) => x - y);
    assert.deepEqual(totals, [100, 180, 300, 500]);
  });

  it("report and dashboard permissions do not grant access to unassigned locations", async () => {
    const role = await api(owner, "POST", "/api/roles", {
      name: `Scoped analytics ${stamp}`,
      permissionKeys: ["dashboard.view", "reports.sales.view", "reports.financial.view"],
    });
    assert.equal(role.status, 201);
    const email = `cons-manager-${stamp}@example.test`;
    const created = await api(owner, "POST", "/api/users", {
      fullName: "Cons Manager",
      email,
      password: "strong-password-123",
      roleIds: [payload<{ data: { id: number } }>(role).data.id],
      locationIds: [locationA],
    });
    assert.equal(created.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const cashier: Ctx = {
      token: ((await login.json()) as { accessToken: string }).accessToken,
      businessId: owner.businessId,
      userId: payload<{ data: { userId: number } }>(created).data.userId,
      email,
    };

    // Own location: allowed.
    const own = await api(
      cashier,
      "GET",
      `/api/dashboard_summary?period=365d&locationId=${locationA}`,
    );
    assert.equal(own.status, 200);

    // Other location: 403 on dashboard AND reports.
    const foreignDashboard = await api(
      cashier,
      "GET",
      `/api/dashboard_summary?period=365d&locationId=${locationB}`,
    );
    assert.equal(foreignDashboard.status, 403);
    const foreignReport = await api(
      cashier,
      "GET",
      `/api/reports/sales/summary?${RANGE}&locationId=${locationB}`,
    );
    assert.equal(foreignReport.status, 403);

    for (const filter of ["", "&locationId=all"]) {
      const dashboard = await api(cashier, "GET", `/api/dashboard_summary?period=365d${filter}`);
      assert.equal(dashboard.status, 200);
      assert.equal(Number(dashboard.body.salesSummary[0].current_net_sales), 500);
      const summary = await api(cashier, "GET", `/api/reports/sales/summary?${RANGE}${filter}`);
      assert.equal(summary.status, 200);
      assert.equal(Number(summary.body.data.totals.total_net_sales), 500);
      const branches = await api(cashier, "GET", `/api/reports/locations/comparison?${RANGE}${filter}`);
      assert.equal(branches.status, 200);
      assert.deepEqual(branches.body.data.rows.map((row: { locationId: number }) => row.locationId), [locationA]);
    }
  });

  it("existing reports keep working without a location parameter", async () => {
    for (const path of [
      `/api/reports/sales/summary?${RANGE}`,
      `/api/reports/financial/profit?${RANGE}`,
      `/api/reports/financial/expenses?${RANGE}`,
      `/api/reports/inventory/stock`,
      `/api/reports/purchases/summary?${RANGE}`,
      `/api/dashboard_summary?period=365d`,
    ]) {
      const res = await api(owner, "GET", path);
      assert.equal(res.status, 200, `${path} -> ${res.status}`);
    }
  });

  it("keeps a refund header on its business date even when there are no sales that day", async () => {
    const { connectTestDb } = await import("./helpers/db.js");
    const client = await connectTestDb();
    let refundId: number | undefined;
    let refundLocation: number | undefined;
    try {
      const branch = await client.query<{ id: number }>("INSERT INTO locations (business_id,name) VALUES ($1,'Refund-only branch') RETURNING id",
        [owner.businessId]);
      refundLocation = branch.rows[0]!.id;
      const inserted = await client.query<{ id: number; local_day: string }>(`
        INSERT INTO sale_refunds (business_id, location_id, refund_total, status, created_at)
        VALUES ($1, $2, 25, 'restock',
          (((now() AT TIME ZONE 'Asia/Dhaka')::date - 1)::timestamp + interval '3 hours') AT TIME ZONE 'Asia/Dhaka')
        RETURNING id, (created_at AT TIME ZONE 'Asia/Dhaka')::date::text AS local_day`, [owner.businessId, refundLocation]);
      refundId = inserted.rows[0]!.id;
      const summary = await api(owner, "GET", `/api/reports/sales/summary?period=yesterday&locationId=${refundLocation}`);
      const dashboard = await api(owner, "GET", `/api/dashboard_summary?period=yesterday&locationId=${refundLocation}`);
      assert.equal(summary.status, 200);
      assert.equal(dashboard.status, 200);
      assert.equal(summary.body.data.rows[0].sale_date, inserted.rows[0]!.local_day);
      assert.equal(Number(summary.body.data.totals.total_net_sales), -25);
      assert.equal(Number(dashboard.body.salesSummary[0].current_net_sales), -25);
      assert.equal(Number(dashboard.body.salesOverview[0].sales), -25);
    } finally {
      try {
        if (refundId !== undefined) await client.query("DELETE FROM sale_refunds WHERE id = $1", [refundId]);
        if (refundLocation !== undefined) await client.query("DELETE FROM locations WHERE business_id = $1 AND id = $2", [owner.businessId, refundLocation]);
      } finally {
        await client.end();
      }
    }
  });

  it("reconciles every mock assistant tool with its report and seeded amounts", {
    skip: process.env.AI_ASSISTANT_MOCK_ENABLED !== "1",
  }, async () => {
    const { connectTestDb } = await import("./helpers/db.js");
    const client = await connectTestDb();
    const local = { kind: "locations", ids: [locationA] };
    const business = { kind: "business" };
    const ask = (question: string, scope: object = local) => api(owner, "POST", "/api/ai/ask",
      { requestId: randomUUID(), question, scope });
    const metric = async (question: string, id: string, scope: object = local) => {
      const response = await ask(question, scope);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const result = response.body.data.results[0];
      assert.equal(result?.metric, id, JSON.stringify(response.body));
      assert.equal(result.version, 1);
      assert.equal(result.timezone, "Asia/Dhaka");
      assert.ok(Number.isFinite(Date.parse(result.asOf)));
      assert.deepEqual(result.scope, scope);
      return result;
    };
    try {
      await client.query("SET TIME ZONE 'UTC'");
      assert.equal((await ask("Sales today")).status, 403);
      const { id: plan } = (await client.query<{ id: number }>(`
        INSERT INTO subscription_plans (name, slug, interval, price, features)
        VALUES ('Phase 2 assistant fixture', $1, 'monthly', 0,
          '{"aiAssistant":true,"advancedReports":true,"multiLocation":true}'::jsonb) RETURNING id`, [`ai-mvp-${stamp}`])).rows[0]!;
      await client.query("UPDATE subscriptions SET plan_id=$1 WHERE business_id=$2", [plan, owner.businessId]);
      assert.equal((await ask("Sales today", { kind: "locations", ids: [2_147_483_647] })).status, 403);

      const { today } = (await client.query<{ today: string }>(
        "SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date::text AS today")).rows[0]!;
      const query = `period=custom&startDate=${today}&endDate=${today}`;
      const invoice = await metric("Compare today's sales", "invoiceNetSales");
      assert.equal(invoice.current.values.netSales, "500.00");
      const currentSales = await api(owner, "GET", `${invoice.report}?${query}&locationId=${locationA}`);
      assert.equal(currentSales.status, 200);
      assert.equal(invoice.current.values.netSales, Number(currentSales.body.data.totals.total_net_sales).toFixed(2));
      assert.equal(invoice.current.values.refunds, "280.00");
      assert.equal(invoice.current.values.invoices, 3);
      const priorSales = await api(owner, "GET", `${invoice.report}?period=yesterday&locationId=${locationA}`);
      assert.equal(priorSales.status, 200);
      assert.equal(invoice.comparison.values.netSales, Number(priorSales.body.data.totals.total_net_sales).toFixed(2));
      assert.equal(invoice.current.values.grossProfit, undefined);

      const noLedger = await metric("Profit today", "postedNetProfit", business);
      assert.deepEqual(noLedger.current, { status: "unavailable", reason: "ledger_coverage" });
      const activation = await api(owner, "POST", "/api/finance/activation", {
        accounts: [{ name: "Assistant Cash", type: "cash", openingBalance: 50000 }], inventoryValue: 40000, ownerCapital: 90000,
      });
      assert.equal(activation.status, 201, JSON.stringify(activation.body));
      await makeSale(locationA, 1, null);
      const profit = await metric("আজ লাভ কত?", "postedNetProfit", business);
      const posted = await api(owner, "GET", `${profit.report}?from=${today}&to=${today}`);
      assert.equal(posted.status, 200);
      assert.equal(profit.current.values.netProfit, "60.00");
      assert.deepEqual(profit.current.values, { netProfit: posted.body.netProfit, grossProfit: posted.body.grossProfit,
        netRevenue: posted.body.revenue.net, cogs: posted.body.cogs, operatingExpenses: posted.body.operatingExpenses.total,
        interest: posted.body.interest });

      await client.query(`INSERT INTO expenses (business_id, location_id, expense_date, title, amount, deleted_at)
        VALUES ($1,$2,$4,'Assistant expense A',17.20,NULL), ($1,$3,$4,'Assistant expense B',30,NULL),
          ($1,$2,$4,'Voided expense',99,now())`, [owner.businessId, locationA, locationB, today]);
      const expense = await metric("আজ expenses কত?", "incurredExpenses");
      const expenseReport = await api(owner, "GET", `${expense.report}?${query}&locationId=${locationA}`);
      assert.equal(expenseReport.status, 200);
      assert.deepEqual(expense.current.values, { expenses: "17.20", expenseCount: 1 });
      assert.equal(expense.current.values.expenses, Number(expenseReport.body.data.summary.grandTotal).toFixed(2));
      assert.equal(expense.current.values.expenseCount, expenseReport.body.data.summary.totalCount);

      await client.query("UPDATE product_variants SET alert_quantity=1000 WHERE id=$1", [variantId]);
      const inventory = await metric("Inventory summary", "inventorySummary");
      const health = await api(owner, "GET", `${inventory.report}?locationId=${locationA}`);
      assert.equal(health.status, 200);
      assert.equal(inventory.current.values.variantLocations, 1);
      assert.ok(Number(inventory.current.values.knownInventoryCost) > 0);
      assert.deepEqual(inventory.current.values, { variantLocations: health.body.data.variantLocationCount,
        knownInventoryCost: Number(health.body.data.valuation.knownInventoryCost).toFixed(2),
        inconsistentRows: health.body.data.dataQuality.inconsistentRows, unpricedRows: health.body.data.dataQuality.unpricedRows });

      const lowStock = await metric("Which products are low on stock?", "lowStockOnHand");
      const dashboard = await api(owner, "GET", `${lowStock.report}?locationId=${locationA}`);
      assert.equal(dashboard.status, 200);
      assert.ok(lowStock.current.rows.some((row: { id: number }) => row.id === variantId));
      assert.deepEqual(lowStock.current.rows, dashboard.body.lowStockSummary.map((row: { id: number; variant_name: string; quantity: string }) =>
        ({ id: row.id, label: row.variant_name, values: { onHand: Number(row.quantity) } })));

      const { id: customer } = (await client.query<{ id: number }>(`
        INSERT INTO customers (business_id,name,phone) VALUES ($1,'Fixture private contact','1234567890') RETURNING id`, [owner.businessId])).rows[0]!;
      await client.query(`UPDATE sales SET customer_id=$3,payment_status='partial',due_amount=87.25
        WHERE business_id=$1 AND location_id=$2 AND final_total=500`, [owner.businessId, locationA, customer]);
      const receivable = await metric("Customer dues", "customerReceivables");
      const ar = await api(owner, "GET", `${receivable.report}?locationId=${locationA}`);
      assert.equal(ar.status, 200);
      assert.deepEqual(receivable.current.values, { receivable: "87.25", customers: 1 });
      assert.equal(receivable.current.values.receivable, Number(ar.body.data.totals.totalReceivable).toFixed(2));
      assert.ok(!JSON.stringify(receivable).includes("1234567890"));

      const { id: supplier } = (await client.query<{ id: number }>(
        "INSERT INTO suppliers (business_id,name) VALUES ($1,'Assistant supplier') RETURNING id", [owner.businessId])).rows[0]!;
      const { id: purchase } = (await client.query<{ id: number }>(`INSERT INTO purchases
        (business_id,location_id,supplier_id,total_amount,due_amount,status,currency)
        VALUES ($1,$2,$3,200,200,'received','BDT'), ($1,$4,$3,300,300,'received','BDT') RETURNING id`,
      [owner.businessId, locationA, supplier, locationB])).rows[0]!;
      await client.query(`INSERT INTO purchase_payments (business_id,purchase_id,method,amount)
        VALUES ($1,$2,'cash',35)`, [owner.businessId, purchase]);
      await client.query(`INSERT INTO purchase_returns (business_id,purchase_id,location_id,supplier_id,status,total_amount)
        VALUES ($1,$2,$3,$4,'completed',25), ($1,$2,$3,$4,'pending',80)`, [owner.businessId, purchase, locationA, supplier]);
      const payable = await metric("Supplier payables", "supplierPayables");
      const ap = await api(owner, "GET", `${payable.report}?locationId=${locationA}`);
      assert.equal(ap.status, 200);
      assert.deepEqual(payable.current.values, { payable: "140.00", suppliers: 1 });
      assert.equal(payable.current.values.payable, Number(ap.body.data.totals.totalPayable).toFixed(2));
      const finance = await api(owner, "GET", `/api/procurement/suppliers/${supplier}/finance`, undefined, locationA);
      assert.equal(finance.status, 200);
      assert.equal(payable.current.values.payable, finance.body.data.balances[0].outstanding.toFixed(2));

      const branches = await metric("Compare branches today", "locationComparison", { kind: "locations", ids: [locationA, locationB] });
      const locations = await api(owner, "GET", `${branches.report}?${query}`);
      assert.equal(locations.status, 200);
      assert.equal(branches.current.rowCount, 2);
      assert.equal(branches.current.values.netSales, "900.00");
      assert.deepEqual(branches.current.rows, locations.body.data.rows.map((row: { locationId: number; locationName: string;
        net: number; expenses: number; invoiceCount: number }) => ({ id: row.locationId,
        label: row.locationName, values: { netSales: row.net.toFixed(2), expenses: row.expenses.toFixed(2), invoices: row.invoiceCount } })));
      await client.query(`INSERT INTO purchases (business_id,location_id,supplier_id,total_amount,due_amount,status,currency)
        VALUES ($1,$2,$3,55,55,'received','USD')`, [owner.businessId, locationA, supplier]);
      const mixedCurrency = await metric("Supplier payables", "supplierPayables");
      assert.deepEqual(mixedCurrency.current, { status: "unavailable", reason: "mixed_currency" });
    } finally {
      await client.end();
    }
  });
});
