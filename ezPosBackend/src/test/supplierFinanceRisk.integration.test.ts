import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { runSupplierRiskSweep } from "../modules/procurement/supplierRisk.service.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("Supplier finance, dependency and issues", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let outsider: OwnerCtx;
  let buyer: OwnerCtx;
  let supplier: number;
  let alternative: number;
  let branch: number;
  let variantId: number;
  let today: string;
  let invoiceDate: string;
  let dueDate: string;
  let purchase: { id: number; itemId: number; number: string; total: number };
  let otherPurchase: typeof purchase;
  let returnId: number;

  async function insertId(text: string, values: unknown[]) {
    return (await client.query<{ id: number }>(text, values)).rows[0]!.id;
  }

  async function api(path: string, method = "GET", data?: unknown, ctx = owner, locationId?: number) {
    const response = await fetch(server.baseUrl + path, {
      method,
      headers: authHeaders(ctx, locationId ? { "X-Location-Id": String(locationId) } : {}),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function checked(path: string, method: string, payload: unknown, expected: number) {
    const response = await api(path, method, payload);
    assert.equal(response.status, expected, JSON.stringify(response.body));
    return response.body;
  }
  const root = () => `/api/procurement/suppliers/${supplier}`;

  async function order(supplierId: number, quantity: number, receive = true) {
    const body = await checked("/api/purchases", "POST", {
      supplierId, purchaseDate: `${invoiceDate}T12:00:00Z`, items: [{ variantId, quantity, purchasePrice: 1000 }],
    }, 201);
    const id: number = body.data.id;
    const itemId = (await client.query<{ id: number }>("SELECT id FROM purchase_items WHERE purchase_id=$1", [id])).rows[0]!.id;
    if (receive) await checked("/api/purchases/receive", "POST", {
      purchaseId: id, paymentAmount: 0, paymentMethod: "cash",
      items: [{ itemId, receiveNow: quantity, unitCost: 1000, sellingPrice: 1500, trackingType: "none", batches: [], serialNumbers: [] }],
    }, 201);
    return { id, itemId, number: body.data.purchaseOrderNumber as string, total: quantity * 1000 };
  }

  before(async () => {
    await client.connect();
    assert.equal((await client.query("SELECT current_database() AS name")).rows[0]?.name, "ezpos_test");
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Supplier finance owner");
    outsider = await createOwnerCtx(server.baseUrl, "Other supplier finance tenant");
    const employee = await createOwnerCtx(server.baseUrl, "Buyer employee home");
    const role = await insertId("INSERT INTO roles(business_id,name,slug) VALUES($1,'Purchasing reader','supplier-test-buyer') RETURNING id", [owner.businessId]);
    await client.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='purchases.view'", [role]);
    await client.query("INSERT INTO business_memberships(business_id,user_id,role_id) VALUES($1,$2,$3)", [owner.businessId, employee.userId, role]);
    await client.query(`INSERT INTO user_location_assignments(business_id,user_id,location_id)
      SELECT $1,$2,id FROM locations WHERE business_id=$1 AND is_default`, [owner.businessId, employee.userId]);
    buyer = { ...employee, businessId: owner.businessId };
    branch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Restricted branch') RETURNING id", [owner.businessId]);
    supplier = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Seventy percent supplier','active') RETURNING id", [owner.businessId]);
    alternative = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Backup supplier','active') RETURNING id", [owner.businessId]);
    const productId = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,'Supply risk fixture','active') RETURNING id", [owner.businessId]);
    variantId = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status,reorder_point) VALUES($1,$2,'SUP-RISK',1500,'active',10) RETURNING id",
      [owner.businessId, productId]);
    const { rows } = await client.query<{ today: string; invoiceDate: string; dueDate: string }>(`
      SELECT d::text AS today,(d-12)::text AS "invoiceDate",(d-3)::text AS "dueDate" FROM (SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date d) local
    `);
    ({ today, dueDate, invoiceDate } = rows[0]!);
    await checked("/api/finance/activation", "POST", {
      accounts: [{ name: "Cash drawer", type: "cash", openingBalance: 100000 }], inventoryValue: 0, ownerCapital: 100000,
    }, 201);
    purchase = await order(supplier, 75);
    otherPurchase = await order(alternative, 30);
    const invoices = `/api/purchases/${purchase.id}/supplier-invoices`;
    const invoice = await checked(invoices, "POST", {
      invoiceNumber: "SFIN-75", invoiceDate, invoicedTotal: 75000,
      lines: [{ purchaseItemId: purchase.itemId, quantity: 75, unitPrice: 1000 }],
    }, 201);
    const review = await checked(`${invoices}/${invoice.data.id}/review`, "POST", { reason: "Received items match this invoice" }, 200);
    assert.deepEqual(review.data.match.issues, []);
    await checked(`${invoices}/${invoice.data.id}/due-date`, "PUT", { dueDate, evidence: "Contractual due date printed on supplier invoice" }, 200);
    await checked("/api/due-management/supplier-payment", "POST", {
      purchaseId: purchase.id, amount: 25000, method: "cash", idempotencyKey: randomUUID(),
    }, 201);
    await checked("/api/purchase-return", "POST", {
      orderId: purchase.id, reason: "Supplier return credit", changedItems: [{ purchaseItemId: purchase.itemId, quantity: 5 }],
    }, 201);
    returnId = (await client.query<{ id: number }>("SELECT id FROM purchase_returns WHERE purchase_id=$1", [purchase.id])).rows[0]!.id;
    await checked(`${root()}/credit-limit`, "PUT", { amount: 60000, reason: "Documented supplier credit limit" }, 200);
    await client.query(`INSERT INTO supplier_commercial_terms(business_id,supplier_id,payment_term_days,advance_payment_percent,currency)
      VALUES($1,$2,30,10,'BDT')`, [owner.businessId, supplier]);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  it("reconciles ledger and attributed AP, ages the reviewed contractual payable, and calculates utilization", async () => {
    const result = await checked(`${root()}/finance`, "GET", undefined, 200);
    const ledger = await checked(`/api/due-management/supplier-ledger/${supplier}`, "GET", undefined, 200);
    assert.equal(result.data.balances[0].ledgerBalance, ledger.totals.closing);
    assert.equal(result.data.balances[0].net, 70000);
    assert.equal(result.data.balances[0].paid, 25000);
    assert.equal(result.data.balances[0].outstanding, 45000);
    assert.equal(result.data.attributedGeneralLedger, 45000);
    assert.deepEqual(result.data.aging, [{ bucket: "late_30", amount: 45000, count: 1 }]);
    assert.equal(result.data.orders[0].dueDate, dueDate);
    assert.equal(result.data.credit.utilization, 75);
    assert.equal(result.data.credit.available, 15000);
    assert.deepEqual(result.data.paymentTiming, { averageDays: 12, count: 1 });
    assert.deepEqual(result.data.terms, { paymentTermDays: 30, advancePaymentPercent: 10 });
    assert.equal((await api(`${root()}/finance`, "GET", undefined, outsider)).status, 404);
    assert.equal((await api(`${root()}/finance`, "GET", undefined, buyer)).status, 403);
    const other = await api(`${root()}/finance`, "GET", undefined, owner, branch);
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.deepEqual(other.body.data.balances, []);
    assert.equal(other.body.data.credit.exposure, 45000);
  });

  it("reports a 70% share, verifies an actual backup, and deduplicates permission-scoped alerts", async () => {
    const entry = {
      supplierCode: null, supplierName: null, supplierBarcode: null, availability: "available", availabilityCheckedOn: today, leadTimeDays: 3,
      notes: null, offers: [{ uomConversionId: null, minimumQuantity: null, orderIncrement: null, quotedPrice: 1000, quotedOn: today, validThrough: today }],
    };
    for (const id of [supplier, alternative]) {
      await checked(`/api/procurement/suppliers/${id}/products/${variantId}`, "POST", entry, 201);
      if (id === alternative) {
        await checked(`/api/procurement/suppliers/${id}/commercial-terms`, "PUT", { paymentTermDays: null, standardDeliveryFee: null,
          freeDeliveryMinimum: null, advancePaymentPercent: null, returnPolicy: null, servesCurrentLocation: true }, 200);
      }
    }
    await checked(`${root()}/risk/settings`, "PUT", { enabled: false, concentrationPercent: 60, creditWarningPercent: 70 }, 200);
    const data = (await checked(`${root()}/risk`, "GET", undefined, 200)).data;
    assert.equal(data.dependency.spend.share, 70);
    assert.equal(data.dependency.spend.topThreeShare, 100);
    assert.equal(data.dependency.variants[0].verifiedBackups, 1);
    assert.deepEqual(data.risks.map((item: { code: string }) => item.code).sort(),
      ["buyer_credit_utilization", "buyer_payment_overdue", "spend_concentration"]);
    const checks = await Promise.all([api(`${root()}/risk/check`, "POST"), api(`${root()}/risk/check`, "POST")]);
    assert.ok(checks.every((result) => result.status === 200), JSON.stringify(checks));
    assert.equal(checks.reduce((sum, result) => sum + result.body.data.created, 0), 3);
    const visible = await api("/api/notifications", "GET", undefined, buyer);
    assert.equal(visible.status, 200, JSON.stringify(visible.body));
    assert.deepEqual(visible.body.data.map((row: { kind: string }) => row.kind).filter((kind: string) => kind.startsWith("supplier_")), ["supplier_risk"]);
    assert.equal((await api(`${root()}/risk`, "GET", undefined, buyer, branch)).status, 403);
    await checked(`${root()}/risk/settings`, "PUT", { enabled: true, concentrationPercent: 60, creditWarningPercent: 70 }, 200);
    await Promise.all([runSupplierRiskSweep(owner.businessId), runSupplierRiskSweep(owner.businessId)]);
    const daily = await client.query<{ day: string; count: number }>(`
      SELECT last_evaluated_on::text AS day,
        (SELECT COUNT(*)::int FROM notifications n WHERE n.business_id=s.business_id AND n.kind LIKE 'supplier_%') AS count
      FROM supplier_risk_settings s WHERE s.business_id=$1`, [owner.businessId]);
    assert.deepEqual(daily.rows, [{ day: today, count: 3 }]);
  });

  it("tracks dispute history and a verified return credit without posting it twice", async () => {
    const input = { category: "missing_credit", requestId: randomUUID(), title: "Confirm return credit",
      evidence: "Supplier statement omits the return.", purchaseNumber: purchase.number };
    const created = await checked(`${root()}/issues`, "POST", input, 201);
    assert.equal((await checked(`${root()}/issues`, "POST", input, 200)).data.id, created.data.id);
    assert.equal((await api(`${root()}/issues`, "POST", { ...input, requestId: randomUUID(), purchaseNumber: otherPurchase.number })).status, 404);
    assert.equal((await api(`${root()}/issues`, "GET", undefined, buyer)).status, 403);
    const during = (await checked(`${root()}/finance`, "GET", undefined, 200)).data;
    assert.deepEqual(during.aging, [{ bucket: "disputed", amount: 45000, count: 1 }]);
    const event = `${root()}/issues/${created.data.id}/events`;
    await checked(event, "POST", { expectedVersion: 1, status: "in_review", cause: "supplier", note: "Reviewing documented return" }, 201);
    assert.equal((await api(event, "POST", { expectedVersion: 1, status: "in_review", note: "Stale change" })).status, 409);
    await checked(event, "POST", { expectedVersion: 2, status: "resolved", note: "Credit confirmed on supplier return",
      resolution: "supplier_credit", reference: { type: "purchase_return", id: returnId } }, 201);
    const history = (await checked(event, "GET", undefined, 200)).data.events;
    assert.deepEqual(history.map((row: { status: string }) => row.status), ["resolved", "in_review", "open"]);
    assert.deepEqual(history.map((row: { cause: string }) => row.cause), ["supplier", "supplier", "undetermined"]);
    const summary = (await checked(`${root()}/issues`, "GET", undefined, 200)).data.summary[0];
    assert.equal(summary.recovered, 5000);
    assert.equal(summary.cause, "supplier");
    const after = (await checked(`${root()}/finance`, "GET", undefined, 200)).data;
    assert.equal(after.balances[0].outstanding, 45000);
    assert.equal(after.attributedGeneralLedger, 45000);
    const duplicate = (await checked(`${root()}/issues`, "POST", { ...input, requestId: randomUUID() }, 201)).data.id;
    const duplicatePath = `${root()}/issues/${duplicate}/events`;
    await checked(duplicatePath, "POST", { expectedVersion: 1, status: "in_review", note: "Check same supplier credit" }, 201);
    assert.equal((await api(duplicatePath, "POST", { expectedVersion: 2, status: "resolved", note: "Attempt duplicate credit",
      resolution: "supplier_credit", reference: { type: "purchase_return", id: returnId } })).status, 409);
  });

  it("leaves multiply invoiced orders and pending orders outside reliable aging and credit exposure", async () => {
    await order(alternative, 10, false);
    const invoices = `/api/purchases/${otherPurchase.id}/supplier-invoices`;
    for (const number of [1, 2]) {
      await checked(invoices, "POST", { invoiceNumber: `SFIN-SPLIT-${number}`, invoiceDate, dueDate,
        dueDateEvidence: "Printed contract", invoicedTotal: 15000,
        lines: [{ purchaseItemId: otherPurchase.itemId, quantity: 15, unitPrice: 1000 }],
      }, 201);
    }
    const finance = (await checked(`/api/procurement/suppliers/${alternative}/finance`, "GET", undefined, 200)).data;
    assert.equal(finance.credit.exposure, 30000);
    assert.equal(finance.credit.pendingOrders, 10000);
    assert.equal(finance.aging.find((row: { bucket: string }) => row.bucket === "multiple_invoices").amount, 30000);
    assert.ok(!finance.aging.some((row: { bucket: string }) => row.bucket.startsWith("late_")));
  });
});
