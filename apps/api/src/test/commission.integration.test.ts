import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { connectTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/server.js";
import { authHeaders, createOwnerCtx, getJson, postJson, uniqueEmail } from "./helpers/fixtures.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { db } from "../db/schema/index.js";
import { calculateCommissionsForSaleInTx, createRule, releaseEligibleInvoiceCommissionInTx, reverseCommissionsForRefundInTx, updateRule } from "../modules/commission/commission.service.js";
import { resolveCommissionAttribution } from "../modules/commission/commission.attribution.js";
import { approveCommissionBatch } from "../modules/commission/commission.batches.js";
import { recordCustomerPayment } from "../modules/dueManagement/dueManagement.service.js";
import { confirmOnlineOrder, createOnlineOrder, markOnlineOrderPaid } from "../modules/commerce/orders.service.js";
import { deliverOrder } from "../modules/commerce/fulfillment.service.js";
import { postJournalEntry, todayForBusiness } from "../services/ledger.js";

test("commission evidence, isolation, disputes, refund adjustments and concurrent settlements", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, async (t) => {
  const client = await connectTestDb();
  t.after(() => client.end());
  await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active,features)
    VALUES ('Free trial','free-trial','monthly',0,'BDT',true,'{"advancedReports":true}')
    ON CONFLICT (slug) DO UPDATE SET features=coalesce(subscription_plans.features,'{}') || '{"advancedReports":true}'::jsonb`);
  await ensureRbacSeed();
  const server = startTestServer();
  t.after(server.close);
  const { baseUrl } = server;
  const owner = await createOwnerCtx(baseUrl, `Commission ${randomUUID().slice(0, 8)}`);
  const other = await createOwnerCtx(baseUrl, `Other ${randomUUID().slice(0, 8)}`);
  const { rows: [location] } = await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1", [owner.businessId]);
  const roles = await getJson<{ data: { id: number; slug: string }[] }>(baseUrl, owner, "/api/roles");
  const role = roles.body.data.find((item) => item.slug === "cashier");
  assert.ok(location && role);
  const email = uniqueEmail("commission-employee");
  const user = await postJson(baseUrl, owner, "/api/users", {
    fullName: "Salesperson", email, password: "strong-password-123", roleIds: [role.id], locationIds: [location.id],
  });
  assert.equal(user.status, 201, JSON.stringify(user.body));
  const login = await fetch(baseUrl + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "strong-password-123" }) });
  assert.equal(login.status, 200);
  const auth = await login.json() as { user: { id: number }; accessToken: string };
  const employee = { userId: auth.user.id, token: auth.accessToken, businessId: owner.businessId };
  const people = await getJson(baseUrl, employee, "/api/commission/salespeople");
  assert.equal(people.status, 200, JSON.stringify(people.body));
  const attribution = await db.transaction((tx) => resolveCommissionAttribution(tx, owner.businessId, location.id,
    [{ userId: employee.userId, shareBps: 10_000 }]));
  const cashierAttribution = await db.transaction((tx) => resolveCommissionAttribution(tx, owner.businessId, location.id,
    [{ userId: owner.userId, shareBps: 10_000 }]));
  await assert.rejects(db.transaction((tx) => resolveCommissionAttribution(tx, owner.businessId, location.id,
    [{ userId: other.userId, shareBps: 10_000 }])));
  const forbidden = await getJson(baseUrl, employee, "/api/commission/entries");
  assert.equal(forbidden.status, 403);

  const defaultRule = await postJson(baseUrl, owner, "/api/commission/rules",
    { name: "Default sales percentage", calcMethod: "percentage_of_sales", rate: 2 });
  assert.equal(defaultRule.status, 201, JSON.stringify(defaultRule.body));
  const rule = await postJson(baseUrl, owner, "/api/commission/rules",
    { name: "Gross profit", calcMethod: "percentage_of_profit", rate: 10, userId: employee.userId });
  assert.equal(rule.status, 201, JSON.stringify(rule.body));
  const { rows: [sale] } = await client.query<{ id: number }>(`
    INSERT INTO sales (business_id, location_id, cashier_user_id, salesperson_user_id, commission_attribution, final_total, invoice_number)
    VALUES ($1,$2,$3,$4,$5,10000,$6) RETURNING id
  `, [owner.businessId, location.id, owner.userId, owner.userId, JSON.stringify(cashierAttribution), `FIXTURE-${randomUUID()}`]);
  const { rows: [product] } = await client.query<{ id: number }>(`
    INSERT INTO products (business_id, name, status, product_type) VALUES ($1,'Test commission product','active','physical') RETURNING id
  `, [owner.businessId]);
  const { rows: [variant] } = await client.query<{ id: number }>(`
    INSERT INTO product_variants (business_id, product_id, sku, selling_price, status) VALUES ($1,$2,$3,5000,'active') RETURNING id
  `, [owner.businessId, product!.id, randomUUID()]);
  const { rows: [line] } = await client.query<{ id: number }>(`
    INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale, line_total,
      commission_revenue, commission_cost, commission_membership_id, commission_user_id)
    VALUES ($1,$2,$3,2,5000,3500,10000,10000,7000,$4,$5) RETURNING id
  `, [owner.businessId, sale!.id, variant!.id, attribution[0]?.membershipId, employee.userId]);
  const calculation = { businessId: owner.businessId, saleId: sale!.id, commissionAttribution: cashierAttribution };
  assert.equal(await db.transaction((tx) => calculateCommissionsForSaleInTx(tx, calculation)), 1);
  assert.equal(await db.transaction((tx) => calculateCommissionsForSaleInTx(tx, calculation)), 0);

  const personal = await getJson(baseUrl, employee, "/api/commission/me?userId=" + owner.userId);
  assert.equal(personal.status, 200, JSON.stringify(personal.body));
  const [entry] = personal.body.data.rows;
  assert.equal(entry.amount, 300);
  assert.equal(entry.baseAmount, null);
  assert.equal(entry.salespersonUserId, employee.userId);
  assert.equal(entry.ruleName, "Gross profit");
  assert.equal((await getJson(baseUrl, other, "/api/commission/entries")).body.data.rows.length, 0);
  const from = new Date(Date.now() - 86_400_000).toISOString().slice(0,10);
  const to = new Date(Date.now() + 86_400_000).toISOString().slice(0,10);
  const performance = await getJson(baseUrl, owner, `/api/commission/performance?from=${from}&to=${to}`);
  assert.equal(performance.status, 200, JSON.stringify(performance.body));
  assert.equal(performance.body.data[0].netSales, "10000.00");
  assert.equal(performance.body.data[0].grossProfit, "3000.00");

  const activation = await postJson(baseUrl, owner, "/api/finance/activation", {
    accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 1000 }], ownerCapital: 1000,
  });
  assert.ok([200, 201].includes(activation.status), JSON.stringify(activation.body));
  const accounts = await getJson(baseUrl, owner, "/api/finance/payment-accounts");
  const cashAccount = (accounts.body.rows as { id: number; type: string }[]).find((item) => item.type === "cash");
  assert.ok(cashAccount);
  const path = `/api/commission/entries/${entry.id}`;
  const dispute = await postJson(baseUrl, employee, `/api/commission/me/entries/${entry.id}/disputes`,
    { description: "Please confirm the assigned rule." });
  assert.equal(dispute.status, 201, JSON.stringify(dispute.body));
  assert.equal((await postJson(baseUrl, owner, path + "/status", { status: "approved", dueOn: to })).status, 409);
  assert.equal((await postJson(baseUrl, owner, `/api/commission/disputes/${dispute.body.data.id}/resolve`,
    { resolution: "Confirmed historical profit rule." })).status, 200);
  const approval = await postJson(baseUrl, owner, path + "/status", { status: "approved", dueOn: to });
  assert.equal(approval.status, 200, JSON.stringify(approval.body));
  const payment = { clientKey: randomUUID(), amount: 200, method: "cash", paymentAccountId: cashAccount.id, reference: "test-01" };
  const results = await Promise.all([
    postJson(baseUrl, owner, path + "/settlements", payment),
    postJson(baseUrl, owner, path + "/settlements", payment),
  ]);
  assert.deepEqual(results.map((item) => item.status), [201, 201], JSON.stringify(results));
  assert.equal(results[0]?.body.data.id, results[1]?.body.data.id);
  const reopened = await postJson(baseUrl, owner, path + "/settlements", { ...payment, clientKey: randomUUID() });
  assert.equal(reopened.body.data.id, results[0]?.body.data.id);

  const { rows: [refund] } = await client.query<{ id: number }>(`
    INSERT INTO sale_refunds(business_id,sale_id,location_id,refund_total) VALUES ($1,$2,$3,2000) RETURNING id
  `, [owner.businessId, sale!.id, location.id]);
  await db.transaction((tx) => reverseCommissionsForRefundInTx(tx, { businessId: owner.businessId, saleId: sale!.id,
    refundId: refund!.id, cumulativeRefundTotal: 2000, saleFinalTotal: 10_000, returnedQuantities: new Map([[line!.id, 0.4]]) }));
  const ledger = await getJson(baseUrl, owner, "/api/commission/entries");
  assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
  assert.equal(ledger.body.data.totals.approved, 40);
  assert.equal(ledger.body.data.totals.paid, 200);
  assert.equal(ledger.body.data.totals.reversed, -60);
  const tooHigh = await postJson(baseUrl, owner, path + "/settlements", {
    ...payment, clientKey: randomUUID(), amount: 41, reference: "over-balance-attempt",
  });
  assert.equal(tooHigh.status, 409);

  const req = await fetch(`${baseUrl}/api/commission/rules/${rule.body.data.id}`, { method: "PATCH",
    headers: authHeaders(owner), body: JSON.stringify({ rate: 5 }) });
  assert.equal(req.status, 200);
  assert.equal(await db.transaction((tx) => calculateCommissionsForSaleInTx(tx, calculation)), 0);
  assert.equal((await getJson(baseUrl, owner, "/api/commission/entries")).body.data.rows
    .find((item: { id: number }) => item.id === entry.id).rate, 10);
  const simulated = await postJson(baseUrl, owner, "/api/commission/incentives/preview", {
    name: "Historical target", startOn: from, endOn: to, memberUserIds: [employee.userId],
    target: 9000, bonus: 500, tierMode: "progressive", tiers: [{ threshold: 0, rate: 1 }],
  });
  assert.equal(simulated.status, 200, JSON.stringify(simulated.body));
  assert.equal(simulated.body.data.payout, "600.00");
  assert.equal((await getJson(baseUrl, owner, "/api/commission/entries")).body.data.rows.length, 2);

  const payrollEmployee = await postJson(baseUrl, owner, "/api/payroll/employees", {
    fullName: "Salesperson payroll", userId: employee.userId, locationId: location.id,
    salaryStructure: { payType: "monthly", basicAmount: 500 },
  });
  assert.equal(payrollEmployee.status, 201, JSON.stringify(payrollEmployee.body));
  const draft = await postJson(baseUrl, owner, "/api/payroll/periods", {
    periodStart: new Date().toISOString().slice(0, 7) + "-01", employeeIds: [payrollEmployee.body.id],
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const detail = await getJson(baseUrl, owner, `/api/payroll/periods/${draft.body.id}`);
  const payrollRecord = detail.body.records[0];
  const link = await fetch(`${baseUrl}/api/payroll/periods/${draft.body.id}/records/${payrollRecord.id}`, {
    method: "PATCH", headers: authHeaders(owner), body: JSON.stringify({ commissionEntryIds: [entry.id] }),
  });
  const linkedRecord = await link.json();
  assert.equal(link.status, 200, JSON.stringify(linkedRecord));
  assert.equal(linkedRecord.commissionAmount, "40.00");
  const standalone = { ...payment, clientKey: randomUUID(), amount: 40, reference: "payroll-reserved-attempt" };
  assert.equal((await postJson(baseUrl, owner, path + "/settlements", standalone)).status, 409);
  const approvedPayroll = await postJson(baseUrl, owner, `/api/payroll/periods/${draft.body.id}/approve`, {});
  assert.equal(approvedPayroll.status, 200, JSON.stringify(approvedPayroll.body));
  const paidPayroll = await postJson(baseUrl, owner, `/api/payroll/records/${payrollRecord.id}/payments`, {
    clientUuid: randomUUID(), amount: Number(linkedRecord.netAmount), method: "cash",
  });
  assert.equal(paidPayroll.status, 201, JSON.stringify(paidPayroll.body));
  assert.equal((await postJson(baseUrl, owner, path + "/settlements", standalone)).status, 409);
  const finalLedger = await getJson(baseUrl, owner, "/api/commission/entries");
  assert.equal(finalLedger.body.data.totals.approved, 0);
  assert.equal(finalLedger.body.data.totals.paid, 240);

  await client.query("UPDATE products SET tracking_type='batch' WHERE id=$1 AND business_id=$2", [product!.id, owner.businessId]);
  await client.query(`INSERT INTO inventory_stock(business_id, variant_id, location_id, quantity)
    VALUES ($1,$2,$3,1)`, [owner.businessId, variant!.id, location.id]);
  await client.query(`INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number,
    purchase_price, quantity_received, quantity_remaining) VALUES ($1,$2,$3,'commission-fixture',3500,1,1)`,
  [owner.businessId, variant!.id, location.id]);
  const policy = await fetch(`${baseUrl}/api/commission/attribution-settings`, { method: "PATCH",
    headers: authHeaders(owner), body: JSON.stringify({ mode: "selected_required" }) });
  assert.equal(policy.status, 200);
  const checkout = {
    saleDate: new Date(), customerId: null, discount: null, vatPercent: null,
    items: [{ variantId: variant!.id, quantity: 1, unitPrice: 5000, discount: null }],
    payments: [{ method: "cash", amount: 5000, tendered: 5000 }],
  };
  assert.equal((await postJson(baseUrl, owner, "/api/sales", checkout)).status, 400);
  const credited = await postJson(baseUrl, owner, "/api/sales", { ...checkout,
    items: [{ ...checkout.items[0], salespersonUserId: employee.userId }],
  });
  assert.equal(credited.status, 201, JSON.stringify(credited.body));
  const newest = (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows[0];
  assert.equal(newest.amount, 75);
  assert.equal(newest.salespersonUserId, employee.userId);
  const risk = await getJson(baseUrl, owner, `/api/commission/entries/${newest.id}/risk`);
  assert.equal(risk.status, 200, JSON.stringify(risk.body));
  assert.deepEqual(risk.body.data, { alerts: [], signals: [] });

  const batch = { clientKey: randomUUID(), entryIds: [newest.id, 2_147_483_647] };
  assert.equal((await postJson(baseUrl, owner, "/api/commission/approval-batches", batch)).status, 404);
  assert.equal((await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows[0].status, "pending");
  const approveBatch = { ...batch, entryIds: [newest.id] };
  for (let retry = 0; retry < 2; retry++) {
    const result = await postJson(baseUrl, owner, "/api/commission/approval-batches", approveBatch);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.deepEqual(result.body.data, [newest.id]);
  }
  await assert.rejects(approveCommissionBatch(owner.businessId, owner.userId, [], approveBatch));
  const settleBatch = { clientKey: randomUUID(), paymentAccountId: cashAccount.id, method: "cash",
    reference: "commission batch", allocations: [{ entryId: newest.id, amount: 75 }] };
  const settled = await postJson(baseUrl, owner, "/api/commission/settlement-batches", settleBatch);
  assert.equal(settled.status, 201, JSON.stringify(settled.body));
  const repeated = await postJson(baseUrl, owner, "/api/commission/settlement-batches", settleBatch);
  assert.deepEqual(repeated.body.data, settled.body.data);
  const adjustment = await postJson(baseUrl, owner, `/api/commission/entries/${newest.id}/adjustments`,
    { clientKey: randomUUID(), reduction: 60, reason: "Settlement overpayment recorded for review" });
  assert.equal(adjustment.status, 201, JSON.stringify(adjustment.body));
  const recoveryPath = `/api/commission/settlements/${settled.body.data[0]}/recoveries`;
  const recovery = { clientKey: randomUUID(), amount: 55, reference: "return-commission-01", reason: "Part of the overpayment was returned" };
  const recordedRecovery = await postJson(baseUrl, owner, recoveryPath, recovery);
  assert.equal(recordedRecovery.status, 201, JSON.stringify(recordedRecovery.body));
  assert.equal((await postJson(baseUrl, owner, recoveryPath, recovery)).body.data.id, recordedRecovery.body.data.id);
  assert.equal((await postJson(baseUrl, owner, recoveryPath, { ...recovery, clientKey: randomUUID(), reference: "return-commission-02", amount: 6 })).status, 409);
  const beforeReversal = (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows.find((row: { id: number }) => row.id === newest.id);
  assert.equal(Number(beforeReversal.overpaid), 5);
  const reverse = () => postJson(baseUrl, owner, `/api/commission/settlements/${settled.body.data[0]}/reverse`,
    { reason: "Cash returned by employee" });
  for (const rollback of await Promise.all([reverse(), reverse()])) {
    assert.equal(rollback.status, 200, JSON.stringify(rollback.body));
  }
  const { rows: reverseAudit } = await client.query(`SELECT id FROM audit_log WHERE business_id=$1 AND entity_id=$2
    AND action='commission.payment_reversed'`, [owner.businessId, newest.id]);
  assert.equal(reverseAudit.length, 1);
  const afterReversal = (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows.find((row: { id: number }) => row.id === newest.id);
  assert.equal(Number(afterReversal.outstanding), 15);
  const corrected = await postJson(baseUrl, owner, `/api/commission/entries/${newest.id}/adjustments`,
    { clientKey: randomUUID(), increase: 5, reason: "Approved policy exception" });
  assert.equal(corrected.status, 201, JSON.stringify(corrected.body));
  assert.equal(corrected.body.data.amount, 5);
  assert.equal(corrected.body.data.status, "pending");
  await client.query(`UPDATE commission_entries SET status='approved' WHERE id=$1 AND business_id=$2`, [corrected.body.data.id, owner.businessId]);
  const legacyPath = `/api/commission/entries/${corrected.body.data.id}/reconcile-legacy`;
  const reconciled = await postJson(baseUrl, owner, legacyPath, { amount: 5, reason: "Verified no previous journal or payment" });
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.ok(reconciled.body.data.legacyJournalId > 0);
  assert.equal((await postJson(baseUrl, owner, legacyPath, { amount: 5, reason: "Verified no previous journal or payment" })).body.data.legacyJournalId,
    reconciled.body.data.legacyJournalId);
  const futureMonth = new Date();
  const nextPayrollMonth = new Date(Date.UTC(futureMonth.getUTCFullYear(), futureMonth.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  const laterDraft = await postJson(baseUrl, owner, "/api/payroll/periods", { periodStart: nextPayrollMonth, employeeIds: [payrollEmployee.body.id] });
  assert.equal(laterDraft.status, 201, JSON.stringify(laterDraft.body));
  const laterPath = `/api/payroll/periods/${laterDraft.body.id}`;
  const laterRecord = (await getJson(baseUrl, owner, laterPath)).body.records[0];
  assert.equal((await fetch(`${baseUrl}${laterPath}/records/${laterRecord.id}`, { method: "PATCH", headers: authHeaders(owner),
    body: JSON.stringify({ commissionEntryIds: [corrected.body.data.id] }) })).status, 200);
  assert.equal((await postJson(baseUrl, owner, laterPath + "/approve", {})).status, 200);
  assert.equal((await postJson(baseUrl, owner, `/api/commission/entries/${corrected.body.data.id}/adjustments`,
    { clientKey: randomUUID(), reduction: 2, reason: "Later refund adjusted transferred entitlement" })).status, 201);
  const cancelled = await postJson(baseUrl, owner, laterPath + "/cancel", { reason: "Payroll run replaced" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const restoredCommission = (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows
    .find((row: { id: number }) => row.id === corrected.body.data.id);
  assert.equal(Number(restoredCommission.outstanding), 3);
  const imported = await postJson(baseUrl, owner, `/api/commission/entries/${newest.id}/adjustments`,
    { clientKey: randomUUID(), increase: 4, reason: "Historical payable with an existing journal" });
  assert.equal(imported.status, 201);
  await client.query(`UPDATE commission_entries SET status='approved' WHERE id=$1 AND business_id=$2`, [imported.body.data.id, owner.businessId]);
  const linkedJournal = await db.transaction((tx) => postJournalEntry(tx, { businessId: owner.businessId,
    sourceType: "manual", actorUserId: owner.userId, memo: "Historical commission balance import", lines: [
      { accountCode: "5390-COM", debit: 4, locationId: location.id },
      { accountCode: "2090-COM", credit: 4, locationId: location.id },
    ] }));
  const existingAccrual = await postJson(baseUrl, owner, `/api/commission/entries/${imported.body.data.id}/reconcile-legacy`,
    { amount: 4, journalId: linkedJournal.entry.id, reason: "Matched to the posted legacy accrual" });
  assert.equal(existingAccrual.status, 200, JSON.stringify(existingAccrual.body));
  assert.equal(existingAccrual.body.data.legacyJournalId, linkedJournal.entry.id);

  const deferredRule = await postJson(baseUrl, owner, "/api/commission/rules", {
    name: "Deferred commission", calcMethod: "percentage_of_sales", rate: 2, userId: employee.userId,
    policy: { stack: true, deferUntilPaid: true },
  });
  assert.equal(deferredRule.status, 201, JSON.stringify(deferredRule.body));
  const installment = await postJson(baseUrl, owner, "/api/commission/rules", {
    name: "Commission as collected", calcMethod: "percentage_of_sales", rate: 3, userId: employee.userId,
    policy: { stack: true, earnByInstallment: true },
  });
  assert.equal(installment.status, 201, JSON.stringify(installment.body));
  const { rows: [credit] } = await client.query<{ id: number }>(`
    INSERT INTO sales (business_id, location_id, cashier_user_id, salesperson_user_id, commission_attribution,
      final_total, due_amount, payment_status, invoice_number)
    VALUES ($1,$2,$3,$4,$5,100,100,'unpaid',$6) RETURNING id
  `, [owner.businessId, location.id, owner.userId, employee.userId, JSON.stringify(attribution), `FIXTURE-${randomUUID()}`]);
  await client.query(`INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale,
    line_total, commission_revenue, commission_cost) VALUES ($1,$2,$3,1,100,50,100,100,50)`,
  [owner.businessId, credit!.id, variant!.id]);
  await db.transaction((tx) => calculateCommissionsForSaleInTx(tx, { businessId: owner.businessId,
    saleId: credit!.id, commissionAttribution: attribution }));
  const readDeferred = async () => (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows
    .find((row: { ruleId: number }) => row.ruleId === deferredRule.body.data.id);
  assert.equal((await readDeferred()).status, "calculated");
  const collection = { saleId: credit!.id, paymentMethod: "cash" as const };
  const vestedAmounts = async () => (await client.query<{ amount: number }>(`SELECT amount::float AS amount
    FROM commission_entries WHERE business_id=$1 AND sale_id=$2 AND rule_id=$3 AND status='pending' ORDER BY id`,
    [owner.businessId, credit!.id, installment.body.data.id])).rows.map((row) => row.amount);
  await recordCustomerPayment(owner.businessId, { ...collection, amount: 60 }, owner.userId);
  assert.equal((await readDeferred()).status, "calculated");
  assert.deepEqual(await vestedAmounts(), [1.8]);
  await recordCustomerPayment(owner.businessId, { ...collection, amount: 40 }, owner.userId);
  assert.equal((await readDeferred()).status, "pending");
  assert.equal((await readDeferred()).amount, 2);
  assert.deepEqual(await vestedAmounts(), [1.8, 1.2]);
  await db.transaction(async (tx) => {
    await reverseCommissionsForRefundInTx(tx, { businessId: owner.businessId, saleId: credit!.id,
      refundId: null, cumulativeRefundTotal: 0, saleFinalTotal: 100 });
    await tx.execute(sql`UPDATE sales SET status='cancelled' WHERE id=${credit!.id} AND business_id=${owner.businessId}`);
    await releaseEligibleInvoiceCommissionInTx(tx, owner.businessId, credit!.id);
    await releaseEligibleInvoiceCommissionInTx(tx, owner.businessId, credit!.id);
  });
  const { rows: vestedReversals } = await client.query(`SELECT adjustment.amount::float AS amount
    FROM commission_entries adjustment JOIN commission_entries source
      ON source.id=adjustment.original_entry_id AND source.business_id=adjustment.business_id
    WHERE source.business_id=$1 AND source.sale_id=$2 AND source.event_key LIKE 'vesting:%'
    ORDER BY adjustment.amount`, [owner.businessId, credit!.id]);
  assert.deepEqual(vestedReversals, [{ amount: -1.8 }, { amount: -1.2 }]);

  const onlinePlan = await postJson(baseUrl, owner, "/api/commission/rules", {
    name: "Online delivered and paid", calcMethod: "percentage_of_sales", rate: 2,
    policy: { channel: "custom_storefront", stack: true, deferUntilPaid: true, deferUntilDelivered: true, memberUserIds: [employee.userId] },
  });
  assert.equal(onlinePlan.status, 201, JSON.stringify(onlinePlan.body));
  const contributionPlan = await postJson(baseUrl, owner, "/api/commission/rules", {
    name: "Online contribution", calcMethod: "percentage_of_contribution", rate: 10,
    policy: { channel: "custom_storefront", stack: true, memberUserIds: [employee.userId] },
  });
  assert.equal(contributionPlan.status, 201, JSON.stringify(contributionPlan.body));
  const fulfillmentPlan = await postJson(baseUrl, owner, "/api/commission/rules", {
    name: "Delivered contribution", calcMethod: "percentage_of_contribution", rate: 10,
    policy: { channel: "custom_storefront", stack: true, includeFulfillmentCosts: true, memberUserIds: [employee.userId] },
  });
  assert.equal(fulfillmentPlan.status, 201, JSON.stringify(fulfillmentPlan.body));
  await client.query("UPDATE inventory_stock SET quantity=quantity+2 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",
    [owner.businessId, variant!.id, location.id]);
  await client.query(`INSERT INTO inventory_batches (business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining)
    VALUES ($1,$2,$3,'commission-online',3500,2,2)`, [owner.businessId, variant!.id, location.id]);
  const orderInput = {
    businessId: owner.businessId, channel: "custom_storefront" as const, integrationId: null, locationId: location.id,
    customer: { name: "Online Commission Customer", phone: "+8801700000001" }, lines: [{ variantId: variant!.id, quantity: 1 }],
    deliveryFee: 100,
  };
  const assign = (orderId: number, ctx = owner) => fetch(`${baseUrl}/api/commission/online-orders/${orderId}/attribution`, {
    method: "PUT", headers: authHeaders(ctx), body: JSON.stringify({ shares: [{ userId: employee.userId, shareBps: 10_000 }] }),
  });
  const online = await createOnlineOrder({ ...orderInput, idempotencyKey: randomUUID(), paymentMethod: "cod" });
  assert.equal((await assign(online.saleId, other)).status, 404);
  const assigned = await assign(online.saleId);
  assert.equal(assigned.status, 200, await assigned.text());
  for (const shares of [[], [{ userId: employee.userId, shareBps: 10_000 }]]) {
    const changed = await fetch(`${baseUrl}/api/commission/online-orders/${online.saleId}/attribution`, {
      method: "PUT", headers: authHeaders(owner), body: JSON.stringify({ shares }),
    });
    assert.equal(changed.status, 200);
  }
  await confirmOnlineOrder(owner.businessId, online.saleId, { paymentMode: "cod" });
  const findOnlineEntry = async (saleId: number, name: string) => (await getJson(baseUrl, employee, "/api/commission/me"))
    .body.data.rows.find((row: { saleId: number; ruleName: string }) => row.saleId === saleId && row.ruleName === name);
  assert.equal((await findOnlineEntry(online.saleId, "Online delivered and paid")).status, "calculated");
  await deliverOrder(owner.businessId, online.saleId, owner.userId);
  assert.equal((await findOnlineEntry(online.saleId, "Online delivered and paid")).status, "calculated");
  await recordCustomerPayment(owner.businessId, { saleId: online.saleId, amount: 5100, paymentMethod: "cash" }, owner.userId);
  const delivered = await findOnlineEntry(online.saleId, "Online delivered and paid");
  assert.equal(delivered.status, "pending");
  assert.equal(delivered.amount, 100);
  const onlineRisk = await getJson(baseUrl, owner, `/api/commission/entries/${delivered.id}/risk`);
  assert.ok(onlineRisk.body.data.signals.includes("repeated_attribution_changes"));
  assert.equal((await assign(online.saleId)).status, 409);

  const prepaid = await createOnlineOrder({ ...orderInput, idempotencyKey: randomUUID(), paymentMethod: "online" });
  assert.equal((await assign(prepaid.saleId)).status, 200);
  await markOnlineOrderPaid(owner.businessId, prepaid.saleId, { amount: 5100, method: "card", gatewayFee: 20 });
  assert.equal((await findOnlineEntry(prepaid.saleId, "Online contribution")).amount, 148);
  const costPath = `/api/commission/online-orders/${prepaid.saleId}/fulfillment-costs`;
  const recordCost = (deliveryAmount: number | null) => fetch(`${baseUrl}${costPath}`, { method: "PUT", headers: authHeaders(owner),
    body: JSON.stringify({ deliveryAmount, packagingAmount: 30, reference: "confirmed supplier receipt" }) });
  assert.equal((await recordCost(120)).status, 200);
  assert.equal((await findOnlineEntry(prepaid.saleId, "Delivered contribution")).status, "calculated");
  await deliverOrder(owner.businessId, prepaid.saleId, owner.userId);
  const fulfilledAward = await findOnlineEntry(prepaid.saleId, "Delivered contribution");
  assert.equal(fulfilledAward.amount, 133);
  assert.equal((await postJson(baseUrl, owner, `/api/commission/entries/${fulfilledAward.id}/status`, { status: "approved" })).status, 200);
  assert.equal((await recordCost(220)).status, 200);
  assert.equal((await recordCost(220)).status, 200);
  await client.query(`INSERT INTO sale_shipments (business_id,sale_id,shipping_cost,return_shipping_cost,status)
    VALUES ($1,$2,170,50,'delivered') ON CONFLICT (sale_id,business_id) DO UPDATE SET shipping_cost=170,return_shipping_cost=50`,
  [owner.businessId, prepaid.saleId]);
  assert.equal((await recordCost(null)).status, 200);
  await db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE sale_shipments SET return_shipping_cost=100 WHERE sale_id=${prepaid.saleId} AND business_id=${owner.businessId}`);
    await releaseEligibleInvoiceCommissionInTx(tx, owner.businessId, prepaid.saleId);
  });
  const { rows: fulfillmentAwards } = await client.query(`SELECT amount::float AS amount FROM commission_entries
    WHERE business_id=$1 AND sale_id=$2 AND rule_id=$3 AND status<>'calculated' ORDER BY id`,
  [owner.businessId, prepaid.saleId, fulfillmentPlan.body.data.id]);
  assert.deepEqual(fulfillmentAwards, [{ amount: 133 }, { amount: -10 }, { amount: -5 }]);
  const currentContribution = (await getJson(baseUrl, employee, "/api/commission/me")).body.data.rows.find((row: { id: number }) => row.id === fulfilledAward.id);
  assert.equal(Number(currentContribution.outstanding), 118);

  const today = await todayForBusiness(db, owner.businessId);
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  const calendar = new Date(today);
  const nextMonth = new Date(Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  const originalPlan = await createRule(owner.businessId, employee.userId, {
    name: "Capped plan", calcMethod: "percentage_of_sales", rate: 2, userId: employee.userId,
    policy: { stack: true, monthlyLimit: 3 },
  });
  const revision = await fetch(`${baseUrl}/api/commission/rules/${originalPlan.id}`, {
    method: "PATCH", headers: authHeaders(owner), body: JSON.stringify({ rate: 10, draft: true,
      policy: { startsOn: nextMonth, stack: true, monthlyLimit: 3 } }),
  });
  assert.equal(revision.status, 200);
  const revisionId = (await revision.json()).data.id;
  const publication = `/api/commission/rules/${revisionId}/publication`;
  assert.equal((await postJson(baseUrl, owner, publication, { action: "submit" })).status, 200);
  assert.equal((await postJson(baseUrl, owner, publication, { action: "publish" })).status, 403);
  assert.equal((await postJson(baseUrl, owner, publication, { action: "return" })).status, 200);
  await updateRule(owner.businessId, employee.userId, revisionId, { rate: 10 });
  assert.equal((await postJson(baseUrl, owner, publication, { action: "submit" })).status, 200);
  const scheduled = await postJson(baseUrl, owner, publication, { action: "publish" });
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  assert.equal(scheduled.body.data.effectiveOn, nextMonth);
  const cappedSale = async (customerId: number | null = null, futureDay: string | null = null, calculate = true) => {
    const { rows: [row] } = await client.query<{ id: number }>(`WITH fixture_time AS (
      SELECT coalesce(($8::date::timestamp + interval '12 hours') AT TIME ZONE timezone, now()) AS sold_at
      FROM businesses WHERE id=$1
    )
    INSERT INTO sales (business_id, location_id, cashier_user_id, salesperson_user_id, commission_attribution,
      final_total, due_amount, payment_status, customer_id, invoice_number, created_at, purchase_date)
    SELECT $1,$2,$3,$4,$5,100,0,'paid',$6,$7,sold_at,sold_at AT TIME ZONE 'UTC' FROM fixture_time RETURNING id`,
    [owner.businessId, location.id, owner.userId, employee.userId, JSON.stringify(attribution), customerId, `FIXTURE-${randomUUID()}`, futureDay]);
    await client.query(`INSERT INTO sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total,commission_revenue,commission_cost)
      VALUES ($1,$2,$3,1,100,50,100,100,50)`, [owner.businessId, row!.id, variant!.id]);
    if (calculate) await db.transaction((tx) => calculateCommissionsForSaleInTx(tx, { businessId: owner.businessId,
      saleId: row!.id, commissionAttribution: attribution }));
    return row!.id;
  };
  await cappedSale();
  await cappedSale();
  await cappedSale();
  const { rows: cappedAmounts } = await client.query(`SELECT amount::float AS amount FROM commission_entries
    WHERE business_id=$1 AND rule_id=$2 ORDER BY id`, [owner.businessId, originalPlan.id]);
  assert.deepEqual(cappedAmounts, [{ amount: 2 }, { amount: 1 }]);
  const futureSale = await cappedSale(null, nextMonth);
  const { rows: scheduledAwards } = await client.query(`SELECT rule_id, amount::float AS amount FROM commission_entries
    WHERE business_id=$1 AND sale_id=$2 AND rule_id IN ($3,$4)`, [owner.businessId, futureSale, originalPlan.id, revisionId]);
  assert.deepEqual(scheduledAwards, [{ rule_id: revisionId, amount: 3 }]);

  const { rows: [customer] } = await client.query<{ id: number }>(`INSERT INTO customers (business_id,name)
    VALUES ($1,'Verified customer') RETURNING id`, [owner.businessId]);
  await client.query(`INSERT INTO crm_acquisitions (business_id,location_id,customer_id,source,evidence)
    VALUES ($1,$2,$3,'salesperson','Recorded before checkout')`, [owner.businessId, location.id, customer!.id]);
  const firstPlan = await createRule(owner.businessId, owner.userId, { name: "Verified acquisition", rate: 5,
    calcMethod: "fixed_per_sale", userId: employee.userId, policy: { stack: true, customerOutcome: "first_verified_purchase" } });
  const firstPurchase = await cappedSale(customer!.id);
  await cappedSale(customer!.id);
  const { rows: acquisitionAwards } = await client.query(`SELECT sale_id FROM commission_entries
    WHERE business_id=$1 AND rule_id=$2`, [owner.businessId, firstPlan.id]);
  assert.deepEqual(acquisitionAwards, [{ sale_id: firstPurchase }]);

  const { rows: [recruit] } = await client.query<{ id: number }>(`INSERT INTO customers (business_id,name)
    VALUES ($1,'Referred customer') RETURNING id`, [owner.businessId]);
  await client.query(`INSERT INTO crm_acquisitions (business_id,location_id,customer_id,source,evidence,referred_by,minimum_minor,return_days,created_at)
    VALUES ($1,$2,$3,'referral','Verified referral code',$4,8000,2,now()-interval '10 days')`,
  [owner.businessId, location.id, recruit!.id, customer!.id]);
  const referralRule = await createRule(owner.businessId, owner.userId, { name: "Qualified referral", rate: 5,
    calcMethod: "fixed_per_sale", userId: employee.userId, policy: { stack: true, customerOutcome: "qualified_referral" } });
  const referralSale = await cappedSale(recruit!.id);
  await cappedSale(recruit!.id);
  const referrals = () => postJson(baseUrl, owner, "/api/commission/referrals/reconcile", {});
  assert.deepEqual((await referrals()).body.data, { released: 0, closed: 0 });
  await client.query(`UPDATE sales SET created_at=created_at-interval '3 days' WHERE business_id=$1 AND id=$2`, [owner.businessId, referralSale]);
  await client.query(`UPDATE commission_entries SET evidence=jsonb_set(evidence,'{referralEligibleOn}',to_jsonb(($4::date-1)::text))
    WHERE business_id=$1 AND sale_id=$2 AND rule_id=$3`, [owner.businessId, referralSale, referralRule.id, today]);
  assert.deepEqual((await referrals()).body.data, { released: 1, closed: 0 });
  assert.deepEqual((await referrals()).body.data, { released: 0, closed: 0 });
  const { rows: referralAwards } = await client.query(`SELECT sale_id,status FROM commission_entries WHERE business_id=$1 AND rule_id=$2`,
    [owner.businessId, referralRule.id]);
  assert.deepEqual(referralAwards, [{ sale_id: referralSale, status: "pending" }]);

  const { rows: [clearance] } = await client.query<{ id: number }>(`INSERT INTO inventory_health_actions
    (business_id,location_id,variant_id,type,status,evidence) VALUES ($1,$2,$3,'clearance','in_progress','{}') RETURNING id`,
  [owner.businessId, location.id, variant!.id]);
  const clearancePolicy = { stack: true, minMarginPercent: 20, clearanceActionId: clearance!.id, startsOn: today, endsOn: tomorrow };
  const saveClearance = (rate: number) => postJson(baseUrl, owner, "/api/commission/rules", {
    name: `Clearance ${rate}`, calcMethod: "percentage_of_sales", rate, userId: employee.userId, policy: clearancePolicy,
  });
  assert.equal((await saveClearance(10)).status, 400);
  await client.query(`INSERT INTO inventory_batches (business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining)
    VALUES ($1,$2,$3,'commission-clearance',50,1,1)`, [owner.businessId, variant!.id, location.id]);
  const safeClearance = await saveClearance(10);
  assert.equal(safeClearance.status, 201, JSON.stringify(safeClearance.body));
  const excessive = await saveClearance(60);
  assert.equal(excessive.status, 201, JSON.stringify(excessive.body));
  const clearSale = await cappedSale();
  const { rows: clearanceAwards } = await client.query(`SELECT rule_id, amount::float AS amount FROM commission_entries
    WHERE business_id=$1 AND sale_id=$2 AND rule_id IN ($3,$4)`, [owner.businessId, clearSale, safeClearance.body.data.id, excessive.body.data.id]);
  assert.deepEqual(clearanceAwards, [{ rule_id: safeClearance.body.data.id, amount: 10 }]);
  const simulationPath = `/api/commission/rules/${safeClearance.body.data.id}/simulate`;
  assert.equal((await postJson(baseUrl, other, simulationPath, { from: today, to: today, rate: 20 })).status, 404);
  const historical = await postJson(baseUrl, owner, simulationPath, { from: today, to: today, rate: 20 });
  assert.equal(historical.status, 200, JSON.stringify(historical.body));
  assert.deepEqual(historical.body.data, { covered: 1, missing: 0, recorded: "10.00", projected: "20.00", difference: "10.00" });
  const previewProposal = () => postJson(baseUrl, owner, "/api/commission/simulate-eligibility", { from: today, to: today,
    name: "Proposed sales plan", calcMethod: "fixed_per_sale", rate: 5, userId: employee.userId, productId: product!.id });
  const baselineProposal = await previewProposal();
  assert.equal(baselineProposal.status, 200, JSON.stringify(baselineProposal.body));
  const unawarded = await cappedSale(null, null, false);
  const proposed = await previewProposal();
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(Number(proposed.body.data.projected), proposed.body.data.covered * 5);
  assert.ok(proposed.body.data.covered >= 2);
  assert.equal(proposed.body.data.covered, baselineProposal.body.data.covered + 1);
  assert.equal(proposed.body.data.recorded, baselineProposal.body.data.recorded);
  const { rows: unawardedEntries } = await client.query(`SELECT id FROM commission_entries WHERE business_id=$1 AND sale_id=$2`, [owner.businessId, unawarded]);
  assert.deepEqual(unawardedEntries, []);
  const queue = await getJson(baseUrl, owner, `/api/commission/risk-queue?from=${today}&to=${today}`);
  assert.equal(queue.status, 200, JSON.stringify(queue.body));
  assert.ok(queue.body.data.some((row: { saleId: number; signals: string[] }) => row.saleId === online.saleId && row.signals.includes("repeated_attribution_changes")));
  const privateBoard = await getJson(baseUrl, employee, "/api/commission/leaderboard");
  assert.deepEqual(privateBoard.body.data, { metric: "disabled", rows: [] });
  const boardSettings = await fetch(`${baseUrl}/api/commission/leaderboard`, { method: "PATCH", headers: authHeaders(owner), body: JSON.stringify({ metric: "transactions" }) });
  assert.equal(boardSettings.status, 200);
  const leaderboard = await getJson(baseUrl, employee, "/api/commission/leaderboard");
  assert.equal(leaderboard.status, 200, JSON.stringify(leaderboard.body));
  assert.deepEqual(Object.keys(leaderboard.body.data.rows[0]).sort(), ["name", "score", "userId"]);
  const recommendations = await getJson(baseUrl, owner, `/api/commission/recommendations?from=${today}&to=${today}`);
  assert.equal(recommendations.status, 200, JSON.stringify(recommendations.body));
  assert.ok(recommendations.body.data.some((signal: { type: string }) => signal.type === "clearance_opportunity"));

  const metrics = { name: "Collection incentive", startOn: today, endOn: today, memberUserIds: [owner.userId],
    target: 100, bonus: 5, tierMode: "progressive", tiers: [{ threshold: 0, rate: 1 }], metric: "collections" };
  const preview = await postJson(baseUrl, owner, "/api/commission/incentives/preview", metrics);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(Number(preview.body.data.measured) >= 100);
  const quantity = await postJson(baseUrl, owner, "/api/commission/incentives/preview",
    { ...metrics, name: "Quantity incentive", metric: "quantity", memberUserIds: [employee.userId] });
  assert.equal(quantity.status, 200, JSON.stringify(quantity.body));
  assert.ok(Number(quantity.body.data.measured) > 0);

  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  const measuredSale = await cappedSale();
  await client.query(`UPDATE sales SET purchase_date=(($3::date::timestamp + interval '12 hours') AT TIME ZONE
    (SELECT timezone FROM businesses WHERE id=$1)) AT TIME ZONE 'UTC' WHERE business_id=$1 AND id=$2`,
  [owner.businessId, measuredSale, yesterday]);
  const { rows: [program] } = await client.query<{ id: number }>(`INSERT INTO commission_incentives
    (business_id,name,start_on,end_on,member_user_ids,target,bonus,tier_mode,tiers,metric)
    VALUES ($1,'Closed quantity program',$2,$2,$3,1,5,'progressive','[]','quantity') RETURNING id`,
  [owner.businessId, yesterday, JSON.stringify([employee.userId])]);
  const reconcile = () => postJson(baseUrl, owner, `/api/commission/incentives/${program!.id}/reconcile`, {});
  const initialAward = await reconcile();
  assert.equal(initialAward.status, 200, JSON.stringify(initialAward.body));
  assert.equal(initialAward.body.data.payout, "5.00");
  await client.query(`UPDATE sales SET status='cancelled' WHERE business_id=$1 AND id=$2`, [owner.businessId, measuredSale]);
  const recalculated = await reconcile();
  assert.equal(recalculated.status, 200, JSON.stringify(recalculated.body));
  assert.equal(recalculated.body.data.payout, "0.00");
  assert.equal((await reconcile()).body.data.alreadyReconciled, true);

  await client.query(`UPDATE users SET is_active=false WHERE id=$1`, [employee.userId]);
  await assert.rejects(db.transaction((tx) => resolveCommissionAttribution(tx, owner.businessId, location.id,
    [{ userId: employee.userId, shareBps: 10_000 }])));
  const legacyAfterDeactivation = (await getJson(baseUrl, owner, `/api/commission/entries?userId=${employee.userId}&limit=200`)).body.data.rows
    .find((row: { id: number }) => row.id === corrected.body.data.id);
  assert.equal(Number(legacyAfterDeactivation.outstanding), 3);
  const paidFormerEmployee = await postJson(baseUrl, owner, `/api/commission/entries/${corrected.body.data.id}/settlements`, {
    ...payment, clientKey: randomUUID(), amount: 3, reference: "former employee final payout",
  });
  assert.equal(paidFormerEmployee.status, 201, JSON.stringify(paidFormerEmployee.body));
});
