/**
 * Finance & Growth posting-hook integration tests (Stage 3).
 *
 * Verifies the operational flows post balanced entries to the double-entry
 * ledger through the real API surface, and that the books stay balanced:
 *   purchase receive + supplier payment → 1050/1045/2010/cash
 *   cash sale → 1010/4010/5010/1050
 *   partial due sale + collection → 1040
 *   refund with restock → 4020 + COGS/inventory reversal
 *   expense (paid) → mapped expense account / cash
 *   trial balance balances; A = L + E holds after every scenario
 *
 * Double-guarded like the other suites: runs ONLY with INTEGRATION_TESTS=1
 * AND DATABASE_URL pointing at ezpos_test (fail-closed).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("finance posting hooks integration", { skip: !runIntegration }, () => {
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

  let owner: Ctx;
  let variantId = 0;
  let supplierId = 0;
  let customerId = 0;

  /** GL balances by account code (posted entries only, all time). */
  async function balances(): Promise<Map<string, number>> {
    const res = await api(owner, "GET", "/api/finance/accounts/balances");
    assert.equal(res.status, 200);
    return new Map(
      (res.body.rows as { code: string; balance: string }[]).map((r) => [
        r.code,
        Number(r.balance),
      ]),
    );
  }

  async function assertBooksBalanced(): Promise<void> {
    const tb = await api(owner, "GET", "/api/finance/trial-balance");
    assert.equal(tb.status, 200);
    assert.equal(
      tb.body.balanced,
      true,
      `trial balance must balance (DR ${tb.body.totalDebit} vs CR ${tb.body.totalCredit})`,
    );
  }

  before(async () => {
    const email = `finhooks-owner-${stamp}@example.test`;
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Hooks Owner", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await (await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    })).json() as { accessToken: string; user: { id: number } };
    const biz = await (await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.accessToken}` },
      body: JSON.stringify({ name: `Hook Biz ${stamp}` }),
    })).json() as { business: { id: number } };
    owner = {
      token: login.accessToken,
      businessId: biz.business.id,
      userId: login.user.id,
      email,
    };
    const loc = await api(owner, "POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);

    // Product with opening stock: 500 units @ cost 40, sells at 100.
    const unit = await api(owner, "POST", "/api/product/unit", {
      unitName: `Pcs ${stamp}`,
      abbreviation: "Pcs",
    });
    const unitId = unit.body.data.value as number;
    const product = await api(owner, "POST", "/api/product", {
      name: `Hook Cola ${stamp}`,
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
          sku: `HOOK-${stamp}`,
          barcode: null,
          sellingPrice: 100,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `HB-${stamp}`,
          purchasePrice: 40,
          quantity: 500,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201);
    const list = await api(owner, "GET", "/api/products");
    const created = (list.body as { name: string; variants: { id: number }[] }[]).find(
      (p) => p.name === `Hook Cola ${stamp}`,
    );
    assert.ok(created);
    variantId = created.variants[0]!.id;

    const supplier = await api(owner, "POST", "/api/contacts/supplier", {
      supplierName: `Hook Supplier ${stamp}`,
      phone: "+8801710000001",
      email: null,
      address: null,
    });
    assert.equal(supplier.status, 201, JSON.stringify(supplier.body));
    supplierId = (supplier.body.data as { supplierId: number }).supplierId;

    const customer = await api(owner, "POST", "/api/customers", {
      name: "Hook Customer",
      phone: "1710000002",
    });
    assert.equal(customer.status, 201);
    customerId = customer.body.id ?? customer.body.data?.id;

    // Activate the ledger: cash 10000, inventory at opening value 20000,
    // owner capital 10000 → retained-earnings plug 12000.
    const activation = await api(owner, "POST", "/api/finance/activation", {
      accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 10000 }],
      inventoryValue: 20000,
      ownerCapital: 10000,
    });
    assert.equal(activation.status, 201, JSON.stringify(activation.body));
  });

  let firstSaleId = 0;

  it("posts a cash sale with revenue and COGS", async () => {
    const before = await balances();
    const sale = await api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 300, tendered: 300 }],
      discount: null,
      vatPercent: null,
      items: [{ variantId, quantity: 3, unitPrice: 100, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    firstSaleId = sale.body.data.sale.id;

    const after = await balances();
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), 300);
    // Revenue is credit-normal: its (debits − credits) balance goes negative.
    assert.equal((after.get("4010") ?? 0) - (before.get("4010") ?? 0), -300);
    // COGS at the blended batch cost (40/unit).
    assert.equal((after.get("5010") ?? 0) - (before.get("5010") ?? 0), 120);
    assert.equal((after.get("1050") ?? 0) - (before.get("1050") ?? 0), -120);
    await assertBooksBalanced();
  });

  it("nets a restocked refund against revenue, cash and COGS", async () => {
    const before = await balances();
    assert.ok(firstSaleId);
    const refund = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${firstSaleId}`,
      { reason: "customer_request", disposition: "restock" },
    );
    assert.equal(refund.status, 200, JSON.stringify(refund.body));

    const after = await balances();
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), -300);
    assert.equal((after.get("4020") ?? 0) - (before.get("4020") ?? 0), 300);
    // Restock returns the goods at cost: inventory up, COGS reversed.
    assert.equal((after.get("1050") ?? 0) - (before.get("1050") ?? 0), 120);
    assert.equal((after.get("5010") ?? 0) - (before.get("5010") ?? 0), -120);
    await assertBooksBalanced();
  });

  it("posts a partial due sale and its collection", async () => {
    const before = await balances();
    const sale = await api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId,
      payments: [
        { method: "cash", amount: 100, tendered: 100 },
        { method: "due", amount: 100 },
      ],
      discount: null,
      vatPercent: null,
      items: [{ variantId, quantity: 2, unitPrice: 100, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    let after = await balances();
    assert.equal((after.get("1040") ?? 0) - (before.get("1040") ?? 0), 100);
    assert.equal((after.get("5010") ?? 0) - (before.get("5010") ?? 0), 80);

    // Collect the due at the counter.
    const saleId = sale.body.data?.sale?.id;
    assert.ok(saleId);
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0,10);
    const calendar = `/api/finance/calendar?kind=receivable&from=${due}&to=${due}`;
    const schedule = await api(owner,"PATCH",`/api/finance/calendar/receivable/${saleId}/due-date`,
      { dueDate: due, evidence: "Agreed customer due date" });
    assert.equal(schedule.status, 200, JSON.stringify(schedule.body));
    const scheduled = await api(owner,"GET",calendar);
    assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
    assert.equal(scheduled.body.dated.find((event: { sourceId: number }) => event.sourceId===saleId).remaining, "100.00");
    const forecastCollection = async () => {
      const forecast = await api(owner,"GET","/api/finance/forecasts?horizon=7");
      assert.equal(forecast.status,200,JSON.stringify(forecast.body));
      return forecast.body.events.find((row: { id: string }) => row.id===`receivable:${saleId}`);
    };
    assert.equal((await forecastCollection()).amount,"100.00");
    const payment = await api(owner, "POST", "/api/due-management/customer-payment", {
      saleId,
      amount: 100,
      paymentMethod: "cash",
    });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    const reconciled = await api(owner,"GET",calendar);
    const event = reconciled.body.dated.find((row: { sourceId: number }) => row.sourceId===saleId);
    assert.equal(event.status, "settled");
    assert.equal(Number(event.remaining), 0);
    assert.equal(await forecastCollection(),undefined);
    after = await balances();
    assert.equal((after.get("1040") ?? 0) - (before.get("1040") ?? 0), 0);
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), 200);
    await assertBooksBalanced();
  });

  it("credits receivables before cash for a partial-tender sale return", async () => {
    const sale = await api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(), customerId,
      payments: [{ method: "cash", amount: 40, tendered: 40 }, { method: "due", amount: 60 }],
      discount: null, vatPercent: null,
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const before = await balances();
    const refund = await api(owner, "POST", `/api/sold_products/refunds_all/${sale.body.data.sale.id}`, {
      reason: "customer_request", disposition: "restock",
    });
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal(refund.body.receivableReduction, 60);
    assert.equal(refund.body.payoutAmount, 40);
    const after = await balances();
    assert.equal((after.get("1040") ?? 0) - (before.get("1040") ?? 0), -60);
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), -40);
    assert.equal((after.get("4020") ?? 0) - (before.get("4020") ?? 0), 100);
    await assertBooksBalanced();
  });

  it("posts purchase receive and supplier payment", async () => {
    const before = await balances();
    const purchase = await api(owner, "POST", "/api/purchases", {
      items: [{ variantId, quantity: 3, purchasePrice: 40, discount: 0, tax: 0 }],
      supplierId,
      purchaseDate: new Date().toISOString(),
      discount: 0,
      tax: 0,
      shippingCost: 0,
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));

    const itemsRes = await api(owner, "GET", "/api/purchases/items");
    assert.equal(itemsRes.status, 200);
    const purchaseItems = itemsRes.body as Array<{
      id: number;
      purchaseId: number;
      trackingType: string;
    }>;
    const purchaseRow = (await api(owner, "GET", "/api/due-management/suppliers"))
      .body as Array<{ purchaseId: number }>;
    const purchaseId = purchaseRow[0]!.purchaseId;
    const schedule = async () => {
      const result = await api(owner,"GET","/api/finance/calendar");
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.undated.filter((row: { source: string; sourceId: number }) => row.source==="purchase" && row.sourceId===purchaseId);
    };
    assert.deepEqual((await schedule()).map((row: { kind: string }) => row.kind), ["commitment"]);
    const receiveItems = purchaseItems
      .filter((item) => item.purchaseId === purchaseId)
      .map((item) => ({
        itemId: item.id,
        trackingType: item.trackingType,
        receiveNow: 3,
        unitCost: 40,
        sellingPrice: 100,
        batches: [],
        serialNumbers: [],
      }));
    const receive = await api(owner, "POST", "/api/purchases/receive", {
      purchaseId,
      items: receiveItems,
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(receive.status, 201, JSON.stringify(receive.body));
    assert.deepEqual((await schedule()).map((row: { kind: string; remaining: string }) => [row.kind,row.remaining]), [["payable","120.00"]]);

    let after = await balances();
    assert.equal((after.get("1050") ?? 0) - (before.get("1050") ?? 0), 120);
    // Payable is credit-normal: the balance goes negative while owed.
    assert.equal((after.get("2010") ?? 0) - (before.get("2010") ?? 0), -120);

    const request = {
      purchaseId,
      amount: 120,
      method: "cash",
      idempotencyKey: `ledger-supplier-payment-${purchaseId}`,
    };
    const [payment, retry] = await Promise.all([
      api(owner, "POST", "/api/due-management/supplier-payment", request),
      api(owner, "POST", "/api/due-management/supplier-payment", request),
    ]);
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.deepEqual(retry.body, payment.body);
    assert.deepEqual(await schedule(), []);
    after = await balances();
    assert.equal((after.get("2010") ?? 0) - (before.get("2010") ?? 0), 0);
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), -120);
    await assertBooksBalanced();
  });

  it("posts an expense with its initial settlement", async () => {
    const before = await balances();
    const expense = await api(owner, "POST", "/api/expenses", {
      title: `Utilities ${stamp}`,
      amount: 80,
      category_id: null,
      payment_method: "Cash",
      expense_date: new Date().toISOString().slice(0, 10),
    });
    assert.equal(expense.status, 201, JSON.stringify(expense.body));

    const after = await balances();
    assert.equal((after.get("5900") ?? 0) - (before.get("5900") ?? 0), 80);
    assert.equal((after.get("1010") ?? 0) - (before.get("1010") ?? 0), -80);
    await assertBooksBalanced();
  });

  it("keeps assets = liabilities + equity after every scenario", async () => {
    const tb = await api(owner, "GET", "/api/finance/trial-balance");
    const byType = new Map(
      (tb.body.sections as { type: string; totalDebit: string; totalCredit: string }[]).map(
        (s) => [s.type, { debit: Number(s.totalDebit), credit: Number(s.totalCredit) }],
      ),
    );
    // Fully-settled account types drop out of the sections — default to zero.
    const zero = { debit: 0, credit: 0 };
    const assets = byType.get("asset") ?? zero;
    const liabilities = byType.get("liability") ?? zero;
    const equity = byType.get("equity") ?? zero;
    const revenue = byType.get("revenue") ?? zero;
    const expenses = byType.get("expense") ?? zero;
    // Assets = Liabilities + (Equity + Revenue − Expenses)
    const lhs = assets.debit - assets.credit;
    const rhs =
      (liabilities.credit - liabilities.debit) +
      (equity.credit - equity.debit) +
      (revenue.credit - revenue.debit) -
      (expenses.debit - expenses.credit);
    assert.equal(lhs, rhs, `A=${lhs} must equal L+E+R−X=${rhs}`);
  });

  async function approveFinanceResponse(response: { status: number; body: any }) {
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.code, "FINANCIAL_APPROVAL_REQUIRED");
    const { opType, reviewKey, locationId } = response.body.details;
    const verified = await api(owner, "POST", "/api/manager-approval/verify", { pin: "395814", opType, payload: { reviewKey, locationId } });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    return verified.body.data.approvalToken;
  }

  it("matches an advance invoice against receipts and settles it with an approved supplier advance", async () => {
    assert.equal((await api(owner, "POST", "/api/manager-approval/pin", { pin: "395814" })).status, 200);
    const before = await balances();
    const payment = { supplierId, amount: 120, method: "bank_transfer", externalReference: "BANK-ADV-120",
      reason: "Deposit requested by supplier", requestId: crypto.randomUUID() };
    const advancePath = "/api/finance/supplier-advances";
    const approvalToken = await approveFinanceResponse(await api(owner, "POST", advancePath, payment));
    const created = await api(owner, "POST", advancePath, { ...payment, approvalToken });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const advanceId = created.body.data.id;
    const retry = await api(owner, "POST", advancePath, payment);
    assert.equal(retry.body.data.id, advanceId);
    const duplicate = await api(owner, "POST", advancePath, { ...payment, requestId: crypto.randomUUID(), externalReference: "bank-adv-120" });
    assert.equal(duplicate.status, 409);
    let after = await balances();
    assert.equal((after.get("1070") ?? 0) - (before.get("1070") ?? 0), 120);
    const purchase = await api(owner, "POST", "/api/purchases", {
      items: [{ variantId, quantity: 3, purchasePrice: 40, discount: 0, tax: 0 }], supplierId, purchaseDate: new Date().toISOString(),
      discount: 0, tax: 0, shippingCost: 0,
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));
    const [{ purchaseId }] = (await api(owner, "GET", "/api/due-management/suppliers")).body;
    const item = (await api(owner, "GET", "/api/purchases/items")).body.find((row: { purchaseId: number }) => row.purchaseId === purchaseId);
    assert.ok(item);
    const invoicePath = `/api/purchases/${purchaseId}/supplier-invoices`;
    const dueDate = new Date(Date.now()+3*86_400_000).toISOString().slice(0,10);
    const invoice = { invoiceNumber: "SUP-INV-120", invoiceDate: new Date().toISOString().slice(0, 10), invoicedTotal: 120,
      dueDate, dueDateEvidence: "Payment date on supplier invoice",
      lines: [{ purchaseItemId: item.id, quantity: 3, unitPrice: 40 }] };
    const entered = await api(owner, "POST", invoicePath, invoice);
    assert.equal(entered.status, 201, JSON.stringify(entered.body));
    assert.ok(entered.body.data.match.issues.some((issue: { code: string }) => issue.code === "quantity_over_verified_receipt"));
    assert.equal((await api(owner, "POST", invoicePath, { ...invoice, invoiceNumber: "sup-inv-120" })).status, 409);
    const receive = await api(owner, "POST", "/api/purchases/receive", { purchaseId, items: [{ itemId: item.id,
      trackingType: item.trackingType, receiveNow: 3, unitCost: 40, sellingPrice: 100, batches: [], serialNumbers: [] }],
      paymentAmount: 0, paymentMethod: "cash" });
    assert.equal(receive.status, 201, JSON.stringify(receive.body));
    const policy = await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: { requireReviewedInvoice: true } });
    assert.equal(policy.status, 200, JSON.stringify(policy.body));
    try {
      const path = `${advancePath}/${advanceId}/allocations`;
      const apply = { requestId: crypto.randomUUID(), purchaseId, amount: 120 };
      assert.equal((await api(owner, "POST", path, apply)).body.code, "SUPPLIER_INVOICE_REVIEW_REQUIRED");
      const review = await api(owner, "POST", `${invoicePath}/${entered.body.data.id}/review`, { reason: "Accepted goods match the invoice" });
      assert.equal(review.status, 200, JSON.stringify(review.body));
      assert.deepEqual(review.body.data.match.issues, []);
      const readPayable = async () => {
        const result = await api(owner,"GET",`/api/finance/calendar?kind=payable&from=${dueDate}&to=${dueDate}`);
        assert.equal(result.status,200,JSON.stringify(result.body));
        return result.body.dated.find((event: { sourceId: number }) => event.sourceId===purchaseId);
      };
      assert.equal((await readPayable()).remaining,"120.00");
      const forecastPayable = async () => {
        const forecast = await api(owner,"GET","/api/finance/forecasts?horizon=7");
        assert.equal(forecast.status,200,JSON.stringify(forecast.body));
        return forecast.body.events.find((row: { id: string }) => row.id===`payable:${purchaseId}`);
      };
      assert.equal((await forecastPayable()).amount,"120.00");
      const allocation = await api(owner, "POST", path, apply);
      assert.equal(allocation.status, 201, JSON.stringify(allocation.body));
      assert.equal((await readPayable()).status,"settled");
      assert.equal(await forecastPayable(),undefined);
      assert.equal((await api(owner, "POST", path, apply)).body.data.id, allocation.body.data.id);
      after = await balances();
      assert.equal((after.get("1070") ?? 0) - (before.get("1070") ?? 0), 0);
      assert.equal((after.get("2010") ?? 0) - (before.get("2010") ?? 0), 0);
      const reversePath = `${path}/${allocation.body.data.id}/reverse`;
      const reason = "Apply the deposit to a different invoice";
      const reversalToken = await approveFinanceResponse(await api(owner, "POST", reversePath, { reason }));
      assert.equal((await api(owner, "POST", reversePath, { reason, approvalToken: reversalToken })).status, 200);
      after = await balances();
      assert.equal((after.get("1070") ?? 0) - (before.get("1070") ?? 0), 120);
      assert.equal((after.get("2010") ?? 0) - (before.get("2010") ?? 0), -120);
    } finally {
      await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: null });
    }
    await assertBooksBalanced();
  });

  it("writes off only the approved receivable and restores it by reversal", async () => {
    assert.equal((await api(owner, "POST", "/api/manager-approval/pin", { pin: "395814" })).status, 200);
    const sale = await api(owner, "POST", "/api/sales", {
      saleDate: new Date().toISOString(), customerId, payments: [{ method: "due", amount: 100 }],
      discount: null, vatPercent: null, items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = sale.body.data.sale.id;
    const before = await balances();
    const path = `/api/due-management/sales/${saleId}/write-offs`;
    const request = { amount: 65, reason: "Approved collection closure", requestId: crypto.randomUUID() };
    const approvalToken = await approveFinanceResponse(await api(owner, "POST", path, request));
    const wrongAmount = await api(owner, "POST", path, { ...request, amount: 66, approvalToken });
    assert.equal(wrongAmount.status, 403);
    const writeOff = await api(owner, "POST", path, { ...request, approvalToken });
    assert.equal(writeOff.status, 201, JSON.stringify(writeOff.body));
    assert.equal((await api(owner, "POST", path, request)).body.data.id, writeOff.body.data.id);
    const tooMuch = await api(owner, "POST", "/api/due-management/customer-payment", { saleId, amount: 36, paymentMethod: "cash" });
    assert.equal(tooMuch.status, 400);
    const recorded = await api(owner, "GET", `/api/due-management/customers?search=${sale.body.data.sale.invoiceNumber}`);
    assert.equal(recorded.status, 200);
    assert.equal(recorded.body.find((row: { saleId: number }) => row.saleId === saleId)?.outstandingAmount, 35);
    const after = await balances();
    assert.equal((after.get("1040") ?? 0) - (before.get("1040") ?? 0), -65);
    const reversePath = `${path}/${writeOff.body.data.id}/reverse`;
    const reason = "Receivable reopened";
    const reversalToken = await approveFinanceResponse(await api(owner, "POST", reversePath, { reason }));
    assert.equal((await api(owner, "POST", reversePath, { reason, approvalToken: reversalToken })).status, 200);
    assert.equal((await balances()).get("1040"), before.get("1040"));
    await assertBooksBalanced();
  });

  it("requires expense evidence before settlement", async () => {
    assert.equal((await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: { expenseDocumentationAmount: 40 } })).status, 200);
    const expense = { amount: 50, title: "Documented expense", expense_date: new Date().toISOString().slice(0, 10),
      payment_method: "Cash", category_id: null };
    try {
      const blocked = await api(owner, "POST", "/api/expenses", expense);
      assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
      assert.equal(blocked.body.code, "EXPENSE_DOCUMENT_REQUIRED");
      const unpaid = await api(owner, "POST", "/api/expenses", { ...expense, record_as: "unpaid" });
      assert.equal(unpaid.status, 201, JSON.stringify(unpaid.body));
      const settlement = await api(owner, "POST", `/api/expenses/${unpaid.body.id}/payments`, { amount: 50, payment_method: "Cash" });
      assert.equal(settlement.body.code, "EXPENSE_DOCUMENT_REQUIRED");
    } finally {
      await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: null });
    }
  });

  it("binds credit and cash expense approvals to the authorized request", async () => {
    assert.equal((await api(owner, "POST", "/api/manager-approval/pin", { pin: "395814" })).status, 200);
    const customer = await api(owner, "POST", "/api/customers", {
      name: "Credit exception fixture", phone: `018${String(Date.now()).slice(-8)}`, creditLimit: 40,
    });
    assert.equal(customer.status, 201, JSON.stringify(customer.body));
    const policy = await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: {
      creditOverrideEnabled: true, cashExpenseApproval: true,
    } });
    assert.equal(policy.status, 200, JSON.stringify(policy.body));
    try {
      const request = { saleDate: new Date().toISOString(), customerId: customer.body.id, payments: [{ method: "due", amount: 100 }],
        discount: null, vatPercent: null, items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }], idempotencyKey: crypto.randomUUID() };
      const creditApprovalToken = await approveFinanceResponse(await api(owner, "POST", "/api/sales", request));
      const sale = await api(owner, "POST", "/api/sales", { ...request, creditApprovalToken });
      assert.equal(sale.status, 201, JSON.stringify(sale.body));
      assert.equal((await api(owner, "POST", "/api/sales", request)).body.data.sale.id, sale.body.data.sale.id);
      const expense = { amount: 35, title: "Cash expense with approval", expense_date: new Date().toISOString().slice(0, 10),
        payment_method: "Cash", category_id: null };
      const approvalToken = await approveFinanceResponse(await api(owner, "POST", "/api/expenses", expense));
      assert.equal((await api(owner, "POST", "/api/expenses", { ...expense, amount: 36, approvalToken })).status, 403);
      assert.equal((await api(owner, "POST", "/api/expenses", { ...expense, approvalToken })).status, 201);
    } finally {
      await api(owner, "PATCH", "/api/pos-settings", { financialLossPolicy: null });
    }
  });

  it("finds duplicate expense evidence and reads the other operational review views", async () => {
    const sameAmount = { amount: 73, category_id: null, payment_method: "Cash", expense_date: new Date().toISOString().slice(0, 10) };
    const first = await api(owner, "POST", "/api/expenses", { ...sameAmount, title: "Courier materials", reference_no: "INV-731" });
    const duplicate = await api(owner, "POST", "/api/expenses", { ...sameAmount, title: "Delivery boxes", reference_no: "inv-731" });
    const unrelated = await api(owner, "POST", "/api/expenses", { ...sameAmount, title: "Electrical repair", reference_no: "INV-732" });
    for (const expense of [first, duplicate, unrelated]) assert.equal(expense.status, 201, JSON.stringify(expense.body));
    const base = "/api/finance/operational-exceptions?view=";
    const report = await api(owner, "GET", `${base}expense_duplicates`);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.deepEqual(report.body.rows.map((row: { recordId: number; evidenceId: number; issue: string }) =>
      [row.recordId, row.evidenceId, row.issue]), [[duplicate.body.id, first.body.id, "matching_reference"]]);
    for (const view of ["purchase_receiving", "purchase_prices", "expense_register", "expense_documentation", "online_orders"]) {
      const result = await api(owner, "GET", `${base}${view}`);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(Array.isArray(result.body.rows));
    }
  });
});
