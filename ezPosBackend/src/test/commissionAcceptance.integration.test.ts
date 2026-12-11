import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Browser } from "puppeteer";
import { connectTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/server.js";
import { authHeaders, createOwnerCtx, getJson, postJson, uniqueEmail } from "./helpers/fixtures.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { db } from "../db/schema/index.js";
import { todayForBusiness } from "../services/ledger.js";
import { setPdfBrowserFactoryForTests } from "../modules/purchaseComms/pdf.service.js";

test("scoped targets, review holds and closed commission statements", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, async (t) => {
  const client = await connectTestDb();
  t.after(() => client.end());
  await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active,features)
    VALUES ('Free trial','free-trial','monthly',0,'BDT',true,'{"advancedReports":true}') ON CONFLICT (slug) DO NOTHING`);
  await ensureRbacSeed();
  const server = startTestServer();
  t.after(server.close);
  const { baseUrl } = server;
  const owner = await createOwnerCtx(baseUrl, `Acceptance & Review ${randomUUID().slice(0,8)}`);
  const other = await createOwnerCtx(baseUrl, `Other ${randomUUID().slice(0,8)}`);
  const { rows: [location] } = await client.query<{ id: number }>(`SELECT id FROM locations WHERE business_id=$1 AND is_default`, [owner.businessId]);
  const roles = await getJson<{ data: { id: number; slug: string }[] }>(baseUrl, owner, "/api/roles");
  const email = uniqueEmail("statement-employee");
  assert.equal((await postJson(baseUrl, owner, "/api/users", { fullName: "Statement employee", email, password: "strong-password-123",
    roleIds: [roles.body.data.find((role) => role.slug === "cashier")!.id], locationIds: [location!.id] })).status, 201);
  const auth = await fetch(baseUrl + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "strong-password-123" }) });
  const loggedIn = await auth.json() as { user: { id: number }; accessToken: string };
  const staff = { userId: loggedIn.user.id, token: loggedIn.accessToken, businessId: owner.businessId };
  const defaultsPath = "/api/commission/rule-defaults";
  const defaults = { calcMethod: "percentage_of_profit", rate: 7, draft: true, stack: true, eligibility: "full_payment",
    minMarginPercent: 10, maxAmount: 50, monthlyLimit: 200 };
  const updateDefaults = (body: object) => fetch(baseUrl + defaultsPath, { method: "PUT", headers: authHeaders(owner), body: JSON.stringify(body) });
  assert.equal((await getJson(baseUrl, staff, defaultsPath)).status, 403);
  assert.equal((await updateDefaults({ defaults: { ...defaults, rate: 150 } })).status, 400);
  const savedDefaults = await updateDefaults({ defaults });
  assert.equal(savedDefaults.status, 200, await savedDefaults.text());
  const createRule = { name: "Default recognition rule", calcMethod: "percentage_of_sales", rate: 5 };
  const inherited = await postJson(baseUrl, owner, "/api/commission/rules", createRule);
  assert.equal(inherited.status, 201, JSON.stringify(inherited.body));
  assert.equal(inherited.body.data.reviewState, "draft");
  assert.deepEqual(inherited.body.data.policy, { paidAtCheckout: false, deferUntilPaid: true, earnByInstallment: false,
    stack: true, minMarginPercent: 10, maxAmount: 50, monthlyLimit: 200 });
  const explicit = await postJson(baseUrl, owner, "/api/commission/rules", { ...createRule, name: "Explicit overrides",
    policy: { stack: false, deferUntilPaid: false, maxAmount: 12 } });
  assert.equal(explicit.status, 201, JSON.stringify(explicit.body));
  assert.deepEqual([explicit.body.data.policy.stack, explicit.body.data.policy.deferUntilPaid, explicit.body.data.policy.maxAmount], [false, false, 12]);
  const isolated = await postJson(baseUrl, other, "/api/commission/rules", createRule);
  assert.equal(isolated.status, 201, JSON.stringify(isolated.body));
  assert.deepEqual(isolated.body.data.policy, {});
  const collection = await postJson(baseUrl, owner, "/api/commission/rules",
    { ...createRule, name: "Separate collection defaults", policy: { source: "due_collection" } });
  assert.equal(collection.status, 201, JSON.stringify(collection.body));
  assert.deepEqual(collection.body.data.policy, { source: "due_collection" });
  assert.equal((await updateDefaults({ defaults: null })).status, 200);
  const storedRules = await getJson(baseUrl, owner, "/api/commission/rules");
  assert.deepEqual(storedRules.body.data.find((rule: { id: number }) => rule.id === inherited.body.data.id).policy, inherited.body.data.policy);
  const today = await todayForBusiness(db, owner.businessId);
  const day = new Date(Date.parse(today) - 14 * 86_400_000).toISOString().slice(0,10);
  const { rows: [category] } = await client.query<{ id: number }>(`INSERT INTO categories (business_id,name)
    VALUES ($1,'Statement category') RETURNING id`, [owner.businessId]);
  const { rows: [product] } = await client.query<{ id: number }>(`INSERT INTO products (business_id,name,category_id)
    VALUES ($1,'Statement product',$2) RETURNING id`, [owner.businessId, category!.id]);
  const { rows: [variant] } = await client.query<{ id: number }>(`INSERT INTO product_variants (business_id,product_id,sku,selling_price)
    VALUES ($1,$2,$3,30) RETURNING id`, [owner.businessId, product!.id, randomUUID()]);
  const { rows: [invoice] } = await client.query<{ id: number }>(`INSERT INTO sales (business_id,location_id,cashier_user_id,salesperson_user_id,
    final_total,due_amount,payment_status,invoice_number,created_at,purchase_date)
    SELECT $1,$2,$3,$4,120,0,'paid',$5,($6::date::timestamp+interval '12 hours') AT TIME ZONE timezone,
      (($6::date::timestamp+interval '12 hours') AT TIME ZONE timezone) AT TIME ZONE 'UTC' FROM businesses WHERE id=$1 RETURNING id`,
  [owner.businessId, location!.id, owner.userId, staff.userId, `FIX-${randomUUID()}`, day]);
  const { rows: [saleItem] } = await client.query<{ id: number }>(`INSERT INTO sale_items
    (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total,commission_revenue,commission_cost)
    VALUES ($1,$2,$3,4,30,10,120,120,40) RETURNING id`, [owner.businessId, invoice!.id, variant!.id]);
  const { rows: [earning] } = await client.query<{ id: number }>(`INSERT INTO commission_entries (business_id,sale_id,salesperson_user_id,
    rule_id,rule_name_snapshot,calc_method,rate,base_amount,amount,status,created_at,evidence)
    SELECT business_id,id,salesperson_user_id,0,'Plan <review>','fixed_per_sale',15,120,15,'pending',created_at,$2::jsonb
    FROM sales WHERE id=$1 RETURNING id`,
  [invoice!.id, JSON.stringify({ lines: [{ saleItemId: saleItem!.id, quantity: 4, revenue: "120.00", cost: "40.00" }] })]);

  const saveTarget = (metric: string, targetAmount: number, scope = {}) => fetch(`${baseUrl}/api/targets`, { method: "PUT", headers: authHeaders(owner),
    body: JSON.stringify({ userId: staff.userId, periodType: "quarterly", periodStart: day, periodEnd: today, metric, targetAmount, scope }) });
  for (const response of [await saveTarget("quantity", 8, { productId: product!.id }), await saveTarget("gross_profit", 100),
    await saveTarget("transactions", 3, { locationId: location!.id, branchWide: true }),
    await saveTarget("average_order_value", 100, { memberUserIds: [owner.userId, staff.userId] })]) {
    assert.equal(response.status, 200, await response.text());
  }
  const data = (await getJson(baseUrl, owner, "/api/targets/achievement")).body.data;
  const qty = data.find((row: { metric: string }) => row.metric === "quantity");
  assert.deepEqual([qty.actualAmount, qty.achievementPercent, qty.remainingAmount, qty.remainingDays], [4,50,4,0]);
  assert.equal(data.find((row: { metric: string }) => row.metric === "gross_profit").actualAmount, 80);
  assert.equal(data.find((row: { metric: string }) => row.metric === "transactions").actualAmount, 1);
  assert.equal(data.find((row: { metric: string }) => row.metric === "average_order_value").actualAmount, 120);
  const ownTargets = (await getJson(baseUrl, staff, "/api/commission/me/targets")).body.data;
  assert.equal(ownTargets.some((row: { metric: string }) => row.metric === "gross_profit"), false);

  const profilePath = `/api/commission/employees/${staff.userId}/profile?from=${day}&to=${day}`;
  const profile = await getJson(baseUrl, owner, profilePath);
  assert.equal(profile.status, 200, JSON.stringify(profile.body));
  assert.equal(profile.body.data.employee.name, "Statement employee");
  assert.equal(Number(profile.body.data.performance.grossProfit), 80);
  assert.equal(profile.body.data.ledger.totals.pending, 15);
  assert.equal((await getJson(baseUrl, staff, profilePath)).status, 403);
  assert.equal((await getJson(baseUrl, other, profilePath)).status, 404);
  const dashboard = await getJson(baseUrl, owner, `/api/commission/dashboard?from=${day}&to=${day}`);
  assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
  const [trend] = dashboard.body.data.trends;
  assert.deepEqual([trend.day, Number(trend.revenue), Number(trend.grossProfit), Number(trend.earned)], [day, 120, 80, 15]);
  assert.equal(Number(dashboard.body.data.breakdown.find((row: { dimension: string }) => row.dimension === "Employee").amount), 15);
  assert.equal(dashboard.body.data.breakdown.find((row: { dimension: string }) => row.dimension === "Product category").label, "Statement category");
  assert.equal(dashboard.body.data.breakdown.find((row: { dimension: string }) => row.dimension === "Location").amount, "15.00");

  const alertPath = "/api/commission/alert-settings";
  const evaluatePath = "/api/commission/alerts/evaluate";
  const alertSettings = { employees: true, owners: true, targetPercent: 50, pendingCount: 1, expirationDays: 7, cooldownHours: 24 };
  assert.equal((await getJson(baseUrl, staff, alertPath)).status, 403);
  const saveAlerts = await fetch(baseUrl + alertPath, { method: "PUT", headers: authHeaders(owner), body: JSON.stringify(alertSettings) });
  assert.equal(saveAlerts.status, 200, await saveAlerts.text());
  const checkedAlerts = await postJson(baseUrl, owner, evaluatePath, {});
  assert.equal(checkedAlerts.status, 200, JSON.stringify(checkedAlerts.body));
  assert.equal(checkedAlerts.body.data.created, 3);
  assert.equal((await postJson(baseUrl, owner, evaluatePath, {})).body.data.created, 0);
  const alerts = (await getJson(baseUrl, staff, "/api/notifications")).body.data;
  assert.ok(JSON.stringify(alerts).includes("Sales target milestone"));
  assert.equal(JSON.stringify(alerts).includes("Commission awaiting approval"), false);
  const { rows: existingAlerts } = await client.query<{ recipient_user_id: number | null; body: string }>(
    "SELECT recipient_user_id,body FROM notifications WHERE business_id=$1 AND payload->>'event' LIKE 'commission-alert:%'", [owner.businessId]);
  assert.ok(existingAlerts.every((row) => row.recipient_user_id === owner.userId || row.recipient_user_id === staff.userId));
  assert.ok(existingAlerts.every((row) => !/\d/.test(row.body)));

  const team = await postJson(baseUrl, owner, "/api/commission/teams", { name: "Acceptance sales team" });
  assert.equal(team.status, 201, JSON.stringify(team.body));
  const teamId = team.body.data.id;
  const rosterPath = `/api/commission/teams/${teamId}/rosters`;
  const nextDay = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  assert.equal((await postJson(baseUrl, other, rosterPath, { effectiveOn: today, members: [] })).status, 404);
  assert.equal((await getJson(baseUrl, staff, rosterPath)).status, 403);
  assert.equal((await postJson(baseUrl, owner, rosterPath, { effectiveOn: day, members: [] })).status, 409);
  assert.equal((await postJson(baseUrl, owner, rosterPath, { effectiveOn: today, members: [{ userId: other.userId }] })).status, 400);
  // Historical fixture uses two retained versions. The repository API only schedules current/future rosters.
  await client.query(`INSERT INTO commission_team_rosters (team_id,business_id,effective_on,members)
    VALUES ($1,$2,$3,$4),($1,$2,$5,$6)`, [teamId, owner.businessId, day,
    JSON.stringify([{ userId: staff.userId, weight: 2 }, { userId: owner.userId, weight: 1 }]), nextDay,
    JSON.stringify([{ userId: owner.userId, weight: 1 }])]);
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  const scheduled = await postJson(baseUrl, owner, rosterPath, { effectiveOn: tomorrow, members: [{ userId: staff.userId }] });
  assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body));
  assert.equal((await getJson(baseUrl, owner, rosterPath)).body.data.length, 3);
  const program = { name: "Calendar day proration", teamId, startOn: day, endOn: nextDay,
    target: 100, bonus: 90, tierMode: "all_units", tiers: [] };
  for (const [distribution, ownerPayout, staffPayout] of [["roster_days", "60.00", "30.00"], ["weighted_days", "45.00", "45.00"]]) {
    const preview = await postJson(baseUrl, owner, "/api/commission/incentives/preview", { ...program, distribution });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.data.measured, "120.00");
    const allocations = new Map(preview.body.data.allocations.map((row: { userId: number; amount: string }) => [row.userId, row.amount]));
    assert.equal(allocations.get(owner.userId), ownerPayout);
    assert.equal(allocations.get(staff.userId), staffPayout);
  }
  const afterDeparture = await postJson(baseUrl, owner, "/api/commission/incentives/preview",
    { ...program, startOn: nextDay, endOn: nextDay, distribution: "weighted_days" });
  assert.equal(afterDeparture.status, 200, JSON.stringify(afterDeparture.body));
  assert.equal(afterDeparture.body.data.payout, "0.00");

  const policy = await postJson(baseUrl, owner, "/api/commission/scorecards/policies", { name: "Quarterly review",
    weights: { revenue: 50, margin: 25, targets: 25, salesQuality: 0 }, minimumTransactions: 1, revenueBenchmark: 240, marginBenchmark: 50 });
  assert.equal(policy.status, 201, JSON.stringify(policy.body));
  const snapshotPath = `/api/commission/scorecards/policies/${policy.body.data.id}/snapshot`;
  const snapshot = await postJson(baseUrl, owner, snapshotPath, { from: day, to: day });
  assert.equal(snapshot.status, 201, JSON.stringify(snapshot.body));
  const score = snapshot.body.data.results.find((row: { userId: number }) => row.userId === staff.userId);
  assert.equal(score.availableWeight, 75);
  assert.equal(score.score, 66.67);
  assert.deepEqual((await postJson(baseUrl, owner, snapshotPath, { from: day, to: day })).body, snapshot.body);
  assert.equal((await getJson(baseUrl, staff, "/api/commission/scorecards")).status, 403);

  const entryPath = `/api/commission/entries/${earning!.id}`;
  const hold = { action: "hold", reason: "Review original sales evidence" };
  const periodInput = { startOn: day, endOn: day };
  const periodPreview = `/api/commission/periods/preview?startOn=${day}&endOn=${day}`;
  const periodReview = "/api/commission/periods/review";
  const periodClose = "/api/commission/periods/close";
  assert.equal((await postJson(baseUrl, other, entryPath + "/review-hold", hold)).status, 404);
  assert.equal((await postJson(baseUrl, owner, entryPath + "/review-hold", hold)).status, 200);
  const blockedPeriod = await getJson(baseUrl, owner, periodPreview);
  assert.equal(blockedPeriod.status, 200, JSON.stringify(blockedPeriod.body));
  assert.deepEqual([blockedPeriod.body.data.state, blockedPeriod.body.data.summary.pending, blockedPeriod.body.data.summary.holds], ["open", 1, 1]);
  assert.equal((await postJson(baseUrl, owner, entryPath + "/status", { status: "approved" })).status, 409);
  assert.equal((await postJson(baseUrl, owner, entryPath + "/review-hold", { action: "release", reason: "Evidence verified" })).status, 200);

  const submitted = await postJson(baseUrl, staff, `/api/commission/me/entries/${earning!.id}/disputes`,
    { description: "Please confirm the sale attribution", reasonCode: "attribution", supportingInformation: "Original receipt retained" });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const disputeId = submitted.body.data.id;
  const reviewPath = `/api/commission/disputes/${disputeId}/review`;
  const responsePath = `/api/commission/me/disputes/${disputeId}/respond`;
  const note = "Original commission evidence checked";
  assert.equal((await postJson(baseUrl, other, reviewPath, { action: "start_review", note })).status, 404);
  assert.equal((await postJson(baseUrl, owner, reviewPath, { action: "approve", note })).status, 409);
  assert.equal((await postJson(baseUrl, owner, reviewPath, { action: "start_review", note })).body.data.state, "under_review");
  assert.equal((await postJson(baseUrl, owner, reviewPath, { action: "request_information", note })).body.data.state, "information_required");
  assert.equal((await postJson(baseUrl, other, responsePath, { note })).status, 404);
  const responded = await postJson(baseUrl, staff, responsePath, { note: "I confirmed the receipt with the register operator." });
  assert.equal(responded.status, 200, JSON.stringify(responded.body));
  assert.equal(responded.body.data.state, "under_review");
  assert.equal(responded.body.data.reviewHistory.at(-1).author, "employee");
  assert.equal((await postJson(baseUrl, owner, reviewPath, { action: "reject", note })).body.data.state, "rejected");
  assert.equal((await postJson(baseUrl, owner, entryPath + "/status", { status: "approved" })).status, 409);
  assert.equal((await postJson(baseUrl, owner, reviewPath, { action: "resolve", note })).body.data.state, "resolved");

  const reviewerRole = await postJson(baseUrl, owner, "/api/roles", { name: "Period evidence reviewer",
    permissionKeys: ["commission.period.review", "commission.view"] });
  assert.equal(reviewerRole.status, 201, JSON.stringify(reviewerRole.body));
  const reviewerEmail = uniqueEmail("period-reviewer");
  assert.equal((await postJson(baseUrl, owner, "/api/users", {
    fullName: "Independent reviewer", email: reviewerEmail, password: "strong-password-123",
    roleIds: [reviewerRole.body.data.id], locationIds: [location!.id],
  })).status, 201);
  const reviewerAuth = await fetch(baseUrl + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: reviewerEmail, password: "strong-password-123" }) });
  const reviewerSession = await reviewerAuth.json() as { user: { id: number }; accessToken: string };
  const reviewer = { userId: reviewerSession.user.id, token: reviewerSession.accessToken, businessId: owner.businessId };
  assert.equal((await getJson(baseUrl, staff, periodPreview)).status, 403);
  assert.equal((await postJson(baseUrl, owner, "/api/finance/activation", {
    accounts: [{ name: "Cash drawer", type: "cash", openingBalance: 100 }], ownerCapital: 100,
  })).status, 201);
  assert.equal((await postJson(baseUrl, owner, entryPath + "/status", { status: "approved" })).status, 200);
  const previousDay = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);
  await client.query("UPDATE journal_entries SET entry_date=$1::date WHERE business_id=$2 AND source_type='commission_accrual' AND source_id=$3",
    [previousDay, owner.businessId, earning!.id]);
  const postedDashboard = await getJson(baseUrl, owner, `/api/commission/dashboard?from=${previousDay}&to=${day}`);
  assert.equal(postedDashboard.status, 200, JSON.stringify(postedDashboard.body));
  assert.deepEqual(postedDashboard.body.data.trends.map((row: { expense: string }) => Number(row.expense)), [15, 0]);
  const requireReview = await fetch(baseUrl + "/api/commission/periods/close-policy", { method: "PUT", headers: authHeaders(owner),
    body: JSON.stringify({ requiresReview: true }) });
  assert.equal(requireReview.status, 200, await requireReview.text());
  assert.equal((await postJson(baseUrl, owner, periodClose, periodInput)).status, 409);
  assert.equal((await postJson(baseUrl, owner, periodReview, { ...periodInput, action: "request" })).body.data.state, "under_review");
  assert.equal((await postJson(baseUrl, owner, periodReview, { ...periodInput, action: "approve" })).status, 403);
  const approved = await postJson(baseUrl, reviewer, periodReview, { ...periodInput, action: "approve" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.state, "approved");
  assert.equal((await postJson(baseUrl, reviewer, periodClose, periodInput)).status, 403);
  await client.query("UPDATE commission_entries SET rule_id=rule_id+1 WHERE business_id=$1 AND id=$2", [owner.businessId, earning!.id]);
  assert.equal((await postJson(baseUrl, owner, periodClose, periodInput)).status, 409);
  assert.equal((await postJson(baseUrl, owner, periodReview, { ...periodInput, action: "request" })).body.data.state, "under_review");
  assert.equal((await postJson(baseUrl, reviewer, periodReview, { ...periodInput, action: "approve" })).body.data.state, "approved");
  const closed = await postJson(baseUrl, owner, periodClose, periodInput);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const statementPath = `/api/commission/me/closed-periods/${day}/statement`;
  const before = await getJson(baseUrl, staff, statementPath);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body.data.rows.map((row: { earned: string; status: string }) => [row.earned,row.status]), [["15.00","approved"]]);
  assert.deepEqual(before.body.data.balances.map(({ opening, closing }: { opening: string; closing: string }) => [opening, closing]),
    [["15.00", "15.00"]]);
  assert.equal((await getJson(baseUrl, other, statementPath)).status, 404);
  const corrected = await postJson(baseUrl, staff, `/api/commission/me/entries/${earning!.id}/disputes`, { description: "Review the posted adjustment." });
  assert.equal(corrected.status, 201, JSON.stringify(corrected.body));
  const correctionReview = `/api/commission/disputes/${corrected.body.data.id}/review`;
  assert.equal((await postJson(baseUrl, owner, correctionReview, { action: "start_review", note })).status, 200);
  assert.equal((await postJson(baseUrl, owner, correctionReview, { action: "approve", note })).status, 200);
  assert.equal((await postJson(baseUrl, owner, correctionReview, { action: "resolve", note, adjustmentEntryId: earning!.id })).status, 404);
  const later = await postJson(baseUrl, owner, entryPath + "/adjustments", { clientKey: randomUUID(), reduction: 3, reason: "Adjustment after period close" });
  assert.equal(later.status, 201, JSON.stringify(later.body));
  const resolved = await postJson(baseUrl, owner, correctionReview, { action: "resolve", note, adjustmentEntryId: later.body.data.id });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.data.adjustmentEntryId, later.body.data.id);
  await client.query("UPDATE businesses SET name='Renamed business' WHERE id=$1", [owner.businessId]);
  assert.deepEqual((await getJson(baseUrl, staff, statementPath)).body, before.body);

  let html = "";
  const browserPath = process.env.COMMISSION_ACCEPTANCE_BROWSER;
  let actualBrowser: Browser | undefined;
  setPdfBrowserFactoryForTests(async () => {
    if (browserPath) {
      const puppeteer = (await import("puppeteer")).default;
      actualBrowser = await puppeteer.launch({ executablePath: browserPath, args: ["--no-sandbox"] });
      return actualBrowser;
    }
    return { newPage: async () => ({ setContent: async (source: string) => { html = source; },
      pdf: async () => Buffer.from("%PDF-test"), close: async () => {} }) } as unknown as Browser;
  });
  t.after(async () => { setPdfBrowserFactoryForTests(null); await actualBrowser?.close(); });
  const pdf = await fetch(`${baseUrl}${statementPath}?format=pdf`, { headers: authHeaders(staff) });
  assert.equal(pdf.status, 200, pdf.status === 200 ? "Statement PDF generated" : await pdf.text());
  assert.match(pdf.headers.get("content-type") ?? "", /application\/pdf/);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString(), "%PDF");
  if (!browserPath) assert.match(html, /Plan &lt;review&gt;/);
});
