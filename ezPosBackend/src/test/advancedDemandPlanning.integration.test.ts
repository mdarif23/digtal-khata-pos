import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { calendarDay } from "../modules/demandAnalytics/forecastPlanning.calculations.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, getJson, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("Advanced Inventory Intelligence", { skip: !enabled }, () => {
  const sql = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let staff: OwnerCtx;
  let branch: number;
  let source: number;
  let variant: number;
  let launch: number;
  let today: string;
  const range = "?window=30&horizon=30";
  const header = (location = branch) => ({ "X-Location-Id": String(location) });
  const path = (resource: string, variantId = variant) => `/api/inventory-intelligence/variants/${variantId}/${resource}`;
  const get = (resource: string, location = branch, variantId = variant, actor = owner) =>
    getJson(server.baseUrl, actor, path(resource, variantId) + range, header(location));
  const post = (resource: string, input: unknown, location = branch, variantId = variant, actor = owner) =>
    postJson(server.baseUrl, actor, path(resource, variantId) + range, input, header(location));
  async function insertId(text: string, params: unknown[]) {
    return (await sql.query<{ id: number }>(text, params)).rows[0]!.id;
  }
  async function createVariant(name: string) {
    const product = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,$2,'active') RETURNING id", [owner.businessId, name]);
    return insertId("INSERT INTO product_variants(business_id,product_id,sku,status,selling_price) VALUES($1,$2,$3,'active',30) RETURNING id",
      [owner.businessId, product, name]);
  }
  async function seedStock(id: number, location: number, quantity: number, daily: number) {
    const params = [owner.businessId, location, id, quantity];
    await sql.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,$4)", params);
    await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES($1,$2,$3,$4,$4,10,'advanced fixture')`, params);
    if (!daily) return;
    await sql.query(`INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,created_at)
      VALUES($1,$2,$3,$4,'adjustment','product_opening',((now() AT TIME ZONE 'Asia/Dhaka')::date - 41 + time '12:00')
        AT TIME ZONE 'Asia/Dhaka' AT TIME ZONE 'UTC')`, [owner.businessId, location, id, quantity + daily * 40]);
    await sql.query(`
      WITH seeded AS (INSERT INTO sales(business_id,location_id,status,channel,created_at)
        SELECT $1,$2,'completed','pos',((now() AT TIME ZONE 'Asia/Dhaka')::date - day + time '12:00') AT TIME ZONE 'Asia/Dhaka'
        FROM generate_series(1,40) day RETURNING id,created_at),
      lines AS (INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
        SELECT $1,id,$3,$4::int,30,10,30*$4::int FROM seeded)
      INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,reference_id,created_at)
      SELECT $1,$2,$3,$4,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM seeded`, [owner.businessId, location, id, daily]);
  }

  before(async () => {
    await sql.connect();
    const db = await sql.query<{ name: string }>("SELECT current_database() AS name");
    assert.match(db.rows[0]?.name ?? "", /^(ezpos_test|ezpos_phase6_[a-f0-9]+)$/);
    await sql.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Advanced forecast fixture");
    branch = (await sql.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    source = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Warehouse') RETURNING id", [owner.businessId]);
    today = (await sql.query<{ day: string }>("SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date::text AS day")).rows[0]!.day;
    variant = await createVariant("Advanced tea");
    launch = await createVariant("New coffee");
    await seedStock(variant, branch, 10, 5);
    await seedStock(variant, source, 200, 2);
    await seedStock(launch, branch, 1, 0);
    const demand = await insertId(`INSERT INTO product_demands(business_id,variant_id,name,normalized_key,created_by)
      VALUES($1,$2,'Advanced tea','advanced tea',$3) RETURNING id`, [owner.businessId, variant, owner.userId]);
    await sql.query(`INSERT INTO product_demand_requests(business_id,demand_id,location_id,quantity,recorded_by,interest_status)
      VALUES($1,$2,$3,30,$4,'interested'),($1,$2,$5,90,$4,'none')`, [owner.businessId, demand, branch, owner.userId, source]);
    staff = { ...(await createOwnerCtx(server.baseUrl, "Read-only forecast fixture")), businessId: owner.businessId };
    const role = await insertId("INSERT INTO roles(business_id,name,slug) VALUES($1,'Forecast reader','forecast-reader') RETURNING id", [owner.businessId]);
    await sql.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key IN ('reports.inventory.view','inventory.transfer')", [role]);
    await sql.query("INSERT INTO business_memberships(business_id,user_id,role_id) VALUES($1,$2,$3)", [owner.businessId, staff.userId, role]);
    await sql.query("INSERT INTO user_location_assignments(business_id,user_id,location_id) VALUES($1,$2,$3)", [owner.businessId, staff.userId, branch]);
  });

  after(async () => {
    await server?.close();
    await sql.end();
  });

  it("persists a dated event and an override, keeps forecasts and interest separate, and records revocation", async () => {
    const initial = await get("forecast-planning");
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.data.statisticalTotal, 150);
    assert.equal(initial.body.data.interest.recordedUnits, 30);
    assert.equal((await get("forecast-planning", branch, variant, staff)).body.data.interest, null);
    const event = { kind: "event", name: "Campaign", start: today, end: calendarDay(today, 6), value: 100,
      reason: "Campaign projection", previousStart: calendarDay(today, -9), previousEnd: calendarDay(today, -3) };
    assert.equal((await post("forecast-planning", event, branch, variant, staff)).status, 403);
    const saved = await post("forecast-planning", event);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const adjusted = await get("forecast-planning");
    assert.equal(adjusted.body.data.effectiveTotal, 185);
    assert.equal(adjusted.body.data.history[0].event.dailyUnits, 5);
    assert.equal(adjusted.body.data.history[0].closingOnHand, 20);
    const override = await post("forecast-planning", { kind: "override", mode: "manual", start: calendarDay(today, 1),
      end: calendarDay(today, 2), value: 9, reason: "Confirmed campaign volume" });
    assert.equal(override.status, 201, JSON.stringify(override.body));
    const projection = await get("replenishment");
    assert.equal(projection.status, 200, JSON.stringify(projection.body));
    assert.deepEqual(projection.body.data.projectedInventory.slice(0, 3).map(({ demand }: { demand: number }) => demand), [10, 9, 9]);
    assert.equal((await get("forecast-planning", source)).body.data.effectiveTotal, 60);
    for (const rule of (await get("forecast-planning")).body.data.rules) {
      const removed = await fetch(server.baseUrl + path(`forecast-planning/${rule.id}`) + range, { method: "DELETE", headers: authHeaders(owner, header()) });
      assert.equal(removed.status, 204);
    }
    assert.equal((await get("demand")).body.data.forecast.selected.horizonUnits, 150);
    const audit = await sql.query("SELECT action, actor_user_id, before_state, after_state FROM audit_log WHERE business_id=$1 AND action LIKE 'inventory.forecast.adjustment.%' ORDER BY id", [owner.businessId]);
    assert.equal(audit.rows.length, 4);
    assert.equal(audit.rows[0]?.actor_user_id, owner.userId);
    assert.equal(audit.rows[0]?.before_state.statisticalTotal, 150);
    assert.equal(audit.rows[1]?.after_state.effectiveTotal, 183);
  });

  it("uses a labeled launch forecast and safety stock where there is insufficient sales history", async () => {
    assert.equal((await get("demand", branch, launch)).body.data.forecast.selected, null);
    const result = await post("forecast-planning", { kind: "launch", start: today, end: calendarDay(today, 29), value: 3,
      reason: "Initial product launch", safetyUnits: 8, minimumUnits: 4, initialPurchase: 12, reviewDays: 5 }, branch, launch);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const projected = (await get("replenishment", branch, launch)).body.data;
    assert.equal(projected.forecast.selected.model.method, "launch_assumption");
    assert.equal(projected.forecast.selected.horizonUnits, 90);
    assert.equal(projected.safetyStock.units, 8);
    assert.equal(projected.recommendation.reviewDays, 5);
  });

  it("protects donor stock, rejects unassigned sources, and discloses transfer drafts separately", async () => {
    const request = { sourceIds: [source], transitDays: 1, reviewDays: 7, sourceSafetyUnits: 10, destinationSafetyUnits: 2, transferCost: 64 };
    assert.equal((await post("stock-balance", request, branch, variant, staff)).status, 403);
    const result = await post("stock-balance", request);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.need, 32);
    assert.equal(result.body.data.recommendations[0].surplus, 174);
    assert.equal(result.body.data.recommendations[0].quantity, 32);
    assert.equal(result.body.data.recommendations[0].layers.reduce(
      (total: number, layer: { quantity: number }) => total + layer.quantity, 0), 32);
    assert.equal(result.body.data.recommendations[0].costPerUnit, 2);
    const transfers = await sql.query("SELECT id FROM stock_transfers WHERE business_id=$1", [owner.businessId]);
    assert.equal(transfers.rowCount, 0);
    const transfer = await insertId(`INSERT INTO stock_transfers(business_id,transfer_number,from_location_id,to_location_id,created_by_user_id)
      VALUES($1,'TRF-ADV-1',$2,$3,$4) RETURNING id`, [owner.businessId, source, branch, owner.userId]);
    await sql.query("INSERT INTO stock_transfer_items(business_id,transfer_id,variant_id,quantity) VALUES($1,$2,$3,12)", [owner.businessId, transfer, variant]);
    const less = (await post("stock-balance", request)).body.data;
    assert.equal(less.plannedIncoming, 12);
    assert.equal(less.need, 32);
    assert.equal(less.recommendations[0].surplus, 174);
  });

  it("matches detail calculations in a bounded branch batch and strips purchasing data for inventory-only readers", async () => {
    const endpoint = "/api/inventory-intelligence/forecast-summary" + range;
    const result = await postJson(server.baseUrl, owner, endpoint, { variantIds: [variant, launch] }, header());
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const summaries = result.body.data;
    assert.deepEqual(summaries.map((row: { variantId: number }) => row.variantId).sort((a: number, b: number) => a - b), [variant, launch]);
    for (const row of summaries) {
      const detail = (await get("replenishment", branch, row.variantId)).body.data;
      assert.equal(row.forecast.selected.horizonUnits, detail.forecast.selected.horizonUnits);
      assert.deepEqual(row.plan.availability, detail.availability);
      assert.deepEqual(row.plan.stockout, detail.stockout);
      assert.equal(row.plan.recommendation.quantity, detail.recommendation.quantity);
      assert.equal("projectedInventory" in row.plan, false);
    }
    const limited = await postJson(server.baseUrl, staff, endpoint, { variantIds: [variant, 2_147_483_647] }, header());
    assert.equal(limited.status, 200);
    assert.deepEqual(limited.body.data.map((row: { variantId: number; plan: unknown }) => [row.variantId, row.plan]), [[variant, null]]);
    assert.equal((await postJson(server.baseUrl, staff, endpoint, { variantIds: [variant] }, header(source))).status, 403);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { variantIds: [variant, variant] }, header())).status, 400);
    assert.equal((await postJson(server.baseUrl, owner, endpoint, { variantIds: Array.from({ length: 26 }, (_, index) => index + 1) }, header())).status, 400);
  });
});
