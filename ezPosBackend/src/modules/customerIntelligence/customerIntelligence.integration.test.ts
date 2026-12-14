import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { db, pool } from "../../db/schema/index.js";
import { getActivity, getPaymentEvidence } from "./customerActivity.js";
import { evaluateSalePromotions } from "../pricing/pricing.salePromotions.js";
import { getBasketPairs, getBuyAgain, getMatchingBundles } from "./customerProducts.js";
import { changeIdentityLink, changeWooIdentityLink, customerForShopper, findContactMatches, normalizePhone, reviewIdentity } from "./customerIdentity.js";
import { buildDashboard, loadPurchases, type AnalyticsScope } from "./customerAnalytics.js";
import { changeCampaign, createCampaign, listCampaigns, prepareManualMessage, previewCampaign } from "./customerEngagement.js";
import { assignOfferAudience, listDraftOffers } from "./customerOffers.js";
import { evaluateSavedPredictions, savePrediction } from "./customerPredictions.js";
import { addDays } from "./customerMetrics.js";
import { businessLocalDate } from "../../utils/money.js";
import { getAcquisitionReport, issueReferralCode, recordAcquisition, recordAcquisitionSpend } from "./customerAcquisition.js";
import { parseUnsubscribeToken, runCampaignDispatch, saveContactPreference, scheduleCampaign, unsubscribeUrl } from "./customerCampaignDispatch.js";
import { upsertProvider } from "../../services/comms.js";
import { setCustomerConsent } from "../customers/customers.service.js";

