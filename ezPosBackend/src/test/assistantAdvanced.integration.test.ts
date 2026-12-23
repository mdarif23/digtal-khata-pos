import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Client } from "pg";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { authHeaders, createOwnerCtx, getJson, postJson, uniqueEmail, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { runAssistantBriefings } from "../modules/aiAssistant/aiBriefings.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && process.env.AI_ASSISTANT_MOCK_ENABLED === "1" && Boolean(process.env.DATABASE_URL);
const businessScope = { kind: "business" };
const fixed = (value: string | number) => Number(value).toFixed(2);

describe("Phase 4 advanced assistant", { skip: !enabled }, () => {
  let server: ReturnType<typeof startTestServer>;
  let db: Client;
  let owner: OwnerCtx;
  let location: number;
  let second: number;
  let variant: number;
  let supplier: number;
  let today: string;
  let plan: number;

  async function id(sql: string, args: unknown[]) {
    const { rows } = await db.query<{ id: number }>(sql, args);
    return rows[0]!.id;
  }
  const get = (who: OwnerCtx, path: string, loc = location) => getJson(server.baseUrl, who, path, { "X-Location-Id": String(loc) });
  const post = (who: OwnerCtx, path: string, data: unknown) => postJson(server.baseUrl, who, path, data);
  const ask = (who: OwnerCtx, question: string, scope: object = { kind: "locations", ids: [location] }, conversationId?: string) =>
    post(who, "/api/ai/ask", { requestId: randomUUID(), question, scope, ...(conversationId ? { conversationId } : {}) });
  const report = async (path: string, loc = location) => {
    const response = await get(owner, path, loc);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  async function insight(question: string, metric: string, scope?: object) {
    const response = await ask(owner, question, scope);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const data = response.body.data;
    const result = data.results[0];
    assert.equal(result?.metric, metric, JSON.stringify(data));
    assert.equal(result.version, 1);
    assert.equal(result.current.status, "available", JSON.stringify(result));
    return { ...result, notes: data.notes ?? [] };
  }
  async function provision(name: string) {
    const merchant = await createOwnerCtx(server.baseUrl, name);
    await db.query("UPDATE subscriptions SET plan_id=$1 WHERE business_id=$2", [plan, merchant.businessId]);
    const first = await id("SELECT id FROM locations WHERE business_id=$1 AND is_default", [merchant.businessId]);
    const branch = await id("INSERT INTO locations (business_id,name) VALUES ($1,'Branch B') RETURNING id", [merchant.businessId]);
    return { merchant, first, branch };
  }

  async function stock(businessId: number, variantId: number, loc: number, quantity: number) {
    const args = [businessId, variantId, loc, quantity];
    await db.query("INSERT INTO inventory_stock (business_id,variant_id,location_id,quantity) VALUES ($1,$2,$3,$4)", args);
    await db.query(`INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,created_at)
      VALUES ($1,$2,$3,$4,'adjustment','product_opening',now()-interval '150 days')`, args);
    await db.query(`INSERT INTO inventory_batches (business_id,variant_id,location_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES ($1,$2,$3,$4,$4,40,'phase4')`, args);
  }

  async function demandHistory(businessId: number, loc: number, variantId: number, customerId: number | null) {
    await db.query(`WITH fixture_sales AS (
      -- Keep synthetic history separate from the merchant's checkout invoice sequence.
      INSERT INTO sales (invoice_number,business_id,location_id,customer_id,status,channel,created_at,final_total)
      SELECT 'history-'||gen_random_uuid()::text,$1,$2,$3,'completed','pos',now() - (day * interval '1 day'),100 FROM generate_series(1,27) day RETURNING id, created_at
    ), items AS (
      INSERT INTO sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
      SELECT $1,id,$4,1,100,40,100 FROM fixture_sales
    ), opening AS (
      UPDATE inventory_movements SET quantity=quantity+27 WHERE business_id=$1 AND location_id=$2 AND variant_id=$4
        AND reference_type='product_opening'
    ) INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,created_at)
      SELECT $1,$4,$2,-1,'sale','sale',created_at FROM fixture_sales`, [businessId, loc, customerId, variantId]);
  }

  async function riskFixture(who: OwnerCtx, loc: number) {
    const rule = await id(`INSERT INTO loss_prevention_rules (business_id,location_id,rule_key,enabled,settings,updated_by)
      VALUES ($1,$2,'refund_exposure',true,'{}'::jsonb,$3) RETURNING id`, [who.businessId, loc, who.userId]);
    return id(`INSERT INTO loss_prevention_alerts (business_id,rule_id,location_id,fingerprint,rule_revision,rule_snapshot,severity,first_seen_at,last_seen_at)
      VALUES ($1,$2,$3,'fixture',1,'{"title":"Refund review","category":"Sales"}'::jsonb,3,now(),now()) RETURNING id`, [who.businessId, rule, loc]);
  }

  async function staff(who: OwnerCtx, loc: number, permissions: string[]) {
    const role = await post(who, "/api/roles", { name: `Assistant ${randomUUID().slice(0, 8)}`, permissionKeys: permissions });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    const roleId: number = role.body.data.id;
    const email = uniqueEmail("assistant-advanced-staff");
    const password = "strong-password-123";
    const member = await post(who, "/api/users", { fullName: "Assistant staff", email, password, roleIds: [roleId], locationIds: [loc] });
    assert.equal(member.status, 201, JSON.stringify(member.body));
    const login = await fetch(`${server.baseUrl}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }) });
    assert.equal(login.status, 200);
    const { accessToken } = await login.json() as { accessToken: string };
    return { roleId, actor: { token: accessToken, businessId: who.businessId, userId: member.body.data.userId, email } };
  }

  before(async () => {
    db = await connectTestDb();
    await db.query("SET TIME ZONE 'UTC'");
    await db.query(`INSERT INTO subscription_plans (name,slug,interval,price,currency,is_active)
      VALUES ('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    plan = await id(`INSERT INTO subscription_plans (name,slug,interval,price,currency,features)
      VALUES ('Advanced assistant test',$1,'monthly',0,'BDT','{"aiAssistant":true,"multiLocation":true,"advancedReports":true,"exports":true}'::jsonb) RETURNING id`,
    [`ai-advanced-${randomUUID()}`]);
    await ensureRbacSeed();
    server = startTestServer();
    const fixture = await provision("Assistant advanced reports");
    owner = fixture.merchant;
    location = fixture.first;
    second = fixture.branch;
    today = (await db.query<{ today: string }>("SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date::text AS today")).rows[0]!.today;
    const product = await id("INSERT INTO products (business_id,name,status) VALUES ($1,'Forecast sample','active') RETURNING id", [owner.businessId]);
    variant = await id("INSERT INTO product_variants (business_id,product_id,sku,selling_price,status) VALUES ($1,$2,'AI-FORECAST',100,'active') RETURNING id", [owner.businessId, product]);
    const stale = await id("INSERT INTO product_variants (business_id,product_id,sku,selling_price,status) VALUES ($1,$2,'AI-AGED',10,'active') RETURNING id", [owner.businessId, product]);
    await stock(owner.businessId, variant, location, 8);
    await stock(owner.businessId, variant, second, 200);
    await stock(owner.businessId, stale, location, 25);
    const customer = await id("INSERT INTO customers(business_id,name,phone) VALUES($1,'Protected customer','0111999777') RETURNING id", [owner.businessId]);
    const activation = await post(owner, "/api/finance/activation", { accounts: [{ name: "Assistant opening cash", type: "cash", openingBalance: 1000 }],
      inventoryValue: 0, ownerCapital: 1000 });
    assert.equal(activation.status, 201, JSON.stringify(activation.body));
    const sale = await post(owner, "/api/sales", { saleDate: new Date().toISOString(), customerId: customer,
      payments: [{ method: "cash", amount: 100, tendered: 100 }], discount: null, vatPercent: null,
      items: [{ variantId: variant, quantity: 1, unitPrice: 100, discount: null }] });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    await demandHistory(owner.businessId, location, variant, customer);
    supplier = await id("INSERT INTO suppliers (business_id,name) VALUES ($1,'Assistant supplier') RETURNING id", [owner.businessId]);
    await riskFixture(owner, location);
  });

  after(async () => { await server?.close(); await db?.end(); });

  it("matches live Inventory Health clearance evidence without exposing cost", async () => {
    const answer = await insight("Inventory clearance", "inventoryClearance");
    const source = (await report("/api/inventory-health/recommendations?type=clearance&status=active&limit=10&locationId=" + location)).data;
    assert.equal(answer.current.values.clearanceReviews, source.total);
    assert.ok(source.total > 0);
    assert.deepEqual(answer.current.rows.map((row: { values: { suggestedUnits: number } }) => row.values.suggestedUnits),
      source.rows.map((row: { evidence: { suggestedQuantity: number } }) => row.evidence.suggestedQuantity));
    assert.equal(answer.notes[0].evidence[0].field, "suggestedUnits");
  });

  it("matches forecast quantities, confidence and replenishment fields", async () => {
    const answer = await insight(`Forecast variant #${variant}`, "stockForecast");
    const source = await fetch(`${server.baseUrl}/api/inventory-intelligence/forecast-summary?window=30&horizon=7`, {
      method: "POST", headers: authHeaders(owner, { "X-Location-Id": String(location) }), body: JSON.stringify({ variantIds: [variant] }),
    });
    assert.equal(source.status, 200);
    const { data: [entry] } = await source.json() as any;
    assert.ok(entry.forecast.selected);
    assert.equal(answer.current.values.expectedUnits, entry.forecast.selected?.horizonUnits);
    assert.equal(answer.current.facts.confidence, entry.forecast.confidence.level);
    assert.equal(answer.current.values.dailyUnits, entry.forecast.selected?.dailyUnits);
    assert.equal(answer.current.values.suggestedPurchaseUnits, entry.plan?.recommendation.quantity ?? undefined);
    assert.equal(answer.current.values.scheduledIncomingUnits, entry.plan?.scheduledIncomingUnits);
    assert.deepEqual(answer.detailPermissions, ["purchases.view"]);
    assert.ok(answer.notes.some((note: { kind: string }) => note.kind === "explanation"));
  });

  it("matches the location-scoped supplier scorecard and preserves insufficient coverage", async () => {
    const answer = await insight(`Supplier performance #${supplier} today`, "supplierPerformance");
    const { data } = await report(`/api/procurement/suppliers/${supplier}/performance?from=${today}&to=${today}`);
    assert.equal(answer.current.values.scoreCoveragePercent, data.score.coverage);
    assert.equal(answer.current.values.supplierScore, data.score.score ?? undefined);
    assert.equal(answer.current.values.eligibleOrders, data.delivery.eligibleCompleted);
    assert.equal(answer.current.facts.confidence, "insufficient");
    assert.equal(answer.notes[0].kind, "recommendation");
  });

  it("matches Customer Intelligence metrics while omitting customer identity", async () => {
    const answer = await insight("Customer retention", "customerIntelligence");
    const { data } = await report("/api/customer-intelligence/dashboard?periodDays=30&inactivityDays=90");
    assert.ok(data.totalCustomers > 0);
    assert.equal(answer.current.values.customers, data.totalCustomers);
    assert.equal(answer.current.values.newCustomers, data.newCustomers);
    assert.equal(answer.current.values.returningCustomers, data.returningCustomers);
    assert.equal(answer.current.values.repeatRatePercent, data.repeatRate * 100);
    assert.ok(!JSON.stringify(answer).includes("Protected customer"));
  });

  it("matches pricing review counts and the below-cost recommendation", async () => {
    const answer = await insight("Pricing recommendations", "pricingIntelligence");
    const { data } = await report("/api/pricing/intelligence/recommendations");
    assert.ok(data.belowCost > 0);
    assert.equal(answer.current.values.pricingReviews, data.total);
    assert.equal(answer.current.values.belowCostProducts, data.belowCost);
    assert.equal(answer.current.values.targetMarginPercent, data.targetMargin);
    assert.equal(answer.current.rows[0].values.suggestedPrice, fixed(data.rows[0].suggestedPrice));
    assert.equal(answer.notes[0].evidence[0].field, "belowCostProducts");
  });

  it("matches the business-wide cash forecast without creating a snapshot", async () => {
    const answer = await insight("Cash forecast", "cashForecast", businessScope);
    const data = await report("/api/finance/forecasts?horizon=30");
    assert.equal(answer.current.values.openingCash, data.opening);
    assert.equal(answer.current.values.projectedClosing, data.daily.at(-1).closing);
    assert.equal(answer.current.facts.forecastEnd, data.to);
    assert.equal((await report("/api/finance/forecasts/snapshots")).rows.length, 0);
    assert.ok(answer.notes[0].evidence.some((ref: { field: string }) => ref.field === "excludedObligations"));
  });

  it("matches the open risk queue and frames alerts as review items", async () => {
    const answer = await insight("Open risk alerts", "lossPrevention");
    const { data } = await report(`/api/loss-prevention/alerts?status=open&locationId=${location}`);
    assert.equal(answer.current.values.alertsOnFirstPage, data.rows.length);
    assert.ok(data.rows.length > 0);
    assert.equal(answer.current.rows[0].id, data.rows[0].id);
    assert.equal(answer.current.rows[0].values.occurrences, data.rows[0].occurrenceCount);
    assert.match(answer.notes[0].text, /transaction records and approvals/);
  });

  it("matches scoped dashboard commission and attribution totals", async () => {
    const answer = await insight("Employee commission today", "employeeCommission");
    const { data } = await report(`/api/commission/dashboard?from=${today}&to=${today}&locationId=${location}`);
    const total = (key: string) => fixed(data.trends.reduce((sum: number, row: Record<string, string>) => sum + Number(row[key]), 0));
    assert.deepEqual(answer.current.values, { attributedRevenue: total("revenue"), commissionEarned: total("earned"),
      commissionExpense: total("expense") });
    assert.equal(answer.notes[0].evidence.length, 3);
  });

  it("matches stock balancing for the exact selected locations", async () => {
    const ids = [location, second];
    const answer = await insight("Transfer recommendations", "stockBalancing", { kind: "locations", ids });
    const { data } = await report(`/api/inventory-health/stock-balancing?locationIds=${ids.join(",")}`);
    assert.equal(answer.current.values.transferSuggestions, data.proposals.length);
    assert.equal(answer.current.values.stockMatrixRows, data.matrixTotal);
    assert.deepEqual(answer.current.rows.map((row: { values: { suggestedTransferUnits: number } }) => row.values.suggestedTransferUnits),
      data.proposals.slice(0, 10).map((row: { quantity: number }) => row.quantity));
    assert.ok(data.proposals.length > 0, "Expected the fixture to produce a transfer candidate");
  });

  it("matches Growth Analytics and its exact comparison dates", async () => {
    const answer = await insight("Business growth today", "businessGrowth", businessScope);
    const source = await report(`/api/finance/growth?from=${today}&to=${today}`);
    assert.equal(answer.current.values.merchandiseRevenue, fixed(source.current.recordedSales.netMerchandiseRevenue));
    assert.equal(answer.current.values.netProfit, source.current.netProfit);
    assert.equal(answer.comparison.values.merchandiseRevenue, fixed(source.previous.recordedSales.netMerchandiseRevenue));
    assert.deepEqual(answer.comparisonPeriod, { from: source.previous.from, to: source.previous.to });
    assert.equal(answer.comparison.values.netProfit, undefined, "Pre-activation profit should not be displayed as zero");
  });

  it("withholds every advanced tool from a user without its report permissions", async () => {
    const { merchant, first } = await provision("Assistant permissions fixture");
    const { actor } = await staff(merchant, first, ["ai.assistant.use"]);
    const cases = ["Inventory clearance", `Forecast variant #${variant}`, `Supplier performance #${supplier} today`,
      "Customer retention", "Pricing recommendations", "Cash forecast", "Open risk alerts", "Employee commission today",
      "Transfer recommendations", "Business growth today"];
    for (const question of cases) {
      const response = await ask(actor, question, { kind: "locations", ids: [first] });
      assert.equal(response.status, 200, question);
      assert.deepEqual(response.body.data.results, [], question);
      assert.equal(response.body.data.reason, "unavailable", question);
    }
    assert.equal((await ask(actor, "Cash forecast", businessScope)).status, 403);
  });

  it("shows demand without purchasing evidence and requires both pricing permissions", async () => {
    const { merchant, first, branch } = await provision("Assistant forecast permissions fixture");
    const product = await id("INSERT INTO products (business_id,name,status) VALUES ($1,'Forecast permissions sample','active') RETURNING id", [merchant.businessId]);
    const variantId = await id("INSERT INTO product_variants (business_id,product_id,sku,selling_price,status) VALUES ($1,$2,'AI-FORECAST-ROLE',100,'active') RETURNING id", [merchant.businessId, product]);
    await stock(merchant.businessId, variantId, first, 8);
    await demandHistory(merchant.businessId, first, variantId, null);
    const { actor } = await staff(merchant, first, ["ai.assistant.use", "reports.inventory.view", "pricing.view"]);
    const scope = { kind: "locations", ids: [first] };
    const source = await fetch(`${server.baseUrl}/api/inventory-intelligence/forecast-summary?window=30&horizon=7`, {
      method: "POST", headers: authHeaders(actor, { "X-Location-Id": String(first) }), body: JSON.stringify({ variantIds: [variantId] }),
    });
    assert.equal(source.status, 200);
    const { data: [entry] } = await source.json() as any;
    const forecast = await ask(actor, `Forecast variant #${variantId}`, scope);
    assert.equal(forecast.status, 200, JSON.stringify(forecast.body));
    const [result] = forecast.body.data.results;
    assert.equal(result.metric, "stockForecast");
    assert.ok(entry.forecast.selected);
    assert.equal(result.current.values.expectedUnits, entry.forecast.selected.horizonUnits);
    assert.equal(entry.plan, null);
    assert.equal(result.current.values.suggestedPurchaseUnits, undefined);
    assert.equal(result.current.values.scheduledIncomingUnits, undefined);
    assert.equal(result.detailPermissions, undefined);
    assert.equal((await ask(actor, `Forecast variant #${variantId}`, { kind: "locations", ids: [branch] })).status, 403);
    assert.equal((await get(actor, "/api/pricing/intelligence/recommendations", first)).status, 403);
    assert.deepEqual((await ask(actor, "Pricing recommendations", scope)).body.data.results, []);
  });

  it("checks loss-prevention rule permissions on live results and saved turns", async () => {
    const { merchant, first } = await provision("Assistant rule permissions fixture");
    await riskFixture(merchant, first);
    const { actor, roleId } = await staff(merchant, first, ["ai.assistant.use", "audit.view", "sales.view"]);
    const scope = { kind: "locations", ids: [first] };
    const chat = await post(actor, "/api/ai/conversations", { title: "Private alert evidence" });
    assert.equal(chat.status, 201);
    const enabled = await ask(actor, "Open risk alerts", scope, chat.body.data.id);
    assert.deepEqual(enabled.body.data.results[0].detailPermissions, ["sales.view"]);
    assert.equal(enabled.body.data.results[0].current.values.alertRowsShown, 1);
    const edit = await fetch(`${server.baseUrl}/api/roles/${roleId}`, { method: "PATCH", headers: authHeaders(merchant),
      body: JSON.stringify({ permissionKeys: ["ai.assistant.use", "audit.view"] }) });
    assert.equal(edit.status, 200);
    const live = await ask(actor, "Open risk alerts", scope);
    assert.equal(live.body.data.results[0].current.values.alertRowsShown, 0);
    const history = await get(actor, `/api/ai/conversations/${chat.body.data.id}`, first);
    assert.equal(history.body.data.turns[0].restricted, true);
    assert.equal(history.body.data.turns[0].answer, undefined);
  });

  it("links a sales change to verified invoice drivers and the largest visible branch movement", async () => {
    const { merchant, first, branch } = await provision("Assistant sales driver fixture");
    await db.query(`INSERT INTO sales (business_id,location_id,status,channel,created_at,final_total)
      VALUES ($1,$2,'completed','pos',now(),200), ($1,$2,'completed','pos',now()-interval '1 day',100),
        ($1,$3,'completed','pos',now(),20), ($1,$3,'completed','pos',now()-interval '1 day',10)`,
    [merchant.businessId, first, branch]);
    const response = await ask(merchant, "Why did sales rise today?", { kind: "locations", ids: [first, branch] });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { results, notes } = response.body.data;
    assert.deepEqual(results.map((result: { metric: string }) => result.metric), ["invoiceNetSales", "locationComparison"]);
    assert.match(notes[0].text, /BDT \+110\.00 net sales change/);
    assert.match(notes[1].text, /BDT \+100\.00/);
    assert.deepEqual(notes[1].evidence.map((entry: { result: number; rowId: number }) => [entry.result, entry.rowId]), [[1, first], [1, first]]);
  });

  it("builds an authorized report, exports its evidence, and routes help and simulations", async () => {
    const { merchant, first, branch } = await provision("Assistant report builder fixture");
    const chat = await post(merchant, "/api/ai/conversations", { title: "Report builder" });
    const chatId: string = chat.body.data.id;
    const generated = await ask(merchant, "Build a report on sales by location today", { kind: "locations", ids: [first, branch] }, chatId);
    assert.equal(generated.status, 200, JSON.stringify(generated.body));
    assert.equal(generated.body.data.results[0].metric, "locationComparison");
    const url = `/api/ai/conversations/${chatId}/turns/${generated.body.data.turn.id}/export.csv`;
    const exported = await fetch(server.baseUrl + url, { headers: authHeaders(merchant) });
    assert.equal(exported.status, 200);
    assert.match(await exported.text(), /locationComparison,1,\/api\/reports\/locations\/comparison/);
    const workbook = await fetch(server.baseUrl + url.replace(/\.csv$/, ".xlsx"), { headers: authHeaders(merchant) });
    assert.equal(workbook.status, 200);
    assert.match(workbook.headers.get("content-type") ?? "", /spreadsheetml/);
    assert.equal(Buffer.from(await workbook.arrayBuffer()).subarray(0, 2).toString("ascii"), "PK");
    const { actor } = await staff(merchant, first, ["ai.assistant.use", "reports.sales.view"]);
    assert.equal((await get(actor, url, first)).status, 404);
    const scope = { kind: "locations", ids: [first] };
    assert.equal((await ask(merchant, "How do I transfer stock?", scope)).body.data.help.href, "/transfers");
    assert.match((await ask(merchant, "কীভাবে মজুত স্থানান্তর করব?", scope)).body.data.help.title, /মজুত স্থানান্তর/);
    assert.equal((await ask(actor, "How do I transfer stock?", scope)).body.data.help, undefined);
    assert.equal((await ask(merchant, "What happens if sales decrease by 20%?", businessScope)).body.data.scenarioSalesChange, -20);
    assert.equal((await ask(merchant, "What happens if sales decrease by 120%?", businessScope)).body.data.scenarioSalesChange, undefined);
  });

  it("generates scoped reviews and delivers one localized reminder and sales alert per day", async () => {
    const { merchant, first, branch } = await provision("Assistant review fixture");
    const { actor, roleId } = await staff(merchant, first, ["ai.assistant.use", "reports.sales.view"]);
    const scope = { kind: "locations", ids: [first] };
    await db.query(`INSERT INTO sales (business_id,location_id,status,channel,created_at,final_total)
      VALUES ($1,$2,'completed','pos',now()-interval '1 day',25),($1,$2,'completed','pos',now()-interval '2 days',100),
        ($1,$3,'completed','pos',now()-interval '1 day',10000)`, [merchant.businessId, first, branch]);
    const review = await post(actor, "/api/ai/reviews", { language: "bn", period: "daily", scope });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const [result] = review.body.data.results;
    assert.equal(review.body.data.results.length, 1);
    assert.equal(result.current.values.netSales, "25.00");
    assert.equal(result.comparison.values.netSales, "100.00");
    assert.match(review.body.data.notes[0].text, /নিট বিক্রি/);
    const put = await fetch(`${server.baseUrl}/api/ai/briefing-preferences`, { method: "PUT", headers: authHeaders(actor),
      body: JSON.stringify({ enabled: true, scope, time: "00:00", cadences: ["daily", "weekly", "monthly"], salesDropPercent: 30, language: "bn" }) });
    assert.equal(put.status, 200, await put.text());
    const denied = await post(actor, "/api/ai/reviews", { language: "en", period: "monthly", scope: { kind: "locations", ids: [branch] } });
    assert.equal(denied.status, 403);
    await Promise.all([runAssistantBriefings(), runAssistantBriefings()]);
    const delivery = await db.query(`SELECT kind,title,payload FROM notifications WHERE business_id=$1 AND recipient_user_id=$2 AND kind LIKE 'ai_%' ORDER BY kind`,
      [merchant.businessId, actor.userId]);
    assert.equal(delivery.rows.filter((row) => row.payload.cadence === "daily").length, 2);
    assert.deepEqual(delivery.rows.find((row) => row.kind === "ai_sales_alert"), { kind: "ai_sales_alert", title: "বিক্রির সতর্কতা", payload: { cadence: "daily", scope, period: result.period } });
    assert.equal((await get(merchant, "/api/notifications", first)).body.data.some((row: { kind: string }) => row.kind.startsWith("ai_")), false);
    assert.ok((await get(actor, "/api/notifications", first)).body.data.some((row: { kind: string }) => row.kind === "ai_sales_alert"));
    const update = await fetch(`${server.baseUrl}/api/roles/${roleId}`, { method: "PATCH", headers: authHeaders(merchant),
      body: JSON.stringify({ permissionKeys: ["ai.assistant.use"] }) });
    assert.equal(update.status, 200);
    assert.equal((await get(actor, "/api/notifications", first)).body.data.some((row: { kind: string }) => row.kind.startsWith("ai_")), false);
  });

  it("saves all four proposals only after exact, authorized and idempotent confirmation", async () => {
    const { merchant, first, branch } = await provision("Assistant proposals fixture");
    const product = await id("INSERT INTO products (business_id,name,status) VALUES ($1,'Proposal product','active') RETURNING id", [merchant.businessId]);
    const variantId = await id("INSERT INTO product_variants (business_id,product_id,sku,selling_price,status) VALUES ($1,$2,'PROPOSAL',100,'active') RETURNING id", [merchant.businessId, product]);
    await stock(merchant.businessId, variantId, first, 10);
    const supplierId = await id("INSERT INTO suppliers (business_id,name) VALUES ($1,'Proposal supplier') RETURNING id", [merchant.businessId]);
    const { actor } = await staff(merchant, first, ["ai.assistant.use", "inventory.transfer"]);
    const create = (payload: object, requestId = randomUUID()) => post(merchant, "/api/ai/drafts/preview", { requestId, payload });
    const confirm = (who: OwnerCtx, preview: { id: string; digest: string }, flag = true) =>
      post(who, `/api/ai/drafts/${preview.id}/confirm`, { digest: preview.digest, confirm: flag });
    const transfer = { kind: "transfer", locationId: first, destinationId: branch, variantId, quantity: 2 };
    const proposals = [{ kind: "purchase", locationId: first, supplierId, variantId, quantity: 2, unitCost: "25.15" }, transfer,
      { kind: "price", locationId: first, variantId, proposedPrice: "110.50" },
      { kind: "communication", locationId: first, recipientType: "supplier", recipientId: supplierId, message: "Please confirm availability." }];
    for (const payload of proposals) {
      const draft = await create(payload);
      assert.equal(draft.status, 200, JSON.stringify(draft.body));
      const preview = draft.body.data;
      assert.equal(preview.confirmedAt, null);
      if (payload.kind === "purchase") {
        assert.equal(preview.evidence.subtotal, "50.30");
        assert.equal((await confirm(merchant, preview, false)).status, 400);
        assert.equal((await confirm(merchant, { ...preview, digest: "0".repeat(64) })).status, 409);
        assert.equal((await confirm(actor, preview)).status, 404);
        assert.equal((await create({ ...payload, quantity: 3 }, preview.id)).status, 409);
      }
      const responses = await Promise.all([confirm(merchant, preview), confirm(merchant, preview)]);
      for (const saved of responses) {
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.ok(saved.body.data.confirmedAt);
      }
      assert.equal(responses[0]!.body.data.confirmedAt, responses[1]!.body.data.confirmedAt);
    }
    assert.equal((await post(actor, "/api/ai/drafts/preview", { requestId: randomUUID(), payload: transfer })).status, 403);
    const list = await get(merchant, "/api/ai/drafts", first);
    assert.equal(list.body.data.length, 4);
    assert.deepEqual((await get(actor, "/api/ai/drafts", first)).body.data, []);
    const [audited] = (await db.query("SELECT count(*)::int AS count FROM audit_log WHERE business_id=$1 AND action='ai.draft.confirm'", [merchant.businessId])).rows;
    assert.equal(audited.count, 4);
    const [operations] = (await db.query(`SELECT
      (SELECT count(*)::int FROM purchases WHERE business_id=$1) AS purchases,
      (SELECT count(*)::int FROM stock_transfers WHERE business_id=$1) AS transfers,
      (SELECT selling_price::text FROM product_variants WHERE id=$2) AS price`, [merchant.businessId, variantId])).rows;
    assert.deepEqual(operations, { purchases: 0, transfers: 0, price: "100.00" });

    const outdated = (await create(proposals[2]!)).body.data;
    await db.query("UPDATE product_variants SET selling_price=105 WHERE id=$1", [variantId]);
    assert.equal((await confirm(merchant, outdated)).status, 409);
    const expired = (await create(transfer)).body.data;
    await db.query("UPDATE ai_action_proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
    assert.equal((await confirm(merchant, expired)).status, 409);
    assert.equal((await get(merchant, "/api/ai/drafts", first)).body.data.length, 4);
  });
});
