import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createOwnerCtx, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const path = "/api/inventory-intelligence/purchase-plans";

describe("Inventory Intelligence purchase planning", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let branch: number;
  let otherBranch: number;
  let quick: number;
  let slow: number;
  let first: number;
  let second: number;
  const header = (locationId = branch) => ({ "X-Location-Id": String(locationId) });

  async function insertId(statement: string, values: unknown[]) {
    return (await client.query<{ id: number }>(statement, values)).rows[0]!.id;
  }

  async function variant(name: string, stock: number) {
    const productId = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,$2,'active') RETURNING id", [owner.businessId, name]);
    const id = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,$3,30,'active') RETURNING id",
      [owner.businessId, productId, name]);
    const values = [owner.businessId, branch, id, stock];
    await client.query("INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,$4)", values);
    await client.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,quantity_received,quantity_remaining,purchase_price,batch_number)
      VALUES($1,$2,$3,$4,$4,10,'planning fixture')`, values);
    await client.query(`INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,created_at)
      VALUES($1,$2,$3,$4::float8+400,'adjustment','product_opening',current_date - 41 + time '12:00')`, values);
    await client.query(`
      WITH seeded AS (
        INSERT INTO sales(business_id,location_id,status,channel,created_at)
        SELECT $1,$2,'completed','pos',(current_date - day + time '12:00') AT TIME ZONE 'Asia/Dhaka'
        FROM generate_series(1,40) day RETURNING id,created_at
      ), lines AS (
        INSERT INTO sale_items(business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
        SELECT $1,id,$3,10,30,10,300 FROM seeded
      )
      INSERT INTO inventory_movements(business_id,location_id,variant_id,quantity,movement_type,reference_type,reference_id,created_at)
      SELECT $1,$2,$3,10,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM seeded`, values.slice(0, 3));
    for (const [supplier, days, price] of [[quick, 2, 12], [slow, 10, 10]] as const) {
      await client.query("INSERT INTO supplier_lead_times(business_id,supplier_id,variant_id,lead_time_days) VALUES($1,$2,$3,$4)",
        [owner.businessId, supplier, id, days]);
      await client.query(`INSERT INTO price_observations(business_id,variant_id,supplier_id,quoted_price,observation_date,created_by_user_id)
        VALUES($1,$2,$3,$4,(now() AT TIME ZONE 'Asia/Dhaka')::date-1,$5)`, [owner.businessId, id, supplier, price, owner.userId]);
    }
    return id;
  }

  before(async () => {
    await client.connect();
    const target = await client.query<{ name: string }>("SELECT current_database() AS name");
    assert.match(target.rows[0]?.name ?? "", /^(ezpos_test|ezpos_phase5_[a-f0-9]+)$/);
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Planning test business");
    branch = (await client.query<{ id: number }>("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    otherBranch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Other branch') RETURNING id", [owner.businessId]);
    quick = await insertId(`INSERT INTO suppliers(business_id,name,status,order_settings_enabled,minimum_order_value)
      VALUES($1,'Fast supplier','active',true,500) RETURNING id`, [owner.businessId]);
    slow = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Slow supplier','active') RETURNING id", [owner.businessId]);
    first = await variant("Tea", 40);
    second = await variant("Coffee", 70);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  async function countOrders() {
    return (await client.query<{ count: number }>("SELECT count(*)::int FROM purchases WHERE business_id=$1", [owner.businessId])).rows[0]!.count;
  }
  const post = (name: string, input: unknown, locationId = branch) =>
    postJson(server.baseUrl, owner, path + name, input, header(locationId));

  it("compares the faster supplier with a cheaper quote and respects a merchandise budget", async () => {
    const result = await post("/compare", { variantIds: [first, second], budget: 1600 });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const tested = result.body.data.variants[0];
    assert.equal(tested.recommendedSupplierId, quick);
    assert.equal(tested.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === slow).unitPrice, 10);
    assert.equal(tested.alternatives.find(({ supplierId }: { supplierId: number }) => supplierId === quick).priceSource, "observed_quote");
    const budget = result.body.data.scenarios.find(({ name }: { name: string }) => name === "budget");
    assert.equal(budget.total, 1440);
    assert.equal(budget.remainingBudget, 160);
    assert.deepEqual(budget.deferredVariantIds, [second]);
    assert.equal(await countOrders(), 0);
  });

  it("rejects changed evidence, unsigned approval, the wrong branch, and drafts over budget", async () => {
    const line = { variantId: first, supplierId: quick };
    const overBudget = await post("/preview", { lines: [line], budget: 100 });
    assert.equal(overBudget.status, 400);
    const draft = await post("/preview", { lines: [line], budget: 1500 });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const draftToken = draft.body.data.draftToken;
    assert.equal(await countOrders(), 0);
    assert.equal((await post("/approve", { draftToken, approve: false })).status, 400);
    assert.equal((await post("/approve", { draftToken, approve: true }, otherBranch)).status, 404);
    await client.query("UPDATE price_observations SET quoted_price=12.01 WHERE business_id=$1 AND supplier_id=$2 AND variant_id=$3",
      [owner.businessId, quick, first]);
    const rejected = await post("/approve", { draftToken, approve: true });
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(await countOrders(), 0);
  });

  it("creates a grouped, unsent PO once under concurrent approval and replays its result", async () => {
    const review = await post("/preview", {
      lines: [{ variantId: first, supplierId: quick, unitPrice: 12 }, { variantId: second, supplierId: quick }],
      budget: 2700,
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.data.total, 2520);
    assert.equal(await countOrders(), 0);
    const body = { draftToken: review.body.data.draftToken, approve: true };
    const results = await Promise.all([post("/approve", body), post("/approve", body)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201], JSON.stringify(results));
    assert.equal(await countOrders(), 1);
    assert.deepEqual(results[0]!.body.data.purchases, results[1]!.body.data.purchases);
    const purchaseId = results[0]!.body.data.purchases[0].id;
    const state = await client.query(`SELECT p.status, p.location_id, p.expected_delivery_date::text AS eta,
      p.total_amount::float8 AS total, p.paid_amount::float8 AS paid,
      (SELECT count(*)::int FROM purchase_communications c WHERE c.business_id=p.business_id AND c.purchase_id=p.id) AS sent,
      (SELECT count(*)::int FROM purchase_items i WHERE i.business_id=p.business_id AND i.purchase_id=p.id) AS lines,
      (SELECT COALESCE(sum(i.received_quantity),0)::float8 FROM purchase_items i WHERE i.business_id=p.business_id AND i.purchase_id=p.id) AS received
      FROM purchases p WHERE p.id=$1 AND p.business_id=$2`, [purchaseId, owner.businessId]);
    assert.deepEqual({ ...state.rows[0], eta: Boolean(state.rows[0]?.eta) },
      { status: "ordered", location_id: branch, eta: true, total: 2520, paid: 0, sent: 0, lines: 2, received: 0 });
    const audit = await client.query("SELECT count(*)::int AS count FROM audit_log WHERE action='purchase_plan.approved' AND business_id=$1", [owner.businessId]);
    assert.equal(audit.rows[0]?.count, 1);
    assert.equal((await post("/approve", body)).body.data.replayed, true);
    assert.equal((await post("/preview", { lines: [{ variantId: first, supplierId: quick }] })).status, 400);
  });
});
