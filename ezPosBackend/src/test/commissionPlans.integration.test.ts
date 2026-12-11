import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { db } from "../db/schema/index.js";
import { calculateCommissionsForSaleInTx } from "../modules/commission/commission.service.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { todayForBusiness } from "../services/ledger.js";
import { connectTestDb } from "./helpers/db.js";
import { authHeaders, createOwnerCtx, getJson, postJson, uniqueEmail, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

test("commission plan publication, effective assignments, and missing earnings", {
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
  const owner = await createOwnerCtx(baseUrl, "Plan acceptance " + randomUUID().slice(0, 8));
  const outsider = await createOwnerCtx(baseUrl, "Other plan tenant " + randomUUID().slice(0, 8));
  const { rows: [location] } = await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId]);
  const role = await postJson(baseUrl, owner, "/api/roles", { name: "Plan reviewers", permissionKeys: ["commission.plan.publish", "commission.view"] });
  assert.equal(role.status, 201, JSON.stringify(role.body));
  const available = await getJson(baseUrl, owner, "/api/roles");
  const cashierId = available.body.data.find((row: { slug: string }) => row.slug === "cashier").id;
  async function employee(roleId: number): Promise<OwnerCtx> {
    const email = uniqueEmail("plan-assignee");
    const created = await postJson(baseUrl, owner, "/api/users", { fullName: "Plan employee", email, password: "strong-password-123",
      roleIds: [roleId], locationIds: [location!.id] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await fetch(baseUrl + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }) });
    const session = await login.json() as { accessToken: string; user: { id: number } };
    return { businessId: owner.businessId, token: session.accessToken, userId: session.user.id, email };
  }
  const member = await employee(cashierId);
  const unassigned = await employee(cashierId);
  const reviewer = await employee(role.body.data.id);
  const today = await todayForBusiness(db, owner.businessId);
  const nextDay = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const tomorrow = nextDay(today);
  const product = (await client.query("INSERT INTO products(business_id,name) VALUES ($1,'Plan product') RETURNING id", [owner.businessId])).rows[0].id;
  const variant = (await client.query(`INSERT INTO product_variants(business_id,product_id,sku,selling_price)
    VALUES ($1,$2,$3,100) RETURNING id`, [owner.businessId, product, randomUUID()])).rows[0].id;
  async function invoice(salesperson: number, day: string, cashier = owner.userId) {
    const receipt = "PLAN-" + randomUUID();
    const { rows: [sale] } = await client.query<{ id: number }>(`INSERT INTO sales(business_id,location_id,cashier_user_id,salesperson_user_id,
      final_total,due_amount,payment_status,invoice_number,created_at,purchase_date)
      SELECT $1,$2,$3,$4,100,0,'paid',$5,($6::date::timestamp+interval '12 hours') AT TIME ZONE timezone,
        (($6::date::timestamp+interval '12 hours') AT TIME ZONE timezone) AT TIME ZONE 'UTC'
      FROM businesses WHERE id=$1 RETURNING id`, [owner.businessId, location!.id, cashier, salesperson, receipt, day]);
    await client.query(`INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total,commission_revenue,commission_cost)
      VALUES ($1,$2,$3,1,100,40,100,100,40)`, [owner.businessId, sale!.id, variant]);
    return { id: sale!.id, receipt };
  }
  async function calculate(saleId: number, userId: number) {
    const membershipId = (await client.query("SELECT id FROM business_memberships WHERE business_id=$1 AND user_id=$2",
      [owner.businessId, userId])).rows[0].id;
    return db.transaction((tx) => calculateCommissionsForSaleInTx(tx, { businessId: owner.businessId, saleId,
      commissionAttribution: [{ userId, membershipId, shareBps: 10_000 }] }));
  }
  const baseRule = await postJson(baseUrl, owner, "/api/commission/rules",
    { name: "Sales share", draft: true, rate: 5, calcMethod: "percentage_of_sales", policy: { stack: true, monthlyLimit: 24 } });
  const bonusRule = await postJson(baseUrl, owner, "/api/commission/rules",
    { name: "Fixed bonus", draft: true, rate: 3, calcMethod: "fixed_per_sale", policy: { stack: true } });
  assert.equal(baseRule.status, 201, JSON.stringify(baseRule.body));
  assert.equal(bonusRule.status, 201, JSON.stringify(bonusRule.body));
  const created = await postJson(baseUrl, owner, "/api/commission/plans", { name: "Retail team compensation" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const root = `/api/commission/plans/${created.body.data.id}`;
  const save = async (payload: object) => {
    const response = await fetch(baseUrl + root + "/draft", { method: "PUT", headers: authHeaders(owner), body: JSON.stringify(payload) });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).data;
  };
  const review = (actor: OwnerCtx, id: number, action: string) => postJson(baseUrl, actor, `${root}/versions/${id}/review`, { action });
  const team = await postJson(baseUrl, owner, "/api/commission/teams", { name: "Retail roster" });
  assert.equal(team.status, 201, JSON.stringify(team.body));
  const rosterPath = `/api/commission/teams/${team.body.data.id}/rosters`;
  assert.equal((await postJson(baseUrl, owner, rosterPath, { effectiveOn: today, members: [{ userId: member.userId }] })).status, 201);
  const first = await save({ effectiveOn: today, teamId: team.body.data.id, sourceRuleIds: [baseRule.body.data.id, bonusRule.body.data.id] });
  assert.deepEqual(first.configuration.memberUserIds, [member.userId]);
  assert.equal((await review(owner, first.id, "submit")).status, 200);
  assert.equal((await review(owner, first.id, "publish")).status, 403);
  assert.equal((await review(outsider, first.id, "publish")).status, 404);
  const published = await review(reviewer, first.id, "publish");
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.data.ruleIds.length, 2);
  const ownPolicies = await getJson(baseUrl, member, "/api/commission/me/policies");
  assert.equal(ownPolicies.status, 200, JSON.stringify(ownPolicies.body));
  assert.deepEqual(ownPolicies.body.data.map((policy: { name: string }) => policy.name).sort(), ["Fixed bonus", "Sales share"]);
  assert.ok(ownPolicies.body.data.every((policy: object) => !("memberUserIds" in policy) && !("evidence" in policy)));
  assert.deepEqual((await getJson(baseUrl, unassigned, "/api/commission/me/policies")).body.data, []);
  const eligible = await invoice(member.userId, today);
  assert.equal(await calculate(eligible.id, member.userId), 2);
  const amounts = await client.query("SELECT amount FROM commission_entries WHERE business_id=$1 AND sale_id=$2 ORDER BY amount",
    [owner.businessId, eligible.id]);
  assert.deepEqual(amounts.rows.map((row) => Number(row.amount)), [3, 5]);
  const noAward = await invoice(unassigned.userId, today, unassigned.userId);
  assert.equal(await calculate(noAward.id, unassigned.userId), 0);

  const revisedTemplate = await fetch(baseUrl + `/api/commission/rules/${baseRule.body.data.id}`, {
    method: "PATCH", headers: authHeaders(owner), body: JSON.stringify({ rate: 6 }),
  });
  assert.equal(revisedTemplate.status, 200, await revisedTemplate.text());
  const revised = await save({ effectiveOn: tomorrow, teamId: team.body.data.id, sourceRuleIds: [bonusRule.body.data.id, baseRule.body.data.id] });
  assert.equal((await review(owner, revised.id, "submit")).status, 200);
  assert.equal((await review(reviewer, revised.id, "publish")).status, 200);
  const pauseDay = nextDay(tomorrow);
  const paused = await save({ effectiveOn: pauseDay, operation: "paused" });
  assert.equal((await review(owner, paused.id, "submit")).status, 200);
  assert.equal((await review(reviewer, paused.id, "publish")).status, 200);
  assert.equal(await calculate((await invoice(member.userId, today)).id, member.userId), 2);
  assert.equal(await calculate((await invoice(member.userId, pauseDay)).id, member.userId), 0);
  const replayed = await invoice(member.userId, today);
  await client.query("UPDATE sales SET channel='offline',created_at=created_at+interval '2 days' WHERE business_id=$1 AND id=$2",
    [owner.businessId, replayed.id]);
  assert.equal(await calculate(replayed.id, member.userId), 2);
  const concurrentSales = [await invoice(member.userId, tomorrow), await invoice(member.userId, tomorrow)];
  assert.deepEqual(await Promise.all(concurrentSales.map((sale) => calculate(sale.id, member.userId))), [2, 2]);
  const revisedAmounts = await client.query(`SELECT amount FROM commission_entries
    WHERE business_id=$1 AND sale_id=ANY($2::int[]) AND rule_name_snapshot='Sales share' ORDER BY amount`,
  [owner.businessId, concurrentSales.map((sale) => sale.id)]);
  assert.deepEqual(revisedAmounts.rows.map((row) => Number(row.amount)), today.slice(0, 7) === tomorrow.slice(0, 7) ? [3, 6] : [6, 6]);

  const missing = "/api/commission/me/missing-earnings";
  const complaint = { invoiceNumber: noAward.receipt, description: "Please review my missing sale commission." };
  assert.equal((await postJson(baseUrl, outsider, missing, complaint)).status, 404);
  assert.equal((await postJson(baseUrl, member, missing, complaint)).status, 404);
  assert.equal((await postJson(baseUrl, member, missing, { ...complaint, invoiceNumber: eligible.receipt })).status, 409);
  const dispute = await postJson(baseUrl, unassigned, missing, complaint);
  assert.equal(dispute.status, 201, JSON.stringify(dispute.body));
  assert.equal(dispute.body.data.entryId, null);
  assert.equal((await postJson(baseUrl, unassigned, missing, complaint)).status, 409);
  const disputeReview = `/api/commission/disputes/${dispute.body.data.id}/review`;
  const note = "Sales evidence reviewed independently.";
  assert.equal((await postJson(baseUrl, owner, disputeReview, { action: "start_review", note })).status, 200);
  assert.equal((await postJson(baseUrl, owner, disputeReview, { action: "approve", note })).status, 200);
  const resolve = { action: "resolve", note, awardAmount: 7 };
  const attempts = await Promise.all([postJson(baseUrl, owner, disputeReview, resolve), postJson(baseUrl, owner, disputeReview, resolve)]);
  assert.deepEqual(attempts.map((result) => result.status).sort(), [200, 409]);
  const paidLater = await client.query("SELECT status,amount FROM commission_entries WHERE business_id=$1 AND sale_id=$2",
    [owner.businessId, noAward.id]);
  assert.deepEqual(paidLater.rows.map((row) => [row.status, Number(row.amount)]), [["pending", 7]]);
  const mine = await getJson(baseUrl, unassigned, "/api/commission/me/disputes");
  assert.equal(mine.body.data[0].dispute.state, "resolved");
  assert.equal(mine.body.data[0].invoiceNumber, noAward.receipt);
});
