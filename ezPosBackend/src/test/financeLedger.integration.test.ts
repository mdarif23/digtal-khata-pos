/**
 * Finance & Growth ledger foundation — integration tests (Stage 3).
 *
 * Covers the accounting invariants that must NEVER break:
 *  - activation seeding (chart of accounts, payment accounts, opening entry)
 *  - balanced-entry enforcement (unbalanced/ambiguous lines rejected)
 *  - idempotent posting (one posted entry per source event)
 *  - immutability + reversal (posted entries never edited, reversed via
 *    a balancing counter-entry, single reversal per entry)
 *  - draft lifecycle (invisible until posted, deletable, editable)
 *  - period close/reopen control
 *  - permission enforcement (cashier blind, accountant read+post but no
 *    reversal, owner full)
 *  - tenant isolation on every endpoint
 *
 * Double-guarded like the other suites: runs ONLY with INTEGRATION_TESTS=1
 * AND DATABASE_URL pointing at ezpos_test (fail-closed). Plain `npm test`
 * NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("finance ledger foundation integration", { skip: !runIntegration }, () => {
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

    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  interface Ctx { token: string; businessId: number; userId: number; email: string }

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
    const resBody = await res.json().catch(() => null);
    return { status: res.status, body: resBody };
  }

  async function createOwner(name: string): Promise<Ctx> {
    const email = `${name}@example.test`;
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Test Owner", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const loginBody = (await login.json()) as { accessToken: string; user: { id: number } };
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: `Finance Biz ${name}` }),
    });
    assert.equal(biz.status, 201);
    const bizBody = (await biz.json()) as { business: { id: number } };
    const ctx: Ctx = {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
    const loc = await api(ctx, "POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);
    return ctx;
  }

  /** Create a staff user in the owner's business with the given role slug. */
  async function createStaff(owner: Ctx, slug: string, name: string): Promise<Ctx> {
    const roles = await api(owner, "GET", "/api/roles");
    const role = (roles.body.data as { id: number; slug: string }[]).find((r) => r.slug === slug);
    assert.ok(role, `role ${slug} should exist`);
    const locations = await api(owner, "GET", "/api/locations");
    const locationId = (locations.body.data as { id: number }[])[0]!.id;
    const email = `${slug}-${owner.businessId}-${stamp}@example.test`;
    const created = await api(owner, "POST", "/api/users", {
      fullName: name,
      email,
      password: "strong-password-123",
      roleIds: [role.id],
      locationIds: [locationId],
    });
    assert.equal(created.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    assert.equal(login.status, 200);
    return {
      token: ((await login.json()) as { accessToken: string }).accessToken,
      businessId: owner.businessId,
      userId: (created.body.data as { userId: number }).userId,
      email,
    };
  }

  let owner: Ctx;
  let accountant: Ctx;
  let cashier: Ctx;
  let otherOwner: Ctx;

  before(async () => {
    owner = await createOwner(`fin-owner-${stamp}`);
    accountant = await createStaff(owner, "accountant", "Fin Accountant");
    cashier = await createStaff(owner, "cashier", "Fin Cashier");
    otherOwner = await createOwner(`fin-other-${stamp}`);
  });

  it("rejects posting before activation and reports status", async () => {
    const status = await api(owner, "GET", "/api/finance/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.activated, false);

    const early = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "1010", debit: 100 },
        { accountCode: "4040", credit: 100 },
      ],
    });
    assert.equal(early.status, 409);
  });

  let openingEntryId: number;

  it("reconciles financing schedules and counts a future booked repayment once", async () => {
    const business = await createOwner(`loan-schedules-${stamp}`);
    const { shiftDay } = await import("../modules/finance/finance.forecast.calculations.js");
    const before = await api(business, "GET", "/api/finance/financing");
    assert.equal(before.status, 200, JSON.stringify(before.body));
    const today = before.body.asOf as string;
    const first = shiftDay(today, 2);
    const last = shiftDay(today, 4);
    const open = await api(business, "POST", "/api/finance/activation", { accounts: [{ name: "Loan cash", type: "cash", openingBalance: 100 }] });
    assert.equal(open.status, 201, JSON.stringify(open.body));
    const initial = await api(business, "GET", "/api/finance/cash-position");
    const cashId = initial.body.accounts.find((row: { recordedBalance: string }) => row.recordedBalance === "100.00").paymentAccountId;
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${cashId}`, { restrictedAmount: 0 })).status, 200);
    const loan = await api(business, "POST", "/api/finance/loans", { lenderName: "Finance lender", lenderType: "bank", principal: 100, dueDate: last, loanDate: today });
    assert.equal(loan.status, 201, JSON.stringify(loan.body));
    const loanId = loan.body.id;
    const schedulePath = `/api/finance/loans/${loanId}/schedule`;
    const unscheduled = await api(business, "GET", "/api/finance/calendar?kind=financing");
    assert.equal(unscheduled.body.undated[0].remaining, "100.00");
    assert.equal((await api(business, "GET", "/api/finance/intelligence")).body.workingCapital.workingCapital, null);
    const schedule = { revision: 0, reference: "Contract L-100", installments: [
      { date: first, principal: "40", interest: "5" }, { date: last, principal: "60", interest: "7" },
    ] };
    assert.equal((await api(otherOwner, "PUT", schedulePath, schedule)).status, 404);
    assert.equal((await api(cashier, "PUT", schedulePath, schedule)).status, 403);
    assert.equal((await api(business, "PUT", schedulePath, { ...schedule, installments: schedule.installments.slice(0, 1) })).status, 400);
    const saved = await api(business, "PUT", schedulePath, schedule);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.revision, 1);
    assert.equal((await api(business, "PUT", schedulePath, schedule)).status, 409);
    const repayments = `/api/finance/loans/${loanId}/repayments`;
    assert.equal((await api(business, "POST", repayments, { principalAmount: 20, interestAmount: 2, paymentDate: today })).status, 201);
    assert.equal((await api(business, "POST", repayments, { principalAmount: 20, interestAmount: 3, paymentDate: first })).status, 201);
    const current = await api(business, "GET", "/api/finance/financing");
    assert.equal(current.body.loans[0].principalOutstanding, "80.00");
    assert.equal(current.body.loans[0].installments[0].remaining, "23.00");
    const forecast = await api(business, "GET", "/api/finance/forecasts?horizon=7");
    assert.equal(forecast.status, 200, JSON.stringify(forecast.body));
    assert.equal(forecast.body.daily.find((row: { date: string }) => row.date === first).outflow, "23.00");
    assert.equal(forecast.body.daily.find((row: { date: string }) => row.date === last).outflow, "67.00");
    assert.equal(forecast.body.events.filter((row: { category: string }) => row.category === "financing").length, 1);
    const intelligence = await api(business, "GET", "/api/finance/intelligence?days=30");
    assert.equal(intelligence.status, 200, JSON.stringify(intelligence.body));
    assert.equal(intelligence.body.workingCapital.currentLiabilities, "80.00");
    assert.equal(intelligence.body.workingCapital.workingCapital, "98.00");

    const overview = await api(business, "GET", `/api/finance/overview?from=${today}&to=${today}`);
    assert.equal(overview.body.cashPosition.recordedCash, "178.00");
    assert.equal(overview.body.balances.cash, "178.00");
    assert.equal(overview.body.profit.interest, "2.00");
    const cashFlow = await api(business, "GET", `/api/finance/cash-flow/actual?from=${today}&to=${today}`);
    assert.equal(cashFlow.body.report.reconciliation.closingBalance, overview.body.cashPosition.recordedCash);
    assert.equal(cashFlow.body.report.byCategory.financing.outflow, "22.00");

    const finalPayment = { principalAmount: 60, interestAmount: 7, paymentDate: last, clientUuid: crypto.randomUUID() };
    const retries = await Promise.all([api(business, "POST", repayments, finalPayment), api(business, "POST", repayments, finalPayment)]);
    assert.deepEqual(retries.map(({ status }) => status), [201, 201]);
    assert.deepEqual(retries.map(({ body }) => body.duplicate).sort(), [false, true]);
    assert.equal(retries[0]!.body.repayment.id, retries[1]!.body.repayment.id);
    assert.equal((await api(business, "POST", repayments, { ...finalPayment, interestAmount: 8 })).status, 409);
    assert.equal((await api(business, "GET", repayments)).body.rows.length, 3);
  });

  it("derives scoped capital, location liquidity, and mature forecast errors from recorded evidence", async () => {
    const business = await createOwner(`intelligence-${stamp}`);
    const path = "/api/finance/intelligence";
    const { projectCash, shiftDay } = await import("../modules/finance/finance.forecast.calculations.js");
    const { db, pool } = await import("../db/schema/index.js");
    const { cashForecastSnapshots } = await import("../db/schema/cashForecastSnapshots.js");
    const { postJournalEntry } = await import("../services/ledger.js");
    const unavailable = await api(business, "GET", path);
    assert.equal(unavailable.status, 200, JSON.stringify(unavailable.body));
    assert.equal(unavailable.body.health.assessment, "insufficient");
    assert.equal(unavailable.body.cycle.cycleDays, null);
    assert.equal((await api(accountant, "GET", path)).status, 403);
    const today = unavailable.body.asOf as string;
    const yesterday = shiftDay(today, -1);
    const opening = await api(business, "POST", "/api/finance/activation", { entryDate: shiftDay(today, -150),
      accounts: [{ name: "Shared cash", type: "cash", openingBalance: 100 }], inventoryValue: 100, receivablesTotal: 40, payablesTotal: 35 });
    assert.equal(opening.status, 201, JSON.stringify(opening.body));
    const scopedBank = await api(business, "POST", "/api/finance/payment-accounts", { name: "Branch bank", type: "bank" });
    assert.equal(scopedBank.status, 201, JSON.stringify(scopedBank.body));
    const firstLoc = (await pool.query("SELECT id FROM locations WHERE business_id=$1 ORDER BY id LIMIT 1", [business.businessId])).rows[0].id as number;
    const secondLoc = (await pool.query("INSERT INTO locations (business_id,name) VALUES ($1,'North branch') RETURNING id", [business.businessId])).rows[0].id as number;
    const branchAccountant = await createStaff(business, "accountant", "Assigned Branch Accountant");
    const branchCalendar = await api(branchAccountant, "GET", `/api/finance/calendar?locationId=${firstLoc}`);
    assert.equal(branchCalendar.status, 200, JSON.stringify(branchCalendar.body));
    assert.equal(branchCalendar.body.canOpenPayroll, false);
    assert.equal((await api(branchAccountant, "GET", `/api/finance/calendar?locationId=${secondLoc}`)).status, 404);
    assert.equal((await api(branchAccountant, "GET", "/api/finance/forecasts?horizon=30")).status, 403);
    const balances = await api(business, "GET", "/api/finance/payment-account-balances");
    const shared = balances.body.rows.find((row: { name: string }) => row.name === "Shared cash");
    const bank = balances.body.rows.find((row: { name: string }) => row.name === "Branch bank");
    for (const account of [shared, bank]) {
      assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${account.id}`, { restrictedAmount: 0 })).status, 200);
    }
    await db.transaction(async (tx) => {
      const b = business.businessId;
      await postJournalEntry(tx, { businessId: b, entryDate: yesterday, sourceType: "sale", cashFlowCategory: "operating", lines: [
        { accountCode: "1040", debit: 10, locationId: secondLoc }, { accountId: bank.glAccountId, debit: 20, locationId: secondLoc },
        { accountCode: "4010", credit: 30, locationId: secondLoc }, { accountCode: "5010", debit: 20, locationId: secondLoc },
        { accountCode: "1050", credit: 20, locationId: secondLoc },
      ] });
      await postJournalEntry(tx, { businessId: b, entryDate: yesterday, sourceType: "purchase_receive", cashFlowCategory: "operating", lines: [
        { accountCode: "1050", debit: 5, locationId: secondLoc }, { accountCode: "2010", credit: 5, locationId: secondLoc },
      ] });
      await postJournalEntry(tx, { businessId: b, entryDate: yesterday, sourceType: "purchase_payment", cashFlowCategory: "operating", lines: [
        { accountCode: "2010", debit: 3, locationId: secondLoc }, { accountId: bank.glAccountId, credit: 3, locationId: secondLoc },
      ] });
      await postJournalEntry(tx, { businessId: b, entryDate: yesterday, sourceType: "payment_account_transfer", lines: [
        { accountId: bank.glAccountId, debit: 5, locationId: secondLoc }, { accountId: shared.glAccountId, credit: 5, locationId: firstLoc },
      ] });
    });
    const report = await api(business, "GET", `${path}?days=30`);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.workingCapital.operating, "98.00");
    assert.equal(report.body.workingCapital.workingCapital, "215.00");
    assert.ok(report.body.cycle.dimensions.every((row: { days: number | null }) => row.days !== null));
    assert.equal(report.body.runway.runwayMonths, null);
    const pools = report.body.liquidity.rows;
    const north = pools.find((row: { id: number | null }) => row.id === secondLoc);
    assert.equal(north.recorded, "22.00");
    assert.equal(north.receipts, "20.00");
    assert.equal(north.supplierPayments, "3.00");
    assert.equal(north.transfersIn, "5.00");
    assert.equal(pools.find((row: { id: number | null }) => row.id === firstLoc).transfersOut, "5.00");
    assert.equal(pools.find((row: { id: number | null }) => row.id === null).recorded, "95.00");

    const live = (await api(business, "GET", "/api/finance/forecasts?horizon=30")).body;
    for (const end of [yesterday, shiftDay(yesterday, -5), shiftDay(yesterday, -31)]) {
      const from = shiftDay(end, -29);
      const origin = shiftDay(from, -1);
      const cutoffAt = new Date(`${origin}T10:00:00Z`);
      await db.insert(cashForecastSnapshots).values({ businessId: business.businessId, createdBy: business.userId, requestId: crypto.randomUUID(),
        cutoffAt, originDate: origin, modelVersion: live.modelVersion, horizon: "30", forecast: { ...live, cutoffAt: cutoffAt.toISOString(), origin, from,
          to: end, opening: "100.00", ...projectCash("100.00", from, end, []) } });
    }
    const tested = await api(business, "GET", `${path}/backtest?days=30`);
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.equal(tested.body.windows.length, 2);
    assert.deepEqual(tested.body.models[0].closing, { samples: 60, mae: "0.28", bias: "-0.28", wapePercent: 0.28 });
    assert.deepEqual(tested.body.models[0].inflow, { samples: 60, mae: "0.33", bias: "-0.33", wapePercent: 100 });
    assert.deepEqual(tested.body.models[0].outflow, { samples: 60, mae: "0.05", bias: "-0.05", wapePercent: 100 });
    assert.equal((await api(otherOwner, "GET", `${path}/backtest?days=30`)).body.windows.length, 0);
  });

  it("uses cash timing, open orders and inventory evidence for read-only financial planning", async () => {
    const business = await createOwner(`planning-owner-${stamp}`);
    const path = "/api/finance/planning";
    const preview = `${path}/preview`;
    const { shiftDay } = await import("../modules/finance/finance.forecast.calculations.js");
    const { pool } = await import("../db/schema/index.js");
    const empty = await api(business, "POST", preview, { horizon: "7" });
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.immediateCapacity, null);
    assert.equal((await api(accountant, "POST", preview, {})).status, 403);
    const origin = empty.body.origin as string;
    const delivery = shiftDay(origin, 1);
    const payment = shiftDay(origin, 2);
    const receipt = shiftDay(origin, 3);
    const creditDate = shiftDay(origin, 4);
    assert.equal((await api(business, "POST", "/api/finance/activation", {
      entryDate: origin, accounts: [{ name: "Planning cash", type: "cash", openingBalance: 100 }],
    })).status, 201);
    const position = await api(business, "GET", "/api/finance/cash-position");
    const cashId = position.body.accounts.find((row: { recordedBalance: string }) => row.recordedBalance === "100.00").paymentAccountId;
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${cashId}`, { restrictedAmount: 0 })).status, 200);
    assert.equal((await api(business, "PUT", "/api/finance/cash-risk/policy", {
      reserveMethod: "fixed", reserveAmount: "30.00", reserveDays: null, horizon: "30", alertsEnabled: false, cooldownHours: 24,
    })).status, 200);
    assert.equal((await api(business, "POST", "/api/expense_templates", {
      title: "Planning rent", amount: 55, category_id: null, payment_method: "Cash", frequency: "monthly", start_date: payment,
    })).status, 201);
    assert.equal((await api(business, "POST", "/api/finance/journal-entries", {
      status: "posted", entryDate: receipt, lines: [{ accountCode: "1010", debit: 100 }, { accountCode: "4040", credit: 100 }],
    })).status, 201);

    const insertId = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows[0].id as number;
    const loc = await insertId("SELECT id FROM locations WHERE business_id=$1 ORDER BY id LIMIT 1", [business.businessId]);
    const otherLoc = await insertId("SELECT id FROM locations WHERE business_id=$1 ORDER BY id LIMIT 1", [otherOwner.businessId]);
    const product = await insertId("INSERT INTO products (business_id,name,status) VALUES ($1,'Planner Stock','active') RETURNING id", [business.businessId]);
    const variant = await insertId(`INSERT INTO product_variants (business_id, product_id, sku, selling_price, status, alert_quantity)
      VALUES ($1,$2,'PLAN-STOCK',200,'active',15) RETURNING id`, [business.businessId, product]);
    const stock = [business.businessId, variant, loc];
    await pool.query("INSERT INTO inventory_stock (business_id,variant_id,location_id,quantity) VALUES ($1,$2,$3,10)", stock);
    await pool.query(`INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,created_at)
      VALUES ($1,$2,$3,10,'adjustment','product_opening',now()-interval '150 days')`, stock);
    await pool.query(`INSERT INTO inventory_batches (business_id,variant_id,location_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES ($1,$2,$3,10,10,20,'planning-test')`, stock);
    const sale = await insertId(`INSERT INTO sales (business_id,location_id,status,channel,created_at,purchase_date)
      VALUES ($1,$2,'completed','pos',now()-interval '110 days',now()-interval '110 days') RETURNING id`, [business.businessId, loc]);
    await pool.query(`INSERT INTO sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
      VALUES ($1,$2,$3,1,200,20,200)`, [business.businessId, sale, variant]);
    const rate = await insertId(`INSERT INTO tax_rates (business_id,name,rate,is_inclusive,location_id)
      VALUES ($1,'Planning VAT',20,true,$2) RETURNING id`, [business.businessId, loc]);
    await pool.query("INSERT INTO product_taxes (product_id,tax_rate_id) VALUES ($1,$2)", [product, rate]);
    const supplier = await insertId("INSERT INTO suppliers (business_id,name) VALUES ($1,'Planning supplier') RETURNING id", [business.businessId]);
    const order = await insertId(`INSERT INTO purchases (business_id,location_id,supplier_id,currency,purchase_order_number,
      expected_delivery_date,subtotal,total_amount,due_amount) VALUES ($1,$2,$3,'BDT','PLANNING-PO',$4::date,5,5,5) RETURNING id`,
      [business.businessId, loc, supplier, delivery]);
    await pool.query(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
      VALUES ($1,$2,$3,1,0,5)`, [business.businessId, order, variant]);

    const inventory = await api(business, "GET", `${path}/stock?locationId=${loc}&search=PLAN-STOCK`);
    assert.equal(inventory.status, 200, JSON.stringify(inventory.body));
    assert.equal(inventory.body.suggestions[0].variantId, variant);
    assert.equal(inventory.body.recovery[0].classification, "dead_stock");
    assert.equal(inventory.body.recovery[0].carryingValue, "200.00");
    assert.equal((await api(business, "GET", `${path}/stock?locationId=${otherLoc}`)).status, 404);
    const request = { horizon: "7", currency: "BDT" };
    const comparison = await api(business, "POST", preview, { ...request, kind: "purchase", options: [
      { name: "Cash", payments: [{ date: origin, amount: "12.00" }] },
      { name: "Credit", payments: [{ date: origin, amount: "3.00" }, { date: creditDate, amount: "10.00" }] },
    ] });
    assert.equal(comparison.status, 200, JSON.stringify(comparison.body));
    assert.equal(comparison.body.immediateCapacity, "10.00");
    assert.equal(comparison.body.baseline.closingAvailable, "140.00");
    assert.ok(comparison.body.commitments.some((row: { id: string; date: string }) => row.id === `commitment:${order}` && row.date === delivery));
    assert.equal(comparison.body.options[0].firstReserveBreach, payment);
    assert.equal(comparison.body.options[0].fundingGap, "2.00");
    assert.equal(comparison.body.options[1].status, "within_model");
    assert.equal(comparison.body.options[1].costDifference, "1.00");

    const recovery = await api(business, "POST", preview, { ...request, clearance: {
      variantId: variant, locationId: loc, quantity: 2, unitPrice: "15", saleDate: delivery, collectionDate: creditDate, collectedPercent: 50,
    } });
    assert.equal(recovery.status, 200, JSON.stringify(recovery.body));
    assert.equal(recovery.body.recovery.quote.costReleased, 40);
    assert.equal(recovery.body.recovery.quote.grossProfit, -15);
    assert.equal(recovery.body.recovery.expectedCash, "15.00");
    assert.equal(recovery.body.recovery.cashForPlanning, "12.50");
    assert.equal(recovery.body.recovery.impact.daily.find((row: { date: string }) => row.date === creditDate).proceeds, "12.50");
    assert.equal(recovery.body.baseline.closingAvailable, "140.00");

    const reinvest = await api(business, "POST", preview, { ...request, kind: "reinvestment", options: [
      { name: "Hire", payments: [{ date: origin, amount: "11.00" }] },
    ], benefits: [{ date: creditDate, amount: "40.00", label: "Expected sales receipts" }] });
    assert.equal(reinvest.body.growth.netProfit, "0.00");
    assert.equal(reinvest.body.options[0].status, "breach");
    assert.equal(reinvest.body.options[0].withPotentialBenefits.closingAvailable, "169.00");
    const withdrawal = await api(business, "POST", preview, { ...request, kind: "withdrawal", options: [
      { name: "Owner withdrawal", payments: [{ date: origin, amount: "10.00" }] },
    ] });
    assert.equal(withdrawal.body.options[0].status, "within_model");
    assert.equal(withdrawal.body.growth.owner.returned, "0.00");
    assert.equal((await api(business, "POST", preview, { ...request, options: [{ name: "Invalid", payments: [{ date: origin, amount: "-1" }] }] })).status, 400);
    const balance = await api(business, "GET", "/api/finance/cash-position");
    assert.equal(balance.body.availableCash, "100.00");
    assert.equal((await pool.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3", stock)).rows[0].quantity, 10);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM sales WHERE business_id=$1", [business.businessId])).rows[0].count, 1);
  });

  it("compares live and saved scenarios without changing financial records", async () => {
    const business = await createOwner(`scenario-owner-${stamp}`);
    const path = "/api/finance/scenarios";
    const previewPath = `${path}/preview`;
    const { shiftDay } = await import("../modules/finance/finance.forecast.calculations.js");
    const { baselineAssumptions } = await import("../modules/finance/finance.scenario.calculations.js");
    const { pool } = await import("../db/schema/index.js");
    const empty = await api(business, "POST", previewPath, { horizon: "7" });
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.scenarios[0].closingCash, null);
    assert.deepEqual(empty.body.scenarios.map((row: { key: string }) => row.key), ["baseline", "optimistic", "pessimistic"]);
    assert.equal((await api(accountant, "POST", previewPath, { horizon: "7" })).status, 403);
    assert.equal((await api(cashier, "GET", path)).status, 403);

    const date = empty.body.origin as string;
    const expenseDate = shiftDay(date, 2);
    const recoveryDate = shiftDay(date, 3);
    const activation = await api(business, "POST", "/api/finance/activation", {
      entryDate: date, accounts: [{ name: "Scenario cash", type: "cash", openingBalance: 200 }],
    });
    assert.equal(activation.status, 201, JSON.stringify(activation.body));
    const positionPath = "/api/finance/cash-position";
    const position = await api(business, "GET", positionPath);
    const accountId = position.body.accounts.find((row: { recordedBalance: string }) => row.recordedBalance === "200.00").paymentAccountId;
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${accountId}`, { restrictedAmount: 20 })).status, 200);
    assert.equal((await api(business, "PUT", "/api/finance/cash-risk/policy", {
      reserveMethod: "fixed", reserveAmount: "100.00", reserveDays: null, horizon: "30", alertsEnabled: false, cooldownHours: 24,
    })).status, 200);
    assert.equal((await api(business, "POST", "/api/expense_templates", {
      title: "Scheduled rent", amount: 30, category_id: null, payment_method: "Cash", frequency: "monthly", start_date: expenseDate,
    })).status, 201);
    const operations = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM journal_entries WHERE business_id=$1) AS journals,
      (SELECT count(*) FROM expenses WHERE business_id=$1) AS expenses,
      (SELECT count(*) FROM purchases WHERE business_id=$1) AS purchases,
      (SELECT count(*) FROM sales WHERE business_id=$1) AS sales,
      (SELECT count(*) FROM notifications WHERE business_id=$1) AS notifications`, [business.businessId])).rows[0];
    const before = await operations();
    const beforePosition = (await api(business, "GET", positionPath)).body;
    const custom = { ...baselineAssumptions, movements: [
      { kind: "equipment", date: expenseDate, amount: "200", note: "New freezer" },
      { kind: "capital", date: recoveryDate, amount: "75", note: "Owner contribution" },
      { kind: "withdrawal", date: recoveryDate, amount: "10", note: "Owner draw" },
    ] };
    const payload = { horizon: "7", currency: "BDT", custom };
    const preview = await api(business, "POST", previewPath, payload);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const [baseline, optimistic, pessimistic, simulated] = preview.body.scenarios;
    assert.equal(baseline.closingCash, "150.00");
    assert.equal(optimistic.outflow, "30.00");
    assert.equal(pessimistic.outflow, "30.00");
    assert.equal(simulated.closingCash, "15.00");
    assert.equal(simulated.shortage.firstDate, expenseDate);
    assert.equal(simulated.shortage.firstRecoveryDate, recoveryDate);
    assert.equal(simulated.shortage.maxFundingGap, "50.00");
    assert.equal(simulated.reserve.firstBreachDate, expenseDate);
    assert.equal(simulated.reserve.maxFundingGap, "150.00");
    assert.equal(simulated.additionalCommitments, "210.00");
    assert.equal(simulated.daily.length, 7);
    assert.equal((await api(business, "GET", path)).body.rows.length, 0);
    assert.equal((await api(business, "POST", previewPath, { ...payload, currency: "USD" })).status, 409);
    assert.equal((await api(business, "POST", previewPath, { ...payload, custom: { ...custom, salesChangePercent: -101 } })).status, 400);
    assert.equal((await api(business, "POST", previewPath, { ...payload, custom: { ...custom, movements: [{ ...custom.movements[0]!, date: "2026-02-30" }] } })).status, 400);
    assert.equal((await api(business, "POST", previewPath, { ...payload, custom: { ...custom, movements: [{ ...custom.movements[0]!, amount: "-1" }] } })).status, 400);

    const saveInput = { horizon: "7", currency: "BDT", name: "Freezer plan", assumptions: custom, requestId: crypto.randomUUID() };
    const [saved, retried] = await Promise.all([api(business, "POST", path, saveInput), api(business, "POST", path, saveInput)]);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
    assert.equal(retried.body.id, saved.body.id);
    assert.equal((await api(business, "POST", path, { ...saveInput, name: "Other plan" })).status, 409);
    const list = await api(business, "GET", path);
    assert.deepEqual(list.body.rows.map((row: { id: number }) => row.id), [saved.body.id]);
    assert.equal((await api(otherOwner, "GET", path)).body.rows.length, 0);
    assert.equal((await api(otherOwner, "POST", previewPath, { horizon: "7", savedIds: [saved.body.id] })).status, 404);
    const replay = await api(business, "POST", previewPath, { horizon: "7", savedIds: [saved.body.id] });
    assert.equal(replay.body.scenarios.at(-1).label, "Freezer plan");
    assert.deepEqual(replay.body.scenarios.at(-1).daily, simulated.daily);
    assert.deepEqual(await operations(), before);
    assert.deepEqual((await api(business, "GET", positionPath)).body, beforePosition);

    await pool.query("UPDATE subscriptions SET current_period_end = now() - interval '1 day' WHERE business_id = $1", [business.businessId]);
    const expiredSave = await api(business, "POST", path, { ...saveInput, requestId: crypto.randomUUID() });
    assert.equal(expiredSave.status, 403);
    assert.equal(expiredSave.body.code, "TRIAL_EXPIRED");
    assert.equal((await api(business, "GET", path)).body.rows.length, 1);
  });

  it("assesses available cash risk, saves owner policies, and delivers cooldown-aware in-app alerts", async () => {
    const business = await createOwner(`cash-risk-${stamp}`);
    const path = "/api/finance/cash-risk";
    const alertsPath = "/api/notifications";
    const { shiftDay } = await import("../modules/finance/finance.forecast.calculations.js");
    const { runCashRiskSweep } = await import("../modules/finance/finance.cashRisk.service.js");
    const { pool } = await import("../db/schema/index.js");
    const empty = await api(business, "GET", path);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.shortage.maxFundingGap, null);
    assert.equal(empty.body.policy.alertsEnabled, false);
    const policy = { reserveMethod: "expense_days", reserveAmount: "150.00", reserveDays: 10, horizon: "7", alertsEnabled: false, cooldownHours: 24 };
    assert.equal((await api(cashier, "GET", path)).status, 403);
    assert.equal((await api(accountant, "PUT", `${path}/policy`, policy)).status, 403);
    assert.equal((await api({ ...otherOwner, businessId: business.businessId }, "GET", path)).status, 403);
    for (const reserveAmount of ["1e2", "0", "1.234", "plain text", "1000000000000.00"]) {
      assert.equal((await api(business, "PUT", `${path}/policy`, { ...policy, reserveAmount })).status, 400);
    }
    assert.equal((await api(business, "PUT", `${path}/policy`, { ...policy, reserveDays: 0 })).status, 400);
    const saved = await api(business, "PUT", `${path}/policy`, policy);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body, { ...policy, currency: "BDT" });
    assert.equal((await api(otherOwner, "GET", path)).body.policy.reserveMethod, "none");

    const date = empty.body.asOf as string;
    const rentDate = shiftDay(date, 2);
    const recoveryDate = shiftDay(date, 3);
    const activated = await api(business, "POST", "/api/finance/activation", {
      accounts: [{ name: "Risk cash", type: "cash", openingBalance: 100 }], entryDate: date,
    });
    assert.equal(activated.status, 201, JSON.stringify(activated.body));
    const beforeRestrictions = await api(business, "GET", "/api/finance/cash-position");
    const cashId = beforeRestrictions.body.accounts.find((entry: { recordedBalance: string }) => entry.recordedBalance === "100.00").paymentAccountId;
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${cashId}`, { restrictedAmount: 20 })).status, 200);
    const rent = await api(business, "POST", "/api/expense_templates", {
      title: "Cash risk rent", amount: 120, category_id: null, payment_method: "Cash", frequency: "monthly", start_date: rentDate,
    });
    assert.equal(rent.status, 201, JSON.stringify(rent.body));
    assert.equal((await api(business, "POST", "/api/finance/journal-entries", {
      status: "posted", entryDate: recoveryDate, lines: [{ accountCode: "1010", debit: 150 }, { accountCode: "4040", credit: 150 }],
    })).status, 201);
    const risk = await api(business, "GET", path);
    assert.equal(risk.status, 200, JSON.stringify(risk.body));
    assert.equal(risk.body.currentAvailable, "80.00");
    assert.equal(risk.body.shortage.firstDate, rentDate);
    assert.equal(risk.body.shortage.firstRecoveryDate, recoveryDate);
    assert.equal(risk.body.shortage.maxFundingGap, "40.00");
    assert.equal(risk.body.reserve.target, "50.00");
    assert.equal(risk.body.reserve.maxFundingGap, "90.00");
    assert.equal(risk.body.reserve.daysBelowReserve, 1);
    assert.equal(risk.body.obligations[0].title, "Cash risk rent");
    assert.ok(risk.body.recommendations.some((row: { code: string; reason: string }) => row.code === "fund_shortfall" && row.reason.includes("40.00")));

    const alerts = async (ctx: Ctx) => (await api(ctx, "GET", alertsPath)).body.data
      .filter((row: { kind: string }) => row.kind === "cash_flow_risk");
    await runCashRiskSweep();
    assert.equal((await alerts(business)).length, 0);
    assert.equal((await api(business, "PUT", `${path}/policy`, { ...policy, alertsEnabled: true })).status, 200);
    await Promise.all([runCashRiskSweep(), runCashRiskSweep()]);
    const firstAlerts = await alerts(business);
    assert.deepEqual(firstAlerts.map((row: { payload: { riskKind: string } }) => row.payload.riskKind).sort(), ["reserve", "shortage"]);
    assert.equal((await alerts(otherOwner)).length, 0);
    const staff = await createStaff(business, "accountant", "Risk Accountant");
    assert.equal((await alerts(staff)).length, 0);
    assert.notEqual((await api(staff, "POST", `${alertsPath}/read`, { ids: [firstAlerts[0].id] })).status, 200);
    const checkAgain = async () => {
      await pool.query("UPDATE cash_risk_policies SET next_check_at = now() - interval '1 minute' WHERE business_id = $1", [business.businessId]);
      await runCashRiskSweep();
    };
    await checkAgain();
    assert.equal((await alerts(business)).length, 2);
    await pool.query("UPDATE notifications SET created_at = now() - interval '25 hours' WHERE business_id = $1 AND kind = 'cash_flow_risk'", [business.businessId]);
    await checkAgain();
    assert.equal((await alerts(business)).length, 4);
    assert.equal((await api(business, "POST", `${alertsPath}/prefs`, { kind: "cash_flow_risk", muted: true })).status, 200);
    assert.equal((await alerts(business)).length, 0);
  });

  it("forecasts ledger and calendar movements, preserves snapshots, and compares only completed dates", async () => {
    const business = await createOwner(`cash-forecast-${stamp}`);
    const path = "/api/finance/forecasts";
    const empty = await api(business,"GET",`${path}?horizon=7`);
    assert.equal(empty.status,200,JSON.stringify(empty.body));
    assert.equal(empty.body.opening,null);
    assert.equal(empty.body.confidence.level,"unavailable");
    assert.equal((await api(cashier,"GET",path)).status,403);
    assert.equal((await api(accountant,"GET",path)).status,403);
    assert.equal((await api(business,"GET",`${path}?horizon=8`)).status,400);
    assert.equal((await api(business,"POST",`${path}/snapshots`,{ horizon:"7",requestId:crypto.randomUUID() })).status,409);

    const { shiftDay,projectCash } = await import("../modules/finance/finance.forecast.calculations.js");
    const { db } = await import("../db/schema/index.js");
    const { sales } = await import("../db/schema/sales.js");
    const { cashForecastSnapshots } = await import("../db/schema/cashForecastSnapshots.js");
    const { journalEntries } = await import("../db/schema/journalEntries.js");
    const { eq } = await import("drizzle-orm");
    const { postJournalEntry } = await import("../services/ledger.js");
    const origin = empty.body.origin as string;
    const tomorrow = shiftDay(origin,1);
    const activation = await api(business,"POST","/api/finance/activation",{
      accounts: [{ name:"Forecast cash",type:"cash",openingBalance:100 }], entryDate:shiftDay(origin,-80),
    });
    assert.equal(activation.status,201,JSON.stringify(activation.body));

    // Fixture history imitates original posting timestamps so the
    // rolling-origin model can distinguish when each receipt was known.
    await db.transaction(async (tx) => {
      for (let week=1; week<=8; week++) {
        const date = shiftDay(origin,1-week*7);
        const [sale] = await tx.insert(sales).values({
          businessId:business.businessId,finalTotal:10,saleDate:new Date(`${date}T08:00:00Z`),
        }).returning({ id:sales.id });
        const { entry } = await postJournalEntry(tx,{
          businessId:business.businessId,entryDate:date,sourceType:"sale",sourceId:sale!.id,cashFlowCategory:"operating",
          lines:[{ accountCode:"1010",debit:10,description:"Sale payment (cash)" },{ accountCode:"4010",credit:10 }],
        });
        await tx.update(journalEntries).set({ postedAt:new Date(`${date}T08:00:00Z`) }).where(eq(journalEntries.id,entry.id));
      }
    });
    const template = await api(business,"POST","/api/expense_templates",{
      title:"Forecast rent", amount:30,category_id:null, payment_method:"Cash",
      frequency:"monthly",start_date:tomorrow,
    });
    assert.equal(template.status,201,JSON.stringify(template.body));
    const manual = (date: string, amount: number) => api(business,"POST","/api/finance/journal-entries",{
      status:"posted",entryDate:date,lines:[{ accountCode:"1010",debit:amount },{ accountCode:"4040",credit:amount }],
    });
    assert.equal((await manual(tomorrow,5)).status,201);
    const preview = await api(business,"GET",`${path}?horizon=7`);
    assert.equal(preview.status,200,JSON.stringify(preview.body));
    assert.equal(preview.body.opening,"180.00");
    assert.equal(preview.body.daily.length,7);
    assert.deepEqual(preview.body.daily[0],{ date:tomorrow,opening:"180.00",inflow:"15.00",outflow:"30.00",net:"-15.00",closing:"165.00" });
    assert.ok(preview.body.events.some((row: { confidence: string }) => row.confidence==="recorded"));
    assert.equal(preview.body.monthly.at(-1).closing,preview.body.daily.at(-1).closing);

    const request = { horizon:"7",requestId:crypto.randomUUID() };
    const [saved,retry] = await Promise.all([api(business,"POST",`${path}/snapshots`,request),api(business,"POST",`${path}/snapshots`,request)]);
    assert.equal(saved.status,201,JSON.stringify(saved.body));
    assert.equal(retry.body.id,saved.body.id);
    const snapshotPath = `${path}/snapshots/${saved.body.id}`;
    assert.equal((await api(otherOwner,"GET",snapshotPath)).status,404);
    assert.equal((await api(business,"GET",`${snapshotPath}/comparison`)).body.status,"pending");
    assert.equal((await manual(origin,10)).status,201);
    assert.equal((await api(business,"GET",path)).body.opening,"190.00");
    const historical = await api(business,"GET",snapshotPath);
    assert.deepEqual(historical.body.forecast,saved.body.forecast);
    assert.equal((await api(business,"POST",`${path}/snapshots`,{ ...request,horizon:"30" })).status,409);

    const from = shiftDay(origin,-3);
    const historicalForecast = { ...saved.body.forecast,from,to:tomorrow,opening:"180.00",...projectCash("180.00",from,tomorrow,[]) };
    const [fixture] = await db.insert(cashForecastSnapshots).values({
      businessId:business.businessId,createdBy:business.userId,requestId:crypto.randomUUID(),cutoffAt:new Date(`${shiftDay(from,-1)}T12:00:00Z`),
      originDate:shiftDay(from,-1),horizon:"7",modelVersion:"cash-flow-v1",forecast:historicalForecast,
    }).returning({ id:cashForecastSnapshots.id });
    assert.equal((await manual(shiftDay(origin,-2),12)).status,201);
    const scored = await api(business,"GET",`${path}/snapshots/${fixture!.id}/comparison`);
    assert.equal(scored.status,200,JSON.stringify(scored.body));
    assert.equal(scored.body.status,"partial");
    assert.equal(scored.body.rows.length,3);
    assert.equal(scored.body.rows.at(-1).actualClosing,"192.00");
    assert.equal(scored.body.rows.at(-1).closingError,"-12.00");
    const backtest = await api(business,"GET",`${path}/backtest`);
    assert.equal(backtest.status,200,JSON.stringify(backtest.body));
    assert.ok(backtest.body.rows.length > 0);
  });

  it("isolates payment accounts, records opening evidence, maps receipts and reconciles idempotent transfers", async () => {
    const business = await createOwner(`payment-accounts-${stamp}`);
    const activation = await api(business, "POST", "/api/finance/activation", {
      accounts: [
        { name: "Primary bank", type: "bank", openingBalance: 125, evidence: { type: "statement", reference: "Statement A" } },
        { name: "Second bank", type: "bank", openingBalance: 75, evidence: { type: "statement", reference: "Statement B" } },
      ],
    });
    assert.equal(activation.status, 201, JSON.stringify(activation.body));
    const date = activation.body.openingEntry.entryDate;
    const balancesPath = "/api/finance/payment-account-balances";
    const initial = await api(business, "GET", balancesPath);
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    const primary = initial.body.rows.find((row: { name: string }) => row.name === "Primary bank");
    const secondary = initial.body.rows.find((row: { name: string }) => row.name === "Second bank");
    assert.notEqual(primary.glAccountId, secondary.glAccountId);
    assert.equal(primary.recordedBalance, "125.00");
    assert.equal(secondary.recordedBalance, "75.00");
    assert.equal(secondary.lastCheck.kind, "opening");
    assert.equal(secondary.lastCheck.evidenceReference, "Statement B");

    const inaccessible = await api(cashier, "GET", balancesPath);
    assert.equal(inaccessible.status, 403);
    const duplicateGl = await api(business, "POST", "/api/finance/payment-accounts", {
      name: "Duplicate", type: "bank", glAccountId: primary.glAccountId,
    });
    assert.equal(duplicateGl.status, 409);
    const wallet = await api(business, "POST", "/api/finance/payment-accounts", { name: "Wallet", type: "mfs" });
    assert.equal(wallet.status, 201);

    const mappingsPath = "/api/finance/payment-method-mappings";
    assert.equal((await api(otherOwner, "PUT", mappingsPath, { method: "card", paymentAccountId: secondary.id })).status, 404);
    assert.equal((await api(business, "PUT", mappingsPath, { method: " CARD ", paymentAccountId: secondary.id })).status, 200);
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${secondary.id}`, { isActive: false })).status, 409);
    const expense = await api(business, "POST", "/api/expenses", {
      title: "Mapped card expense", amount: 2, category_id: null, payment_method: "Card", expense_date: date,
    });
    assert.equal(expense.status, 201, JSON.stringify(expense.body));

    const transferPath = "/api/finance/account-transfers";
    const transfer = {
      requestId: crypto.randomUUID(), fromAccountId: primary.id, toAccountId: secondary.id,
      amount: 25.15, entryDate: date, reference: "Bank transfer reference",
    };
    assert.equal((await api(cashier, "POST", transferPath, transfer)).status, 403);
    const outcomes = await Promise.all([
      api(business, "POST", transferPath, transfer),
      api(business, "POST", transferPath, transfer),
    ]);
    assert.deepEqual(outcomes.map((result) => result.status).sort(), [200, 201], JSON.stringify(outcomes));
    assert.equal(outcomes[0]?.body.journalEntryId, outcomes[1]?.body.journalEntryId);
    assert.equal((await api(business, "POST", transferPath, { ...transfer, amount: 32 })).status, 409);

    const checkPath = `/api/finance/payment-accounts/${secondary.id}/reconciliations`;
    const evidence = { type: "statement", reference: "End of day statement" };
    const mismatch = await api(business, "POST", checkPath, { asOf: date, observedBalance: 100, evidence });
    assert.equal(mismatch.status, 201, JSON.stringify(mismatch.body));
    assert.equal(mismatch.body.recordedBalance, "98.15");
    assert.equal(mismatch.body.matched, false);
    const matched = await api(business, "POST", checkPath, { asOf: date, observedBalance: 98.15, evidence });
    assert.equal(matched.status, 201);
    assert.equal(matched.body.matched, true);
    assert.equal((await api(otherOwner, "GET", checkPath)).body.rows.length, 0);

    const journalId = outcomes[0]?.body.journalEntryId;
    const reversal = await api(business, "POST", `/api/finance/journal-entries/${journalId}/reverse`, {
      reason: "Transfer reversed in test", entryDate: date,
    });
    assert.equal(reversal.status, 201, JSON.stringify(reversal.body));
    const latest = await api(business, "GET", balancesPath);
    assert.equal(latest.body.rows.find((row: { id: number }) => row.id === secondary.id).recordedBalance, "73.00");
    const cashFlow = await api(business, "GET", `/api/finance/cash-flow?from=${date}&to=${date}`);
    assert.equal(cashFlow.body.totals.inflow, "200.00");
    assert.equal(cashFlow.body.totals.outflow, "2.00");
    assert.equal(cashFlow.body.reconciliation.closingBalance, "198.00");
    const balanceSheet = await api(business, "GET", "/api/finance/balance-sheet");
    assert.equal(balanceSheet.body.balanced, true);
    const actual = await api(business, "GET", `/api/finance/cash-flow/actual?from=${date}&to=${date}`);
    assert.equal(actual.status, 200, JSON.stringify(actual.body));
    assert.deepEqual(actual.body.report.totals, { inflow: "0.00", outflow: "2.00", net: "-2.00" });
    assert.deepEqual(actual.body.report.reconciliation, {
      openingBalance: "200.00", initialOpening: "200.00", closingBalance: "198.00", difference: "0.00",
    });
    const secondBank = actual.body.report.accounts.find((row: { paymentAccountId: number }) => row.paymentAccountId === secondary.id);
    assert.equal(secondBank.inflow, "25.15");
    assert.equal(secondBank.outflow, "27.15");
    const positionPath = "/api/finance/cash-position";
    const unreviewed = await api(business, "GET", positionPath);
    assert.equal(unreviewed.status, 200, JSON.stringify(unreviewed.body));
    assert.equal(unreviewed.body.recordedCash, "198.00");
    assert.equal(unreviewed.body.availableCash, null);
    assert.equal(unreviewed.body.accounts.find((row: { paymentAccountId: number }) => row.paymentAccountId === secondary.id).checkStatus, "ledger_changed");
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${primary.id}`, { restrictedAmount: 50 })).status, 200);
    assert.equal((await api(business, "PATCH", `/api/finance/payment-accounts/${secondary.id}`, { restrictedAmount: 0 })).status, 200);
    const reviewed = await api(business, "GET", positionPath);
    assert.equal(reviewed.body.availableCash, "148.00");
    assert.equal(reviewed.body.restrictedCash, "50.00");

    // A shared GL can exist in upgraded databases. Expose its value once
    // and keep both individual balances explicitly unresolved.
    const { pool } = await import("../db/schema/index.js");
    await pool.query(
      "INSERT INTO payment_accounts (business_id, name, type, gl_account_id) VALUES ($1, 'Legacy alias', 'bank', $2)",
      [business.businessId, primary.glAccountId],
    );
    const legacy = await api(business, "GET", balancesPath);
    assert.equal(legacy.body.rows.find((row: { id: number }) => row.id === primary.id).recordedBalance, null);
    assert.deepEqual(legacy.body.sharedGlBalances, [{ glAccountId: primary.glAccountId, recordedBalance: "125.00" }]);
    const shared = await api(business, "GET", positionPath);
    assert.equal(shared.body.recordedCash, "198.00");
    assert.equal(shared.body.availableCash, null);
    assert.equal(shared.body.accounts.filter((row: { glAccountId: number }) => row.glAccountId === primary.glAccountId).length, 1);
  });

  it("separates posted cash from clearing and checks coverage and access", async () => {
    const business = await createOwner(`cash-position-${stamp}`);
    const positionPath = "/api/finance/cash-position";
    const flowPath = "/api/finance/cash-flow/actual";
    const before = await api(business, "GET", positionPath);
    assert.equal(before.body.status, "unavailable");
    assert.equal(before.body.recordedCash, null);
    assert.equal((await api(cashier, "GET", positionPath)).status, 403);
    assert.equal((await api(cashier, "GET", flowPath)).status, 403);
    assert.equal((await api(business, "GET", `${flowPath}?from=2026-02-30&to=2026-03-04`)).status, 400);
    assert.equal((await api(business, "GET", `${flowPath}?from=2026-03-05&to=2026-03-04`)).status, 400);

    const activated = await api(business, "POST", "/api/finance/activation", {
      accounts: [{ name: "Operating cash", type: "cash", openingBalance: 100 }],
    });
    assert.equal(activated.status, 201, JSON.stringify(activated.body));
    const today = activated.body.openingEntry.entryDate;
    const post = (lines: object[]) => api(business, "POST", "/api/finance/journal-entries", {
      status: "posted", lines, entryDate: today,
    });
    assert.equal((await post([{ accountCode: "1048-SSL", debit: 40 }, { accountCode: "4010", credit: 40 }])).status, 201);
    // An existing manual cash-to-cash entry has no transfer source tag.
    assert.equal((await post([{ accountCode: "1020", debit: 20 }, { accountCode: "1010", credit: 20 }])).status, 201);
    assert.equal((await post([{ accountCode: "1010", debit: 10 }, { accountCode: "4010", credit: 10 }])).status, 201);
    const position = await api(business, "GET", positionPath);
    assert.equal(position.body.recordedCash, "110.00");
    assert.deepEqual(position.body.clearing.map((row: { netBalance: string }) => row.netBalance), ["40.00"]);
    assert.equal(position.body.availableCash, null);
    const actual = await api(business, "GET", `${flowPath}?from=2000-01-01&to=2100-01-01`);
    assert.equal(actual.status, 200, JSON.stringify(actual.body));
    assert.deepEqual(actual.body.report.totals, { inflow: "10.00", outflow: "0.00", net: "10.00" });
    assert.deepEqual(actual.body.report.quality, { startsBeforeLedger: true, endsAfterToday: true, unclassifiedEntries: 1 });
    assert.equal(actual.body.report.reconciliation.difference, "0.00");
    assert.equal((await api(business, "GET", `${flowPath}?from=2000-01-01&to=2000-01-02`)).body.report, null);
    assert.equal((await api(otherOwner, "GET", positionPath)).body.recordedCash, null);

    assert.equal((await post([{ accountCode: "1020", debit: 40 }, { accountCode: "1048-SSL", credit: 40 }])).status, 201);
    const settled = await api(business, "GET", positionPath);
    assert.equal(settled.body.recordedCash, "150.00");
    assert.deepEqual(settled.body.clearing, []);
    const settledFlow = await api(business, "GET", `${flowPath}?from=${today}&to=${today}`);
    assert.equal(settledFlow.body.report.totals.inflow, "50.00");
    assert.equal(settledFlow.body.report.reconciliation.closingBalance, "150.00");

    const { db } = await import("../db/schema/index.js");
    const { postJournalEntry, reverseEntry } = await import("../services/ledger.js");
    await db.transaction(async (tx) => {
      const { entry } = await postJournalEntry(tx, {
        businessId: business.businessId, entryDate: today, sourceType: "sslcommerz_payout", cashFlowCategory: "operating",
        lines: [{ accountCode: "1020", debit: 35 }, { accountCode: "1010", credit: 40 }, { accountCode: "5080", debit: 5 }],
      });
      await reverseEntry(tx, { businessId: business.businessId, entryId: entry.id, entryDate: today,
        actorUserId: business.userId, reason: "Correct settlement reconciliation" });
    });
    const reversed = await api(business, "GET", `${flowPath}?from=${today}&to=${today}`);
    assert.deepEqual(reversed.body.report.totals, { inflow: "55.00", outflow: "5.00", net: "50.00" });
    assert.equal(reversed.body.report.reconciliation.difference, "0.00");
  });

  it("activates: seeds CoA + payment accounts and posts a balanced opening entry", async () => {
    const res = await api(owner, "POST", "/api/finance/activation", {
      accounts: [
        { name: "Cash Drawer", type: "cash", openingBalance: 1000 },
        { name: "City Bank", type: "bank", openingBalance: 5000 },
      ],
      inventoryValue: 2000,
      receivablesTotal: 300,
      payablesTotal: 800,
      ownerCapital: 5000,
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.activated, true);
    openingEntryId = res.body.openingEntry.id;

    // Opening entry: DR 1000+5000+2000+300 = 8300; CR 800+5000+2500(plug) = 8300.
    const entry = await api(owner, "GET", `/api/finance/journal-entries/${openingEntryId}`);
    assert.equal(entry.status, 200);
    const lines = entry.body.lines as { debit: string; credit: string }[];
    const debits = lines.reduce((s, l) => s + Number(l.debit), 0);
    const credits = lines.reduce((s, l) => s + Number(l.credit), 0);
    assert.equal(debits, 8300);
    assert.equal(credits, 8300);

    // Chart of accounts seeded with system accounts.
    const accounts = await api(owner, "GET", "/api/finance/accounts");
    const codes = (accounts.body.rows as { code: string; isSystem: boolean }[]).map((a) => a.code);
    for (const expected of ["1010", "1020", "1040", "1050", "2010", "3010", "3030", "4010", "5010"]) {
      assert.ok(codes.includes(expected), `system account ${expected} missing`);
    }

    // Default payment accounts: the two provided + MFS auto-created.
    const paymentAccounts = await api(owner, "GET", "/api/finance/payment-accounts");
    const types = (paymentAccounts.body.rows as { type: string; isDefault: boolean }[])
      .filter((p) => p.isDefault)
      .map((p) => p.type)
      .sort();
    assert.deepEqual(types, ["bank", "cash", "mfs"]);

    // Trial balance balances; A = L + E holds.
    const tb = await api(owner, "GET", "/api/finance/trial-balance");
    assert.equal(tb.status, 200);
    assert.equal(tb.body.balanced, true);
    assert.equal(Number(tb.body.totalDebit), 8300);
    assert.equal(Number(tb.body.totalCredit), 8300);

    // Idempotent activation is rejected.
    const again = await api(owner, "POST", "/api/finance/activation", {
      accounts: [{ name: "X", type: "cash", openingBalance: 1 }],
      ownerCapital: 1,
    });
    assert.equal(again.status, 409);
  });

  it("enforces balanced entries and rejects ambiguous lines", async () => {
    const unbalanced = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "5030", debit: 100 },
        { accountCode: "1020", credit: 90 },
      ],
    });
    // 400 = zod balance refine, 409 = gateway balance check — both valid rejections.
    assert.ok([400, 409].includes(unbalanced.status));

    const both = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "5030", debit: 100, credit: 50 },
        { accountCode: "1020", credit: 100 },
      ],
    });
    assert.equal(both.status, 400);

    const neither = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "5030" },
        { accountCode: "1020", credit: 100 },
      ],
    });
    assert.equal(neither.status, 400);
  });

  let feeEntryId: number;

  it("posts a manual entry and reflects it in balances", async () => {
    const res = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      memo: "Bank charges",
      lines: [
        { accountCode: "5080", debit: 50 },
        { accountCode: "1020", credit: 50 },
      ],
    });
    assert.equal(res.status, 201);
    assert.match(res.body.entry.entryNo, /^JE-\d{4}-\d{6}$/);
    feeEntryId = res.body.entry.id;

    const balances = await api(owner, "GET", "/api/finance/accounts/balances");
    const byCode = new Map(
      (balances.body.rows as { code: string; balance: string }[]).map((r) => [r.code, r.balance]),
    );
    assert.equal(byCode.get("1020"), "4950.00");
    assert.equal(byCode.get("5080"), "50.00");
  });

  it("is idempotent per source event (service level)", async () => {
    const { postJournalEntry } = await import("../services/ledger.js");
    const { db } = await import("../db/schema/index.js");

    const run = () =>
      db.transaction((tx) =>
        postJournalEntry(tx, {
          businessId: owner.businessId,
          memo: "idempotency probe",
          sourceType: "adjustment",
          sourceId: 9_900_001,
          lines: [
            { accountCode: "1070", debit: 25 },
            { accountCode: "1020", credit: 25 },
          ],
        }),
      );

    const first = await run();
    assert.equal(first.reused, false);
    const second = await run();
    assert.equal(second.reused, true);
    assert.equal(second.entry.id, first.entry.id);
  });

  it("reverses a posted entry once and cancels its balances", async () => {
    const res = await api(accountant, "POST", `/api/finance/journal-entries/${feeEntryId}/reverse`, {
      reason: "Duplicate bank charge",
    });
    // Accountant has finance.journal.view/post but NOT finance.journal.reverse.
    assert.equal(res.status, 403);

    const ownerRes = await api(owner, "POST", `/api/finance/journal-entries/${feeEntryId}/reverse`, {
      reason: "Duplicate bank charge",
    });
    assert.equal(ownerRes.status, 201);

    const balances = await api(owner, "GET", "/api/finance/accounts/balances");
    const byCode = new Map(
      (balances.body.rows as { code: string; balance: string }[]).map((r) => [r.code, r.balance]),
    );
    // 5000 (opening) − 50 (fee) − 25 (idempotency probe) + 50 (reversal) = 4975.
    assert.equal(byCode.get("1020"), "4975.00");
    assert.equal(byCode.get("5080"), "0.00");

    const second = await api(owner, "POST", `/api/finance/journal-entries/${feeEntryId}/reverse`, {
      reason: "Again",
    });
    assert.equal(second.status, 409);
  });

  it("keeps drafts out of balances until posted and supports delete", async () => {
    const draft = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "draft",
      lines: [
        { accountCode: "5030", debit: 500 },
        { accountCode: "2010", credit: 500 },
      ],
    });
    assert.equal(draft.status, 201);
    const draftId = draft.body.entry.id as number;

    let tb = await api(owner, "GET", "/api/finance/trial-balance");
    const rentSection = (tb.body.sections as { type: string; accounts: { code: string }[] }[])
      .find((s) => s.type === "expense");
    assert.ok(!rentSection?.accounts.some((a) => a.code === "5030"));

    const posted = await api(owner, "POST", `/api/finance/journal-entries/${draftId}/post`);
    assert.equal(posted.status, 200);
    tb = await api(owner, "GET", "/api/finance/trial-balance");
    assert.equal(tb.body.balanced, true);
    const rentAfter = (tb.body.sections as { type: string; accounts: { code: string; debit: string }[] }[])
      .find((s) => s.type === "expense")
      ?.accounts.find((a) => a.code === "5030");
    assert.equal(rentAfter?.debit, "500.00");

    // A second draft is deletable.
    const draft2 = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "draft",
      lines: [
        { accountCode: "5040", debit: 10 },
        { accountCode: "1010", credit: 10 },
      ],
    });
    assert.equal(draft2.status, 201);
    const deleted = await api(owner, "DELETE", `/api/finance/journal-entries/${draft2.body.entry.id}`);
    assert.equal(deleted.status, 200);
    const gone = await api(owner, "GET", `/api/finance/journal-entries/${draft2.body.entry.id}`);
    assert.equal(gone.status, 404);
  });

  it("blocks posting into closed periods and allows it after reopening", async () => {
    const periods = await api(owner, "GET", "/api/finance/periods");
    assert.equal(periods.status, 200);
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    const current = (periods.body.rows as { id: number; periodStart: string; status: string }[]).find(
      (p) => p.periodStart === monthStart,
    );
    assert.ok(current, "current month period should exist after activation");

    const closed = await api(owner, "POST", `/api/finance/periods/${current.id}/close`);
    assert.equal(closed.status, 200);

    const blocked = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "5030", debit: 5 },
        { accountCode: "1010", credit: 5 },
      ],
    });
    assert.equal(blocked.status, 409);

    const reopened = await api(owner, "POST", `/api/finance/periods/${current.id}/reopen`);
    assert.equal(reopened.status, 200);
    const ok = await api(owner, "POST", "/api/finance/journal-entries", {
      status: "posted",
      lines: [
        { accountCode: "5030", debit: 5 },
        { accountCode: "1010", credit: 5 },
      ],
    });
    assert.equal(ok.status, 201);
  });

  it("enforces permissions: cashier blind, accountant cannot reverse or manage periods", async () => {
    const cashierStatus = await api(cashier, "GET", "/api/finance/status");
    assert.equal(cashierStatus.status, 403);

    const accountantEntries = await api(accountant, "GET", "/api/finance/journal-entries");
    assert.equal(accountantEntries.status, 200);

    const accountantActivate = await api(accountant, "POST", "/api/finance/activation", {
      accounts: [],
      ownerCapital: 1,
    });
    assert.equal(accountantActivate.status, 403);
  });

  it("isolates tenants on every finance endpoint", async () => {
    const foreignEntry = await api(otherOwner, "GET", `/api/finance/journal-entries/${openingEntryId}`);
    assert.equal(foreignEntry.status, 404);

    const foreignList = await api(otherOwner, "GET", "/api/finance/journal-entries");
    const foreignRows = foreignList.body.rows as unknown[];
    assert.ok(foreignRows.every(() => true));
    assert.equal(foreignRows.length, 0);

    const foreignReverse = await api(otherOwner, "POST", `/api/finance/journal-entries/${openingEntryId}/reverse`, {
      reason: "Cross-tenant attempt",
    });
    // 404 (entry not in this business) or 409 (their own ledger not yet
    // activated) — both safe, neither leaks the foreign entry.
    assert.ok([404, 409].includes(foreignReverse.status));
  });
});
