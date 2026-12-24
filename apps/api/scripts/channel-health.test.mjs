import { it } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { channelHealth } from "./channel-health.mjs";

it("requires this Dhaka cycle, current hook evidence and a healthy queue", async () => {
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(process.env.INTEGRATION_TESTS, "1");
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/ezpos_test");
  assert.equal(url.search, "");
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(`
      SET LOCAL search_path TO pg_temp, pg_catalog;
      CREATE TEMP TABLE integrations AS SELECT 1 id, 2 business_id, 'woocommerce'::text platform,
        now()-interval '48 hours' verified_at, ARRAY[10,11] hook_ids, 'connected'::text status;
      CREATE TEMP TABLE integration_credentials AS SELECT 1 integration_id, 2 business_id;
      CREATE TEMP TABLE channel_policies (integration_id int, checkout jsonb);
      CREATE TEMP TABLE payment_provider_configs (business_id int, provider text, enabled boolean, mode text);
      CREATE TEMP TABLE integration_sync_jobs (integration_id int, status text, updated_at timestamptz,
        lease_until timestamptz, next_attempt_at timestamptz);
      CREATE TEMP TABLE channel_reconciliation_runs AS SELECT 1 integration_id, 2 business_id,
        ((now() AT TIME ZONE 'Asia/Dhaka') - interval '2 hours')::date business_day,
        'passed'::text status, now() started_at, now() completed_at;
    `);
    const check = () => channelHealth(db, "sandbox");
    const clean = {
      connected: 1,
      incomplete_woo: 0,
      missing_merchant: 0,
      missing_clean_nightly: 0,
      queue_review: 0,
    };
    assert.deepEqual(await check(), clean);
    await db.query(
      "UPDATE channel_reconciliation_runs SET business_day=business_day-1,completed_at=now()-interval '24 hours'",
    );
    assert.equal((await check()).missing_clean_nightly, 1);
    await db.query(`INSERT INTO channel_reconciliation_runs
      SELECT 1,2,business_day+1,'review',now(),now() FROM channel_reconciliation_runs`);
    assert.equal((await check()).missing_clean_nightly, 1);
    await db.query(
      "UPDATE channel_reconciliation_runs SET status='passed',started_at=now()-interval '1 hour'; UPDATE integrations SET verified_at=now()",
    );
    assert.equal((await check()).missing_clean_nightly, 1);
    await db.query(
      "UPDATE channel_reconciliation_runs SET started_at=now(); UPDATE integrations SET hook_ids=ARRAY[10,10]",
    );
    assert.equal((await check()).incomplete_woo, 1);
    await db.query(`UPDATE integrations SET hook_ids=ARRAY[10,11];
      INSERT INTO integration_sync_jobs VALUES (1,'running',now()-interval '8 minutes',NULL,NULL),
        (1,'running',now(),NULL,NULL),(1,'running',now(),now()-interval '1 minute',NULL),
        (1,'queued',now(),NULL,now()-interval '11 minutes')`);
    assert.deepEqual(await check(), { ...clean, queue_review: 3 });
    await db.query("UPDATE integration_sync_jobs SET status='succeeded'");
    assert.deepEqual(await check(), clean);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
