import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { db, pool } from "../db/schema/index.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { runForecastJob } from "../modules/demandAnalytics/forecastJobs.service.js";
import { persistForecastAlerts, readJobLocations, type ForecastAlert } from "../modules/demandAnalytics/forecastJobs.store.js";
import { forecastSlot } from "../modules/demandAnalytics/forecastJobs.rules.js";
import { calendarDay } from "../modules/demandAnalytics/forecastPlanning.calculations.js";
import { listNotifications } from "../services/notifications.js";
import { createOwnerCtx, authHeaders, getJson, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const path = "/api/inventory-intelligence/forecast-jobs";

describe("Forecast scheduling and notifications", { skip: !enabled }, () => {
  const pgClient = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let staff: OwnerCtx;
  let branch: number;
  let otherBranch: number;
  let variant: number;
  let supplier: number;
  let late: number;
  const headers = (locationId = branch) => ({ "X-Location-Id": String(locationId) });
  async function insertId(query: string, parameters: unknown[]) {
    return (await pgClient.query<{ id: number }>(query, parameters)).rows[0]!.id;
  }
  async function purchase(status: string, response: string, ordered: number, received: number, cancelled = 0) {
    const id = await insertId(`INSERT INTO purchases(business_id,location_id,supplier_id,status,supplier_response_status,expected_delivery_date)
      VALUES($1,$2,$3,$4,$5,(now() AT TIME ZONE 'Asia/Dhaka')::date-2) RETURNING id`, [owner.businessId, branch, supplier, status, response]);
    const item = await insertId(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,cancelled_quantity,unit_cost)
      VALUES($1,$2,$3,$4,$5,$6,10) RETURNING id`, [owner.businessId, id, variant, ordered, received, cancelled]);
    return { id, item };
  }

  before(async () => {
    await pgClient.connect();
    const target = await pgClient.query<{ name: string }>("SELECT current_database() AS name");
    assert.match(target.rows[0]?.name ?? "", /^(ezpos_test|ezpos_phase7_[a-f0-9]+)$/);
    await pgClient.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Forecast jobs fixture");
    branch = (await pgClient.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    otherBranch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Other branch') RETURNING id", [owner.businessId]);
    staff = { ...(await createOwnerCtx(server.baseUrl, "Forecast reader fixture")), businessId: owner.businessId };
    const role = await insertId("INSERT INTO roles(business_id,name,slug) VALUES($1,'Inventory reader','inventory-reader') RETURNING id", [owner.businessId]);
    await pgClient.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='reports.inventory.view'", [role]);
    await pgClient.query("INSERT INTO business_memberships(business_id,user_id,role_id) VALUES($1,$2,$3)", [owner.businessId, staff.userId, role]);
    await pgClient.query("INSERT INTO user_location_assignments(business_id,user_id,location_id) VALUES($1,$2,$3)", [owner.businessId, staff.userId, branch]);
    const product = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,'Forecast tea','active') RETURNING id", [owner.businessId]);
    variant = await insertId("INSERT INTO product_variants(business_id,product_id,sku,status,selling_price) VALUES($1,$2,'TEA','active',30) RETURNING id", [owner.businessId, product]);
    const locationAndItem = [owner.businessId, branch, variant];
    await pgClient.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,15)", locationAndItem);
    await pgClient.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES($1,$2,$3,15,15,10,'forecast fixture')`, locationAndItem);
    await pgClient.query(`INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,created_at)
      VALUES($1,$2,$3,415,'adjustment','product_opening',((now() AT TIME ZONE 'Asia/Dhaka')::date - 41 + time '12:00')
        AT TIME ZONE 'Asia/Dhaka' AT TIME ZONE 'UTC')`, locationAndItem);
    await pgClient.query(`
      WITH seeded AS (INSERT INTO sales(business_id,location_id,status,channel,created_at)
        SELECT $1,$2,'completed','pos',((now() AT TIME ZONE 'Asia/Dhaka')::date - day + time '12:00') AT TIME ZONE 'Asia/Dhaka'
        FROM generate_series(1,40) day RETURNING id,created_at),
      lines AS (INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
        SELECT $1,id,$3,10,30,10,300 FROM seeded)
      INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,reference_id,created_at)
      SELECT $1,$2,$3,10,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM seeded`, locationAndItem);
    supplier = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Tea supplier','active') RETURNING id", [owner.businessId]);
    await pgClient.query("INSERT INTO supplier_lead_times(business_id,supplier_id,variant_id,lead_time_days) VALUES($1,$2,$3,4)",
      [owner.businessId, supplier, variant]);
    const pending = await purchase("partially_received", "accepted", 50, 5);
    late = pending.id;
    await pgClient.query(`INSERT INTO purchase_receiving_records (business_id,purchase_id,purchase_item_id,variant_id,location_id,
      delivered_quantity,accepted_quantity,unit_cost,received_by_user_id,created_at)
      VALUES($1,$2,$3,$4,$5,5,5,10,$6,now()-INTERVAL '3 days')`, [owner.businessId, pending.id, pending.item, variant, branch, owner.userId]);
    await purchase("ordered", "awaiting_response", 50, 0);
    await purchase("ordered", "rejected", 50, 0);
    await purchase("ordered", "accepted", 10, 0, 10);
  });

  after(async () => {
    await server?.close();
    await pgClient.end();
  });

  it("runs once per slot under concurrent workers, generates all alerts and summaries, and reuses the scheduled forecast", async () => {
    const prior = calendarDay(forecastSlot(new Date(), "Asia/Dhaka").week, -1);
    await pgClient.query(`INSERT INTO audit_log (business_id,location_id,action,entity_type,request_id,metadata,after_state,created_at)
      VALUES ($1,$2,'forecast_job.completed','forecast_refresh','prior-week',
        jsonb_build_object('source','scheduled','slot',$3::text,'attempt',1),
        '{"scanned":15,"forecasted":13,"stockouts":8,"replenishment":4,"supplierDelays":2}'::jsonb,$4::date)`,
    [owner.businessId, branch, `${prior}T06`, prior]);
    // Each job may acquire only its own lock connection. Nested checkouts
    // leave both workers blocked if the pool has just two free slots.
    let acquired = 0;
    const record = () => { acquired++; };
    pool.on("acquire", record);
    try {
      const outcomes = await Promise.all([runForecastJob(owner.businessId, branch), runForecastJob(owner.businessId, branch)]);
      assert.deepEqual(outcomes.sort(), ["busy", "completed"]);
      assert.equal(acquired, 2);
    } finally {
      pool.off("acquire", record);
    }
    assert.equal(await runForecastJob(owner.businessId, branch), "not_due");
    const monitor = await getJson(server.baseUrl, owner, path, headers());
    assert.equal(monitor.status, 200, JSON.stringify(monitor.body));
    assert.equal(monitor.body.data.history[0].status, "completed");
    assert.deepEqual(monitor.body.data.history[0].counts, { scanned: 1, forecasted: 1, stockouts: 1, replenishment: 1, supplierDelays: 1 });
    const alerts = monitor.body.data.alerts;
    assert.equal(alerts.find((alert: { kind: string }) => alert.kind === "forecast_supplier_delay").subject, String(late));
    const live = await getJson(server.baseUrl, owner, `/api/inventory-intelligence/variants/${variant}/demand?window=30&horizon=30`, headers());
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.data.forecast.selected.horizonUnits, 300);
    assert.ok(Date.parse(live.body.data.forecastRefreshedAt) <= Date.parse(monitor.body.data.lastCompletedAt));
    const batch = await postJson(server.baseUrl, owner, "/api/inventory-intelligence/forecast-summary?window=30&horizon=30",
      { variantIds: [variant] }, headers());
    assert.equal(batch.status, 200, JSON.stringify(batch.body));
    assert.equal(batch.body.data[0].forecastRefreshedAt, live.body.data.forecastRefreshedAt);
    const list = await getJson(server.baseUrl, owner, "/api/notifications", headers());
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.data.filter((row: { kind: string }) => row.kind.startsWith("forecast_"))
      .map((row: { kind: string }) => row.kind).sort(),
    ["forecast_daily_summary", "forecast_replenishment", "forecast_stockout", "forecast_supplier_delay", "forecast_weekly_summary"]);
    const weekly = list.body.data.find(({ kind }: { kind: string }) => kind === "forecast_weekly_summary");
    assert.match(weekly.body, /1 day measured.*8 for stockout risk, 4 for replenishment, and 2 for late orders/);
  });

  it("keeps unchanged alerts quiet across job runs and resolves an overdue order after full cancellation", async () => {
    await pgClient.query("UPDATE purchase_items SET cancelled_quantity=45 WHERE business_id=$1 AND purchase_id=$2", [owner.businessId, late]);
    const refresh = await postJson(server.baseUrl, owner, path + "/refresh", {}, headers());
    assert.equal(refresh.status, 200, JSON.stringify(refresh.body));
    const second = await postJson(server.baseUrl, owner, path + "/refresh", {}, headers());
    assert.equal(second.status, 409);
    const active = (await getJson(server.baseUrl, owner, path, headers())).body.data;
    assert.deepEqual(active.alerts.map((alert: { kind: string }) => alert.kind).sort(), ["forecast_replenishment", "forecast_stockout"]);
    const totals = await pgClient.query("SELECT kind, count(*)::int AS count FROM notifications WHERE business_id=$1 AND kind LIKE 'forecast_%' GROUP BY kind",
      [owner.businessId]);
    assert.equal(totals.rows.length, 5);
    assert.ok(totals.rows.every(({ count }) => count === 1));
  });

  it("scopes notifications and run details to location and permissions, and preserves existing health settings", async () => {
    const denied = await getJson(server.baseUrl, staff, path, headers(otherBranch));
    assert.equal(denied.status, 403);
    const scoped = await getJson(server.baseUrl, staff, path, headers());
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.data.history[0].counts.supplierDelays, null);
    assert.deepEqual(scoped.body.data.alerts.map((row: { kind: string }) => row.kind), ["forecast_stockout"]);
    const notices = await listNotifications(owner.businessId, staff.userId, 50, { locations: [branch], cost: false, transfer: false, purchase: false });
    assert.deepEqual(notices.filter(({ kind }) => kind.startsWith("forecast")).map(({ kind }) => kind), ["forecast_stockout"]);
    const unavailable = await listNotifications(owner.businessId, staff.userId, 50, { locations: [otherBranch], cost: false, transfer: false, purchase: true });
    assert.equal(unavailable.filter(({ kind }) => kind.startsWith("forecast")).length, 0);
    assert.equal((await postJson(server.baseUrl, staff, path + "/refresh", {}, headers())).status, 403);
    const updated = await fetch(server.baseUrl + path + "/settings", {
      method: "PUT", headers: authHeaders(owner, headers()), body: JSON.stringify({ ...scoped.body.data.settings, enabled: false }),
    });
    assert.equal(updated.status, 200);
    const health = await getJson(server.baseUrl, owner, "/api/inventory-health/alert-settings", headers());
    assert.equal(health.status, 200);
    assert.ok(health.body.data.coverageDays);
    assert.equal("forecastJobs" in health.body.data, false);
    assert.equal(await runForecastJob(owner.businessId, branch), "disabled");
  });

  it("uses durable fingerprints and a cooldown when a resolved condition recurs", async () => {
    const scope = (await readJobLocations(owner.businessId, branch))[0]!;
    const alert: ForecastAlert = { kind: "forecast_stockout", subject: "900", title: "Test variant",
      detail: "Projected shortage", fingerprint: "near", severity: "warning" };
    const at = Date.now();
    const update = (offset: number, values: ForecastAlert[]) => db.transaction((tx) =>
      persistForecastAlerts(tx, scope, values, [], new Date(at + offset * 3_600_000), `test-${offset}`));
    assert.equal(await update(0, [alert]), 1);
    assert.equal(await update(30, [alert]), 0);
    assert.equal(await update(31, []), 0);
    assert.equal(await update(32, [alert]), 1);
  });
});
