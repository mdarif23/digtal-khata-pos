// Run "prepare", restart only the disposable cluster, then run "verify" with the
// printed integration ID. Each invocation runs in its own worker process.
import assert from "node:assert/strict";
import pg from "pg";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { scheduleNightly } from "../src/modules/integrations/nightly.ts";
import { processSyncJobs } from "../src/modules/integrations/integrations.service.ts";
import { buildApp } from "../src/app.ts";
import { createOwnerCtx } from "../src/test/helpers/fixtures.ts";
import { ensureRbacSeed } from "../src/rbac/seed.ts";

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/ezpos_test");
assert.equal(url.search, "");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.INTEGRATION_TESTS, "1");
assert.equal(process.env.PAYMENT_PROVIDER, "mock");
const client = new pg.Client({ connectionString: url.href });
await client.connect();
assert.equal((await client.query("SELECT current_database() AS db")).rows[0].db, "ezpos_test");
const name = "Synthetic nightly restart";
const [mode, input] = process.argv.slice(2);
let ok = false;
try {
  if (mode === "prepare") {
    await ensureRbacSeed();
    const server = buildApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const ctx = await createOwnerCtx("http://127.0.0.1:" + server.address().port, name);
      await client.query("UPDATE businesses SET mode='omnichannel' WHERE id=$1", [ctx.businessId]);
      const site = (
        await client.query(
          `INSERT INTO integrations (business_id,platform,status,name,location_id)
        SELECT business_id,'custom_storefront','connected',$1,id FROM locations
        WHERE business_id=$2 AND is_default RETURNING id`,
          [name, ctx.businessId],
        )
      ).rows[0].id;
      const now = new Date();
      const queued = await Promise.all([scheduleNightly(now, site), scheduleNightly(now, site)]);
      assert.equal(queued[0] + queued[1], 1);
      const lease = await client.query(
        `UPDATE integration_sync_jobs SET status='running',lease_id=$2,
        lease_until=now()-interval '1 minute',updated_at=now()-interval '2 minutes'
        WHERE integration_id=$1 AND job_type='nightly_check' RETURNING id`,
        [site, randomUUID()],
      );
      assert.equal(lease.rowCount, 1);
      console.log("SITE=" + site);
    } finally {
      server.close();
    }
  } else {
    assert.equal(mode, "verify");
    const site = Number(input);
    assert.ok(Number.isSafeInteger(site) && site > 0);
    const row = await client.query(
      "SELECT business_id FROM integrations WHERE id=$1 AND name=$2 AND platform='custom_storefront'",
      [site, name],
    );
    assert.equal(row.rowCount, 1);
    const run = () => processSyncJobs(new Date(), "nightly", site);
    await Promise.all([run(), run()]);
    await run();
    const records = await client.query(
      `SELECT status,summary,started_at,completed_at FROM channel_reconciliation_runs
      WHERE integration_id=$1`,
      [site],
    );
    assert.equal(records.rowCount, 1);
    const result = records.rows[0];
    assert.equal(result.status, "passed");
    assert.equal(result.summary.issues, 0);
    assert.ok(result.completed_at >= result.started_at);
    const logs = await client.query(
      "SELECT id FROM integration_sync_logs WHERE integration_id=$1 AND job_type='nightly_check' AND status='success'",
      [site],
    );
    assert.equal(logs.rowCount, 1);
    assert.equal(await scheduleNightly(new Date(), site), 0);
    console.log("One run, one successful log, no duplicate after worker restart");
  }
  ok = true;
} catch (e) {
  console.error(e);
} finally {
  await client.end();
  process.exit(ok ? 0 : 1);
}
