// Compare local rehearsal data across a migration or restore. Never print row data.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import pg from "pg";

const target = new URL(process.env.DATABASE_URL);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.INTEGRATION_TESTS, "1");
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.search, "");
assert.ok(["/ezpos_test", "/ezpos_restore_test"].includes(target.pathname));

const client = new pg.Client({
  connectionString: target.href,
  options: "-c default_transaction_read_only=on",
});
const report = {};
await client.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  for (const table of [
    "products",
    "product_variants",
    "inventory_stock",
    "inventory_batches",
    "inventory_reservations",
    "sales",
    "sale_items",
    "sale_payments",
    "purchases",
    "purchase_items",
    "online_order_payments",
  ]) {
    const hash = createHash("sha256");
    let count = 0;
    await client.query(`DECLARE snapshot NO SCROLL CURSOR FOR
      SELECT to_jsonb(t)::text AS entry FROM public.${table} t ORDER BY id`);
    for (;;) {
      const { rows } = await client.query("FETCH 500 FROM snapshot");
      if (!rows.length) break;
      for (const { entry } of rows) hash.update(entry).update("\n");
      count += rows.length;
    }
    await client.query("CLOSE snapshot");
    assert.ok(count > 0, "Seed representative rows for " + table);
    report[table] = { count, sha256: hash.digest("hex") };
  }
  await client.query("ROLLBACK");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await client.end();
}
