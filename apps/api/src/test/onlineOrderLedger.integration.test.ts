/**
 * Flexible Business Operating Model — Phase 4 integration tests: online
 * orders now post to the same double-entry GL as POS sales.
 *
 * Covers: COD confirm → 1040 receivable posting; COD collection at delivery
 * → cash (net of gateway fee) + 5080 fee + 1040 settlement; prepaid
 * (mark-paid) → cash net of fee at the sale posting; books balanced on every
 * entry. Double-guarded like the other suites: plain `npm test` NEVER runs
 * this.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import {
  confirmOnlineOrder,
  createOnlineOrder,
  markOnlineOrderPaid,
} from "../modules/commerce/orders.service.js";
import { deliverOrder } from "../modules/commerce/fulfillment.service.js";
import { runSteadfastRefundReminderSweep } from "../modules/finance/steadfastCodRefundReminders.js";
import { createOwnerCtx } from "./helpers/fixtures.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("online order GL posting (Phase 4)", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;
  let counter = 0;

  before(async () => {
    const { default: pgDefault } = await import("pg");
    const client = new pgDefault.Client({
      connectionString: process.env.DATABASE_URL,
    });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    pg = client;
    await ensureTestTrial(client);
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await pg?.end();
  });

  interface OwnerCtx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }
  let owner: OwnerCtx;
  let variantId = 0;

  async function api(
    ctx: OwnerCtx,
    method: string,
    path: string,
    payload?: unknown,
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  /** Variant selling at 100 with one stocked batch costing 40/unit. */
  async function seedVariant(businessId: number, qty: number): Promise<number> {
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing (stock source)");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'none', 'active') RETURNING id`,
      [businessId, `GL Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 100, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SKU-GL-${Date.now()}-${(counter += 1)}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    await pg!.query(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, $4, 40, $5, $5)`,
      [businessId, variant.rows[0]!.id, location.id, `GLB-${Date.now()}`, qty],
    );
    return variant.rows[0]!.id as number;
  }

  /** Journal lines for one posted entry, joined to the COA codes. */
  async function entryLines(sourceType: string, sourceId: number) {
    const rows = (await pg!.query(
      `SELECT c.code, l.debit, l.credit
         FROM journal_entries je
         JOIN journal_entry_lines l ON l.entry_id = je.id
         JOIN chart_of_accounts c ON c.id = l.account_id
        WHERE je.business_id = $1 AND je.source_type = $2 AND je.source_id = $3
          AND je.status = 'posted'`,
      [owner.businessId, sourceType, sourceId],
    )).rows as { code: string; debit: string; credit: string }[];
    return rows.map((r) => ({
      code: r.code,
      debit: Number(r.debit),
      credit: Number(r.credit),
    }));
  }

  before(async () => {
    owner = (await createOwnerCtx(baseUrl, "Online GL Co")) as OwnerCtx;
    variantId = await seedVariant(owner.businessId, 20);
    // Activate the ledger (cash 10000, inventory at cost, capital plug).
    const activation = await api(owner, "POST", "/api/finance/activation", {
      accounts: [
        { name: "Cash Drawer", type: "cash", openingBalance: 10000 },
        { name: "Merchant Bank", type: "bank", openingBalance: 0 },
      ],
      inventoryValue: 800,
      ownerCapital: 10800,
    });
    assert.equal(
      activation.status,
      201,
      JSON.stringify(activation.body),
    );
  });

  it("posts a COD confirmation to 1040 receivable with revenue and COGS", async () => {
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: `GL-EXT-${Date.now()}-1`,
      locationId: null,
      customer: { name: "GL Customer", phone: "+8801700000001" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `gl-cod-${Date.now()}`,
      paymentMethod: "cod",
    });
    // COD confirm: payment ≠ fulfillment — the sale stays unpaid with the
    // full total on 1040 receivable.
    await confirmOnlineOrder(owner.businessId, order.saleId, {
      paymentMode: "cod",
    });

    const lines = await entryLines("sale", order.saleId);
    const revenue = lines.find((l) => l.code === "4010");
    const ar = lines.find((l) => l.code === "1040");
    const cogs = lines.find((l) => l.code === "5010");
    const inventory = lines.find((l) => l.code === "1050");
    assert.ok(revenue, "4010 revenue line posted");
    assert.equal(revenue.credit, 100);
    assert.ok(ar, "1040 receivable line posted for the COD residual");
    assert.equal(ar.debit, 100);
    assert.ok(cogs, "5010 COGS line posted");
    assert.equal(cogs.debit, 40);
    assert.ok(inventory, "1050 inventory credit posted");
    assert.equal(inventory.credit, 40);

    const debits = lines.reduce((s, l) => s + l.debit, 0);
    const credits = lines.reduce((s, l) => s + l.credit, 0);
    assert.equal(Math.round(debits * 100), Math.round(credits * 100));
  });

  it("imports Steadfast Excel and CSV reports and posts matched COD remittances once", async () => {
    // The reconciliation check reads advanced profitability reports.
    await selectTestBillingPlan(pg!, owner.businessId, { advancedReports: true });
    const path = "/api/finance/steadfast-payouts";
    const importCsv = (kind: "settlement" | "deposit", csv: string, target = path) =>
      api(owner, "POST", `${target}/imports`, { kind, filename: `${kind}.csv`, csv });
    const nativeReport = (body: Uint8Array<ArrayBuffer>, options: Record<string, string>, mapping?: object) => {
      const params = new URLSearchParams(options);
      if (mapping) params.set("mapping", JSON.stringify(mapping));
      return fetch(`${baseUrl}${path}/native-settlement?${params}`, {
        method: "POST", body, headers: {
          "Content-Type": "application/octet-stream", Authorization: `Bearer ${owner.token}`,
          "X-Business-Id": String(owner.businessId),
        },
      });
    };
    const statementHeader = "payout_reference,consignment_id,merchant_invoice,cod_bdt,fee_bdt,currency";
    const depositHeader = "payout_reference,deposit_reference,amount_bdt,deposit_date,currency";
    const makeShipment = async (suffix: string, consignmentId: string, delivered: boolean) => {
      const order = await createOnlineOrder({
        businessId: owner.businessId, channel: "custom_storefront", integrationId: null, locationId: null,
        externalOrderId: `COD-${suffix}-${Date.now()}`, customer: { name: "COD recipient" },
        lines: [{ variantId, quantity: 1 }], idempotencyKey: `sfc-remit-${suffix}-${Date.now()}`, paymentMethod: "cod",
      });
      await confirmOnlineOrder(owner.businessId, order.saleId, { paymentMode: "cod" });
      const invoice = `EZ-${owner.businessId}-${order.saleId}-${suffix}`;
      await pg!.query(
        `INSERT INTO sale_shipments
          (business_id, sale_id, courier_name, shipment_date, status, courier_provider, courier_booking_state,
           courier_invoice, courier_consignment_id, courier_cod_amount, courier_status)
         VALUES ($1, $2, 'Steadfast', now(), 'in_transit', 'steadfast', 'booked', $3, $4, 100, 'pending')`,
        [owner.businessId, order.saleId, invoice, consignmentId],
      );
      await pg!.query("UPDATE sales SET fulfillment_status = 'shipped' WHERE id = $1", [order.saleId]);
      if (delivered) await deliverOrder(owner.businessId, order.saleId, null);
      return { id: order.saleId, invoice, consignmentId };
    };
    const first = await makeShipment("a", "101", true);
    const second = await makeShipment("b", "102", false);
    const collected = await makeShipment("c", "103", true);
    const collectedAfterApproval = await makeShipment("d", "104", true);
    const fullyCollected = await makeShipment("e", "105", true);
    await deliverOrder(owner.businessId, collected.id, null, { codCollected: true });
    await deliverOrder(owner.businessId, fullyCollected.id, null, { codCollected: true, codMethod: "card", codGatewayFee: 3 });
    const manualSources = async (saleId: number) => (await pg!.query(
      `SELECT p.id AS payment_id, j.id AS journal_id FROM sale_payments p JOIN journal_entries j
        ON j.business_id = p.business_id AND j.source_type = 'sale_due_collection' AND j.source_id = p.id
        WHERE p.sale_id = $1 ORDER BY p.id`, [saleId],
    )).rows;
    const reverse = (id: number) => api(owner, "POST", `/api/finance/journal-entries/${id}/reverse`, { reason: "Test reversal" });
    assert.equal((await reverse((await manualSources(collected.id))[0]!.journal_id)).status, 201);
    const row = (ref: string, order: typeof first, gross: number, fee: number) =>
      `${ref},${order.consignmentId},${order.invoice},${gross},${fee},BDT`;
    const statement = [statementHeader, row("SFC-001", first, 100, 12), row("SFC-001", second, 100, 18)].join("\n");
    const { default: ExcelJS } = await import("exceljs-community");
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Summary").addRow(["Merchant payout report"]);
    const detailSheet = workbook.addWorksheet("Consignments");
    const headers = ["Payment ID", "Consignment ID", "Invoice", "COD Amount (৳)", "Delivery Charge", "COD Charge", "Net Amount", "Recipient"];
    detailSheet.addRows([
      ["Steadfast payout report"], headers,
      ["SFC-001", Number(first.consignmentId), first.invoice, "৳100.00", 10, 2, 88, "unrelated recipient data"],
      ["SFC-001", second.consignmentId, second.invoice, 100, 15, 3, 82],
      ["Totals", "", "", 200, 25, 5, 170],
    ]);
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
    const options = { filename: "Steadfast.xlsx", worksheet: detailSheet.name, headerRow: "2", lastRow: "4" };
    const preview = await nativeReport(bytes, options);
    assert.equal(preview.status, 200, await preview.clone().text());
    const previewData = await preview.json();
    assert.deepEqual(previewData.worksheets, ["Summary", "Consignments"]);
    assert.deepEqual(previewData.headers, headers);
    const mapping = {
      payout: headers[0], consignment: headers[1], invoice: headers[2], gross: headers[3],
      deliveryFee: headers[4], codFee: headers[5], net: headers[6],
    };
    assert.deepEqual(previewData.suggestedMapping, mapping);
    assert.equal((await nativeReport(bytes, { ...options, worksheet: "Missing" }, mapping)).status, 400);
    assert.equal((await nativeReport(bytes, options, { ...mapping, fee: headers[4] })).status, 400);
    const incompleteFees = await nativeReport(bytes, options, { ...mapping, codFee: undefined });
    assert.equal(incompleteFees.status, 400);
    assert.match((await incompleteFees.json()).message, /row 3.*inconsistent/);
    assert.equal((await nativeReport(bytes, options, mapping)).status, 201);
    const replay = await nativeReport(bytes, options, mapping);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    assert.equal((await importCsv("settlement", statement)).body.unchangedPayouts, 1);
    const original = await pg!.query(
      "SELECT csv_text FROM sslcommerz_payout_imports WHERE business_id = $1 AND provider = 'steadfast' AND filename = $2",
      [owner.businessId, options.filename],
    );
    assert.equal(original.rows.length, 1);
    assert.doesNotMatch(original.rows[0]!.csv_text, /Recipient|unrelated recipient data|Totals/);
    const list = async () => (await api(owner, "GET", path)).body.rows as Array<{ id: number; reference: string }>;
    const [payout] = await list();
    assert.ok(payout);
    const payoutPath = `${path}/${payout.id}`;
    const detail = async () => (await api(owner, "GET", payoutPath)).body;
    const approval = (approved = true) => api(owner, "POST", `${payoutPath}/approval`, { approved });
    assert.equal((await detail()).lines[1].matchStatus, "order_not_delivered");
    assert.equal((await api(owner, "GET", `/api/finance/sslcommerz-payouts/${payout.id}`)).status, 404);
    const { rows: [dates] } = await pg!.query(
      "SELECT entry_date::text AS first, (entry_date + 1)::text AS second, id AS journal_id FROM journal_entries WHERE source_type = 'sale' AND source_id = $1",
      [first.id],
    );
    const bankRow = (reference: string, amount: number, date: string, payoutRef = "SFC-001") =>
      `${payoutRef},${reference},${amount},${date},BDT`;
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("BAD", 0, dates.first)}`)).status, 400);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("BANK-001", 90, dates.first)}`)).status, 201);
    assert.equal((await approval()).status, 409);
    await deliverOrder(owner.businessId, second.id, null);
    const rematched = await api(owner, "POST", `${payoutPath}/rematch`);
    assert.equal(rematched.body.status, "partial_deposit");
    assert.equal((await approval()).status, 409);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("BANK-002", 80, dates.second)}`)).status, 201);
    assert.equal((await detail()).expectedPoisha, 17000);
    assert.equal((await detail()).feesPoisha, 3000);

    const exceptions = [statementHeader,
      row("SFC-OTHER", first, 100, 12),
      row("SFC-OTHER", collected, 100, 18),
      row("SFC-OTHER", { ...second, consignmentId: "111" }, 100, 18),
    ].join("\n");
    assert.equal((await importCsv("settlement", exceptions)).status, 201);
    const other = (await list()).find(({ reference }) => reference === "SFC-OTHER")!;
    const review = (await api(owner, "GET", `${path}/${other.id}`)).body;
    assert.equal(review.status, "review");
    assert.deepEqual(review.lines.map(({ matchStatus }: { matchStatus: string }) => matchStatus), ["duplicate", "unverified_collection", "missing"]);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("BANK-001", 90, dates.first, "SFC-OTHER")}`)).status, 409);

    const accounts = await api(owner, "GET", `${path}/posting-accounts`);
    const deposits = (await detail()).deposits.map(({ id }: { id: number }) => ({ depositId: id, bankAccountId: accounts.body[0].id }));
    const post = () => api(owner, "POST", `${payoutPath}/post`, { deposits });
    assert.equal((await post()).status, 409);
    assert.equal((await approval()).status, 200);
    assert.equal((await approval(false)).status, 200);
    assert.equal((await approval()).status, 200);
    const posts = await Promise.all([post(), post()]);
    assert.ok(posts.every(({ status }) => status === 200), JSON.stringify(posts));
    const posted = posts[0]!.body;
    assert.equal(posted.postedJournalId, posts[1]!.body.postedJournalId);
    assert.deepEqual((await entryLines("steadfast_payout", payout.id)).map(({ code, debit, credit }) =>
      [code.startsWith("102") ? "bank" : code, debit, credit]).sort(), [
      ["1040", 0, 200], ["1048-SFC", 80, 0], ["5060", 30, 0], ["bank", 90, 0],
    ].sort());
    const secondDeposit = await entryLines("steadfast_payout_deposit", deposits[1].depositId);
    assert.deepEqual(secondDeposit.find(({ code }) => code === "1048-SFC"), { code: "1048-SFC", debit: 0, credit: 80 });
    const { rows: orders } = await pg!.query(
      `SELECT s.payment_status, s.due_amount, p.payment_method, p.amount, p.reference, sh.shipping_cost
        FROM sales s JOIN sale_payments p ON p.sale_id = s.id JOIN sale_shipments sh ON sh.sale_id = s.id
        WHERE s.id IN ($1, $2) ORDER BY s.id`, [first.id, second.id],
    );
    assert.deepEqual(orders.map((order) => [order.payment_status, Number(order.due_amount), order.payment_method,
      Number(order.amount), order.reference, Number(order.shipping_cost)]), [
      ["paid", 0, "steadfast", 100, first.consignmentId, 12], ["paid", 0, "steadfast", 100, second.consignmentId, 18],
    ]);
    assert.equal((await reverse(posted.postedJournalId)).status, 409);
    assert.equal((await reverse(dates.journal_id)).status, 409);
    assert.equal((await approval(false)).status, 409);

    const changedRef = "SFC-CHANGED";
    const csv = new TextEncoder().encode([
      "\uFEFFParcel ID,Merchant Invoice,Gross COD,Net COD,Currency",
      `${collectedAfterApproval.consignmentId},${collectedAfterApproval.invoice},Tk 100.00,90.00,Taka`,
      `${fullyCollected.consignmentId},${fullyCollected.invoice},100,82,BDT`,
    ].join("\r\n"));
    const csvPreview = await nativeReport(csv, { filename: "payout.csv" });
    assert.equal(csvPreview.status, 200);
    const csvMapping = (await csvPreview.json()).suggestedMapping;
    assert.deepEqual(csvMapping, {
      consignment: "Parcel ID", invoice: "Merchant Invoice", gross: "Gross COD", net: "Net COD", currency: "Currency",
    });
    assert.equal((await nativeReport(csv, { filename: "payout.csv" }, csvMapping)).status, 400);
    assert.equal((await nativeReport(csv, { filename: "payout.csv", payoutReference: changedRef }, csvMapping)).status, 201);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("BANK-003", 172, dates.second, changedRef)}`)).status, 201);
    const changed = (await list()).find(({ reference }) => reference === changedRef)!;
    const changedPath = `${path}/${changed.id}`;
    assert.equal((await api(owner, "GET", changedPath)).body.feesPoisha, 2800);
    const [fullPayment] = await manualSources(fullyCollected.id);
    assert.deepEqual((await api(owner, "GET", changedPath)).body.lines[1].manualCollections, [{
      paymentId: fullPayment!.payment_id, journalId: fullPayment!.journal_id, grossPoisha: 10000,
    }]);
    assert.equal((await api(owner, "POST", `${changedPath}/approval`, { approved: true })).status, 200);
    await deliverOrder(owner.businessId, collectedAfterApproval.id, null, { codCollected: true, codAmount: 40, codGatewayFee: 2 });
    const [partialPayment] = await manualSources(collectedAfterApproval.id);
    // Model a collection recorded after the actual bank credit's statement date.
    await pg!.query("UPDATE journal_entries SET entry_date = $2::date + 1 WHERE id = $1", [partialPayment!.journal_id, dates.second]);
    const postChanged = () => api(owner, "POST", `${changedPath}/post`, { bankAccountId: accounts.body[0].id });
    assert.equal((await postChanged()).status, 409);
    assert.deepEqual(await entryLines("steadfast_payout", changed.id), []);
    assert.equal((await api(owner, "POST", `${changedPath}/approval`, { approved: false })).status, 200);
    const changedMatch = await api(owner, "POST", `${changedPath}/rematch`);
    assert.equal(changedMatch.body.lines[0].matchStatus, "matched");
    assert.equal(changedMatch.body.lines[0].manualCollections[0].grossPoisha, 4000);
    assert.equal((await api(owner, "POST", `${changedPath}/approval`, { approved: true })).status, 200);
    const changedPosts = await Promise.all([postChanged(), postChanged()]);
    assert.ok(changedPosts.every(({ status }) => status === 200), JSON.stringify(changedPosts));
    assert.equal(changedPosts[0]!.body.reclassificationJournal.id, changedPosts[1]!.body.reclassificationJournal.id);
    const postingLines = await entryLines("steadfast_payout", changed.id);
    assert.deepEqual(postingLines.find(({ code }) => code === "1040"), { code: "1040", debit: 0, credit: 60 });
    assert.deepEqual(postingLines.find(({ code }) => code === "5060"), { code: "5060", debit: 28, credit: 0 });
    assert.deepEqual(postingLines.find(({ code }) => code === "5080"), { code: "5080", debit: 0, credit: 3 });
    const bankLines = postingLines.filter(({ code }) => code.startsWith("1020"));
    assert.equal(new Set(bankLines.map(({ code }) => code)).size, 1, "credit the account that already recorded the original COD");
    assert.equal(bankLines.reduce((total, line) => total + line.debit - line.credit, 0), 75);
    const deferred = await entryLines("steadfast_payout_reclassification", changed.id);
    assert.deepEqual(deferred.find(({ code }) => code === "1048-SFC"), { code: "1048-SFC", debit: 40, credit: 0 });
    assert.deepEqual(deferred.find(({ code }) => code === "5080"), { code: "5080", debit: 0, credit: 2 });
    const { rows: linkedPayments } = await pg!.query(
      `SELECT id, sale_id, payment_method, amount, gateway_fee, steadfast_reconciled_line_id FROM sale_payments
        WHERE sale_id IN ($1, $2) ORDER BY sale_id, id`, [collectedAfterApproval.id, fullyCollected.id],
    );
    assert.deepEqual(linkedPayments.map((payment) => [payment.sale_id, payment.payment_method, Number(payment.amount), Number(payment.gateway_fee)]), [
      [collectedAfterApproval.id, "cash", 40, 2], [collectedAfterApproval.id, "steadfast", 60, 0], [fullyCollected.id, "card", 100, 3],
    ]);
    assert.equal(linkedPayments[0]!.steadfast_reconciled_line_id, changedMatch.body.lines[0].id);
    assert.equal(linkedPayments[2]!.steadfast_reconciled_line_id, changedMatch.body.lines[1].id);
    assert.equal((await reverse(fullPayment!.journal_id)).status, 409);
    assert.equal((await reverse(changedPosts[0]!.body.reclassificationJournal.id)).status, 409);
    const { rows: paymentEvents } = await pg!.query(
      "SELECT event_type FROM sale_order_events WHERE sale_id = $1 AND event_type IN ('payment_recorded', 'courier_cod_reconciled') ORDER BY id",
      [fullyCollected.id],
    );
    assert.deepEqual(paymentEvents.map(({ event_type }) => event_type), ["payment_recorded", "courier_cod_reconciled"]);
    const profitability = await api(owner, "GET", "/api/reports/online-profitability/summary?courierName=Steadfast");
    assert.equal(profitability.status, 200);
    assert.equal(profitability.body.data.gatewayFees, 0);
    assert.equal(profitability.body.data.courierExpense, 58);

    const zeroOrder = await makeShipment("zero", "106", true);
    const negativeOrder = await makeShipment("negative", "107", true);
    const feeOnlyOrder = await makeShipment("cancelled-fee", "108", false);
    await pg!.query("UPDATE sale_shipments SET status = 'failed', courier_status = 'cancelled', shipping_cost = 12.34 WHERE sale_id = $1", [feeOnlyOrder.id]);
    const movingStatement = [
      statementHeader, row("SFC-ZERO", zeroOrder, 100, 100),
      row("SFC-DEBIT", negativeOrder, 100, 125), row("SFC-CARRY", feeOnlyOrder, 0, 45),
    ].join("\n");
    assert.equal((await importCsv("settlement", movingStatement)).status, 201);
    const payoutId = async (reference: string) => (await list()).find((record) => record.reference === reference)!.id;
    const action = (id: number, operation: "approval" | "post" | "rematch", body?: unknown) =>
      api(owner, "POST", `${path}/${id}/${operation}`, body);
    const get = async (id: number) => (await api(owner, "GET", `${path}/${id}`)).body;
    const reversalApproval = (id: number, approval: { approved: false } | { approved: true; entryDate: string; reason: string }) =>
      api(owner, "POST", `${path}/${id}/reversal/approval`, approval);
    const approveReversal = (id: number, entryDate = dates.second) =>
      reversalApproval(id, { approved: true, entryDate, reason: "Correct the imported Steadfast statement" });
    const postReversal = (id: number) => api(owner, "POST", `${path}/${id}/reversal/post`);
    const bankAccountId = accounts.body[0].id;
    const zero = await payoutId("SFC-ZERO");
    assert.equal((await get(zero)).status, "zero_net");
    assert.equal((await action(zero, "approval", { approved: true })).status, 409);
    assert.equal((await action(zero, "approval", { approved: true, nonBank: { kind: "zero_net", settlementDate: dates.second } })).status, 200);
    assert.equal((await action(zero, "post", { bankAccountId })).status, 409);
    const zeroPosts = await Promise.all([action(zero, "post", { deposits: [] }), action(zero, "post", { deposits: [] })]);
    assert.ok(zeroPosts.every(({ status }) => status === 200), JSON.stringify(zeroPosts));
    assert.equal(zeroPosts[0]!.body.postedJournalId, zeroPosts[1]!.body.postedJournalId);
    assert.equal(zeroPosts[0]!.body.postedBankAccountId, null);
    assert.deepEqual((await entryLines("steadfast_payout", zero)).sort((a, b) => a.code.localeCompare(b.code)), [
      { code: "1040", debit: 0, credit: 100 }, { code: "5060", debit: 100, credit: 0 },
    ]);
    assert.equal((await pg!.query("SELECT * FROM sale_payments WHERE sale_id = $1 AND payment_method = 'steadfast'", [zeroOrder.id])).rowCount, 1);

    const negative = await payoutId("SFC-DEBIT");
    assert.equal((await get(negative)).status, "awaiting_debit");
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("DEBIT-001", -10, dates.first, "SFC-DEBIT")}`)).status, 201);
    assert.equal((await get(negative)).status, "partial_debit");
    assert.equal((await action(negative, "approval", { approved: true })).status, 409);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("DEBIT-002", -15, dates.second, "SFC-DEBIT")}`)).status, 201);
    assert.equal((await get(negative)).status, "matched");
    assert.equal((await action(negative, "approval", { approved: true })).status, 200);
    const debited = await action(negative, "post", { bankAccountId });
    assert.equal(debited.status, 200, JSON.stringify(debited.body));
    const debitLines = await entryLines("steadfast_payout", negative);
    assert.equal(debitLines.find(({ code }) => code.startsWith("1020"))?.credit, 10);
    assert.deepEqual(debitLines.find(({ code }) => code === "1048-SFC"), { code: "1048-SFC", debit: 0, credit: 15 });
    assert.deepEqual((await entryLines("steadfast_payout_deposit", debited.body.deposits[1].id)).find(({ code }) => code === "1048-SFC"),
      { code: "1048-SFC", debit: 15, credit: 0 });

    const carry = await payoutId("SFC-CARRY");
    assert.equal((await get(carry)).lines[0].kind, "fee");
    assert.equal((await action(carry, "approval", {
      approved: true, nonBank: { kind: "carry_forward", settlementDate: dates.second, reference: "SFC-CARRY-PROOF" },
    })).status, 200);
    const carried = await action(carry, "post", { deposits: [] });
    assert.equal(carried.status, 200, JSON.stringify(carried.body));
    assert.equal(carried.body.carriedPoisha, 4500);
    assert.deepEqual((await entryLines("steadfast_payout", carry)).find(({ code }) => code === "2085-SFC"), { code: "2085-SFC", debit: 0, credit: 45 });
    const untouched = (await pg!.query("SELECT payment_status, due_amount FROM sales WHERE id = $1", [feeOnlyOrder.id])).rows[0]!;
    assert.equal(untouched.payment_status, "unpaid");
    assert.equal(Number(untouched.due_amount), 100);
    assert.equal((await pg!.query("SELECT 1 FROM sale_payments WHERE sale_id = $1", [feeOnlyOrder.id])).rowCount, 0);
    assert.equal((await postReversal(carry)).status, 409);
    assert.equal((await approveReversal(carry)).status, 200);

    const offsetsHeader = `${statementHeader},prior_payout_reference,balance_offset_bdt`;
    const offset = (reference: string) => `${reference},,,0,0,BDT,SFC-CARRY,45.00`;
    const sslPath = "/api/finance/sslcommerz-payouts";
    assert.equal((await importCsv("settlement",
      "payout_reference,type,reference,gross_bdt,fee_bdt,currency,related_reference\nSSL-ISOLATED,balance_offset,OFFSET-SFC,45,0,BDT,SFC-CARRY", sslPath)).status, 201);
    const isolated = (await api(owner, "GET", sslPath)).body.rows.find(({ reference }: { reference: string }) => reference === "SSL-ISOLATED");
    assert.equal((await api(owner, "GET", `${sslPath}/${isolated.id}`)).body.lines[0].matchStatus, "missing");

    assert.equal((await importCsv("settlement", `${offsetsHeader}\n${offset("SFC-TOO-EARLY")}`)).status, 201);
    const early = await payoutId("SFC-TOO-EARLY");
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("EARLY-DEBIT", -45, dates.first, "SFC-TOO-EARLY")}`)).status, 201);
    assert.equal((await action(early, "approval", { approved: true })).status, 409);
    const laterOrder = await makeShipment("later", "109", true);
    const offsetReport = new TextEncoder().encode([
      "Consignment ID,Invoice,Gross COD,Total Fees,Net COD,Prior Payout Reference,Balance Offset",
      `${laterOrder.consignmentId},${laterOrder.invoice},100,10,90,,`,
      ",,0,0,-45,SFC-CARRY,45",
    ].join("\n"));
    const laterReport = { filename: "offsets.csv", payoutReference: "SFC-LATER" };
    const offsetMapping = (await (await nativeReport(offsetReport, { filename: laterReport.filename })).json()).suggestedMapping;
    assert.equal((await nativeReport(offsetReport, laterReport, offsetMapping)).status, 201);
    assert.equal((await importCsv("deposit", `${depositHeader}\n${bankRow("LATER-BANK", 45, dates.second, "SFC-LATER")}`)).status, 201);
    const later = await payoutId("SFC-LATER");
    assert.equal((await get(later)).balanceOffsetsPoisha, 4500);
    assert.equal((await action(later, "approval", { approved: true })).status, 200);
    assert.equal((await action(later, "post", { bankAccountId })).status, 200);
    assert.deepEqual((await entryLines("steadfast_payout", later)).find(({ code }) => code === "2085-SFC"), { code: "2085-SFC", debit: 45, credit: 0 });
    assert.equal((await importCsv("settlement", `${offsetsHeader}\n${offset("SFC-REUSE")}`)).status, 201);
    const reuse = await payoutId("SFC-REUSE");
    assert.equal((await get(reuse)).lines[0].matchStatus, "amount_mismatch");
    assert.equal((await reverse(carried.body.postedJournalId)).status, 409);

    const afterApproval = await postReversal(carry);
    assert.equal(afterApproval.status, 409);
    assert.match(afterApproval.body.message, /SFC-LATER/);
    assert.equal((await get(carry)).journal.status, "posted");
    assert.equal((await reversalApproval(carry, { approved: false })).status, 200);
    const dependent = await approveReversal(carry);
    assert.equal(dependent.status, 409);
    assert.match(dependent.body.message, /SFC-LATER/);
    assert.equal((await approveReversal(later)).status, 200);
    const reversedOffset = await postReversal(later);
    assert.equal(reversedOffset.status, 200, JSON.stringify(reversedOffset.body));
    assert.equal((await action(reuse, "rematch")).body.lines[0].matchStatus, "matched");
    assert.equal((await approveReversal(carry)).status, 200);
    const reversedCarry = await postReversal(carry);
    assert.equal(reversedCarry.status, 200, JSON.stringify(reversedCarry.body));
    assert.equal((await action(reuse, "rematch")).body.lines[0].matchStatus, "missing");
    assert.equal((await pg!.query("SELECT due_amount FROM sales WHERE id = $1", [feeOnlyOrder.id])).rows[0]!.due_amount, "100.00");
    assert.equal((await pg!.query("SELECT shipping_cost FROM sale_shipments WHERE sale_id = $1", [feeOnlyOrder.id])).rows[0]!.shipping_cost, "12.34");

    assert.equal((await approveReversal(changed.id)).status, 409, "reclassification journal is dated after the bank movement");
    const reclassificationDate = changedPosts[0]!.body.reclassificationJournal.entryDate;
    assert.equal((await approveReversal(changed.id, reclassificationDate)).status, 200);
    assert.equal((await reversalApproval(changed.id, { approved: false })).status, 200);
    assert.equal((await postReversal(changed.id)).status, 409);
    assert.equal((await approveReversal(changed.id, reclassificationDate)).status, 200);
    const reversalPosts = await Promise.all([postReversal(changed.id), postReversal(changed.id)]);
    assert.ok(reversalPosts.every(({ status }) => status === 200), JSON.stringify(reversalPosts));
    const coordinated = reversalPosts[0]!.body.reversal;
    assert.deepEqual(coordinated.journals, reversalPosts[1]!.body.reversal.journals);
    assert.equal(coordinated.journals.length, 2);
    assert.equal((await reverse(coordinated.journals[0].reversalJournalId)).status, 409);
    assert.equal((await postChanged()).status, 409, "a reversed payout cannot post again");
    const { rows: restoredSales } = await pg!.query(
      `SELECT s.payment_status, s.due_amount, p.id AS payment_id, p.steadfast_reconciled_line_id, sh.shipping_cost
        FROM sales s JOIN sale_payments p ON p.sale_id = s.id JOIN sale_shipments sh ON sh.sale_id = s.id
        WHERE s.id IN ($1, $2) ORDER BY s.id`, [collectedAfterApproval.id, fullyCollected.id],
    );
    assert.deepEqual(restoredSales.map((row) => [row.payment_status, Number(row.due_amount), row.payment_id,
      row.steadfast_reconciled_line_id, Number(row.shipping_cost)]), [
      ["partial", 60, partialPayment!.payment_id, null, 0], ["paid", 0, fullPayment!.payment_id, null, 0],
    ]);
    const { rows: [archive] } = await pg!.query("SELECT result FROM steadfast_payout_reversals WHERE payout_id = $1", [changed.id]);
    assert.deepEqual(archive.result.archivedPayments.map(({ amount }: { amount: number }) => amount), [60]);
    assert.equal((await reversalApproval(changed.id, { approved: false })).status, 409);

    assert.equal((await approveReversal(negative)).status, 200);
    const reversedDebit = await postReversal(negative);
    assert.equal(reversedDebit.status, 200, JSON.stringify(reversedDebit.body));
    assert.equal(reversedDebit.body.reversal.journals.length, 2);
    assert.ok(reversedDebit.body.deposits.every(({ journal }: { journal: { status: string } }) => journal.status === "reversed"));
    const { rows: [bankReversal] } = await pg!.query(
      `SELECT sum(l.debit - l.credit)::numeric AS bank_total FROM journal_entry_lines l
        JOIN chart_of_accounts c ON c.id = l.account_id WHERE c.code LIKE '1020%' AND l.entry_id = ANY($1::int[])`,
      [reversedDebit.body.reversal.journals.map(({ reversalJournalId }: { reversalJournalId: number }) => reversalJournalId)],
    );
    assert.equal(Number(bankReversal.bank_total), 25);
    assert.equal((await approveReversal(zero)).status, 200);
    assert.equal((await postReversal(zero)).body.reversal.journals.length, 1);
    assert.equal((await pg!.query("SELECT 1 FROM sale_payments WHERE sale_id = $1", [zeroOrder.id])).rowCount, 0);
    assert.equal((await pg!.query("SELECT due_amount FROM sales WHERE id = $1", [zeroOrder.id])).rows[0]!.due_amount, "100.00");
    assert.equal((await importCsv("settlement", `${statementHeader}\n${row("SFC-ZERO-CORRECTED", zeroOrder, 100, 100)}`)).status, 201);
    const corrected = await payoutId("SFC-ZERO-CORRECTED");
    assert.equal((await action(corrected, "approval", { approved: true, nonBank: { kind: "zero_net", settlementDate: dates.second } })).status, 200);
    assert.equal((await action(corrected, "post", { deposits: [] })).status, 200);
    assert.equal((await postReversal(zero)).status, 200);
    assert.equal((await pg!.query("SELECT 1 FROM sale_payments WHERE sale_id = $1", [zeroOrder.id])).rowCount, 1);
  });

  it("refunds unexpected returned COD and restores payable once per reversed refund", async () => {
    const seedReturnedCod = async (consignment: string) => {
      const returnedVariant = await seedVariant(owner.businessId, 2);
      const { saleId } = await createOnlineOrder({
        businessId: owner.businessId, channel: "custom_storefront", integrationId: null, locationId: null,
        customer: { name: "Returned COD customer" }, lines: [{ variantId: returnedVariant, quantity: 1 }],
        idempotencyKey: randomUUID(), paymentMethod: "cod",
      });
      await confirmOnlineOrder(owner.businessId, saleId, { paymentMode: "cod" });
      const invoice = `RETURNED-${saleId}`;
      await pg!.query(`INSERT INTO sale_shipments
        (business_id, sale_id, courier_name, shipment_date, status, courier_provider, courier_booking_state,
         courier_invoice, courier_consignment_id, courier_cod_amount, courier_status, courier_return_status)
        VALUES ($1, $2, 'Steadfast', now(), 'failed', 'steadfast', 'booked', $3, $4, 100, 'cancelled', 'cancelled_return_received')`,
        [owner.businessId, saleId, invoice, consignment]);
      await pg!.query("UPDATE sales SET fulfillment_status = 'shipped' WHERE id = $1", [saleId]);
      return { saleId, invoice };
    };
    const inspectReturn = async (saleId: number) => {
      const { rows: [item] } = await pg!.query("SELECT id FROM sale_items WHERE sale_id = $1", [saleId]);
      const result = await api(owner, "POST", `/api/businesses/${owner.businessId}/orders/${saleId}/couriers/steadfast/return`, {
        requestKey: randomUUID(), reason: "other", disposition: "restock",
        quantities: [{ saleItemId: item!.id, quantity: 1 }],
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result;
    };
    const consignment = "9041";
    const order = await seedReturnedCod(consignment);
    const { invoice } = order;

    const path = "/api/finance/steadfast-payouts";
    const queuePath = "/api/finance/steadfast-cod-refunds";
    const bulkRefund = (op: string, body: unknown, actor = owner) => api(actor, "POST", `${queuePath}/bulk/${op}`, body);
    const refundQueue = async (suffix = "") => {
      const response = await api(owner, "GET", `${queuePath}${suffix}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const queueCsv = async (query: string, path = queuePath) => {
      const response = await fetch(`${baseUrl}${path}?format=csv&${query}`, {
        headers: { Authorization: `Bearer ${owner.token}`, "X-Business-Id": String(owner.businessId) },
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/csv/);
      assert.match(response.headers.get("content-disposition") ?? "", /attachment; filename="steadfast-cod-refunds-\d{4}-\d{2}-\d{2}\.csv"/);
      return (await response.text()).split("\r\n");
    };
    const importCsv = (kind: string, csv: string) => api(owner, "POST", `${path}/imports`, { kind, filename: `${kind}.csv`, csv });
    const statementHeader = "payout_reference,consignment_id,merchant_invoice,cod_bdt,fee_bdt,currency";
    const depositHeader = "payout_reference,deposit_reference,amount_bdt,deposit_date,currency";
    const get = async (id: number) => (await api(owner, "GET", `${path}/${id}`)).body;
    const idFor = async (reference: string) => (await api(owner, "GET", path)).body.rows
      .find((row: { reference: string }) => row.reference === reference).id as number;
    const action = (id: number, op: string, body?: unknown) => api(owner, "POST", `${path}/${id}/${op}`, body);
    const reference = `UNEXPECTED-${order.saleId}`;
    assert.equal((await importCsv("settlement", `${statementHeader}\n${reference},${consignment},${invoice},80,5,BDT`)).status, 201);
    const payoutId = await idFor(reference);
    assert.equal((await get(payoutId)).lines[0].matchStatus, "order_not_delivered");
    assert.equal((await action(payoutId, "approval", { approved: true })).status, 409);

    const inspected = await inspectReturn(order.saleId);
    assert.equal(inspected.body.data.receivableReduction, 100);
    assert.equal((await action(payoutId, "rematch")).status, 200);
    const heldLine = (await get(payoutId)).lines[0];
    assert.equal(heldLine.unexpectedCod, true);
    assert.equal((await refundQueue()).count, 0);
    const refundAction = (id: number, lineId: number, op: string, body: unknown) => action(id, `lines/${lineId}/refund/${op}`, body);
    const cashApproval = { approved: true, method: "cash", reason: "Return reported customer COD", previousRefundId: null };
    assert.equal((await refundAction(payoutId, heldLine.id, "approval", cashApproval)).status, 409);
    const { rows: [date] } = await pg!.query(
      "SELECT entry_date::text FROM journal_entries WHERE business_id = $1 AND source_type = 'sale_refund' AND source_id = $2",
      [owner.businessId, inspected.body.data.refundId],
    );
    const bankAccountId = (await api(owner, "GET", `${path}/posting-accounts`)).body[0].id;
    assert.equal((await api(owner, "GET", `${path}/refund-accounts`)).body[0].id, bankAccountId);
    const approveAndPost = async (id: number, ref: string, net: number) => {
      const deposit = `${depositHeader}\n${ref},BANK-${ref},${net},${date!.entry_date},BDT`;
      assert.equal((await importCsv("deposit", deposit)).status, 201);
      const depositId = (await get(id)).deposits[0].id;
      const post = () => action(id, "post", { deposits: [{ depositId, bankAccountId }] });
      assert.equal((await post()).status, 409);
      assert.equal((await action(id, "approval", { approved: true })).status, 200);
      const results = await Promise.all([post(), post()]);
      for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(results[0]!.body.journal.id, results[1]!.body.journal.id);
    };
    await approveAndPost(payoutId, reference, 75);
    const { asOfDate } = await refundQueue();
    const { rows: [agedPayout] } = await pg!.query(`
      UPDATE sslcommerz_payouts SET completed_at = (($2::date - 45) + time '12:00') AT TIME ZONE 'Asia/Dhaka'
      WHERE id = $1 RETURNING ($2::date - 45)::text AS outstanding_since`, [payoutId, asOfDate]);
    const queued = await refundQueue();
    assert.equal(queued.count, 1);
    assert.equal(queued.payablePoisha, 8_000);
    assert.deepEqual(queued.rows[0], {
      lineId: heldLine.id, saleId: order.saleId, payoutId, payoutReference: reference, consignment, invoice,
      payoutPostedAt: (await get(payoutId)).completedAt, payablePoisha: 8_000, restoredByReversal: false,
      approvedPoisha: null, method: null, status: "needs_approval", ageDays: 45, outstandingSince: agedPayout!.outstanding_since,
      assigneeUserId: null, assigneeName: null, nextFollowUpDate: null, followUpCompletedAt: null, followUpCompletedBy: null,
      latestRefundId: null, approvedRefundId: null, refundClaimedBy: null, refundBankAccountId: null, refundBankAccountName: null,
    });
    assert.deepEqual(await refundQueue("?page=2"), { rows: [], page: 2, hasNext: false, count: 1, payablePoisha: 8_000, asOfDate });
    assert.equal((await api(owner, "GET", `${queuePath}?page=0`)).status, 400);
    assert.equal((await api(owner, "GET", `${queuePath}?status=unknown`)).status, 400);
    assert.equal((await api(owner, "GET", `${queuePath}?minAgeDays=-1`)).status, 400);
    assert.equal((await refundQueue("?status=needs_approval&minAgeDays=45")).count, 1);
    assert.equal((await refundQueue("?status=needs_approval&minAgeDays=46")).count, 0);
    assert.equal((await refundQueue("?status=approved&minAgeDays=45")).count, 0);
    const firstCsv = await queueCsv("status=needs_approval&minAgeDays=45");
    assert.match(firstCsv[0]!, /Outstanding since,Age \(days\),As of date/);
    assert.equal(firstCsv[1], [
      order.saleId, reference, consignment, invoice, "needs_approval", "80.00", "", "", "No", agedPayout!.outstanding_since, 45, asOfDate, "", "", "", "",
    ].join(","));
    assert.equal((await queueCsv("status=approved&minAgeDays=45")).length, 1);

    const { rows: extraLines } = await pg!.query(`
      INSERT INTO sslcommerz_settlement_lines
        (business_id, payout_id, kind, reference, related_reference, gross_poisha, fee_poisha,
         match_status, match_key, sale_id, steadfast_unexpected_cod)
      SELECT $1, $2, 'payment', 'queue-page-' || n, '=1+1', 100, 0,
        'matched', 'queue-export-fixture-' || n, $3, true
      FROM generate_series(1, 25) n RETURNING id`, [owner.businessId, payoutId, order.saleId]);
    try {
      const pageOne = await refundQueue("?status=needs_approval&minAgeDays=45");
      assert.equal(pageOne.rows.length, 25);
      assert.equal(pageOne.payablePoisha, 10_500);
      assert.equal(pageOne.hasNext, true);
      const csv = await queueCsv("page=2&status=needs_approval&minAgeDays=45");
      assert.equal(csv.length, 27);
      assert.ok(csv.some((row) => row.includes(",queue-page-25,'=1+1,")));
    } finally {
      await pg!.query("DELETE FROM sslcommerz_settlement_lines WHERE business_id = $1 AND id = ANY($2::int[])",
        [owner.businessId, extraLines.map(({ id }) => id)]);
    }
    const otherOwner = await createOwnerCtx(baseUrl, "Other COD refunds business");
    const otherQueue = await api(otherOwner, "GET", queuePath);
    assert.equal(otherQueue.status, 200, JSON.stringify(otherQueue.body));
    assert.deepEqual(otherQueue.body, { rows: [], page: 1, hasNext: false, count: 0, payablePoisha: 0, asOfDate });
    const reverseApproval = { approved: true, reason: "Reverse test statement", entryDate: date!.entry_date };
    const pendingCash = await refundAction(payoutId, heldLine.id, "approval", cashApproval);
    assert.equal(pendingCash.status, 200, JSON.stringify(pendingCash.body));
    assert.equal(pendingCash.body.lines[0].codRefund.amountPoisha, 8_000);
    assert.equal((await refundQueue()).rows[0].status, "approved");
    assert.equal((await refundQueue()).rows[0].approvedPoisha, 8_000);
    assert.equal((await refundQueue("?status=approved&minAgeDays=45")).count, 1);
    const pendingId = pendingCash.body.lines[0].codRefund.id;
    assert.equal((await action(payoutId, "reversal/approval", reverseApproval)).status, 409);
    assert.equal((await refundAction(payoutId, heldLine.id, "post", { refundId: pendingId, method: "cash" })).status, 409);
    const cashClaim = await refundAction(payoutId, heldLine.id, "claim", { refundId: pendingId, method: "cash" });
    assert.equal(cashClaim.status, 200, JSON.stringify(cashClaim.body));
    assert.equal(cashClaim.body.lines[0].codRefund.claimedBy, owner.userId);
    assert.equal((await refundQueue()).rows[0].status, "in_progress");
    assert.equal((await refundAction(payoutId, heldLine.id, "approval", { refundId: pendingId, approved: false })).status, 409);
    assert.equal((await refundAction(payoutId, heldLine.id, "release", {})).status, 400);
    assert.equal((await refundAction(payoutId, heldLine.id, "release", { refundId: pendingId, unpaid: true })).status, 200);
    assert.equal((await refundAction(payoutId, heldLine.id, "approval", { refundId: pendingId, approved: false })).status, 200);
    const posted = await entryLines("steadfast_payout", payoutId);
    assert.deepEqual(posted.find(({ code }) => code === "2086-SFC"), { code: "2086-SFC", credit: 80, debit: 0 });
    assert.ok(!posted.some(({ code }) => code === "1040"));
    const unchanged = await pg!.query(`SELECT status, due_amount, fulfillment_status,
      (SELECT count(*)::int FROM sale_payments WHERE sale_id = s.id) AS payments
      FROM sales s WHERE id = $1`, [order.saleId]);
    assert.deepEqual(unchanged.rows[0], { status: "refunded", due_amount: "0.00", fulfillment_status: "returned", payments: 0 });
    assert.equal((await importCsv("settlement", `${statementHeader}\nDUP-${reference},${consignment},${invoice},80,5,BDT`)).status, 201);
    assert.equal((await get(await idFor(`DUP-${reference}`))).lines[0].matchStatus, "duplicate");

    const returnReference = `RETURN-FEE-${order.saleId}`;
    const nativeCsv = `Payment ID,Consignment ID,Invoice,Gross COD,Total fees,Return charge,Net COD\n${returnReference},${consignment},${invoice},0,12,12,-12`;
    const params = new URLSearchParams({ filename: "return-fee.csv", headerRow: "1", lastRow: "2", mapping: JSON.stringify({
      payout: "Payment ID", consignment: "Consignment ID", invoice: "Invoice", gross: "Gross COD",
      fee: "Total fees", returnFee: "Return charge", net: "Net COD",
    }) });
    const imported = await fetch(`${baseUrl}${path}/native-settlement?${params}`, { method: "POST", body: nativeCsv,
      headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${owner.token}`, "X-Business-Id": String(owner.businessId) } });
    assert.equal(imported.status, 201, await imported.text());
    const feePayoutId = await idFor(returnReference);
    const [returnFee] = (await get(feePayoutId)).lines;
    assert.equal(returnFee.kind, "return_fee");
    assert.equal(returnFee.matchStatus, "matched");
    assert.equal(returnFee.feePoisha, 1200);
    await approveAndPost(feePayoutId, returnReference, -12);
    assert.deepEqual((await entryLines("steadfast_payout", feePayoutId)).find(({ code }) => code === "5060"),
      { code: "5060", debit: 12, credit: 0 });
    const costs = async () => (await pg!.query(
      "SELECT shipping_cost, return_shipping_cost FROM sale_shipments WHERE sale_id = $1", [order.saleId],
    )).rows[0];
    assert.deepEqual(await costs(), { shipping_cost: "5.00", return_shipping_cost: "12.00" });

    for (const [id, expectedCosts] of [
      [payoutId, { shipping_cost: "0.00", return_shipping_cost: "12.00" }],
      [feePayoutId, { shipping_cost: "0.00", return_shipping_cost: "0.00" }],
    ] as const) {
      assert.equal((await action(id, "reversal/approval", reverseApproval)).status, 200);
      if (id === payoutId) assert.equal((await refundQueue()).rows[0].status, "payout_reversal_approved");
      assert.equal((await action(id, "reversal/post")).status, 200);
      assert.deepEqual(await costs(), expectedCosts);
    }
    assert.equal((await get(payoutId)).journal.status, "reversed");
    assert.equal((await get(feePayoutId)).journal.status, "reversed");
    assert.equal((await refundQueue()).count, 0);

    const replacementReference = `DUP-${reference}`;
    const replacementId = await idFor(replacementReference);
    assert.equal((await action(replacementId, "rematch")).status, 200);
    await approveAndPost(replacementId, replacementReference, 75);
    await pg!.query(`UPDATE sslcommerz_payouts
      SET completed_at = (($2::date - 60) + time '12:00') AT TIME ZONE 'Asia/Dhaka' WHERE id = $1`,
    [replacementId, asOfDate]);
    const replacementLine = (await get(replacementId)).lines[0];
    const followUpPath = `${queuePath}/${replacementLine.id}/follow-up`;
    const readFollowUp = () => api(owner, "GET", followUpPath);
    const changeFollowUp = (payload: unknown) => api(owner, "PATCH", followUpPath, payload);
    assert.equal((await readFollowUp()).body.version, 0);
    assert.equal((await api(otherOwner, "GET", followUpPath)).status, 404);
    const futureSweep = new Date(Date.parse(asOfDate) + 2 * 86_400_000);
    const nextDate = new Date(Date.parse(asOfDate) + 86_400_000).toISOString().slice(0, 10);
    const assignment = { version: 0, assigneeUserId: otherOwner.userId, nextFollowUpDate: nextDate, note: "Confirm customer's preferred refund method." };
    assert.equal((await api(otherOwner, "PATCH", followUpPath, assignment)).status, 404);
    assert.equal((await changeFollowUp(assignment)).status, 400);
    const membership = await pg!.query(`INSERT INTO business_memberships (business_id, user_id, role_id)
      SELECT $1, $2, id FROM roles WHERE slug = 'cashier' AND (business_id = $1 OR business_id IS NULL)
      ORDER BY business_id NULLS LAST LIMIT 1 RETURNING id`, [owner.businessId, otherOwner.userId]);
    assert.equal(membership.rowCount, 1);
    const staff = await api(owner, "GET", `${queuePath}/staff`);
    assert.equal(staff.status, 200);
    assert.ok(staff.body.some(({ id }: { id: number }) => id === otherOwner.userId));
    const assigned = await changeFollowUp(assignment);
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    assert.equal(assigned.body.assigneeUserId, otherOwner.userId);
    assert.equal(assigned.body.notes[0].note, assignment.note);
    assert.equal(assigned.body.version, 1);
    assert.equal((await changeFollowUp(assignment)).status, 409);
    const staffCtx = { ...otherOwner, businessId: owner.businessId };
    const completerName = "Refund follow-up staff";
    await pg!.query("UPDATE users SET full_name = $1 WHERE id = $2", [completerName, staffCtx.userId]);
    const myQueuePath = `${queuePath}/my-follow-ups`;
    const myFollowUpPath = `${myQueuePath}/${replacementLine.id}`;
    const completionPath = `${myFollowUpPath}/complete`;
    const staffFollowUp = (payload: unknown) => api(staffCtx, "PATCH", myFollowUpPath, payload);
    const myQueue = async (ctx: OwnerCtx, suffix = "") => {
      const response = await api(ctx, "GET", `${myQueuePath}${suffix}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    assert.equal((await api(staffCtx, "GET", queuePath)).status, 403);
    assert.equal((await api(staffCtx, "GET", `${myQueuePath}?format=csv`)).status, 403);
    assert.equal((await api(staffCtx, "GET", `${myQueuePath}?followUp=tomorrow`)).status, 400);
    assert.equal((await myQueue(otherOwner)).count, 0);
    assert.equal((await myQueue(owner)).count, 0);
    const assignedQueue = await myQueue(staffCtx);
    assert.equal(assignedQueue.count, 1);
    assert.equal(assignedQueue.payablePoisha, 8_000);
    assert.equal(assignedQueue.rows[0].lineId, replacementLine.id);
    assert.equal((await myQueue(staffCtx, "?followUp=due_today")).count, 0);
    assert.equal((await myQueue(staffCtx, "?followUp=overdue")).count, 0);
    const staffDetail = await api(staffCtx, "GET", myFollowUpPath);
    assert.equal(staffDetail.status, 200, JSON.stringify(staffDetail.body));
    assert.equal(staffDetail.body.notes[0].note, assignment.note);
    assert.equal((await api(otherOwner, "GET", myFollowUpPath)).status, 404);
    assert.equal((await api(otherOwner, "PATCH", myFollowUpPath, { version: 1, note: "Wrong business" })).status, 404);
    assert.equal((await api(owner, "GET", myFollowUpPath)).status, 404);
    assert.equal((await staffFollowUp({ version: 1, assigneeUserId: owner.userId, note: "Attempted reassignment" })).status, 400);
    assert.equal((await staffFollowUp({ version: 1, nextFollowUpDate: null })).status, 400);
    assert.equal((await staffFollowUp({ version: 1, nextFollowUpDate: "2026-02-30" })).status, 400);
    const refundReminders = async (ctx: OwnerCtx) => {
      const response = await api(ctx, "GET", "/api/notifications");
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.data.filter((item: { kind: string }) => item.kind === "steadfast_cod_refund_follow_up");
    };
    assert.equal((await refundReminders(staffCtx)).length, 0);
    const previousUnread = (await api(staffCtx, "GET", "/api/notifications/unread-count")).body.data.count;
    await Promise.all([runSteadfastRefundReminderSweep(futureSweep), runSteadfastRefundReminderSweep(futureSweep)]);
    const staffReminders = await refundReminders(staffCtx);
    assert.equal(staffReminders.length, 1);
    assert.deepEqual(staffReminders[0].payload, { payoutId: replacementId, lineId: replacementLine.id, saleId: order.saleId, dueDate: nextDate });
    assert.equal((await refundReminders(owner)).length, 0);
    assert.equal((await api(owner, "POST", "/api/notifications/read", { ids: [staffReminders[0].id] })).status, 400);
    assert.equal((await api(owner, "POST", "/api/notifications/read-all")).status, 200);
    assert.equal((await api(staffCtx, "GET", "/api/notifications/unread-count")).body.data.count, previousUnread + 1);
    assert.equal((await api(staffCtx, "POST", "/api/notifications/read", { ids: [staffReminders[0].id] })).status, 200);
    const staffNote = "Waiting for the customer's confirmation.";
    const noteOnly = await staffFollowUp({ version: 1, note: staffNote });
    assert.equal(noteOnly.status, 200, JSON.stringify(noteOnly.body));
    assert.equal(noteOnly.body.nextFollowUpDate, nextDate);
    assert.equal(noteOnly.body.notes[0].note, staffNote);
    assert.equal((await staffFollowUp({ version: 1, note: staffNote })).status, 409);
    await runSteadfastRefundReminderSweep(new Date(futureSweep.getTime() + 86_400_000));
    const afterNote = await refundReminders(staffCtx);
    assert.equal(afterNote.length, 1);
    assert.equal(afterNote[0].id, staffReminders[0].id);
    assert.ok(afterNote[0].readAt);
    const rescheduled = await staffFollowUp({ version: 2, nextFollowUpDate: asOfDate });
    assert.equal(rescheduled.status, 200, JSON.stringify(rescheduled.body));
    assert.equal(rescheduled.body.assigneeUserId, staffCtx.userId);
    assert.equal(rescheduled.body.nextFollowUpDate, asOfDate);
    assert.equal(rescheduled.body.notes.length, 2);
    assert.equal((await myQueue(staffCtx, "?followUp=due_today")).count, 1);
    const rescheduledReminders = await refundReminders(staffCtx);
    assert.equal(rescheduledReminders.length, 1);
    assert.notEqual(rescheduledReminders[0].id, staffReminders[0].id);
    const completion = { version: rescheduled.body.version, note: "Called the customer and confirmed refund details." };
    assert.equal((await api(otherOwner, "POST", completionPath, completion)).status, 404);
    assert.equal((await api(owner, "POST", completionPath, completion)).status, 404);
    assert.equal((await api(staffCtx, "POST", completionPath, { version: 1 })).status, 409);
    const completions = await Promise.all([api(staffCtx, "POST", completionPath, completion), api(staffCtx, "POST", completionPath, completion)]);
    for (const result of completions) assert.equal(result.status, 200, JSON.stringify(result.body));
    const completed = completions[0]!.body;
    assert.equal(completions[1]!.body.version, completed.version);
    assert.equal(completions[1]!.body.completedAt, completed.completedAt);
    assert.ok(completed.completedAt);
    assert.equal(completed.outstanding, true);
    assert.equal(completed.assigneeUserId, staffCtx.userId);
    assert.equal(completed.nextFollowUpDate, null);
    assert.equal(completed.notes.length, 3);
    assert.equal(completed.notes[0].note, completion.note);
    const completedQueue = await myQueue(staffCtx);
    assert.equal(completedQueue.payablePoisha, 8_000);
    assert.equal(completedQueue.rows[0].followUpCompletedAt, completed.completedAt);
    assert.equal((await api(staffCtx, "GET", `${myQueuePath}?followUp=completed`)).status, 403);
    const awaitingPayment = await refundQueue("?followUp=completed&status=needs_approval");
    assert.equal(awaitingPayment.count, 1);
    assert.equal(awaitingPayment.payablePoisha, 8_000);
    assert.equal(awaitingPayment.rows[0].lineId, replacementLine.id);
    assert.equal(awaitingPayment.rows[0].followUpCompletedBy, completerName);
    assert.equal(awaitingPayment.rows[0].followUpCompletedAt, completed.completedAt);
    const completedCsv = await queueCsv("followUp=completed");
    assert.equal(completedCsv.length, 2);
    assert.ok(completedCsv[1]!.endsWith(`,${completerName},${completed.completedAt}`));
    assert.equal((await myQueue(staffCtx, "?followUp=due_today")).count, 0);
    assert.equal((await myQueue(staffCtx, "?followUp=overdue")).count, 0);
    await runSteadfastRefundReminderSweep(futureSweep);
    assert.equal((await refundReminders(staffCtx)).length, 0);
    const { rows: completionAudit } = await pg!.query(`SELECT actor_user_id, before_state, after_state, metadata
      FROM audit_log WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_follow_up_completed'`,
    [owner.businessId, replacementLine.id]);
    assert.equal(completionAudit.length, 1);
    assert.equal(completionAudit[0]!.actor_user_id, staffCtx.userId);
    assert.equal(completionAudit[0]!.before_state.nextFollowUpDate, asOfDate);
    assert.equal(completionAudit[0]!.after_state.completedAt, completed.completedAt);
    assert.equal(completionAudit[0]!.metadata.noteId, completed.notes[0].id);
    assert.equal((await get(replacementId)).lines[0].codRefundPayablePoisha, 8_000);
    const nextFollowUp = await staffFollowUp({ version: completed.version, nextFollowUpDate: asOfDate });
    assert.equal(nextFollowUp.status, 200, JSON.stringify(nextFollowUp.body));
    assert.equal(nextFollowUp.body.completedAt, null);
    assert.equal((await refundQueue("?followUp=completed")).count, 0);
    assert.equal((await refundQueue()).rows[0].followUpCompletedBy, null);
    assert.equal((await myQueue(staffCtx, "?followUp=due_today")).count, 1);
    const reopenedReminders = await refundReminders(staffCtx);
    assert.equal(reopenedReminders.length, 1);
    assert.notEqual(reopenedReminders[0].id, rescheduledReminders[0].id);
    assert.equal((await api(staffCtx, "POST", completionPath, completion)).status, 409);
    const update = { version: nextFollowUp.body.version, assigneeUserId: owner.userId, nextFollowUpDate: asOfDate, note: "Customer confirmed bank transfer." };
    const updated = await changeFollowUp(update);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.version, update.version + 1);
    assert.deepEqual(updated.body.notes.map(({ note }: { note: string }) => note), [update.note, completion.note, staffNote, assignment.note]);
    assert.equal((await api(staffCtx, "GET", myFollowUpPath)).status, 404);
    assert.equal((await staffFollowUp({ version: updated.body.version, note: "Assignment was lost" })).status, 404);
    assert.equal((await refundReminders(staffCtx)).length, 0);
    const dueReminder = (await refundReminders(owner))[0];
    assert.equal(dueReminder.payload.dueDate, asOfDate);
    assert.equal((await refundQueue()).rows[0].assigneeUserId, owner.userId);
    assert.equal((await refundQueue()).rows[0].nextFollowUpDate, asOfDate);
    const dueTodayQueue = await myQueue(owner, "?followUp=due_today&status=needs_approval&minAgeDays=30");
    assert.equal(dueTodayQueue.count, 1);
    assert.equal(dueTodayQueue.asOfDate, asOfDate);
    assert.equal(dueTodayQueue.rows[0].nextFollowUpDate, asOfDate);
    assert.equal((await myQueue(owner, "?followUp=overdue")).count, 0);
    assert.equal((await myQueue(staffCtx, `?assigneeUserId=${owner.userId}&followUp=due_today`)).count, 0);
    const dueTodayCsv = await queueCsv("followUp=due_today", myQueuePath);
    assert.equal(dueTodayCsv.length, 2);
    assert.ok(dueTodayCsv[1]!.includes(replacementReference));
    assert.equal((await queueCsv("followUp=overdue", myQueuePath)).length, 1);
    const followUpAudit = await pg!.query(`SELECT actor_user_id, before_state, after_state, metadata
      FROM audit_log WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_follow_up_updated'
      ORDER BY id`, [owner.businessId, replacementLine.id]);
    assert.equal(followUpAudit.rows.length, 5);
    assert.equal(followUpAudit.rows[1]!.actor_user_id, staffCtx.userId);
    assert.equal(followUpAudit.rows[1]!.metadata.noteId, noteOnly.body.notes[0].id);
    assert.equal(Object.hasOwn(followUpAudit.rows[1]!.metadata, "note"), false);
    assert.equal(followUpAudit.rows[2]!.actor_user_id, staffCtx.userId);
    assert.equal(followUpAudit.rows[2]!.before_state.nextFollowUpDate, nextDate);
    assert.equal(followUpAudit.rows[2]!.after_state.nextFollowUpDate, asOfDate);
    assert.equal(followUpAudit.rows[4]!.before_state.assigneeUserId, otherOwner.userId);
    assert.equal(followUpAudit.rows[4]!.after_state.assigneeUserId, owner.userId);
    const refund = (op: string, payload: unknown) => refundAction(replacementId, replacementLine.id, op, payload);
    const bankApproval = { approved: true, method: "bank", reason: "Return reported customer COD", bankAccountId, previousRefundId: null };
    const refundPath = `${path}/${replacementId}/lines/${replacementLine.id}/refund`;
    assert.equal((await api(staffCtx, "POST", `${refundPath}/approval`, bankApproval)).status, 403);
    assert.equal((await refund("claim", { refundId: pendingId, method: "bank" })).status, 404);
    const bankApproved = await refund("approval", bankApproval);
    assert.equal(bankApproved.status, 200, JSON.stringify(bankApproved.body));
    const bankRefundId = bankApproved.body.lines[0].codRefund.id;
    assert.equal((await api(staffCtx, "POST", `${refundPath}/post`, { refundId: bankRefundId, method: "bank", bankReference: "NO-ACCESS" })).status, 403);
    assert.equal((await refund("claim", { refundId: bankRefundId, method: "cash" })).status, 409);
    assert.equal((await refund("claim", { refundId: bankRefundId, method: "bank" })).status, 200);
    const record = (bankReference: string) => refund("post", { refundId: bankRefundId, method: "bank", bankReference });
    const refunds = await Promise.all([record(" transfer-9041 "), record("TRANSFER-9041")]);
    for (const result of refunds) assert.equal(result.status, 200, JSON.stringify(result.body));
    const firstRefund = refunds[0]!.body.lines[0].codRefund;
    assert.ok(firstRefund.journalEntryNo);
    assert.equal(firstRefund.bankReference, "TRANSFER-9041");
    assert.equal((await refundQueue()).count, 0);
    assert.equal((await readFollowUp()).body.outstanding, false);
    assert.equal((await readFollowUp()).body.notes.length, 4);
    assert.equal((await changeFollowUp({ ...update, version: updated.body.version })).status, 409);
    assert.equal((await api(owner, "GET", myFollowUpPath)).status, 404);
    assert.equal((await api(owner, "PATCH", myFollowUpPath, { version: updated.body.version, note: "Already settled" })).status, 409);
    assert.equal((await api(owner, "POST", completionPath, { version: updated.body.version })).status, 409);
    assert.equal((await refundReminders(owner)).length, 0);
    assert.equal((await myQueue(owner, "?followUp=due_today")).count, 0);
    assert.equal(refunds[1]!.body.lines[0].codRefund.journalId, firstRefund.journalId);
    assert.equal((await record("DIFFERENT-TRANSFER")).status, 409);
    assert.equal((await action(replacementId, "reversal/approval", reverseApproval)).status, 409);
    assert.equal((await api(owner, "POST", `/api/finance/journal-entries/${firstRefund.journalId}/reverse`, { reason: "Independent reversal" })).status, 409);
    const { rows: [bankGl] } = await pg!.query("SELECT c.code FROM payment_accounts p JOIN chart_of_accounts c ON c.id = p.gl_account_id WHERE p.id = $1", [bankAccountId]);
    const refundLines = await entryLines("steadfast_cod_refund", bankRefundId);
    assert.deepEqual(refundLines.toSorted((a, b) => a.debit - b.debit), [
      { code: bankGl!.code, debit: 0, credit: 80 },
      { code: "2086-SFC", debit: 80, credit: 0 },
    ]);
    const { rows: [audit] } = await pg!.query(
      `SELECT count(*)::int AS payments FROM audit_log
       WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_posted'`,
      [owner.businessId, replacementLine.id],
    );
    assert.equal(audit!.payments, 1);
    const { rows: [timeline] } = await pg!.query(
      `SELECT count(*)::int AS refunds FROM sale_order_events
       WHERE business_id = $1 AND sale_id = $2 AND event_type = 'courier_unexpected_cod_refunded'`,
      [owner.businessId, order.saleId],
    );
    assert.equal(timeline!.refunds, 1);
    const payableBalance = async () => (await pg!.query(
      `SELECT coalesce(sum(l.credit - l.debit), 0)::float8 AS payable
       FROM journal_entry_lines l JOIN chart_of_accounts c ON c.id = l.account_id
       WHERE c.business_id = $1 AND c.code = '2086-SFC'`,
      [owner.businessId],
    )).rows[0]!.payable;
    assert.equal(await payableBalance(), 0);
    const { rows: [sale] } = await pg!.query(`SELECT status, due_amount, fulfillment_status,
      (SELECT count(*)::int FROM sale_payments WHERE sale_id = s.id) AS payments
      FROM sales s WHERE id = $1`, [order.saleId]);
    assert.deepEqual(sale, unchanged.rows[0]);

    const bankReversal = { refundId: bankRefundId, method: "bank", fundsRecovered: true, recoveryId: 0 };
    const bankReversalApproval = { approved: true, refundId: bankRefundId, entryDate: date!.entry_date,
      amountPoisha: 8_000, recoveryReference: "bank-return-9041", reason: "Transfer failed and funds returned" };
    assert.equal((await refund("reversal/post", bankReversal)).status, 400);
    assert.equal((await refund("reversal/approval", { ...bankReversalApproval, entryDate: "2000-01-01" })).status, 409);
    const firstApproval = await refund("reversal/approval", bankReversalApproval);
    assert.equal(firstApproval.status, 200);
    bankReversal.recoveryId = firstApproval.body.lines[0].codRefund.recoveries[0].id;
    assert.equal(await payableBalance(), 0);
    assert.equal((await refund("reversal/approval", { approved: false, refundId: bankRefundId, recoveryId: bankReversal.recoveryId })).status, 200);
    assert.equal((await refund("reversal/post", bankReversal)).status, 409);
    const secondApproval = await refund("reversal/approval", bankReversalApproval);
    assert.equal(secondApproval.status, 200);
    bankReversal.recoveryId = secondApproval.body.lines[0].codRefund.recoveries[0].id;
    assert.equal((await refund("reversal/post", { ...bankReversal, fundsRecovered: false })).status, 400);
    const reversals = await Promise.all([refund("reversal/post", bankReversal), refund("reversal/post", bankReversal)]);
    for (const result of reversals) assert.equal(result.status, 200, JSON.stringify(result.body));
    const reversedBank = reversals[0]!.body.lines[0].codRefund.recoveries[0];
    assert.equal(reversedBank.journalId, reversals[1]!.body.lines[0].codRefund.recoveries[0].journalId);
    assert.ok(reversedBank.journalEntryNo);
    assert.equal(await payableBalance(), 80);
    await pg!.query(`UPDATE steadfast_cod_refund_recoveries
      SET posted_at = (($2::date - 30) + time '12:00') AT TIME ZONE 'Asia/Dhaka' WHERE id = $1`,
    [bankReversal.recoveryId, asOfDate]);
    assert.equal((await refundQueue()).rows[0].ageDays, 30);
    const { rows: reversedBankJournal } = await pg!.query(
      `SELECT j.status, r.reversal_of_entry_id, c.code, l.debit, l.credit
       FROM journal_entries j JOIN journal_entries r ON r.reversal_of_entry_id = j.id
       JOIN journal_entry_lines l ON l.entry_id = r.id JOIN chart_of_accounts c ON c.id = l.account_id
       WHERE j.id = $1 ORDER BY l.debit DESC`, [firstRefund.journalId],
    );
    assert.deepEqual(reversedBankJournal, [
      { status: "reversed", reversal_of_entry_id: firstRefund.journalId, code: bankGl!.code, debit: "80.00", credit: "0.00" },
      { status: "reversed", reversal_of_entry_id: firstRefund.journalId, code: "2086-SFC", debit: "0.00", credit: "80.00" },
    ]);
    assert.equal((await api(owner, "POST", `/api/finance/journal-entries/${reversedBank.journalId}/reverse`, { reason: "Independent reversal" })).status, 409);
    const { rows: [reversalAudit] } = await pg!.query(
      `SELECT count(*)::int AS reversals FROM audit_log
       WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_reversal_posted'`,
      [owner.businessId, replacementLine.id],
    );
    assert.equal(reversalAudit!.reversals, 1);
    const { rows: [reversalTimeline] } = await pg!.query(
      `SELECT count(*)::int AS reversals FROM sale_order_events
       WHERE business_id = $1 AND sale_id = $2 AND event_type = 'courier_unexpected_cod_refund_reversed'`, [owner.businessId, order.saleId],
    );
    assert.equal(reversalTimeline!.reversals, 1);
    assert.equal((await refund("approval", bankApproval)).status, 409);
    const reissued = await refund("approval", { ...bankApproval, previousRefundId: bankRefundId, expectedAmountPoisha: 8_000 });
    assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
    const reissueId = reissued.body.lines[0].codRefund.id;
    assert.notEqual(reissueId, bankRefundId);
    assert.equal(reissued.body.lines[0].codRefundHistory[0].id, bankRefundId);
    assert.equal((await refund("claim", { refundId: reissueId, method: "bank" })).status, 200);
    assert.equal((await record("TRANSFER-9041")).status, 409);
    assert.equal((await refund("reversal/post", bankReversal)).status, 200);
    assert.equal((await refund("post", { refundId: reissueId, method: "bank", bankReference: "transfer-9041" })).status, 409);
    assert.equal((await refund("post", { refundId: reissueId, method: "bank", bankReference: "retry-9041" })).status, 200);
    assert.equal(await payableBalance(), 0);
    const bankPartial = { ...bankReversalApproval, refundId: reissueId, amountPoisha: 1_234, recoveryReference: "BANK-PARTIAL-9041" };
    assert.equal((await refund("reversal/approval", { ...bankPartial, recoveryReference: " Bank-Return-9041 " })).status, 409);
    const partialBankApproval = await refund("reversal/approval", bankPartial);
    assert.equal(partialBankApproval.status, 200, JSON.stringify(partialBankApproval.body));
    const bankPartialId = partialBankApproval.body.lines[0].codRefund.recoveries[0].id;
    assert.equal((await refund("reversal/post", { ...bankReversal, refundId: reissueId, recoveryId: bankPartialId })).status, 200);
    assert.equal(await payableBalance(), 12.34);
    const restoredQueue = await refundQueue();
    assert.equal(restoredQueue.payablePoisha, 1_234);
    assert.equal(restoredQueue.count, 1);
    assert.equal(restoredQueue.rows[0].payoutId, replacementId);
    assert.equal(restoredQueue.rows[0].lineId, replacementLine.id);
    assert.equal(restoredQueue.rows[0].restoredByReversal, true);
    assert.equal(restoredQueue.rows[0].status, "needs_approval");
    assert.equal(restoredQueue.rows[0].assigneeUserId, owner.userId);
    assert.equal(restoredQueue.rows[0].nextFollowUpDate, asOfDate);
    const bulkBankApproval = { method: "bank", bankAccountId, reason: "Follow-up confirmed payment details" };
    const replacementItem = {
      payoutId: replacementId, lineId: replacementLine.id, previousRefundId: reissueId, expectedAmountPoisha: 1_234,
    };
    const replacementApproval = { approval: bulkBankApproval, items: [replacementItem] };
    const beforeCompletion = await bulkRefund("approval", replacementApproval);
    assert.equal(beforeCompletion.status, 200, JSON.stringify(beforeCompletion.body));
    assert.equal(beforeCompletion.body.results[0].success, false);
    assert.match(beforeCompletion.body.results[0].message, /follow-up/i);
    const restoredReminder = (await refundReminders(owner))[0];
    assert.ok(restoredReminder);
    assert.notEqual(restoredReminder.id, dueReminder.id);
    const overdueDate = new Date(Date.parse(asOfDate) - 86_400_000).toISOString().slice(0, 10);
    const movedToOverdue = await changeFollowUp({ version: updated.body.version, assigneeUserId: owner.userId, nextFollowUpDate: overdueDate });
    assert.equal(movedToOverdue.status, 200, JSON.stringify(movedToOverdue.body));
    const overdueQueue = await myQueue(owner, "?followUp=overdue");
    assert.equal(overdueQueue.count, 1);
    assert.equal(overdueQueue.payablePoisha, 1_234);
    assert.equal(overdueQueue.rows[0].nextFollowUpDate, overdueDate);
    assert.equal((await myQueue(owner, "?followUp=due_today")).count, 0);
    const completedAgain = await api(owner, "POST", completionPath, { version: movedToOverdue.body.version });
    assert.equal(completedAgain.status, 200, JSON.stringify(completedAgain.body));
    const cleared = await changeFollowUp({ version: completedAgain.body.version, assigneeUserId: null, nextFollowUpDate: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.assigneeUserId, null);
    assert.equal(cleared.body.nextFollowUpDate, null);
    assert.equal(cleared.body.notes.length, 4);
    assert.equal((await myQueue(owner)).count, 0);
    assert.equal((await refundReminders(owner)).length, 0);
    const stillPayable = await refundQueue("?followUp=completed");
    assert.equal(stillPayable.payablePoisha, 1_234);
    assert.equal(stillPayable.rows[0].assigneeUserId, null);
    assert.equal(stillPayable.rows[0].followUpCompletedBy, movedToOverdue.body.assigneeName);
    assert.notEqual(stillPayable.rows[0].followUpCompletedBy, completerName);
    assert.equal(stillPayable.rows[0].followUpCompletedAt, completedAgain.body.completedAt);
    assert.equal(stillPayable.rows[0].latestRefundId, reissueId);
    assert.equal(restoredQueue.rows[0].ageDays, 0);
    assert.equal(restoredQueue.rows[0].outstandingSince, restoredQueue.asOfDate);
    assert.equal((await refundQueue("?minAgeDays=30")).count, 0);
    assert.ok((await queueCsv("status=needs_approval")).some((row) => row.includes(",12.34,,,Yes,")));
    assert.deepEqual((await entryLines("steadfast_cod_refund_reversal", bankPartialId)).toSorted((a, b) => b.debit - a.debit), [
      { code: bankGl!.code, debit: 12.34, credit: 0 },
      { code: "2086-SFC", debit: 0, credit: 12.34 },
    ]);
    assert.equal((await refund("reversal/approval", { ...bankPartial, amountPoisha: 6_767, recoveryReference: "TOO-MUCH" })).status, 409);
    assert.equal((await refund("reversal/approval", bankPartial)).status, 409);
    assert.equal((await refund("approval", { ...bankApproval, previousRefundId: reissueId, expectedAmountPoisha: 8_000 })).status, 409);
    assert.equal((await bulkRefund("approval", replacementApproval, staffCtx)).status, 403);
    assert.equal((await bulkRefund("approval", { ...replacementApproval, items: [replacementItem, replacementItem] })).status, 400);
    const partialReplacement = await bulkRefund("approval", { ...replacementApproval, items: [
      replacementItem, { ...replacementItem, payoutId, lineId: heldLine.id },
    ] });
    assert.equal(partialReplacement.status, 200, JSON.stringify(partialReplacement.body));
    assert.deepEqual(partialReplacement.body.results.map((row: { success: boolean }) => row.success), [true, false]);
    const partialReplacementAttempt = (await get(replacementId)).lines[0].codRefund;
    assert.equal(partialReplacementAttempt.amountPoisha, 1_234);
    assert.equal((await refundQueue()).rows[0].approvedPoisha, 1_234);
    assert.equal((await refundQueue("?followUp=completed&status=approved")).count, 1);
    const replacementBankTransfer = {
      payoutId: replacementId, lineId: replacementLine.id, refundId: partialReplacementAttempt.id, method: "bank",
    };
    const claimBatch = { items: [replacementBankTransfer] };
    assert.equal((await bulkRefund("claim", claimBatch, staffCtx)).status, 403);
    assert.equal((await bulkRefund("claim", claimBatch)).body.results[0].success, true);
    assert.equal((await refundQueue("?followUp=completed&status=in_progress")).rows[0].refundClaimedBy, owner.userId);
    const postBatch = { fundsPaid: true, items: [{ ...replacementBankTransfer, bankReference: "replacement-portion-9041" }] };
    assert.equal((await bulkRefund("post", postBatch, staffCtx)).status, 403);
    assert.equal((await bulkRefund("post", { ...postBatch, fundsPaid: false })).status, 400);
    const duplicateBankReference = await bulkRefund("post", { ...postBatch, items: [{ ...replacementBankTransfer, bankReference: "retry-9041" }] });
    assert.equal(duplicateBankReference.body.results[0].success, false);
    const confirmationHeader = "payout_id,line_id,refund_id,consignment_id,bank_account_id,amount_bdt,bank_reference";
    const csvRecord = (reference: string, amount = "12.34", accountId = bankAccountId, shipment = consignment) =>
      `${replacementId},${replacementLine.id},${partialReplacementAttempt.id},${shipment},${accountId},${amount},${reference}`;
    const confirmationCsv = (records: string[]) => "\uFEFF" + [confirmationHeader, ...records].join("\r\n");
    const bankConfirmation = (records: string[], fundsPaid = true, actor = owner, selection?: number[]) => bulkRefund("bank-confirmations", {
      csv: confirmationCsv(records), fundsPaid, ...(selection && { records: selection }),
    }, actor);
    const previewConfirmation = (records: string[], actor = owner) => bulkRefund("bank-confirmations/preview", {
      csv: confirmationCsv(records),
    }, actor);
    const previewCorrection = (csv: string) => bulkRefund("bank-confirmations/preview", { csv });
    const historyPath = `${queuePath}/bulk/bank-confirmations/history`;
    const rejectedHistoryCsv = (batchId: number, actor = owner) => fetch(`${baseUrl}${historyPath}/${batchId}/rejections`, {
      headers: { Authorization: `Bearer ${actor.token}`, "X-Business-Id": String(actor.businessId) },
    });
    const confirmedRecord = csvRecord('"replacement-portion-9041"');
    assert.equal((await previewConfirmation([confirmedRecord], staffCtx)).status, 403);
    assert.equal((await bankConfirmation([confirmedRecord], true, staffCtx)).status, 403);
    assert.equal((await bankConfirmation([confirmedRecord], false)).status, 400);
    assert.equal((await bankConfirmation([confirmedRecord, confirmedRecord])).status, 400);
    const invalidRecord = `${payoutId},${heldLine.id},${bankRefundId},${consignment},${bankAccountId},80.00`;
    for (const repeated of [confirmedRecord, `${invalidRecord},REPLACEMENT-PORTION-9041`]) {
      const duplicates = await previewConfirmation([confirmedRecord, repeated]);
      assert.equal(duplicates.status, 200, JSON.stringify(duplicates.body));
      assert.equal(duplicates.body.hasFileDuplicates, true);
      assert.deepEqual(duplicates.body.results.map(({ status }: { status: string }) => status), ["duplicate", "duplicate"]);
      const exportedDuplicates = await previewCorrection(duplicates.body.rejectedCsv);
      assert.equal(exportedDuplicates.body.hasFileDuplicates, true);
      assert.match(duplicates.body.rejectedCsv, /,2,duplicate,This /);
      const [header, firstRecord] = duplicates.body.rejectedCsv.split("\r\n");
      const deduplicated = await previewCorrection(`${header}\r\n${firstRecord}\r\n`);
      assert.equal(deduplicated.body.results[0].status, "matched");
    }
    assert.equal((await bankConfirmation([confirmedRecord, `${invalidRecord},REPLACEMENT-PORTION-9041`])).status, 400);
    assert.equal((await bankConfirmation([confirmedRecord, "broken,row"])).status, 400);
    assert.deepEqual((await api(owner, "GET", historyPath)).body, { rows: [], hasNext: false });
    assert.equal((await api(staffCtx, "GET", historyPath)).status, 403);
    for (const mismatched of [
      csvRecord("NEW-REF", "12.35"), csvRecord("NEW-REF", "12.34", bankAccountId + 1),
      csvRecord("NEW-REF", "12.34", bankAccountId, "9999"), csvRecord("retry-9041"),
    ]) {
      const failure = await bankConfirmation(mismatched.includes(",12.35,")
        ? [mismatched, `${invalidRecord},STILL-INELIGIBLE`] : [mismatched]);
      assert.equal(failure.status, 200, JSON.stringify(failure.body));
      assert.equal(failure.body.results[0].success, false);
    }
    const confirmationRows = [confirmedRecord, `${invalidRecord},INELIGIBLE-9041`];
    const preview = await previewConfirmation(confirmationRows);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.hasFileDuplicates, false);
    assert.deepEqual(preview.body.results.map(({ row, status }: { row: number; status: string }) => [row, status]), [[2, "matched"], [3, "mismatch"]]);
    assert.equal(preview.body.results[0].amountPoisha, 1_234);
    assert.equal(preview.body.rejectedCsv.split("\r\n")[0], `${confirmationHeader},source_record,rejection_status,rejection_reason`);
    assert.match(preview.body.rejectedCsv, /,INELIGIBLE-9041,3,mismatch,/);
    assert.doesNotMatch(preview.body.rejectedCsv, /REPLACEMENT-PORTION-9041/);
    const mismatch = await previewConfirmation([csvRecord('"replacement-portion-9041"', "12.35")]);
    assert.equal(mismatch.body.results[0].status, "mismatch");
    assert.match(mismatch.body.results[0].message, /amount/);
    assert.match(mismatch.body.rejectedCsv, /,12\.35,REPLACEMENT-PORTION-9041,2,mismatch,The CSV amount differs/);
    const rejectedHistory = await api(owner, "GET", `${historyPath}?outcome=rejected`);
    const amountBatch = rejectedHistory.body.rows.find((batch: { outcomes: { message: string }[] }) =>
      batch.outcomes.some(({ message }) => message.includes("amount differs")));
    assert.ok(amountBatch?.hasRejectedRows);
    const batchDownload = await rejectedHistoryCsv(amountBatch.id);
    assert.equal(batchDownload.status, 200);
    assert.match(batchDownload.headers.get("content-disposition") ?? "", new RegExp(`steadfast-refund-batch-${amountBatch.id}-rejected\\.csv`));
    const rejectedFile = await batchDownload.text();
    assert.match(rejectedFile.split("\r\n")[0] ?? "", /,source_batch_id$/);
    assert.match(rejectedFile, new RegExp(`,${bankAccountId},12\\.35,,2,rejected,The CSV amount differs`));
    assert.equal((await previewCorrection(rejectedFile)).status, 400);
    assert.equal((await rejectedHistoryCsv(amountBatch.id, staffCtx)).status, 403);
    assert.equal((await rejectedHistoryCsv(amountBatch.id, otherOwner)).status, 404);
    const corrected = rejectedFile.split("\r\n").slice(0, 2).join("\r\n").replace(",12.35,,", ",12.34,REPLACEMENT-PORTION-9041,");
    const correctedPreview = await previewCorrection(corrected);
    assert.equal(correctedPreview.body.results[0].status, "matched");
    assert.equal(correctedPreview.body.rejectedCsv, null);
    assert.equal(correctedPreview.body.sourceBatchId, amountBatch.id);
    assert.equal((await bulkRefund("bank-confirmations/preview", { csv: corrected }, otherOwner)).status, 404);
    assert.equal((await bulkRefund("bank-confirmations/preview", { csv: corrected, sourceBatchId: amountBatch.id + 1 })).status, 400);
    const olderFile = corrected.split("\r\n").map((row) => row.slice(0, row.lastIndexOf(","))).join("\r\n");
    const olderPreview = await bulkRefund("bank-confirmations/preview", { csv: olderFile, sourceBatchId: amountBatch.id });
    assert.equal(olderPreview.body.sourceBatchId, amountBatch.id);
    assert.equal(olderPreview.body.results[0].status, "matched");
    assert.equal((await previewCorrection(corrected.replace(",2,rejected,", ",3,rejected,"))).status, 400);
    assert.equal((await bulkRefund("bank-confirmations", { csv: corrected, fundsPaid: true, records: [] })).status, 400);
    const beforeCorrection = await api(owner, "GET", `${historyPath}?batchId=${amountBatch.id}`);
    assert.deepEqual(beforeCorrection.body.rows[0].review, [{ row: 2, resolvedByBatchId: null }, { row: 3, resolvedByBatchId: null }]);
    const guarded = await previewConfirmation([csvRecord("-007", "12.35")]);
    assert.match(guarded.body.rejectedCsv, /,'-007,/);
    const guardedRoundTrip = await previewCorrection(guarded.body.rejectedCsv.replace(",12.35,", ",12.34,"));
    assert.equal(guardedRoundTrip.body.results[0].bankReference, "-007");
    assert.equal(guardedRoundTrip.body.results[0].status, "matched");
    const existingTransfer = await previewConfirmation([csvRecord("retry-9041")]);
    assert.equal(existingTransfer.body.results[0].status, "duplicate");
    assert.equal(existingTransfer.body.hasFileDuplicates, false);
    const duplicateCorrection = await previewCorrection(existingTransfer.body.rejectedCsv.replace(",duplicate,", ",matched,"));
    assert.equal(duplicateCorrection.body.results[0].status, "duplicate");
    const afterPreview = (await get(replacementId)).lines[0].codRefund;
    assert.equal(afterPreview.postedAt, null);
    assert.equal(afterPreview.journalId, null);
    assert.equal(await payableBalance(), 12.34);
    assert.equal((await bankConfirmation(confirmationRows, true, owner, [2, 2])).status, 400);
    assert.equal((await bankConfirmation(confirmationRows, true, owner, [2, 5])).status, 400);
    assert.equal((await refund("release", { refundId: partialReplacementAttempt.id, unpaid: true })).status, 200);
    const stalePreview = await bankConfirmation(confirmationRows, true, owner, [2]);
    assert.equal(stalePreview.body.results[0].success, false);
    assert.equal((await bulkRefund("claim", claimBatch)).body.results[0].success, true);
    const [queuePost, repeatedPost] = await Promise.all([
      bulkRefund("bank-confirmations", { csv: corrected, fundsPaid: true, records: [2] }),
      bankConfirmation(confirmationRows, true, owner, [2, 3]),
    ]);
    for (const result of [queuePost, repeatedPost]) {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body.results.map(({ row, success }: { row: number; success: boolean }) => [row, success]), [
        [2, true], ...(result === repeatedPost ? [[3, false]] : []),
      ]);
      assert.equal(result.body.results[0].bankReference, "REPLACEMENT-PORTION-9041");
    }
    const replayPreview = await previewConfirmation(confirmationRows);
    assert.equal(replayPreview.body.results[0].status, "already_posted");
    const correctionReplay = await previewCorrection(corrected);
    assert.equal(correctionReplay.body.results[0].status, "already_posted");
    assert.equal(correctionReplay.body.rejectedCsv, null);
    assert.equal((await bulkRefund("post", postBatch)).body.results[0].success, true);
    assert.ok((await get(replacementId)).lines[0].codRefund.journalId);
    const { rows: [completedPaymentAudit] } = await pg!.query(
      `SELECT count(*)::int AS payments, min(metadata->>'source') AS source FROM audit_log
       WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_posted'
         AND metadata->>'refundId' = $3`,
      [owner.businessId, replacementLine.id, String(partialReplacementAttempt.id)],
    );
    assert.equal(completedPaymentAudit!.payments, 1);
    assert.equal(completedPaymentAudit!.source, "bank_confirmation_csv");
    const history = await api(owner, "GET", historyPath);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.rows.length, 7);
    assert.equal(history.body.hasNext, false);
    type HistoryOutcome = { row: number; status: string; refundId: number; journalId?: number; message?: string };
    type HistoryBatch = { id: number; actorUserId: number; actorName: string; submittedAt: string; outcomes: HistoryOutcome[] };
    const historyBatches = history.body.rows as HistoryBatch[];
    const linkedBatch = history.body.rows.find((batch: { sourceBatchId: number | null }) => batch.sourceBatchId === amountBatch.id);
    assert.equal(linkedBatch?.outcomes[0].sourceRecord, 2);
    const afterCorrection = await api(owner, "GET", `${historyPath}?batchId=${amountBatch.id}`);
    assert.deepEqual(afterCorrection.body.rows[0].review, [{ row: 2, resolvedByBatchId: linkedBatch.id }, { row: 3, resolvedByBatchId: null }]);
    assert.ok(historyBatches.every((batch) => batch.actorUserId === owner.userId && batch.actorName && Number.isFinite(Date.parse(batch.submittedAt))));
    const [postedBatch] = historyBatches.filter((batch) => batch.outcomes.some(({ status }) => status === "posted"));
    assert.ok(postedBatch);
    const postedOutcomes = historyBatches.flatMap((batch) => batch.outcomes).filter(({ status }) => status === "posted");
    assert.deepEqual(postedOutcomes.map(({ refundId, journalId }) => [refundId, journalId]), [
      [partialReplacementAttempt.id, (await get(replacementId)).lines[0].codRefund.journalId],
    ]);
    const mixedBatch = historyBatches.find((batch) => batch.outcomes.length === 2);
    assert.equal(mixedBatch?.outcomes[1]?.status, "rejected");
    assert.ok(mixedBatch?.outcomes[1]?.message);
    const mixedDownload = await rejectedHistoryCsv(mixedBatch!.id);
    const mixedCsv = await mixedDownload.text();
    assert.equal(mixedDownload.status, 200);
    assert.equal(mixedCsv.trimEnd().split("\r\n").length, 2);
    assert.ok(mixedCsv.includes(`${payoutId},${heldLine.id},${bankRefundId},`));
    assert.ok(!mixedCsv.includes(`${replacementId},${replacementLine.id},${partialReplacementAttempt.id},`));
    const onlyDuplicate = historyBatches.find((batch) => batch.outcomes.length === 1 && batch.outcomes[0]?.status === "duplicate");
    assert.ok(onlyDuplicate);
    assert.equal((await rejectedHistoryCsv(onlyDuplicate.id)).status, 404);
    assert.equal(historyBatches.filter((batch) => batch.outcomes.some(({ status }) => status === "duplicate")).length, 2);
    assert.ok(historyBatches.every((batch) => batch.outcomes.every((outcome) => !("bankReference" in outcome))));
    const { rows: [correlatedAudit] } = await pg!.query(
      `SELECT p.action FROM audit_log b JOIN audit_log p ON p.business_id = b.business_id AND p.request_id = b.request_id
       WHERE b.id = $1 AND p.action = 'finance.steadfast_cod_refund_posted'`, [postedBatch.id],
    );
    assert.equal(correlatedAudit?.action, "finance.steadfast_cod_refund_posted");
    assert.deepEqual((await api(otherOwner, "GET", historyPath)).body, { rows: [], hasNext: false });
    assert.equal((await api(owner, "GET", `${historyPath}?page=0`)).status, 400);
    assert.equal((await api(owner, "GET", `${historyPath}?from=2026-03-02&to=2026-03-01`)).status, 400);
    assert.equal((await api(owner, "GET", `${historyPath}?outcome=unknown&format=csv`)).status, 400);
    assert.deepEqual((await api(owner, "GET", `${historyPath}/staff`)).body, [{ id: owner.userId, name: postedBatch.actorName }]);
    assert.deepEqual((await api(otherOwner, "GET", `${historyPath}/staff`)).body, []);
    assert.equal((await api(staffCtx, "GET", `${historyPath}/staff`)).status, 403);
    assert.deepEqual((await api(owner, "GET", `${historyPath}?actor=${otherOwner.userId}`)).body.rows, []);
    const duplicates = await api(owner, "GET", `${historyPath}?actor=${owner.userId}&outcome=duplicate`);
    assert.equal(duplicates.status, 200, JSON.stringify(duplicates.body));
    assert.equal(duplicates.body.rows.length, 2);
    assert.ok((duplicates.body.rows as HistoryBatch[]).every((batch) => batch.outcomes.every(({ status }) => status === "duplicate")));
    // Either concurrent submission can win. Seed only the posted outcome
    // here so the date-filter fixture is independent of that winner.
    const { rows: [datedBatch] } = await pg!.query(`
      INSERT INTO audit_log (business_id, actor_user_id, action, entity_type, created_at, metadata)
      SELECT business_id, actor_user_id, action, entity_type, '2026-03-01T18:00:00Z'::timestamptz,
        jsonb_set(metadata, '{outcomes}', jsonb_path_query_array(metadata, '$.outcomes[*] ? (@.status == "posted")'))
      FROM audit_log WHERE id = $1 AND business_id = $2 RETURNING id`,
    [postedBatch.id, owner.businessId]);
    const postedFilters = `from=2026-03-02&to=2026-03-02&actor=${owner.userId}&outcome=posted`;
    const filtered = await api(owner, "GET", `${historyPath}?${postedFilters}`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.deepEqual(filtered.body.rows.map(({ id }: HistoryBatch) => id), [datedBatch?.id]);
    assert.deepEqual((await api(owner, "GET", `${historyPath}?to=2026-03-01&outcome=posted`)).body.rows, []);
    const historyCsv = (query: string) => fetch(`${baseUrl}${historyPath}?format=csv&${query}`, {
      headers: { Authorization: `Bearer ${owner.token}`, "X-Business-Id": String(owner.businessId) },
    });
    const exportResponse = await historyCsv(postedFilters);
    assert.equal(exportResponse.status, 200);
    assert.match(exportResponse.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(exportResponse.headers.get("content-disposition") ?? "", /steadfast-bank-confirmation-history\.csv/);
    const [csvHeader, csvPosted, ...csvRemaining] = (await exportResponse.text()).trimEnd().split("\r\n");
    assert.match(csvHeader ?? "", /submitted_at_utc,staff_id,staff_name/);
    assert.ok(csvPosted?.startsWith(`${datedBatch?.id},2026-03-01T18:00:00.000Z,${owner.userId},`));
    assert.ok(csvPosted?.endsWith(`,12.34,posted,${postedOutcomes[0]?.journalId},`));
    assert.deepEqual(csvRemaining, []);
    const duplicateExport = await historyCsv("outcome=duplicate");
    const [, ...duplicateRows] = (await duplicateExport.text()).trimEnd().split("\r\n");
    assert.equal(duplicateRows.length, 2);
    assert.ok(duplicateRows.every((row) => row.includes(",duplicate,,")));
    const { rows: [legacyBatch] } = await pg!.query(`
      INSERT INTO audit_log (business_id, actor_user_id, action, entity_type, metadata)
      SELECT business_id, actor_user_id, action, entity_type,
             jsonb_set(metadata, '{outcomes,0}', (metadata #> '{outcomes,0}') - 'bankAccountId')
      FROM audit_log WHERE id = $1 AND business_id = $2 RETURNING id`,
    [amountBatch.id, owner.businessId]);
    const legacyDownload = await rejectedHistoryCsv(legacyBatch!.id);
    assert.equal(legacyDownload.status, 200);
    const legacyCsv = (await legacyDownload.text()).trimEnd();
    assert.equal(legacyCsv, rejectedFile.trimEnd().split("\r\n").map((row) =>
      row.endsWith(`,${amountBatch.id}`) ? row.slice(0, -(String(amountBatch.id).length)) + legacyBatch!.id : row).join("\r\n"));
    const legacyCorrected = legacyCsv.split("\r\n").slice(0, 2).join("\r\n").replace(",12.35,,", ",12.34,REPLACEMENT-PORTION-9041,");
    const wrongTransfer = await bulkRefund("bank-confirmations", {
      csv: legacyCorrected.replace("REPLACEMENT-PORTION-9041", "RETRY-9041"), fundsPaid: true, records: [2],
    });
    assert.equal(wrongTransfer.body.results[0].success, false);
    const stillUnresolved = await api(owner, "GET", `${historyPath}?batchId=${legacyBatch!.id}`);
    assert.equal(stillUnresolved.body.rows[0].review[0].resolvedByBatchId, null);
    const reviewOnly = await bulkRefund("bank-confirmations", { csv: legacyCorrected, fundsPaid: true, records: [] });
    assert.equal(reviewOnly.status, 200, JSON.stringify(reviewOnly.body));
    assert.deepEqual(reviewOnly.body.results, []);
    const reviewed = await api(owner, "GET", `${historyPath}?batchId=${legacyBatch!.id}`);
    assert.ok(reviewed.body.rows[0].review[0].resolvedByBatchId);
    assert.equal(reviewed.body.rows[0].review[1].resolvedByBatchId, null);
    const needsReviewFilters = `outcome=needs_review&actor=${owner.userId}`;
    for (const batchId of [amountBatch.id, legacyBatch!.id]) {
      const unresolved = await api(owner, "GET", `${historyPath}?${needsReviewFilters}&batchId=${batchId}`);
      assert.equal(unresolved.status, 200, JSON.stringify(unresolved.body));
      assert.deepEqual(unresolved.body.rows[0].review, [{ row: 3, resolvedByBatchId: null }]);
      assert.deepEqual(unresolved.body.rows[0].outcomes.map(({ row, status }: HistoryOutcome) => [row, status]), [[3, "rejected"]]);
    }
    assert.deepEqual((await api(otherOwner, "GET", `${historyPath}?outcome=needs_review`)).body, { rows: [], hasNext: false });
    assert.deepEqual((await api(owner, "GET", `${historyPath}?outcome=needs_review&actor=${otherOwner.userId}`)).body.rows, []);
    assert.deepEqual((await api(owner, "GET", `${historyPath}?${needsReviewFilters}&from=2026-03-02&to=2026-03-02`)).body.rows, []);
    const [correctionHeader, , unresolvedRecord] = rejectedFile.trimEnd().split("\r\n");
    const anotherCorrection = [correctionHeader, unresolvedRecord!.replace(",80.00,,", ",80.00,INELIGIBLE-9041,")].join("\r\n");
    const rejectedCorrection = await bulkRefund("bank-confirmations", { csv: anotherCorrection, records: [2], fundsPaid: true });
    assert.equal(rejectedCorrection.status, 200, JSON.stringify(rejectedCorrection.body));
    assert.equal(rejectedCorrection.body.results[0].success, false);
    const openBatches = await api(owner, "GET", `${historyPath}?${needsReviewFilters}`);
    const openCorrection = openBatches.body.rows.find((batch: { sourceBatchId: number | null }) => batch.sourceBatchId === amountBatch.id);
    assert.ok(openCorrection);
    assert.equal(openCorrection.outcomes[0].sourceRecord, 3);
    await pg!.query(`
      INSERT INTO audit_log (business_id, actor_user_id, action, entity_type, created_at, metadata)
      SELECT business_id, actor_user_id, action, entity_type, created_at, metadata
      FROM audit_log CROSS JOIN generate_series(1, 10) WHERE id = $1 AND business_id = $2`, [openCorrection.id, owner.businessId]);
    const openFirstPage = await api(owner, "GET", `${historyPath}?${needsReviewFilters}`);
    const openSecondPage = await api(owner, "GET", `${historyPath}?${needsReviewFilters}&page=2`);
    assert.equal(openFirstPage.body.rows.length, 10);
    assert.equal(openFirstPage.body.hasNext, true);
    assert.equal(openSecondPage.body.hasNext, false);
    const openExport = await historyCsv(`${needsReviewFilters}&page=1`);
    assert.equal(openExport.status, 200);
    assert.match(openExport.headers.get("content-disposition") ?? "", /steadfast-bank-confirmations-needs-review\.csv/);
    const [openHeader, ...openRecords] = (await openExport.text()).trimEnd().split("\r\n");
    assert.match(openHeader ?? "", /reason,source_batch_id,source_record,review_status$/);
    const visibleOpen = [...openFirstPage.body.rows, ...openSecondPage.body.rows] as HistoryBatch[];
    assert.equal(openRecords.length, visibleOpen.flatMap(({ outcomes }) => outcomes).length);
    assert.ok(openRecords.every((row) => row.includes(",rejected,,") && row.endsWith(",needs_review")));
    assert.ok(openRecords.some((row) => row.startsWith(`${openCorrection.id},`) && row.endsWith(`,${amountBatch.id},3,needs_review`)));
    await pg!.query(`
      INSERT INTO audit_log (business_id, actor_user_id, action, entity_type, created_at, metadata)
      SELECT business_id, actor_user_id, action, entity_type, created_at,
             jsonb_set(metadata, '{actorName}', to_jsonb('=review'::text))
      FROM audit_log CROSS JOIN generate_series(1, 10) WHERE id = $1 AND business_id = $2`,
    [datedBatch?.id, owner.businessId]);
    const postedFirstPage = await api(owner, "GET", `${historyPath}?${postedFilters}`);
    assert.equal(postedFirstPage.body.rows.length, 10);
    assert.equal(postedFirstPage.body.hasNext, true);
    const allPostedCsv = (await (await historyCsv(`${postedFilters}&page=1`)).text()).trimEnd().split("\r\n");
    assert.equal(allPostedCsv.length, 12);
    assert.match(allPostedCsv[1] ?? "", /,'=review,/);
    assert.equal(await payableBalance(), 0);
    assert.equal((await refundQueue()).count, 0);
    assert.equal((await refundQueue("?followUp=completed")).count, 0);
    assert.equal((await action(replacementId, "reversal/approval", reverseApproval)).status, 409);

    const secondConsignment = "9042";
    const secondOrder = await seedReturnedCod(secondConsignment);
    await inspectReturn(secondOrder.saleId);
    const cashReference = `CASH-${secondOrder.saleId}`;
    assert.equal((await importCsv("settlement", `${statementHeader}\n${cashReference},${secondConsignment},${secondOrder.invoice},65,0,BDT`)).status, 201);
    const cashPayoutId = await idFor(cashReference);
    await approveAndPost(cashPayoutId, cashReference, 65);
    await pg!.query(`UPDATE sslcommerz_payouts
      SET completed_at = (($2::date - 40) + time '12:00') AT TIME ZONE 'Asia/Dhaka' WHERE id = $1`,
    [cashPayoutId, asOfDate]);
    const cashLine = (await get(cashPayoutId)).lines[0];
    const cashRefund = (op: string, payload: unknown) => refundAction(cashPayoutId, cashLine.id, op, payload);
    const bankOnCashLine = await cashRefund("approval", bankApproval);
    assert.equal(bankOnCashLine.status, 200);
    const abandonedId = bankOnCashLine.body.lines[0].codRefund.id;
    assert.equal((await cashRefund("claim", { refundId: abandonedId, method: "bank" })).status, 200);
    assert.equal((await cashRefund("post", { refundId: abandonedId, method: "bank", bankReference: "transfer-9041" })).status, 409);
    assert.equal((await get(cashPayoutId)).lines[0].codRefund.postedAt, null);
    assert.equal((await cashRefund("release", { refundId: abandonedId, unpaid: true })).status, 200);
    assert.equal((await cashRefund("approval", { refundId: abandonedId, approved: false })).status, 200);
    const register = await api(owner, "POST", "/api/registers", { name: "COD refund drawer" });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    const drawer = await api(owner, "POST", `/api/registers/${register.body.data.id}/open`, { openingCash: 100 });
    assert.equal(drawer.status, 201, JSON.stringify(drawer.body));
    const cashApproved = await cashRefund("approval", cashApproval);
    assert.equal(cashApproved.status, 200);
    const cashRefundId = cashApproved.body.lines[0].codRefund.id;
    const cashAttempt = { refundId: cashRefundId, method: "cash" };
    assert.equal((await cashRefund("claim", cashAttempt)).status, 200);
    const cashPayments = await Promise.all([cashRefund("post", cashAttempt), cashRefund("post", cashAttempt)]);
    for (const result of cashPayments) assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(cashPayments[0]!.body.lines[0].codRefund.journalId, cashPayments[1]!.body.lines[0].codRefund.journalId);
    const { rows: cashMovements } = await pg!.query(
      `SELECT amount, type FROM register_transactions
       WHERE business_id = $1 AND session_id = $2 AND reference_type = 'steadfast_cod_refund' AND reference_id = $3`,
      [owner.businessId, drawer.body.data.id, cashRefundId],
    );
    assert.deepEqual(cashMovements, [{ amount: "65.00", type: "cash_refund" }]);
    const cashJournal = await entryLines("steadfast_cod_refund", cashRefundId);
    assert.deepEqual(cashJournal.find(({ code }) => code === "2086-SFC"), { code: "2086-SFC", debit: 65, credit: 0 });
    assert.equal(cashJournal.find(({ credit }) => credit > 0)?.credit, 65);
    const cashReversalApproval = { ...reverseApproval, refundId: cashRefundId, amountPoisha: 1_500,
      recoveryReference: "cash-return-9042-one", reason: "Customer returned cash" };
    const cashReversal = await cashRefund("reversal/approval", cashReversalApproval);
    assert.equal(cashReversal.status, 200, JSON.stringify(cashReversal.body));
    const cashRecoveryId = cashReversal.body.lines[0].codRefund.recoveries[0].id;
    const confirmCashReturn = (recoveryId: number) => cashRefund("reversal/post", { ...cashAttempt, recoveryId, fundsRecovered: true });
    const cashReturns = await Promise.all([
      confirmCashReturn(cashRecoveryId), confirmCashReturn(cashRecoveryId),
    ]);
    for (const result of cashReturns) assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(cashReturns[0]!.body.lines[0].codRefund.recoveries[0].journalId, cashReturns[1]!.body.lines[0].codRefund.recoveries[0].journalId);
    assert.equal(cashReturns[0]!.body.lines[0].codRefundPayablePoisha, 1_500);
    const { rows: returnMovements } = await pg!.query(
      `SELECT amount, type FROM register_transactions
       WHERE business_id = $1 AND session_id = $2 AND reference_type = 'steadfast_cod_refund_recovery' AND reference_id = $3`,
      [owner.businessId, drawer.body.data.id, cashRecoveryId],
    );
    assert.deepEqual(returnMovements, [{ amount: "15.00", type: "cash_in" }]);
    assert.equal(await payableBalance(), 15);
    await pg!.query(`UPDATE steadfast_cod_refund_recoveries
      SET posted_at = (($2::date - 20) + time '12:00') AT TIME ZONE 'Asia/Dhaka' WHERE id = $1`,
    [cashRecoveryId, asOfDate]);
    const { rows: partialAudit } = await pg!.query(
      `SELECT (metadata->>'amountPoisha')::int AS amount FROM audit_log
       WHERE business_id = $1 AND entity_id = $2 AND action = 'finance.steadfast_cod_refund_reversal_posted'`,
      [owner.businessId, cashLine.id],
    );
    assert.deepEqual(partialAudit, [{ amount: 1500 }]);
    assert.equal((await action(cashPayoutId, "reversal/approval", reverseApproval)).status, 409);
    const remainingCashApproval = await cashRefund("reversal/approval", {
      ...cashReversalApproval, amountPoisha: 5_000, recoveryReference: "cash-return-9042-two",
    });
    assert.equal(remainingCashApproval.status, 200);
    const remainingCashId = remainingCashApproval.body.lines[0].codRefund.recoveries[0].id;
    assert.equal((await confirmCashReturn(cashRecoveryId)).status, 200);
    assert.equal(await payableBalance(), 15);
    assert.equal((await confirmCashReturn(remainingCashId)).status, 200);
    assert.equal(await payableBalance(), 65);
    assert.equal((await refundQueue("?minAgeDays=20")).rows[0].ageDays, 20);
    assert.equal((await action(cashPayoutId, "reversal/approval", reverseApproval)).status, 200);
    assert.equal((await action(cashPayoutId, "reversal/post")).status, 200);
    assert.equal(await payableBalance(), 0);
  });

  it("settles COD at delivery into cash net of the gateway fee (fee → 5080)", async () => {
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: `GL-EXT-${Date.now()}-2`,
      locationId: null,
      customer: { name: "GL Customer 2", phone: "+8801700000002" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `gl-cod2-${Date.now()}`,
      paymentMethod: "cod",
    });
    await confirmOnlineOrder(owner.businessId, order.saleId, {
      paymentMode: "cod",
    });
    // Ship first (delivery requires a recorded shipment flow-wise).
    await pg!.query(
      `INSERT INTO sale_shipments (business_id, sale_id, courier_name, tracking_number, status)
       VALUES ($1, $2, 'Pathao', $3, 'in_transit')`,
      [owner.businessId, order.saleId, `TRK-${Date.now()}`],
    );
    await deliverOrder(owner.businessId, order.saleId, null, {
      codCollected: true,
      codAmount: 100,
      codMethod: "cash",
      codGatewayFee: 10,
    });

    const collectionEntry = (await pg!.query(
      `SELECT je.id FROM journal_entries je
        WHERE je.business_id = $1 AND je.source_type = 'sale_due_collection'
          AND je.memo LIKE '%sale payment%'
        ORDER BY je.id DESC LIMIT 1`,
      [owner.businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(collectionEntry, "collection entry posted");

    const rows = (await pg!.query(
      `SELECT c.code, l.debit, l.credit
         FROM journal_entry_lines l
         JOIN chart_of_accounts c ON c.id = l.account_id
        WHERE l.entry_id = $1`,
      [collectionEntry.id],
    )).rows as { code: string; debit: string; credit: string }[];
    const mapped = rows.map((r) => ({
      code: r.code,
      debit: Number(r.debit),
      credit: Number(r.credit),
    }));
    const fee = mapped.find((l) => l.code === "5080");
    const cash = mapped.find((l) => l.code === "1010" || l.code === "1020");
    const ar = mapped.find((l) => l.code === "1040");
    assert.ok(fee, "5080 gateway-fee line posted");
    assert.equal(fee.debit, 10);
    assert.ok(cash, "cash account debited");
    assert.equal(cash.debit, 90);
    assert.ok(ar, "1040 settled");
    assert.equal(ar.credit, 100);
    const debits = mapped.reduce((s, l) => s + l.debit, 0);
    const credits = mapped.reduce((s, l) => s + l.credit, 0);
    assert.equal(Math.round(debits * 100), Math.round(credits * 100));
  });

  it("posts a prepaid (mark-paid) confirmation net of the gateway fee", async () => {
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: `GL-EXT-${Date.now()}-3`,
      locationId: null,
      customer: { name: "GL Customer 3", phone: "+8801700000003" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `gl-prepaid-${Date.now()}`,
      paymentMethod: "cod",
    });
    // Collection on the pending order: the payment row exists before the
    // confirm posting runs, so the sale entry debits cash directly.
    await markOnlineOrderPaid(owner.businessId, order.saleId, {
      method: "card",
      gatewayFee: 5,
    });

    const lines = await entryLines("sale", order.saleId);
    const fee = lines.find((l) => l.code === "5080");
    const ar = lines.find((l) => l.code === "1040");
    const revenue = lines.find((l) => l.code === "4010");
    assert.ok(fee, "5080 fee line posted on the sale entry");
    assert.equal(fee.debit, 5);
    assert.ok(revenue, "4010 posted");
    assert.equal(revenue.credit, 100);
    // Fully paid at confirm → no receivable residual.
    assert.ok(!ar, "no 1040 residual for a fully paid online order");
    const debits = lines.reduce((s, l) => s + l.debit, 0);
    const credits = lines.reduce((s, l) => s + l.credit, 0);
    assert.equal(Math.round(debits * 100), Math.round(credits * 100));
  });
});