const run = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("customer intelligence against PostgreSQL", { skip: !run }, () => {
  let scope: AnalyticsScope;
  let business: number, other: number, location: number, secondLocation: number, foreignLocation: number;
  let actor: number, customer: number, duplicate: number, walkIn: number, foreignCustomer: number, variant: number;

  async function insert(query: ReturnType<typeof sql>) {
    const { rows } = await db.execute<{ id: number }>(query);
    return rows[0]!.id;
  }

  async function sale(businessId: number, locationId: number, customerId: number | null, daysAgo: number, cost: number | null) {
    const day = addDays(scope.asOf, -daysAgo);
    const id = await insert(sql`
      INSERT INTO sales (business_id, location_id, customer_id, created_at, final_total, vat, delivery_fee, discount)
      VALUES (${businessId}, ${locationId}, ${customerId}, ${day}::date + interval '12 hours', 120, 10, 10, 5)
      RETURNING id
    `);
    if (cost !== null) {
      await db.execute(sql`
        INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale, line_total)
        VALUES (${businessId},${id},${variant},2,50,${cost},100)
      `);
    }
    return id;
  }

  before(async () => {
    const database = await db.execute<{ name: string }>(sql`SELECT current_database() AS name`);
    assert.equal(database.rows[0]?.name, "ezpos_test", "integration tests require the designated test database");
    const unique = randomUUID();
    actor = await insert(sql`INSERT INTO users (email,password_hash,full_name) VALUES (${unique + "@example.invalid"},'fixture','CRM fixture') RETURNING id`);
    business = await insert(sql`INSERT INTO businesses (slug,name,created_by_user_id,country) VALUES (${unique},'Test Shop',${actor},'BD') RETURNING id`);
    other = await insert(sql`INSERT INTO businesses (slug,name,created_by_user_id) VALUES (${unique + "-other"},'Other Shop',${actor}) RETURNING id`);
    location = await insert(sql`INSERT INTO locations (business_id,name,is_default) VALUES (${business},'Main',true) RETURNING id`);
    secondLocation = await insert(sql`INSERT INTO locations (business_id,name) VALUES (${business},'Second') RETURNING id`);
    foreignLocation = await insert(sql`INSERT INTO locations (business_id,name) VALUES (${other},'Foreign') RETURNING id`);
    customer = await insert(sql`
      INSERT INTO customers (business_id,name,phone,email,marketing_opt_in)
      VALUES (${business},'Named customer','+8801712345678', 'fixture@example.invalid',true) RETURNING id
    `);
    duplicate = await insert(sql`INSERT INTO customers (business_id,name,phone) VALUES (${business},'Matching customer','01712345678') RETURNING id`);
    walkIn = await insert(sql`INSERT INTO customers (business_id,name) VALUES (${business},'Walk-in customer') RETURNING id`);
    foreignCustomer = await insert(sql`INSERT INTO customers (business_id,name,phone) VALUES (${other},'Foreign', '+8801712345678') RETURNING id`);
    const product = await insert(sql`INSERT INTO products (business_id,name,status) VALUES (${business},'Fixture stock','active') RETURNING id`);
    variant = await insert(sql`
      INSERT INTO product_variants (business_id,product_id,sku,selling_price,status) VALUES (${business},${product},'FIXTURE',50,'active') RETURNING id
    `);
    scope = { businessId: business, timezone: "Asia/Dhaka", asOf: businessLocalDate(new Date(), "Asia/Dhaka"), locationIds: [location] };
  });

  after(async () => { await pool.end(); });

  it("uses one fact per sale and respects tenant, location, anonymity, refunds and historical cost", async () => {
    const id = await sale(business, location, customer, 5, 20);
    const line = (await db.execute<{ id: number }>(sql`SELECT id FROM sale_items WHERE business_id=${business} AND sale_id=${id}`)).rows[0]!.id;
    const product = (await db.execute<{ id: number }>(sql`SELECT product_id AS id FROM product_variants WHERE business_id=${business} AND id=${variant}`)).rows[0]!.id;
    const refund = await insert(sql`
      INSERT INTO sale_refunds (business_id,sale_id,location_id,status,refund_total)
      VALUES (${business},${id},${location},'restock',24) RETURNING id
    `);
    await db.execute(sql`
      INSERT INTO sale_refund_items (business_id,refund_id,sale_item_id,product_id,quantity)
      VALUES (${business},${refund},${line},${product},1)
    `);
    await db.execute(sql`
      INSERT INTO sale_payments (business_id,sale_id,customer_id,amount,payment_method)
      VALUES (${business},${id},${customer},40,'cash'),(${business},${id},${customer},20,'cash')
    `);
    await sale(business, secondLocation, customer, 10, 20);
    await sale(business, location, walkIn, 4, 20);
    await sale(other, foreignLocation, foreignCustomer, 4, null);
    const profile = await loadPurchases(scope, customer, true);
    assert.equal(profile.length, 1);
    assert.equal(profile[0]?.gross, 10000);
    assert.equal(profile[0]?.refund, 2200);
    assert.equal(profile[0]?.profit, 5800);
    assert.equal((await loadPurchases(scope, customer, false))[0]?.profit, null);
    assert.equal((await loadPurchases({ ...scope, locationIds: [location, secondLocation] }, customer, false)).length, 2);
    const dashboard = await buildDashboard(scope, false, 30, 90, {});
    assert.equal(dashboard.newCustomers, 1);
    assert.equal(dashboard.anonymous.purchases, 1);
    assert.equal(dashboard.selected.length, 1);
    assert.equal((await getActivity(business, location, customer)).length, 2);
    assert.equal((await getPaymentEvidence(business, location, customer, scope.timezone, scope.asOf)).overdueInvoices, 0);
    assert.deepEqual(await getBuyAgain(business, location, scope.asOf, customer), []);
    assert.deepEqual(await getBasketPairs(business, location, scope.asOf), []);
  });

  it("isolates duplicate suggestions and makes confirmed links reversible under concurrent writes", async () => {
    assert.equal(normalizePhone("01712-345678", "BD"), "+8801712345678");
    assert.deepEqual((await findContactMatches(business, customer, "BD")).map((match) => match.id), [duplicate]);
    assert.equal((await reviewIdentity(business, customer, duplicate)).length, 2);
    await assert.rejects(changeIdentityLink(business, actor, duplicate, foreignCustomer, false));
    await sale(business, location, duplicate, 6, 20);
    await Promise.all([
      changeIdentityLink(business, actor, duplicate, customer, false),
      changeIdentityLink(business, actor, duplicate, customer, false),
    ]);
    assert.equal((await loadPurchases(scope, customer, false)).length, 2);
    await assert.rejects(changeIdentityLink(business, actor, customer, duplicate, false));
    await changeIdentityLink(business, actor, duplicate, customer, true);
    assert.equal((await loadPurchases(scope, customer, false)).length, 1);
  });

  it("requires current consent and allows at most one concurrent manual preparation", async () => {
    const id = await createCampaign(business, location, actor, { name: "Test campaign", message: "Test only", channel: "email", filters: {} });
    assert.deepEqual(await previewCampaign(scope, location, id, 90), { matched: 2, eligible: 1 });
    await changeCampaign(scope, location, actor, id, false, 90);
    await setCustomerConsent(business, customer, actor, { marketingOptIn: false });
    await assert.rejects(prepareManualMessage(business, location, actor, id, customer), /no longer eligible/);
    await setCustomerConsent(business, customer, actor, { marketingOptIn: true });
    const attempts = await Promise.allSettled([
      prepareManualMessage(business, location, actor, id, customer),
      prepareManualMessage(business, location, actor, id, customer),
    ]);
    assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
    const [campaign] = await listCampaigns(business, location);
    assert.equal(campaign?.prepared, 1);
    await changeCampaign(scope, location, actor, id, true, 90);
    await assert.rejects(prepareManualMessage(business, location, actor, id, customer), /unavailable/);
  });

  it("uses authenticated shopper identity without phone-based merges", async () => {
    const storefront = await insert(sql`
      INSERT INTO storefronts (business_id,name,subdomain,theme_id)
      VALUES (${business},'CRM test',${randomUUID()},'fixture') RETURNING id
    `);
    const shopper = await insert(sql`
      INSERT INTO shoppers (business_id,storefront_id,email,password_hash,full_name,phone)
      VALUES (${business},${storefront},'shopper@example.invalid','fixture','Test shopper','+8801712345678') RETURNING id
    `);
    await assert.rejects(db.transaction((tx) => customerForShopper(tx, other, shopper)), /unavailable/);
    const links = await Promise.all([
      db.transaction((tx) => customerForShopper(tx, business, shopper)),
      db.transaction((tx) => customerForShopper(tx, business, shopper)),
    ]);
    assert.equal(links[0], links[1]);
    assert.notEqual(links[0], customer);
  });

  it("preserves the first prediction from each business day", async () => {
    for (const day of [20, 15, 10]) await sale(business, location, customer, day, 20);
    const origin = { ...scope, asOf: addDays(scope.asOf, -4) };
    await Promise.all([savePrediction(origin, location, customer), savePrediction(origin, location, customer)]);
    const rows = await evaluateSavedPredictions(scope, location, customer, await loadPurchases(scope, customer, false));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "awaiting observation");
  });

  it("schedules through a mock provider with quiet hours, live preferences, and duplicate protection", async () => {
    const before = process.env.CRM_PUBLIC_API_ORIGIN;
    process.env.CRM_PUBLIC_API_ORIGIN = "https://crm.example.invalid";
    try {
      const role = await insert(sql`INSERT INTO roles (business_id,name,slug) VALUES (${business},'Fixture owner','owner') RETURNING id`);
      await db.execute(sql`INSERT INTO business_memberships (business_id,user_id,role_id) VALUES (${business},${actor},${role})`);
      const plan = await insert(sql`
        INSERT INTO subscription_plans (name,slug,interval,price,features)
        VALUES ('Fixture advanced',${"crm-" + randomUUID()},'monthly',0,'{"advancedReports":true}') RETURNING id
      `);
      await db.execute(sql`
        INSERT INTO subscriptions (business_id,plan_id,status,starts_at,current_period_start,current_period_end)
        VALUES (${business},${plan},'active',now(),now(),now()+interval '10 days')
      `);
      await upsertProvider(business, { channel: "email", providerKey: "console", isDefault: true, isActive: true });
      const opted = await insert(sql`
        INSERT INTO customers (business_id,name,email,marketing_opt_in)
        VALUES (${business},'Opted-in fixture','opted@example.invalid',true) RETURNING id
      `);
      const suppressed = await insert(sql`
        INSERT INTO customers (business_id,name,email,marketing_opt_in)
        VALUES (${business},'Suppressed fixture','suppressed@example.invalid',true) RETURNING id
      `);
      await sale(business, location, opted, 5, 20);
      await sale(business, location, suppressed, 5, 20);
      const id = await createCampaign(business, location, actor, { name: "Dispatch fixture", message: "Isolated test", channel: "email", filters: {} });
      await changeCampaign(scope, location, actor, id, false, 90);
      await scheduleCampaign(business, location, actor, id, new Date(Date.now() - 86_400_000), 10);
      await saveContactPreference(business, suppressed, actor, "sms", false);
      assert.equal(await runCampaignDispatch(new Date(scope.asOf + "T00:00:00+06:00"), business), 0);
      const daytime = new Date(scope.asOf + "T12:00:00+06:00");
      const attempts = await Promise.all([runCampaignDispatch(daytime, business), runCampaignDispatch(daytime, business)]);
      assert.ok(attempts[0]! + attempts[1]! >= 2);
      assert.equal(await runCampaignDispatch(daytime, business), 0);
      const result = await db.execute<{ customer_id: number; outcome: string; message_id: number | null }>(sql`
        SELECT customer_id,outcome,message_id FROM crm_campaign_audience
        WHERE business_id=${business} AND campaign_id=${id} AND customer_id IN (${opted},${suppressed}) ORDER BY customer_id
      `);
      assert.deepEqual(result.rows, [
        { customer_id: opted, outcome: "simulated", message_id: null },
        { customer_id: suppressed, outcome: "skipped", message_id: null },
      ]);
      const token = unsubscribeUrl(business, opted).split("/").at(-1)!;
      assert.deepEqual(parseUnsubscribeToken(token), { businessId: business, customerId: opted });
      assert.throws(() => parseUnsubscribeToken(token.replace(/^\d+/, "0")), /invalid/);
      await setCustomerConsent(business, opted, null, { marketingOptIn: false });
      assert.equal((await listCampaigns(business, location)).find((row) => row.id === id)?.status, "completed");
    } finally {
      if (before === undefined) delete process.env.CRM_PUBLIC_API_ORIGIN;
      else process.env.CRM_PUBLIC_API_ORIGIN = before;
    }
  });

  it("records provider acceptance once through the existing SMS transport", async () => {
    const prior = process.env.CRM_PUBLIC_API_ORIGIN;
    process.env.CRM_PUBLIC_API_ORIGIN = "https://crm.example.invalid";
    const calls: Array<{ recipient: string; body: string }> = [];
    let checkoutCanLockCustomer = false;
    const server = createServer((req, res) => {
      let chunks = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { chunks += chunk; });
      req.on("end", () => {
        calls.push(JSON.parse(chunks));
        void db.execute(sql`SELECT id FROM customers WHERE business_id=${business}
          AND name IN ('SMS fixture A','SMS fixture B') FOR UPDATE NOWAIT`)
          .then(() => { checkoutCanLockCustomer = true; })
          .finally(() => res.writeHead(200, { "Content-Type": "application/json" }).end('{"id":"mock-provider-accepted"}'))
          .catch(() => undefined);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await upsertProvider(business, { channel: "sms", providerKey: "generic_http", isDefault: true, isActive: true,
        config: { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/sms" } });
      const first = await insert(sql`
        INSERT INTO customers (business_id,name,phone,marketing_opt_in)
        VALUES (${business},'SMS fixture A','01712340099',true) RETURNING id
      `);
      const second = await insert(sql`
        INSERT INTO customers (business_id,name,phone,marketing_opt_in)
        VALUES (${business},'SMS fixture B','+8801712340099',true) RETURNING id
      `);
      // Restrict opt-in to the two isolated records sharing this destination.
      await db.execute(sql`UPDATE customers SET marketing_opt_in=false WHERE business_id=${business} AND id NOT IN (${first},${second})`);
      for (const id of [first,second]) await sale(business, location, id, 5, 20);
      const campaign = await createCampaign(business, location, actor, { name: "Mock SMS", message: "Test-only", channel: "sms", filters: {} });
      await changeCampaign(scope, location, actor, campaign, false, 90);
      await scheduleCampaign(business, location, actor, campaign, new Date(Date.now() - 86_400_000), 50);
      const daytime = new Date(scope.asOf + "T12:00:00+06:00");
      await Promise.all([runCampaignDispatch(daytime, business), runCampaignDispatch(daytime, business)]);
      assert.equal(calls.length, 1);
      assert.equal(checkoutCanLockCustomer, true);
      assert.equal(calls[0]?.recipient, "+8801712340099");
      assert.match(calls[0]?.body ?? "", /\/unsubscribe\//);
      const messages = await db.execute(sql`
        SELECT m.status,m.provider_message_id FROM comm_messages m WHERE m.business_id=${business} AND m.entity_type='crm_campaign' AND m.entity_id=${campaign}
      `);
      assert.deepEqual(messages.rows, [{ status: "sent", provider_message_id: "mock-provider-accepted" }]);
      assert.equal((await listCampaigns(business, location)).find((row) => row.id === campaign)?.accepted, 1);
    } finally {
      if (prior === undefined) delete process.env.CRM_PUBLIC_API_ORIGIN;
      else process.env.CRM_PUBLIC_API_ORIGIN = prior;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports verified acquisition cost and rechecks referral qualification when purchases are refunded", async () => {
    const recruited = await insert(sql`INSERT INTO customers (business_id,name,phone) VALUES (${business},'Referral buyer','+8801712340010') RETURNING id`);
    const code = await issueReferralCode(business, location, actor, customer);
    const input = { customerId: recruited, source: "referral" as const, code, evidence: "Verification note 1", minimumMinor: 5_000, returnDays: 7 };
    const foreignRecruit = await insert(sql`INSERT INTO customers (business_id,name) VALUES (${other},'Other recruit') RETURNING id`);
    await assert.rejects(recordAcquisition(other, foreignLocation, actor, { ...input, customerId: foreignRecruit }), /code/);
    await recordAcquisition(business, location, actor, input);
    await assert.rejects(recordAcquisition(business, location, actor, input), /already exists/);
    const month = addDays(scope.asOf, -45).slice(0, 7);
    await db.execute(sql`
      UPDATE crm_acquisitions SET created_at=${month + "-01"}::date
      WHERE business_id=${business} AND customer_id=${recruited}
    `);
    const saleId = await sale(business, location, recruited, 45, 20);
    await recordAcquisitionSpend(business, location, actor, { month, source: "referral", amountMinor: 7_000, evidence: "Posted cost 1" });
    const report = await getAcquisitionReport(scope, location, month, true);
    assert.equal(report.referrals.qualified, 1);
    assert.equal(report.rows.find((row) => row.source === "referral")?.acquisitionCost, 7_000);
    assert.equal(report.rows.find((row) => row.source === "referral")?.firstProfit, 6_000);
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE sales SET status='refunded' WHERE business_id=${business} AND id=${saleId}`);
      await tx.execute(sql`INSERT INTO sale_refunds (business_id,location_id,sale_id,status,refund_total)
        VALUES (${business},${location},${saleId},'restock',120)`);
    });
    const updated = await getAcquisitionReport(scope, location, month, true);
    assert.equal(updated.referrals.qualified, 0);
    assert.equal(updated.referrals.returned, 1);
    assert.equal(updated.rows.find((row) => row.source === "referral")?.acquisitionCost, null);
  });

  it("attributes a WooCommerce account only after verified linkage and keeps guest orders anonymous", async () => {
    const store = await insert(sql`INSERT INTO integrations (business_id,name,platform)
      VALUES (${business},'Fixture Woo store','woocommerce') RETURNING id`);
    const known = await sale(business, location, null, 3, 20);
    const guest = await sale(business, location, null, 3, 20);
    await db.execute(sql`UPDATE sales SET channel='woocommerce',integration_id=${store},
      external_customer_id=CASE WHEN id=${known} THEN '544' ELSE NULL END
      WHERE business_id=${business} AND id IN (${known},${guest})`);
    assert.ok((await loadPurchases(scope, customer, false)).every((item) => item.id !== known));
    await assert.rejects(changeWooIdentityLink(business, actor, foreignCustomer, store, "544", "Audit fixture"), /unavailable/);
    await changeWooIdentityLink(business, actor, customer, store, "544", "Audit fixture");
    assert.ok((await loadPurchases(scope, customer, false)).some((item) => item.id === known));
    assert.equal((await loadPurchases(scope, null, false)).find((item) => item.id === guest)?.customerId, null);
    await changeWooIdentityLink(business, actor, customer, store, "544", null);
    assert.ok((await loadPurchases(scope, customer, false)).every((item) => item.id !== known));
  });

  it("recommends only available bundles containing a retained purchase", async () => {
    const parent = await insert(sql`INSERT INTO products (business_id,name,status) VALUES (${business},'Other item','active') RETURNING id`);
    const second = await insert(sql`INSERT INTO product_variants (business_id,product_id,sku,selling_price,status)
      VALUES (${business},${parent},'SECOND',40,'active') RETURNING id`);
    for (const id of [variant,second]) {
      await db.execute(sql`INSERT INTO inventory_stock (business_id,location_id,variant_id,quantity)
        VALUES (${business},${location},${id},10)`);
      await db.execute(sql`INSERT INTO inventory_batches (business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
        VALUES (${business},${location},${id},${"CRM-" + id},20,10,10,${addDays(scope.asOf,5)}::date)`);
    }
    const bundle = await insert(sql`INSERT INTO pricing_promotions (business_id,location_id,variant_id,name,discount_type,discount_value,promo_kind,rule,is_active)
      VALUES (${business},${location},${variant},'Fixture combination','fixed',1,'bundle','{"bundlePrice":80}',true) RETURNING id`);
    await db.execute(sql`INSERT INTO promotion_bundle_components (business_id,promotion_id,variant_id,quantity)
      VALUES (${business},${bundle},${variant},1),(${business},${bundle},${second},1)`);
    assert.equal((await getMatchingBundles(business, location, scope.asOf, customer))[0]?.id, bundle);
    await db.execute(sql`UPDATE inventory_batches SET expiry_date=${scope.asOf}::date
      WHERE business_id=${business} AND location_id=${location} AND variant_id=${second}`);
    assert.deepEqual(await getMatchingBundles(business, location, scope.asOf, customer), []);
    await db.execute(sql`UPDATE pricing_promotions SET is_active=false WHERE business_id=${business} AND id=${bundle}`);
  });

  it("assigns an audience only to a tenant-local inactive discount", async () => {
    const promotion = await insert(sql`
      INSERT INTO pricing_promotions (business_id, location_id, variant_id, name, discount_type, discount_value, is_active)
      VALUES (${business},${location},${variant},'Targeted fixture','percentage',5,false) RETURNING id
    `);
    assert.equal(await assignOfferAudience(business, location, actor, promotion, [customer, foreignCustomer]), 1);
    assert.deepEqual(await listDraftOffers(business, location), [{ id: promotion, name: "Targeted fixture", targeted: true, audience: 1 }]);
    await db.execute(sql`UPDATE pricing_promotions SET is_active=true WHERE business_id=${business} AND id=${promotion}`);
    await assert.rejects(assignOfferAudience(business, location, actor, promotion, [customer]), /inactive discount/);
    // The production quote/checkout evaluator must honor the materialized audience.
    const evaluate = (customerId: number | null) => evaluateSalePromotions(
      db, business, [{ variantId: variant, quantity: 2, unitPrice: 50, discount: null }],
      { groupId: null, groupName: null, lineAdjustments: [], cartAmounts: [], total: 0, stacksWithPromotions: true },
      false, { customerId, locationId: location },
    );
    const [matched, unrelated, anonymous] = await Promise.all([evaluate(customer), evaluate(duplicate), evaluate(null)]);
    assert.ok(matched.total > 0);
    assert.equal(unrelated.total, 0);
    assert.equal(anonymous.total, 0);
  });
});
