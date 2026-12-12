import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { authHeaders, createOwnerCtx, postJson, getJson, uniqueEmail, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { ensureRbacSeed } from "../rbac/seed.js";

import { captureInventoryHealth } from "../modules/inventoryHealth/inventoryHealth.monitor.js";
import { defaultAlertSettings } from "../modules/inventoryHealth/inventoryHealth.monitorRules.js";
import { businessLocalDate } from "../utils/money.js";
import { runTransferDraftSweeps } from "../modules/stockTransfers/transferAutomation.service.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("Inventory Health integration", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let other: OwnerCtx;
  let staff: { token: string; businessId: number };
  let locationA: number;
  let locationB: number;
  let foreignLocation: number;
  let category: number;
  let foreignCategory: number;
  let variant: number;
  let component: number;
  let foreignVariant: number;

  async function id(query: string, parameters: unknown[]) {
    const { rows } = await client.query<{ id: number }>(query, parameters);
    assert.ok(rows[0]);
    return rows[0].id;
  }

  async function createVariant(businessId: number, categoryId: number, sku: string) {
    const productId = await id("INSERT INTO products (business_id, name, category_id) VALUES ($1,$2,$3) RETURNING id",
      [businessId, sku, categoryId]);
    return id("INSERT INTO product_variants (business_id, product_id, sku, selling_price) VALUES ($1,$2,$3,200) RETURNING id",
      [businessId, productId, sku]);
  }

  async function stock(variantId: number, locationId: number, qty: number, cost: number, businessId = owner.businessId) {
    const args = [businessId, variantId, locationId, qty];
    await client.query("INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity) VALUES ($1,$2,$3,$4)", args);
    await client.query(`INSERT INTO inventory_movements (business_id, variant_id, location_id, quantity, movement_type, reference_type, created_at)
      VALUES ($1,$2,$3,$4,'adjustment','product_opening',now()-interval '150 days')`, args);
    return id(`INSERT INTO inventory_batches (business_id, variant_id, location_id, quantity_received, quantity_remaining, purchase_price, batch_number)
      VALUES ($1,$2,$3,$4,$4,$5,'fixture') RETURNING id`, [...args, cost]);
  }

  async function sale(locationId: number, days: number, quantity: number, status = "completed", channel = "pos", variantId = variant,
    businessId = owner.businessId) {
    const saleId = await id(`INSERT INTO sales (business_id, location_id, status, channel, created_at)
      VALUES ($1,$2,$3,$4,now()-make_interval(days => $5)) RETURNING id`, [businessId, locationId, status, channel, days]);
    const lineId = await id(`INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale, line_total)
      VALUES ($1,$2,$3,$4::float8,200,100,$4::float8 * 200) RETURNING id`, [businessId, saleId, variantId, quantity]);
    return { saleId, lineId, locationId };
  }

  async function refund(original: Awaited<ReturnType<typeof sale>>, qty: number, disposition: string, days = 0) {
    const refundId = await id(`INSERT INTO sale_refunds (business_id, location_id, sale_id, status, created_at)
      VALUES ($1,$2,$3,$4,now()-make_interval(days => $5)) RETURNING id`,
      [owner.businessId, original.locationId, original.saleId, disposition, days]);
    await client.query("INSERT INTO sale_refund_items (business_id, refund_id, sale_item_id, quantity, refund_total) VALUES ($1,$2,$3,$4::float8,$4::float8*200)",
      [owner.businessId, refundId, original.lineId, qty]);
    return refundId;
  }

  const path = "/api/inventory-health";
  const get = (who: { token: string; businessId: number }, url: string) => getJson(server.baseUrl, who, url);

  async function patch(url: string, data: unknown, who = owner) {
    return fetch(server.baseUrl + url, { method: "PATCH", headers: authHeaders(who), body: JSON.stringify(data) });
  }

  before(async () => {
    await client.connect();
    const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
    assert.match(rows[0]?.name ?? "", /^(ezpos_test|ezpos_health_phase[123456]_[a-f0-9]+)$/, "Use an isolated integration database.");
    await client.query(`INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
      VALUES ('Free trial','free-trial','monthly',0,'BDT',true,'{"multiLocation":true,"exports":true}')
      ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Health Main");
    other = await createOwnerCtx(server.baseUrl, "Health Other");
    const exportPlan = await id(`INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
      VALUES ('Export test plan',$1,'monthly',0,'BDT',true,'{"multiLocation":true,"exports":true}') RETURNING id`,
      [`inventory-health-export-${owner.businessId}`]);
    await client.query("UPDATE subscriptions SET plan_id=$1 WHERE business_id=$2", [exportPlan, owner.businessId]);
    const basicPlan = await id(`INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
      VALUES ('Basic test plan',$1,'monthly',0,'BDT',true,'{}') RETURNING id`, [`inventory-health-basic-${other.businessId}`]);
    await client.query("UPDATE subscriptions SET plan_id=$1 WHERE business_id=$2", [basicPlan, other.businessId]);
    locationA = await id("SELECT id FROM locations WHERE business_id = $1 AND is_default", [owner.businessId]);
    locationB = await id("INSERT INTO locations (business_id, name) VALUES ($1,'Branch B') RETURNING id", [owner.businessId]);
    foreignLocation = await id("SELECT id FROM locations WHERE business_id = $1 AND is_default", [other.businessId]);
    category = await id("INSERT INTO categories (business_id, name) VALUES ($1,'Department') RETURNING id", [owner.businessId]);
    foreignCategory = await id("INSERT INTO categories (business_id, name) VALUES ($1,'Other Department') RETURNING id", [other.businessId]);
    variant = await createVariant(owner.businessId, category, "Main SKU");
    component = await createVariant(owner.businessId, category, "Component SKU");
    foreignVariant = await createVariant(other.businessId, foreignCategory, "Foreign SKU");
    const brand = await id("INSERT INTO brands (business_id,name) VALUES ($1,'Fixture Brand') RETURNING id", [owner.businessId]);
    await client.query("UPDATE products SET brand_id=$1 WHERE business_id=$2 AND name='Main SKU'", [brand, owner.businessId]);
    await client.query("INSERT INTO variant_barcode_aliases (business_id, variant_id, barcode) VALUES ($1,$2,'ALT-9988')", [owner.businessId, variant]);

    await stock(variant, locationA, 100, 100);
    await stock(variant, locationB, 20.5, 40);
    const componentBatch = await stock(component, locationB, 10, 50);
    await sale(locationA, 100, 2);
    await refund(await sale(locationA, 2, 1.25, "refunded"), 1.25, "restock");
    await sale(locationA, 1, 60, "pending", "woocommerce");
    await sale(locationA, 1, 50, "cancelled");
    const confirmed = await sale(locationB, 100, 5.25, "refunded", "custom_storefront");
    await client.query(`INSERT INTO sale_order_events (business_id,sale_id,event_type,created_at)
      VALUES ($1,$2,'confirmed',now()-interval '2 days')`, [owner.businessId, confirmed.saleId]);
    await refund(confirmed, 1.25, "restock");
    await refund(confirmed, 0.5, "damaged");
    const woo = await sale(locationB, 150, 2, "completed", "woocommerce");
    await client.query(`INSERT INTO inventory_movements
      (business_id, variant_id, location_id, quantity, movement_type, reference_type, reference_id, created_at)
      VALUES ($1,$2,$3,2,'sale','sale',$4,now()-interval '4 days')`, [owner.businessId, variant, locationB, woo.saleId]);
    await client.query(`INSERT INTO sale_item_batch_consumptions
      (business_id, sale_id, sale_item_id, batch_id, variant_id, quantity, unit_cost_at_consumption)
      VALUES ($1,$2,$3,$4,$5,10.5,50)`, [owner.businessId, confirmed.saleId, confirmed.lineId, componentBatch, component]);

    const role = await postJson(server.baseUrl, owner, "/api/roles", {
      name: "Inventory Health reader", permissionKeys: ["reports.inventory.view"],
    });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    const email = uniqueEmail("inventory-health-reader");
    const password = "strong-password-123";
    const staffResult = await postJson(server.baseUrl, owner, "/api/users", {
      fullName: "Inventory Reader", email, password, roleIds: [role.body.data.id], locationIds: [locationA],
    });
    assert.equal(staffResult.status, 201, JSON.stringify(staffResult.body));
    const login = await fetch(server.baseUrl + "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    staff = { token: (await login.json()).accessToken, businessId: owner.businessId };
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  it("uses retained units and fulfillment time without letting one branch mask dead stock at another", async () => {
    const detail = await get(owner, `${path}/products/${variant}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const [a, b] = detail.body.data.locations;
    assert.equal(a.locationId, locationA);
    assert.equal(a.daysSinceLastSale, 100);
    assert.equal(a.netSalesQuantity, 0);
    assert.equal(a.classification, "dead_stock");
    assert.equal(a.valuation.deadStockCapital, "10000.00");
    assert.equal(b.locationId, locationB);
    assert.equal(b.daysSinceLastSale, 2);
    assert.equal(b.netSalesQuantity, 5.5);
    assert.equal(b.onHand, 20.5);
    assert.equal(b.valuation.knownInventoryCost, "820.00");
    const componentResult = await get(owner, `${path}/products/${component}`);
    assert.equal(componentResult.body.data.locations[0].netSalesQuantity, 7);
    const summary = await get(owner, `${path}/summary?locationId=all`);
    assert.equal(summary.body.data.valuation.knownInventoryCost, "11320.00");
    assert.equal(summary.body.data.valuation.deadStockCapitalPercentage, 88.34);
    const existing = await get(owner, "/api/reports/inventory/dead-stock?days=90");
    assert.equal(existing.body.data.find((row: { variantId: number }) => row.variantId === variant).stockValue, 10_000);
  });

  it("limits default, all, and explicit views to the assigned tenant and locations", async () => {
    const unauthenticated = await fetch(server.baseUrl + path + "/summary");
    assert.equal(unauthenticated.status, 401);
    for (const query of ["", "?locationId=all"]) {
      const summary = await get(staff, path + "/summary" + query);
      assert.equal(summary.status, 200);
      assert.deepEqual(summary.body.data.locationIds, [locationA]);
      assert.equal(summary.body.data.variantLocationCount, 1);
      assert.equal(summary.body.data.valuation, null);
    }
    assert.equal((await get(staff, `${path}/summary?locationId=${locationB}`)).status, 403);
    assert.equal((await get(owner, `${path}/summary?locationId=${foreignLocation}`)).status, 403);
    assert.equal((await get(staff, `${path}/products/${component}`)).status, 404);
    assert.equal((await get(owner, `${path}/products/${foreignVariant}`)).status, 404);
    assert.equal((await get({ ...staff, businessId: other.businessId }, path + "/summary")).status, 403);
    assert.equal((await get(staff, `/api/reports/inventory/dead-stock?locationId=${locationB}`)).status, 403);
  });

  it("serves daily demand for an authorized branch and rejects foreign variants and unsupported windows", async () => {
    const endpoint = (id: number) => `/api/inventory-intelligence/variants/${id}/demand`;
    const readDemand = (who: { token: string; businessId: number }, locationId: number, url: string) =>
      getJson(server.baseUrl, who, url, { "X-Location-Id": String(locationId) });
    const response = await readDemand(owner, locationB, endpoint(component) + "?window=7&horizon=30");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.data.locationId, locationB);
    assert.equal(response.body.data.days.length, 7);
    assert.equal(response.body.data.forecast.horizon, 30);
    assert.equal(response.body.data.forecast.status, "insufficient_data");
    assert.equal(response.body.data.forecast.confidence.level, "insufficient_data");
    assert.equal(response.body.data.forecast.weightedMovingAverage.dailyUnits, null);
    assert.equal(response.body.data.forecast.exponentialSmoothing.dailyUnits, null);
    assert.equal(response.body.data.forecast.backtest.evidence, "reconstructed_history");
    assert.ok(response.body.data.days.some((day: { grossUnits: number | null }) => day.grossUnits === 10.5));
    assert.equal((await readDemand(staff, locationB, endpoint(variant))).status, 403);
    assert.equal((await readDemand(owner, locationB, endpoint(foreignVariant))).status, 404);
    assert.equal((await readDemand(owner, locationB, endpoint(variant) + "?window=1")).status, 400);
    assert.equal((await readDemand(owner, locationB, endpoint(variant) + "?horizon=28")).status, 400);
  });

  it("uses active reservation records and leaves expired holds out of free-stock cost", async () => {
    const holds = await client.query<{ id: number }>(`INSERT INTO inventory_reservations
      (business_id, variant_id, location_id, stock_id, quantity, status, expires_at)
      SELECT business_id, variant_id, location_id, id, h.qty, 'active', now() + h.duration
      FROM inventory_stock CROSS JOIN (VALUES (20, interval '1 hour'), (30, interval '-1 hour')) h(qty, duration)
      WHERE business_id=$1 AND variant_id=$2 AND location_id=$3 RETURNING id`, [owner.businessId, variant, locationA]);
    try {
      const response = await get(owner, `${path}/products/${variant}?locationId=${locationA}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const result = response.body.data.locations[0];
      assert.equal(result.reserved, 20);
      assert.equal(result.available, 80);
      assert.equal(result.valuation.knownInventoryCost, "10000.00");
      assert.equal(result.valuation.deadStockCapital, "8000.00");
    } finally {
      await client.query("DELETE FROM inventory_reservations WHERE id = ANY($1::int[])", [holds.rows.map((row) => row.id)]);
    }
  });

  it("filters and paginates scoped stock rows and details without exposing restricted costs", async () => {
    const list = `${path}/products`;
    const first = await get(owner, `${list}?search=alt-9988&sort=available&direction=desc&limit=1`);
    const second = await get(owner, `${list}?search=alt-9988&sort=available&direction=desc&limit=1&page=2`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.data.total, 2);
    assert.deepEqual(first.body.data.rows.map((row: { locationId: number }) => row.locationId), [locationA]);
    assert.deepEqual(second.body.data.rows.map((row: { locationId: number }) => row.locationId), [locationB]);
    const [{ id: brand }] = first.body.data.brands;
    const dead = await get(owner, `${list}?classification=dead_stock&categoryId=${category}&brandId=${brand}`);
    assert.equal(dead.body.data.total, 1);
    assert.equal(dead.body.data.rows[0].stockCost, "10000.00");
    const restricted = await get(staff, `${list}?locationId=all`);
    assert.equal(restricted.body.data.total, 1);
    assert.equal(restricted.body.data.rows[0].stockCost, null);
    assert.equal((await get(staff, `${list}?sort=cost`)).status, 403);
    assert.equal((await get(owner, `${list}?limit=101`)).status, 400);
    assert.equal((await get(owner, `${list}?page=0`)).status, 400);
    assert.equal((await get(owner, `${list}?sort=unknown`)).status, 400);
    const variantDetail = await get(staff, `${list}/${variant}`);
    assert.equal(variantDetail.body.data.batches.length, 1);
    assert.equal(variantDetail.body.data.batches[0].locationId, locationA);
    assert.equal(variantDetail.body.data.batches[0].unitCost, null);
  });

  it("authorizes a scoped export HEAD request without generating or auditing a stock export", async () => {
    const countExports = async () => (await client.query<{ count: number }>(
      "SELECT count(*)::int FROM audit_log WHERE business_id=$1 AND action='data.exported' AND entity_type='inventory_health'",
      [owner.businessId],
    )).rows[0]!.count;
    const count = await countExports();
    const head = (user: { token: string; businessId: number }, locationId: number) =>
      fetch(`${server.baseUrl}${path}/export?locationId=${locationId}`, { method: "HEAD", headers: authHeaders(user) });
    assert.equal((await head(owner, locationB)).status, 204);
    assert.equal((await head(staff, locationA)).status, 204);
    assert.equal((await head(staff, locationB)).status, 403);
    assert.equal((await head(other, foreignLocation)).status, 403);
    assert.equal(await countExports(), count);
  });

  it("exports the same filtered scope, guards text cells and checks entitlement and cost access", async () => {
    const exportUrl = `${server.baseUrl}${path}/export`;
    const file = await fetch(`${exportUrl}?search=ALT-9988&limit=1&classification=dead_stock`, { headers: authHeaders(owner) });
    assert.equal(file.status, 200);
    assert.match(file.headers.get("content-disposition") ?? "", /inventory-health-\d{4}-\d{2}-\d{2}.csv/);
    const csv = await file.text();
    assert.match(csv, /known_stock_cost/);
    assert.match(csv, /10000\.00/);
    assert.doesNotMatch(csv, /Branch B/);
    const staffFile = await fetch(`${exportUrl}?search=ALT-9988`, { headers: authHeaders(staff) });
    assert.equal(staffFile.status, 200);
    const staffCsv = await staffFile.text();
    assert.doesNotMatch(staffCsv, /Branch B|known_stock_cost|10000\.00/);
    assert.equal((await fetch(`${exportUrl}?locationId=${locationB}`, { headers: authHeaders(staff) })).status, 403);
    const gated = await get(other, `${path}/export`);
    assert.equal(gated.status, 403);
    assert.equal(gated.body.code, "FEATURE_NOT_IN_PLAN");
    await client.query("UPDATE products SET name='=Fixture' WHERE business_id=$1 AND name='Main SKU'", [owner.businessId]);
    try {
      const escaped = await fetch(`${exportUrl}?search=ALT-9988`, { headers: authHeaders(owner) });
      const content = await escaped.text();
      assert.equal(content.trim().split("\r\n").length, 3);
      assert.match(content, /'=Fixture/);
    } finally {
      await client.query("UPDATE products SET name='Main SKU' WHERE business_id=$1 AND name='=Fixture'", [owner.businessId]);
    }
    const audit = await client.query("SELECT 1 FROM audit_log WHERE business_id=$1 AND action='data.exported' AND entity_type='inventory_health'", [owner.businessId]);
    assert.equal(audit.rowCount, 3);
  });

  it("persists audited settings, validates merged thresholds and supports category reset", async () => {
    const original = await get(owner, path + "/settings");
    assert.equal(original.body.data.defaults.deadDays, 90);
    assert.equal((await patch(path + "/settings", { deadDays: 60 })).status, 400);
    assert.equal((await patch(path + "/settings", { deadDays: 110 }, { ...owner, ...staff })).status, 403);
    assert.equal((await patch(path + "/settings", { deadDays: 110 })).status, 200);
    const url = `${path}/settings/categories/${category}`;
    assert.equal((await patch(url, { deadDays: 95 })).status, 200);
    assert.equal((await patch(path + "/settings", { atRiskDays: 100 })).status, 400);
    const saved = await get(owner, path + "/settings");
    assert.equal(saved.body.data.categoryRules[0].slowDays, null);
    assert.equal((await patch(`${path}/settings/categories/${foreignCategory}`, { deadDays: 95 })).status, 404);
    assert.equal((await get(owner, `${path}/products/${variant}`)).body.data.locations[0].classification, "dead_stock");
    const reset = await fetch(server.baseUrl + url, { method: "DELETE", headers: authHeaders(owner) });
    assert.equal(reset.status, 200);
    assert.equal((await get(owner, `${path}/products/${variant}`)).body.data.locations[0].classification, "at_risk");
    const audit = await client.query("SELECT 1 FROM audit_log WHERE business_id=$1 AND action='inventory_health.settings_updated'", [owner.businessId]);
    assert.equal(audit.rowCount, 3);
    const { rows } = await client.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 ORDER BY location_id",
      [owner.businessId, variant]);
    assert.deepEqual(rows.map((row) => row.quantity), [100, 20.5]);
  });

  it("shows verified receipt aging, projected excess, and expiry exposure within the selected branch", async () => {
    const po = await id(`INSERT INTO purchases (business_id, location_id, status, purchase_date)
      VALUES ($1,$2,'partially_received',now()-interval '120 days') RETURNING id`, [owner.businessId, locationB]);
    const item = await id(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,cancelled_quantity,unit_cost)
      VALUES ($1,$2,$3,32,20.5,1.5,40) RETURNING id`, [owner.businessId, po, variant]);
    await client.query(`UPDATE inventory_batches SET purchase_item_id=$1, created_at=now()-interval '72 days',
      expiry_date=CURRENT_DATE+7 WHERE business_id=$2 AND location_id=$3 AND variant_id=$4`, [item, owner.businessId, locationB, variant]);
    await client.query(`INSERT INTO purchase_receiving_records
      (business_id,purchase_id,purchase_item_id,variant_id,location_id,delivered_quantity,accepted_quantity,unit_cost,received_by_user_id,created_at)
      SELECT business_id,$1,purchase_item_id,variant_id,location_id,quantity_received,quantity_received,purchase_price,$2,created_at
      FROM inventory_batches WHERE business_id=$3 AND purchase_item_id=$4`, [po, owner.userId, owner.businessId, item]);
    await client.query("UPDATE inventory_batches SET expiry_date=CURRENT_DATE-2 WHERE business_id=$1 AND variant_id=$2", [owner.businessId, component]);

    const atB = (query: string) => get(owner, `${path}/insights?locationId=${locationB}&${query}`);
    const aged = await atB("view=aging");
    assert.equal(aged.status, 200, JSON.stringify(aged.body));
    assert.equal(aged.body.data.rows.find((row: { variantId: number }) => row.variantId === variant).averageDays, 72);
    assert.equal(aged.body.data.buckets.find((bucket: { label: string }) => bucket.label === "61–90").knownCost, "820.00");
    assert.equal(aged.body.data.rowsWithUnknownAge, 1);
    const customAging = await atB("view=aging&ageBreaks=45,75,120");
    assert.equal(customAging.body.data.buckets.find((bucket: { label: string }) => bucket.label === "46–75").knownCost, "820.00");
    assert.equal((await atB("view=aging&ageBreaks=75,45")).status, 400);
    const excess = await atB("view=overstock&coverageDays=7");
    assert.equal(excess.status, 200, JSON.stringify(excess.body));
    const overstocked = excess.body.data.rows.find((row: { variantId: number }) => row.variantId === variant);
    assert.equal(overstocked.onOrder, 10);
    assert.ok(Math.abs(overstocked.projectedExcess - overstocked.excess - 10) < 1e-8);
    const expiration = await atB("view=expiry&expiryDays=15");
    assert.equal(expiration.status, 200, JSON.stringify(expiration.body));
    assert.equal(expiration.body.data.expiredCost, "500.00");
    assert.equal(expiration.body.data.expiringCost, "820.00");
    assert.equal(expiration.body.data.rows.find((row: { variantId: number }) => row.variantId === variant).onOrder, 10);
    assert.equal(expiration.body.data.rows.find((row: { variantId: number }) => row.variantId === component).unsold, null);
    assert.equal((await get(staff, `${path}/insights?view=aging&locationId=${locationB}`)).status, 403);
    const redacted = await get(staff, `${path}/insights?view=aging`);
    assert.equal(redacted.body.data.buckets.every((bucket: { knownCost: string | null }) => bucket.knownCost === null), true);
  });

  it("ranks ABC by net contribution, separates incomplete data, and explains the score", async () => {
    for (const [basis, contribution] of [["revenue", "1100.00"], ["cogs", "600.00"], ["gross_profit", "500.00"]]) {
      const result = await get(owner, `${path}/insights?view=abc&locationId=${locationB}&abcBasis=${basis}&categoryId=${category}`);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const first = result.body.data.rows[0];
      assert.equal(first.id, variant);
      assert.equal(first.abc, "A");
      assert.equal(first.contribution, contribution);
      assert.equal(result.body.data.rows[1].abc, "Unranked");
    }
    assert.equal((await get(owner, `${path}/insights?view=abc&abcA=95&abcB=90`)).status, 400);
    assert.equal((await get(staff, `${path}/insights?view=abc&abcBasis=cogs`)).status, 403);
    const score = await get(owner, `${path}/insights?view=score`);
    assert.equal(score.status, 200, JSON.stringify(score.body));
    assert.equal(typeof score.body.data.score, "number");
    assert.equal(score.body.data.factors.reduce((total: number, factor: { weight: number }) => total + factor.weight, 0), 100);
    assert.equal(score.body.data.factors.find((factor: { key: string }) => factor.key === "turnover").score, null);
    const restricted = await get(staff, `${path}/insights?view=score`);
    assert.equal(restricted.body.data.score, null);
    assert.equal(restricted.body.data.factors.find((factor: { key: string }) => factor.key === "deadStock").score, null);
  });

  it("uses ledger opening and closing balances and only shows reconciled sell-through", async () => {
    const newVariant = await createVariant(owner.businessId, category, "Verified sell-through");
    await stock(newVariant, locationA, 60, 25);
    await client.query("UPDATE inventory_movements SET quantity=100 WHERE business_id=$1 AND variant_id=$2",
      [owner.businessId, newVariant]);
    const sold = await sale(locationA, 10, 40, "completed", "pos", newVariant);
    await client.query(`INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,reference_id,created_at)
      VALUES ($1,$2,$3,40,'sale','sale',$4,now()-interval '10 days')`, [owner.businessId, newVariant, locationA, sold.saleId]);
    await client.query("UPDATE businesses SET ledger_activated_at=now()-interval '45 days' WHERE id=$1", [owner.businessId]);
    await client.query(`INSERT INTO chart_of_accounts (business_id,code,name,type,normal_balance) VALUES
      ($1,'1050','Inventory','asset','debit'), ($1,'1010','Cash','asset','debit'),
      ($1,'4010','Sales','revenue','credit'), ($1,'5010','Cost of goods sold','expense','debit'),
      ($1,'3030','Retained earnings','equity','credit')`, [owner.businessId]);
    const opening = await id(`INSERT INTO journal_entries (business_id,entry_no,entry_date,source_type,status)
      VALUES ($1,'IH-OPENING',CURRENT_DATE-45,'opening','posted') RETURNING id`, [owner.businessId]);
    const sales = await id(`INSERT INTO journal_entries (business_id,entry_no,entry_date,source_type,status)
      VALUES ($1,'IH-SALE',CURRENT_DATE-10,'manual','posted') RETURNING id`, [owner.businessId]);
    await client.query(`INSERT INTO journal_entry_lines (entry_id,business_id,account_id,debit,credit)
      SELECT v.entry_id,a.business_id,a.id,v.debit,v.credit
      FROM chart_of_accounts a JOIN (VALUES
        ($2::int,'1050',2000,0), ($2::int,'3030',0,2000), ($3::int,'1050',0,750),
        ($3::int,'5010',750,0), ($3::int,'4010',0,1050), ($3::int,'1010',1050,0)
      ) v(entry_id,code,debit,credit) ON v.code=a.code WHERE a.business_id=$1`, [owner.businessId, opening, sales]);
    const full = await get(owner, `${path}/insights?view=efficiency&periodDays=30`);
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(full.body.data.accounting.metrics.average, 1625);
    assert.ok(Math.abs(full.body.data.accounting.metrics.turnover - 750 / 1625) < 1e-8);
    assert.equal(full.body.data.accounting.metrics.dio, 65);
    assert.ok(Math.abs(full.body.data.accounting.metrics.gmroi - 300 / 1625) < 1e-8);
    assert.equal(full.body.data.rows.find((row: { variantId: number }) => row.variantId === newVariant).rate, 40);
    const refundId = await refund(sold, 10, "restock", 5);
    await client.query(`INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,reference_id,created_at)
      VALUES ($1,$2,$3,10,'return','sale_refund',$4,now()-interval '5 days')`, [owner.businessId, newVariant, locationA, refundId]);
    await client.query("UPDATE inventory_stock SET quantity=70 WHERE business_id=$1 AND variant_id=$2", [owner.businessId, newVariant]);
    await client.query("UPDATE inventory_batches SET quantity_remaining=70 WHERE business_id=$1 AND variant_id=$2", [owner.businessId, newVariant]);
    const branch = await get(owner, `${path}/insights?view=efficiency&locationId=${locationA}`);
    assert.equal(branch.body.data.accounting.metrics, null);
    const returned = branch.body.data.rows.find((row: { variantId: number }) => row.variantId === newVariant);
    assert.equal(returned.additions, 0);
    assert.equal(returned.rate, 30);
    const longPeriod = await get(owner, `${path}/insights?view=efficiency&periodDays=60`);
    assert.equal(longPeriod.body.data.accounting.metrics, null);
  });

  it("generates scoped purchase and supplier reviews, and tracks actions once through concurrent updates", async () => {
    const supplier = await id("INSERT INTO suppliers (business_id,name) VALUES ($1,'Fixture supplier') RETURNING id", [owner.businessId]);
    const purchase = await id(`INSERT INTO purchases (business_id,location_id,supplier_id,status)
      VALUES ($1,$2,$3,'received') RETURNING id`, [owner.businessId, locationA, supplier]);
    const item = await id(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
      VALUES ($1,$2,$3,100,100,100) RETURNING id`, [owner.businessId, purchase, variant]);
    await client.query("UPDATE inventory_batches SET purchase_item_id=$1 WHERE business_id=$2 AND location_id=$3 AND variant_id=$4",
      [item, owner.businessId, locationA, variant]);

    const actions = `${path}/recommendations`;
    const found = await get(owner, `${actions}?locationId=${locationA}`);
    assert.equal(found.status, 200, JSON.stringify(found.body));
    const rows = found.body.data.rows.filter((row: { variantId: number }) => row.variantId === variant);
    assert.deepEqual(rows.map((row: { type: string }) => row.type).sort(), ["clearance", "reduce_purchasing", "supplier_return"]);
    const supplierRow = rows.find((row: { type: string }) => row.type === "supplier_return");
    assert.equal(supplierRow.evidence.supplierName, "Fixture supplier");
    assert.equal(supplierRow.evidence.suggestedQuantity, 100);
    const supplierDetail = await get(owner, `${actions}/${supplierRow.key}`);
    assert.equal(supplierDetail.body.data.supplierCreditEstimate, 10_000);
    assert.deepEqual(supplierDetail.body.data.returnDraft, { purchaseId: purchase, purchaseItemId: item, quantity: 100 });
    assert.equal((await get(staff, `${actions}/${supplierRow.key}`)).status, 404);
    assert.equal((await get(owner, `${actions}?locationId=${foreignLocation}`)).status, 403);
    const { rows: before } = await client.query("SELECT id FROM inventory_health_actions WHERE business_id=$1", [owner.businessId]);
    assert.equal(before.length, 0);
    const clearance = rows.find((row: { type: string }) => row.type === "clearance");
    const endpoint = `${actions}/${clearance.key}`;
    const staffList = await get(staff, actions);
    assert.equal(staffList.body.data.rows.some((row: { type: string }) => row.type === "supplier_return"), false);
    assert.equal(staffList.body.data.rows.every((row: { knownExposure: string | null }) => row.knownExposure === null), true);
    assert.equal((await patch(endpoint, { revision: 0, status: "under_review", note: "Reviewing" }, { ...owner, ...staff })).status, 403);
    assert.equal((await patch(endpoint, { revision: 0, status: "dismissed" })).status, 400);
    const competing = await Promise.all([
      patch(endpoint, { revision: 0, status: "under_review", note: "Check demand before discounting." }),
      patch(endpoint, { revision: 0, status: "under_review", note: "Review price." }),
    ]);
    assert.deepEqual(competing.map((response) => response.status).sort(), [200, 409]);
    const history = await get(owner, endpoint);
    assert.equal(history.body.data.history.length, 1);
    assert.equal(history.body.data.status, "under_review");
    assert.equal(history.body.data.revision, 1);
    assert.equal((await patch(endpoint, { revision: 1, status: "snoozed", snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() })).status, 200);
    const snoozed = await get(owner, `${actions}?status=snoozed`);
    assert.equal(snoozed.body.data.rows[0].key, clearance.key);
    assert.equal((await patch(endpoint, { revision: 2, status: "dismissed", note: "Keep seasonal stock." })).status, 200);
    const dismissed = await get(owner, endpoint);
    assert.equal(dismissed.body.data.history.length, 3);
    const assignee = dismissed.body.data.assignees.find((member: { name: string }) => member.name === "Inventory Reader");
    assert.ok(assignee);
    assert.equal((await patch(endpoint, { revision: 3, status: "open", assigneeUserId: other.userId })).status, 400);
    assert.equal((await patch(endpoint, { revision: 3, status: "open", assigneeUserId: assignee.id })).status, 200);
    const assigned = await get(owner, endpoint);
    assert.equal(assigned.body.data.assignedTo, "Inventory Reader");
    assert.equal(assigned.body.data.history[0].toAssigneeName, "Inventory Reader");
    assert.equal((await get(other, endpoint)).status, 403);
    assert.equal((await client.query("SELECT 1 FROM purchase_returns WHERE business_id=$1 AND purchase_id=$2", [owner.businessId, purchase])).rowCount, 0);
  });

  it("warns about dead stock using base quantities and branch-specific incoming supply", async () => {
    const slow = await createVariant(owner.businessId, category, "Purchasing warning");
    await stock(slow, locationA, 50, 18);
    await sale(locationA, 125, 2, "completed", "pos", slow);
    const unit = await id("INSERT INTO units (business_id,name,abbreviation) VALUES ($1,'Warning box','box') RETURNING id", [owner.businessId]);
    const packaging = await id(`INSERT INTO product_unit_conversions (business_id,product_id,variant_id,unit_id,conversion_factor)
      SELECT business_id,product_id,id,$3,12 FROM product_variants WHERE business_id=$1 AND id=$2 RETURNING id`,
      [owner.businessId, slow, unit]);
    const purchase = await id("INSERT INTO purchases (business_id,location_id,status) VALUES ($1,$2,'ordered') RETURNING id", [owner.businessId, locationA]);
    await client.query("INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost) VALUES ($1,$2,$3,5,0,18)", [owner.businessId, purchase, slow]);
    const endpoint = path + "/purchase-warnings";
    const body = { items: [{ variantId: slow, quantity: 2, uomConversionId: packaging }, { variantId: slow, quantity: 1 }] };
    const at = (location: number) => ({ "X-Location-Id": String(location) });
    const result = await postJson(server.baseUrl, owner, endpoint, body, at(locationA));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const [warning] = result.body.data.warnings;
    assert.equal(warning.orderQuantity, 25);
    assert.equal(warning.projected, 80);
    assert.equal(warning.deadStockCapital, "900.00");
    assert.match(warning.reason, /Last retained sale/);
    assert.deepEqual((await postJson(server.baseUrl, owner, endpoint, body, at(locationB))).body.data.warnings, []);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { items: [{ variantId: foreignVariant, quantity: 1 }] }, at(locationA))).status, 400);
    assert.equal((await postJson(server.baseUrl, staff, endpoint, body, at(locationA))).status, 403);
  });

  it("balances branch stock using reservations and confirmed, dated arrivals", async () => {
    const balancing = await createVariant(owner.businessId, category, "Balance example");
    await stock(balancing, locationA, 40, 18);
    await stock(balancing, locationB, 3, 18);
    await sale(locationB, 4, 30, "completed", "pos", balancing);
    await client.query(`INSERT INTO inventory_reservations (business_id,variant_id,location_id,stock_id,quantity,expires_at)
      SELECT business_id,variant_id,location_id,id,20,now()+interval '1 day' FROM inventory_stock
      WHERE business_id=$1 AND variant_id=$2 AND location_id=$3`, [owner.businessId, balancing, locationA]);
    const po = await id("INSERT INTO purchases (business_id,location_id,status) VALUES ($1,$2,'ordered') RETURNING id", [owner.businessId, locationB]);
    await client.query("INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost) VALUES ($1,$2,$3,10,0,18)", [owner.businessId, po, balancing]);
    const stockTransfers = "/api/stock-transfers";
    const transfer = await postJson(server.baseUrl, owner, stockTransfers, {
      fromLocationId: locationA, toLocationId: locationB, items: [{ variantId: balancing, quantity: 5 }],
    });
    assert.equal(transfer.status, 201, JSON.stringify(transfer.body));
    const endpoint = path + "/stock-balancing";
    async function proposal() {
      const result = await get(owner, endpoint + "?locationId=" + locationB);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.data.proposals.find((row: { variantId: number }) => row.variantId === balancing);
    }
    const draft = await proposal();
    assert.deepEqual([draft.fromId, draft.toId, draft.quantity, draft.sourceFree, draft.destinationIncoming], [locationA, locationB, 20, 20, 0]);
    assert.equal((await get(owner, endpoint + "?locationId=" + foreignLocation)).status, 403);
    assert.equal((await get(staff, endpoint)).status, 403);
    const { rows: [dates] } = await client.query("SELECT (CURRENT_DATE + 5)::text AS eta");
    await client.query("UPDATE purchases SET expected_delivery_date=$2, supplier_response_status='accepted' WHERE id=$1", [po, dates.eta]);
    assert.equal((await postJson(server.baseUrl, owner, `${stockTransfers}/${transfer.body.data.id}/authorize`, {})).status, 200);
    const shipped = await postJson(server.baseUrl, owner, `${stockTransfers}/${transfer.body.data.id}/ship`, { expectedDate: dates.eta });
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
    const after = await proposal();
    assert.deepEqual([after.quantity, after.sourceFree, after.destinationIncoming], [12, 15, 15]);

    const blocked = await postJson(server.baseUrl, owner, stockTransfers, {
      fromLocationId: locationA, toLocationId: locationB, items: [{ variantId: balancing, quantity: 16 }],
    });
    assert.equal(blocked.status, 201, JSON.stringify(blocked.body));
    assert.equal((await postJson(server.baseUrl, owner, `${stockTransfers}/${blocked.body.data.id}/authorize`, {})).status, 400);
    const { rows } = await client.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3",
      [owner.businessId, balancing, locationA]);
    assert.equal(rows[0].quantity, 35);
  });

  it("schedules one capped reservation and leaves physical stock at the source", async () => {
    const scheduled = await createOwnerCtx(server.baseUrl, "Health Scheduled");
    await client.query("UPDATE subscriptions SET plan_id=(SELECT plan_id FROM subscriptions WHERE business_id=$2) WHERE business_id=$1",
      [scheduled.businessId, owner.businessId]);
    async function makeLocation(name: string) {
      const { status, body } = await postJson(server.baseUrl, scheduled, "/api/locations", { name });
      assert.equal(status, 201, JSON.stringify(body));
      return Number(body.data.id);
    }
    const sourceId = await makeLocation("Scheduled stock warehouse");
    const destinationId = await makeLocation("Scheduled stock branch");
    const scheduledCategory = await id("INSERT INTO categories (business_id, name) VALUES ($1,'Scheduled') RETURNING id", [scheduled.businessId]);
    const scheduledVariant = await createVariant(scheduled.businessId, scheduledCategory, "Scheduled SKU");
    await stock(scheduledVariant, sourceId, 50, 18, scheduled.businessId);
    await stock(scheduledVariant, destinationId, 1, 18, scheduled.businessId);
    await sale(destinationId, 4, 30, "completed", "pos", scheduledVariant, scheduled.businessId);
    const lane = { sourceId, destinationId, enabled: true, autoDraft: true, autoReserve: true, reservationHours: 12,
      leadDays: 1, minimumQuantity: 1, maximumQuantity: 6, fixedCost: 0, variableCost: 0 };
    async function updatePolicy(enabled: boolean) {
      return fetch(server.baseUrl + "/api/stock-transfers/lanes", {
        method: "PUT", headers: authHeaders(scheduled), body: JSON.stringify({ ...lane, enabled }),
      });
    }
    assert.equal((await updatePolicy(true)).status, 200);
    try {
      await Promise.all([runTransferDraftSweeps(), runTransferDraftSweeps()]);
      const { rows } = await client.query(`SELECT t.status,i.quantity::float8,i.quantity_reserved::float8,t.reservation_expires_at,
        s.quantity AS physical
        FROM stock_transfers t JOIN stock_transfer_items i ON (i.business_id,i.transfer_id)=(t.business_id,t.id)
        JOIN inventory_stock s ON s.id=i.reserved_stock_id
        WHERE t.business_id=$1 AND t.from_location_id=$2 AND t.to_location_id=$3 AND i.variant_id=$4`,
        [scheduled.businessId, sourceId, destinationId, scheduledVariant]);
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.deepEqual([row.status, row.quantity, row.quantity_reserved, row.physical], ["draft", 6, 6, 50]);
      assert.ok(row.reservation_expires_at > new Date());
    } finally {
      assert.equal((await updatePolicy(false)).status, 200);
    }
  });

  it("preserves serial lot provenance and exact costs across partial transfer receipts", async () => {
    const serialVariant = await createVariant(owner.businessId, category, "Transfer provenance");
    await client.query("UPDATE products SET tracking_type='serial' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)", [serialVariant]);
    const later = await stock(serialVariant, locationA, 3, 18);
    await client.query(`UPDATE inventory_batches SET quantity_received=1, quantity_remaining=1, expiry_date=CURRENT_DATE+90,
      manufactured_date=CURRENT_DATE-150, original_acquired_on=CURRENT_DATE-100 WHERE id=$1`, [later]);
    const earlier = await id(`INSERT INTO inventory_batches
      (business_id,variant_id,location_id,quantity_received,quantity_remaining,purchase_price,additional_cost_per_unit,
       expiry_date,manufactured_date,original_acquired_on,batch_number)
      VALUES ($1,$2,$3,2,2,19.876543,0.234567,CURRENT_DATE+30,CURRENT_DATE-120,CURRENT_DATE-70,'early fixture') RETURNING id`,
      [owner.businessId, serialVariant, locationA]);
    await client.query(`INSERT INTO serial_numbers (business_id,variant_id,location_id,batch_id,serial_number)
      VALUES ($1,$2,$3,$4,'later'), ($1,$2,$3,$5,'earlier-1'), ($1,$2,$3,$5,'earlier-2')`, [owner.businessId, serialVariant, locationA, later, earlier]);
    const endpoint = "/api/stock-transfers";
    const created = await postJson(server.baseUrl, owner, endpoint, {
      fromLocationId: locationA, toLocationId: locationB, items: [{ variantId: serialVariant, quantity: 3 }],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const transfer = endpoint + "/" + created.body.data.id;
    assert.equal((await postJson(server.baseUrl, owner, transfer + "/authorize", {})).status, 200);
    const shipped = await postJson(server.baseUrl, owner, transfer + "/ship", {});
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
    assert.deepEqual(shipped.body.data.items[0].serialNumbers, ["earlier-1", "earlier-2", "later"]);
    const partial = await postJson(server.baseUrl, owner, transfer + "/receive", { items: [{ itemId: created.body.data.items[0].id, quantity: 1 }] });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    assert.equal(partial.body.data.status, "partially_received");
    const final = await postJson(server.baseUrl, owner, transfer + "/receive", {});
    assert.equal(final.status, 200, JSON.stringify(final.body));
    assert.equal(final.body.data.status, "received");
    const { rows } = await client.query(`SELECT s.serial_number, b.source_batch_id, b.landed_cost_per_unit::text cost,
      b.original_acquired_on=original.original_acquired_on AND b.manufactured_date=original.manufactured_date
        AND b.expiry_date=original.expiry_date AND b.transfer_expiry_known AS preserved
      FROM serial_numbers s JOIN inventory_batches b ON b.id=s.batch_id AND b.business_id=s.business_id
      JOIN inventory_batches original ON original.id=b.source_batch_id AND original.business_id=b.business_id
      WHERE s.business_id=$1 AND s.variant_id=$2 AND s.location_id=$3 AND s.status='in_stock' ORDER BY s.serial_number`,
      [owner.businessId, serialVariant, locationB]);
    assert.deepEqual(rows.map((row) => [row.serial_number, row.source_batch_id, row.cost, row.preserved]), [
      ["earlier-1", earlier, "20.111110", true], ["earlier-2", earlier, "20.111110", true], ["later", later, "18.000000", true],
    ]);
  });

  it("creates inactive branch-specific promotions through the existing Promotions API", async () => {
    const endpoint = "/api/promotions";
    const payload = { name: "Fixture clearance", variantId: variant, locationId: locationB, discountType: "percentage", discountValue: 20, isActive: false };
    const result = await postJson(server.baseUrl, owner, endpoint, payload);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const saved = await get(owner, endpoint + "/" + result.body.data.id);
    assert.equal(saved.body.data.locationId, locationB);
    assert.equal(saved.body.data.variantId, variant);
    assert.equal(saved.body.data.isActive, false);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { ...payload, locationId: foreignLocation })).status, 403);
    assert.equal((await postJson(server.baseUrl, staff, endpoint, payload)).status, 403);
  });

  it("limits operational handoffs to the assigned branch even with write permissions", async () => {
    const role = await postJson(server.baseUrl, owner, "/api/roles", {
      name: "Branch Inventory Operator", permissionKeys: [
        "reports.inventory.view", "inventory.transfer", "purchases.create", "purchases.view", "purchases.return", "promotions.manage",
      ],
    });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    const email = uniqueEmail("branch-inventory-operator");
    const password = "strong-password-123";
    const member = await postJson(server.baseUrl, owner, "/api/users", {
      fullName: "Branch Inventory Operator", email, password, roleIds: [role.body.data.id], locationIds: [locationA],
    });
    assert.equal(member.status, 201, JSON.stringify(member.body));
    const login = await fetch(server.baseUrl + "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    const operator = { token: (await login.json()).accessToken, businessId: owner.businessId };

    const restricted = await get(operator, path + "/stock-balancing");
    assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
    assert.deepEqual(restricted.body.data.proposals, []);
    assert.equal((await get(operator, path + "/stock-balancing?locationId=" + locationB)).status, 403);

    const purchaseId = await id("INSERT INTO purchases (business_id,location_id,status) VALUES ($1,$2,'received') RETURNING id",
      [owner.businessId, locationB]);
    const purchaseItemId = await id(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
      VALUES ($1,$2,$3,1,1,40) RETURNING id`, [owner.businessId, purchaseId, variant]);
    const changedItems = [{ purchaseItemId, quantity: 1 }];
    const headers = { "X-Location-Id": String(locationA) };
    assert.equal((await postJson(server.baseUrl, operator, `/api/purchases/${purchaseId}/return-preview`, { changedItems }, headers)).status, 403);
    assert.equal((await postJson(server.baseUrl, operator, "/api/purchase-return", { orderId: purchaseId, changedItems }, headers)).status, 403);
    assert.equal((await postJson(server.baseUrl, operator, "/api/promotions", {
      name: "Unassigned clearance", variantId: variant, locationId: locationB, discountType: "percentage", discountValue: 20, isActive: false,
    })).status, 403);
  });

  it("calculates branch-scoped clearance with configured tax without changing operational data", async () => {
    const rateId = await id(`INSERT INTO tax_rates (business_id,name,rate,is_inclusive,location_id)
      VALUES ($1,'Fixture inclusive VAT',20,true,$2) RETURNING id`, [owner.businessId, locationA]);
    await client.query(`INSERT INTO product_taxes (product_id,tax_rate_id)
      SELECT product_id,$1 FROM product_variants WHERE business_id=$2 AND id=$3`, [rateId, owner.businessId, variant]);
    const endpoint = `${path}/pricing-simulation`;
    const payload = { variantId: variant, locationId: locationA, quantity: 50, adjustment: { type: "price", value: 120 } };
    const result = await postJson(server.baseUrl, owner, endpoint, payload);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.revenue, 5000);
    assert.equal(result.body.data.cashProceeds, 6000);
    assert.equal(result.body.data.costReleased, 5000);
    assert.equal(result.body.data.grossProfit, 0);
    assert.equal(result.body.data.taxMethod, "configured_rules");
    assert.equal(result.body.data.netUnitBreakEven, 100);
    assert.equal(result.body.data.expectedRecovery, 100);
    assert.equal(result.body.data.contribution, null);
    const liquidation = await postJson(server.baseUrl, owner, endpoint, {
      ...payload, adjustment: { type: "price", value: 96 }, sellingCosts: { fixedTotal: 50, feePercent: 5 },
    });
    assert.equal(liquidation.status, 200, JSON.stringify(liquidation.body));
    assert.equal(liquidation.body.data.grossProfit, -1000);
    assert.equal(liquidation.body.data.contribution, -1250);
    assert.equal(liquidation.body.data.contributionNetUnitBreakEven, 106.32);
    assert.equal(liquidation.body.data.checkoutApprovalRequired, true);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { ...payload, quantity: 101 })).status, 400);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { ...payload, locationId: foreignLocation })).status, 403);
    assert.equal((await postJson(server.baseUrl, staff, endpoint, payload)).status, 403);
    const stock = await client.query("SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2 AND location_id=$3", [owner.businessId, variant, locationA]);
    assert.equal(stock.rows[0].quantity, 100);
    const pricing = await client.query("SELECT selling_price FROM product_variants WHERE business_id=$1 AND id=$2", [owner.businessId, variant]);
    assert.equal(pricing.rows[0].selling_price, "200.00");
  });

  it("captures local-day snapshots once and scopes alerts, cooldowns, and trend gaps", async () => {
    const base = new Date(Date.now() - 5 * 86_400_000);
    const time = (day: number) => new Date(base.getTime() + day * 86_400_000);
    const timezone = "Asia/Dhaka";
    const day = (offset: number) => businessLocalDate(time(offset), timezone);
    await client.query("UPDATE businesses SET timezone=$1 WHERE id=$2", [timezone, owner.businessId]);
    const monitor = await createVariant(owner.businessId, category, "Monitored expiry");
    await client.query("UPDATE product_variants SET status='active' WHERE id=$1", [monitor]);
    const batch = await stock(monitor, locationA, 40, 20);
    await client.query("UPDATE inventory_batches SET expiry_date=$2::date+8 WHERE id=$1", [batch, day(0)]);
    const otherBatch = await stock(monitor, locationB, 15, 16);
    await client.query("UPDATE inventory_batches SET expiry_date=$2::date+8 WHERE id=$1", [otherBatch, day(0)]);
    await sale(locationA, 10, 2, "completed", "pos", monitor);

    const costly = await createVariant(owner.businessId, category, "High-value slow item");
    await stock(costly, locationA, 20, 100);
    await sale(locationA, 45, 2, "completed", "pos", costly);

    const settingsUrl = path + "/alert-settings";
    const savedConfig = { ...defaultAlertSettings, enabled: ["upcoming_expiry", "markdown", "claim_due", "recall", "quarantine", "overstock", "purchase_overstock", "high_value_slow"], cooldownHours: 72, highValue: 500, summary: "daily" };
    await client.query("INSERT INTO inventory_batch_reviews (business_id,batch_id,kind,reason,quantity,due_on) VALUES($1,$2,'claim','Test claim',1,'2020-01-01')",[owner.businessId,batch]);
    const putSettings = (who: { token: string; businessId: number }, config: unknown) =>
      fetch(server.baseUrl + settingsUrl, { method: "PUT", headers: authHeaders(who), body: JSON.stringify(config) });
    assert.equal((await putSettings(staff, savedConfig)).status, 403);
    assert.equal((await putSettings(owner, { ...savedConfig, cooldownHours: 0 })).status, 400);
    assert.equal((await putSettings(owner, savedConfig)).status, 200);
    assert.deepEqual((await get(owner, settingsUrl)).body.data, savedConfig);

    const instances = await Promise.all([captureInventoryHealth(owner.businessId, time(0)), captureInventoryHealth(owner.businessId, time(0))]);
    assert.equal(instances.filter((run) => run.captured).length, 1);
    assert.equal((await captureInventoryHealth(owner.businessId, time(1))).captured, true);
    const review = await client.query("SELECT id FROM notifications WHERE business_id=$1 AND payload->>'inventoryKind'='markdown'", [owner.businessId]);
    assert.ok(review.rowCount);
    const deadline = await client.query("SELECT id FROM notifications WHERE business_id=$1 AND payload->>'inventoryKind'='claim_due'", [owner.businessId]);
    assert.equal(deadline.rowCount,1);
    const alertCount = async () => Number((await client.query(`SELECT count(*) FROM notifications WHERE business_id=$1
      AND kind='inventory_health' AND payload->>'inventoryKind'='upcoming_expiry' AND payload->>'locationId'=$2`,
      [owner.businessId, String(locationA)])).rows[0].count);
    assert.equal(await alertCount(), 1, "the 7-day escalation is still on cooldown");
    await client.query("UPDATE inventory_stock SET quantity=45 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3", [owner.businessId, monitor, locationA]);
    await client.query("UPDATE inventory_batches SET quantity_remaining=45 WHERE id=$1", [batch]);
    assert.equal((await captureInventoryHealth(owner.businessId, time(3))).captured, true);
    assert.equal(await alertCount(), 2, "changed urgency becomes eligible after cooldown");
    assert.equal((await captureInventoryHealth(owner.businessId, time(4))).captured, true);
    assert.equal(await alertCount(), 2, "the same condition does not send again");
    const digest = await client.query(`SELECT count(*)::int AS count FROM notifications WHERE business_id=$1
      AND kind='inventory_health' AND payload->>'inventoryKind'='summary'`, [owner.businessId]);
    assert.equal(digest.rows[0].count, 8);

    const alerts = await get(staff, path + "/alerts");
    assert.equal(alerts.status, 200, JSON.stringify(alerts.body));
    assert.ok(alerts.body.data.some((alert: { variantId: number }) => alert.variantId === monitor));
    assert.ok(alerts.body.data.every((alert: { locationId: number }) => alert.locationId === locationA));
    assert.ok(!alerts.body.data.some((alert: { kind: string }) => alert.kind === "high_value_slow"));
    const ownerAlerts = await get(owner, path + "/alerts");
    assert.ok(ownerAlerts.body.data.some((alert: { variantId: number; kind: string }) => alert.variantId === costly && alert.kind === "high_value_slow"));
    assert.equal((await get(staff, path + "/alerts?locationId=" + locationB)).status, 403);
    const foreignNotice = await id(`INSERT INTO notifications (business_id,kind,title,payload)
      VALUES ($1,'expired_inventory','Restricted branch',jsonb_build_object('locationId',$2::int)) RETURNING id`,
      [owner.businessId,locationB]);
    const bell = await get(staff, "/api/notifications");
    assert.equal(bell.body.data.some((row: { id: number }) => row.id === foreignNotice), false);
    assert.equal((await postJson(server.baseUrl, staff, "/api/notifications/read", { ids: [foreignNotice] })).status, 400);
    assert.equal(bell.status, 200, JSON.stringify(bell.body));
    assert.ok(bell.body.data.some((row: { kind: string }) => row.kind === "inventory_health"));
    assert.ok(bell.body.data.every((row: { kind: string; payload: { locationId: number } }) =>
      row.kind !== "inventory_health" || row.payload.locationId === locationA));
    assert.ok(!bell.body.data.some((row: { kind: string; payload?: { inventoryKind?: string } }) =>
      row.kind === "inventory_health" && row.payload?.inventoryKind === "high_value_slow"));
    const hidden = await id("SELECT id FROM notifications WHERE business_id=$1 AND kind='inventory_health' AND payload->>'locationId'=$2 LIMIT 1", [owner.businessId, String(locationB)]);
    assert.equal((await postJson(server.baseUrl, staff, "/api/notifications/read", { ids: [hidden] })).status, 400);

    const trendUrl = path + "/trends?days=30&locationId=" + locationA;
    const trends = await get(owner, trendUrl);
    assert.equal(trends.status, 200, JSON.stringify(trends.body));
    const points = new Map<string, { capturedAt: string | null; inventoryValue: string | null; turnover: number | null }>(
      trends.body.data.points.map((point: { day: string }) => [point.day, point]));
    assert.ok(points.get(day(0))?.capturedAt);
    assert.ok(points.get(day(3))?.capturedAt);
    assert.equal(points.get(day(2))?.capturedAt, null);
    assert.equal(points.get(day(2))?.inventoryValue, null);
    assert.equal(points.get(day(3))?.turnover, null);
    assert.equal(Number(points.get(day(3))?.inventoryValue) - Number(points.get(day(1))?.inventoryValue), 100);
    const restricted = await get(staff, trendUrl);
    assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
    assert.ok(restricted.body.data.points.every((point: { inventoryValue: string | null; score: number | null }) =>
      point.inventoryValue === null && point.score === null));

    // Direct fixture inserts did not advance the document sequence.
    await client.query("UPDATE purchases SET purchase_order_number='IH-FIXTURE-'||id WHERE business_id=$1", [owner.businessId]);
    const payload = { purchaseDate: new Date().toISOString(), supplierId: null, items: [{ variantId: monitor, quantity: 2, purchasePrice: 20 }] };
    const order = await postJson(server.baseUrl, owner, "/api/purchases", payload, { "X-Location-Id": String(locationA) });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const updated = await get(owner, path + "/alerts?locationId=" + locationA);
    assert.ok(updated.body.data.some((alert: { variantId: number; kind: string }) => alert.variantId === monitor && alert.kind === "purchase_overstock"));
  });

  it("delivers weekly summaries once even when a local week starts during downtime", async () => {
    const settings = { ...defaultAlertSettings, summary: "weekly" };
    const result = await fetch(server.baseUrl + path + "/alert-settings", {
      method: "PUT", headers: authHeaders(other), body: JSON.stringify(settings),
    });
    assert.equal(result.status, 200);
    const currentWeek = new Date(Date.now() - 21 * 86_400_000);
    currentWeek.setUTCHours(9, 0, 0, 0);
    currentWeek.setUTCDate(currentWeek.getUTCDate() - (currentWeek.getUTCDay() + 6) % 7);
    const capture = (days: number) => captureInventoryHealth(other.businessId, new Date(currentWeek.getTime() + days * 86_400_000));
    assert.equal((await capture(1)).alerts, 1);
    assert.equal((await capture(2)).alerts, 0);
    assert.equal((await capture(8)).alerts, 1);
  });

  it("projects unsold free stock at landed cost and redacts financial fields", async () => {
    const sku = await createVariant(owner.businessId, category, "Forecast SKU");
    const batch = await stock(sku, locationA, 440, 60);
    const args = [owner.businessId, sku, locationA];
    await client.query("UPDATE inventory_stock SET quantity=200 WHERE business_id=$1 AND variant_id=$2 AND location_id=$3", args);
    await client.query(`UPDATE inventory_batches SET quantity_remaining=200, expiry_date=
      (SELECT (now() AT TIME ZONE timezone)::date + 10 FROM businesses WHERE id=$1)
      WHERE business_id=$1 AND id=$2`, [owner.businessId, batch]);
    for (let day = 1; day <= 30; day++) {
      const { saleId } = await sale(locationA, day, 8, "completed", "pos", sku);
      await client.query(`INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,reference_id,created_at)
        SELECT $1,$2,$3,8,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM sales WHERE id=$4`, [...args, saleId]);
    }
    const url = `${path}/insights?locationId=${locationA}&view=expiry`;
    const read = async (who: typeof staff, suffix = "") => {
      const response = await get(who, url + suffix);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.data.rows.find((row: { id: number }) => row.id === batch);
    };
    const row = await read(owner);
    assert.equal(row.dailyDemand, 8, JSON.stringify(row));
    assert.equal(row.expected, 80);
    assert.equal(row.unsold, 120);
    assert.equal(row.projectedLoss, "7200.00");
    assert.equal(row.revenueAtRisk, "24000.00");
    assert.equal(row.coverageDays, 25);
    assert.equal(row.requiredDaily, 20);
    assert.equal(row.riskScore, 62);
    assert.equal((await read(owner, "&urgencyWeight=15")).riskScore, 61);
    assert.equal((await get(owner, url + "&urgencyWeight=101")).status, 400);
    const limited = await read(staff);
    assert.equal(limited.projectedLoss, null);
    assert.equal(limited.knownCost, null);
    assert.equal(limited.revenueAtRisk, null);
    assert.equal(limited.costMicros, undefined);
  });

});
