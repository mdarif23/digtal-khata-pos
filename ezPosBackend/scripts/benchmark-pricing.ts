import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Client } from "pg";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname === "/ezpos_test");
const client = new Client({ connectionString: url.href });
await client.connect();
try {
  const { rows: [database] } = await client.query("select current_database() as name, inet_server_addr()::text as address");
  assert.equal(database.name, "ezpos_test");
  assert.match(database.address, /^(::1|127\.0\.0\.1)(\/|$)/);
  const { pool } = await import("../src/db/schema/index.js");
  try {
    const { createSale, quoteSaleTotals } = await import("../src/modules/sales/sales.service.js");
    const { createSalePayloadSchema } = await import("../src/modules/sales/schemas/sales.schema.js");
    const { bulkUpdatePrices } = await import("../src/modules/pricing/pricing.apply.service.js");
    const { bulkUpdateSchema } = await import("../src/modules/pricing/pricing.validation.js");
    const { getProfitabilitySummary } = await import("../src/modules/reports/onlineProfitability.service.js");
    const { runPriceScheduleSweep } = await import("../src/modules/pricing/pricing.schedules.js");

    const fixture = "pricing-bench-" + randomUUID();
    const { rows: [actor] } = await client.query(
      "insert into users (email,password_hash,full_name,is_active) values ($1,'disabled','Pricing benchmark',false) returning id", [fixture + "@example.test"]);
    const { rows: [business] } = await client.query(
      "insert into businesses (name,slug,created_by_user_id) values ('Pricing benchmark',$1,$2) returning id", [fixture, actor.id]);
    const businessId: number = business.id;
    const { rows: [location] } = await client.query(
      "insert into locations (business_id,name,status,is_default) values ($1,'Benchmark outlet','active',true) returning id", [businessId]);
    const locationId: number = location.id;
    const { rows: [product] } = await client.query(
      "insert into products (business_id,name,status,product_type,tracking_type) values ($1,'Benchmark product','active','physical','none') returning id", [businessId]);
    const { rows: variants } = await client.query<{ id: number }>(
      "insert into product_variants (business_id,product_id,sku,selling_price,status) select $1,$2,'bench-'||i,150,'active' from generate_series(1,2000) i returning id", [businessId, product.id]);
    await client.query(
      "insert into inventory_stock (business_id,location_id,variant_id,quantity) select $1,$2,id,200 from product_variants where business_id=$1", [businessId, locationId]);
    await client.query(
      "insert into inventory_batches (business_id,location_id,variant_id,batch_number,quantity_received,quantity_remaining,purchase_price) select $1,$2,id,'bench-'||id,200,200,70 from product_variants where business_id=$1", [businessId, locationId]);
    await client.query(`
      with orders as (
        insert into sales (business_id,location_id,channel,status,subtotal,discount,vat,final_total,delivery_fee)
        select $1,$2,'custom_storefront','completed',150,10,14,174,20 from generate_series(1,20000) returning id
      )
      insert into sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
      select $1,id,$3,1,150,70,150 from orders`, [businessId, locationId, variants[0]!.id]);
    const items = variants.slice(0, 20).map(({ id }) => ({ variantId: id, quantity: 2 }));
    const bulk = bulkUpdateSchema.parse({ variantIds: variants.slice(0, 500).map(({ id }) => id),
      dryRun: true, operation: { method: "percentage", value: 10 } });

    async function measure(label: string, operation: () => Promise<void>, repeats: number) {
      await operation();
      const samples = [];
      for (let i = 0; i < repeats; i++) {
        const start = performance.now();
        await operation();
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      console.log(JSON.stringify({ label, samples: repeats, medianMs: Math.round(samples[Math.floor(repeats / 2)]!),
        maxMs: Math.round(samples.at(-1)!) }));
    }

    await measure("POS checkout quote, 20 lines", async () => {
      assert.equal((await quoteSaleTotals(businessId, locationId, { items })).finalTotal, 6000);
    }, 10);
    await measure("POS cash checkout commit, 20 lines", async () => {
      const payload = createSalePayloadSchema.parse({
        items: items.map((item) => ({ ...item, unitPrice: 150, discount: null })),
        saleDate: new Date(), customerId: null, discount: null, vatPercent: null,
        payments: [{ method: "cash", amount: 6000, tendered: 6000 }], idempotencyKey: randomUUID(),
      });
      assert.equal(Number((await createSale(businessId, locationId, null, payload)).sale.finalTotal), 6000);
    }, 10);
    await measure("Bulk preview, 500 of 2,000 variants", async () => {
      assert.equal((await bulkUpdatePrices(businessId, actor.id, locationId, bulk)).rows.length, 500);
    }, 5);
    await measure("Online summary, 20,000 completed orders", async () => {
      const report = await getProfitabilitySummary(businessId, { locationId });
      assert.equal(report.netProductSales, 2_800_000);
      assert.equal(report.cogs, 1_400_000);
      assert.equal(report.grossProfit, 1_400_000);
      assert.equal(report.netContributionProfit, 1_800_000);
    }, 10);
    await client.query(`
      insert into subscriptions (business_id,plan_id,starts_at,current_period_start,current_period_end)
      select $1,id,now(),now(),now()+interval '1 day' from subscription_plans where slug='free-trial'`, [businessId]);
    await measure("Scheduled activation, 100 targets", async () => {
      await client.query("update product_variants set selling_price=150 where business_id=$1", [businessId]);
      const targets = variants.slice(0, 100).map(({ id }) => ({ variantId: id, oldPrice: 150, newPrice: 160 }));
      const { rows: [schedule] } = await client.query(`
        insert into price_schedules (business_id,starts_at,timezone,status,reason,targets)
        values ($1,now()-interval '1 minute','Asia/Dhaka','approved','Local benchmark',$2::jsonb) returning id`,
      [businessId, JSON.stringify(targets)]);
      await runPriceScheduleSweep();
      const { rows: [result] } = await client.query("select status,result from price_schedules where id=$1", [schedule.id]);
      assert.equal(result.status, "applied", JSON.stringify(result));
      assert.equal(result.result.changed, 100);
    }, 5);
  } finally {
    await pool.end();
  }
} finally {
  await client.end();
}
