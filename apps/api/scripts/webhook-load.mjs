// Local disposable DB only. Run after webhooks.integration.test.ts using node --import tsx.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { pool } from "../src/db/schema/index.js";
import { encryptSecret, decryptSecret } from "../src/utils/encryption.js";
import { processWebhookDeliveries } from "../src/modules/webhooks/webhookDelivery.service.js";
import { recoverDeliveries } from "../src/modules/webhooks/webhookEndpoints.controller.js";
const restoring = process.argv.includes("--restore");
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, restoring ? "/ezpos_restore" : "/ezpos_test");
assert.equal(process.env.INTEGRATION_TESTS, "1");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.WEBHOOK_LOAD_LAB, "disposable");
const q = (s, p = []) => pool.query(s, p).then((r) => r.rows);
assert.equal((await q("select current_database() db"))[0].db, url.pathname.slice(1));
const token = process.env.WEBHOOK_LAB_ID;
assert.match(token, /^[a-f0-9]{32}$/);
const key = "lab-" + token;
let current = 0,
  peak = 0;
const ids = new Set(),
  errors = [];
const server = createServer(async (req, res) => {
  current++;
  peak = Math.max(peak, current);
  let body = "";
  for await (const piece of req) body += piece;
  if (req.url === "/pulse") await new Promise((r) => setTimeout(r, 150));
  else {
    const expected = "sha256=" + createHmac("sha256", key).update(body).digest("hex");
    const payload = JSON.parse(body);
    if (
      req.headers["x-ezpos-signature"] !== expected ||
      ids.has(payload.id) ||
      !payload.id.startsWith(token)
    )
      errors.push("invalid or duplicate");
    ids.add(payload.id);
  }
  current--;
  res.writeHead(204);
  res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const dest = "http://127.0.0.1:" + server.address().port;
const start = performance.now();
const elapsed = () => Math.round(performance.now() - start);
const stats = {};
try {
  const seed = (
    await q(
      "select b.created_by_user_id actor,s.plan_id plan from businesses b join subscriptions s on s.business_id=b.id where b.name='Health' order by b.id desc limit 1",
    )
  )[0];
  assert.ok(seed);
  // Never allow a restore drill to send to an existing URL.
  assert.equal(
    (
      await q(
        "select id from webhook_deliveries where status='pending' and event_id not like $1 limit 1",
        [token + "%"],
      )
    ).length,
    0,
    "Dedicated idle lab required",
  );
  if (restoring) {
    const [row] = await q(
      'select id,"secretEncrypted" from webhook_endpoints where name=$1 order by id limit 1',
      [token],
    );
    assert.equal(decryptSecret(row.secretEncrypted), key);
    await q("update webhook_endpoints set url=$1 where id=$2", [dest, row.id]);
    assert.equal((await q("select id from webhook_deliveries where status='pending'")).length, 1);
    await processWebhookDeliveries();
    assert.equal(ids.size, 1);
    assert.equal(errors.length, 0);
    console.log("Verified restored key and pending event on isolated loopback");
  } else {
    await Promise.all(Array.from({ length: 125 }, () => fetch(dest + "/pulse", { method: "POST" })));
    stats.directReceiverPeak = peak;
    peak = 0;
    await q(
      `with b as (
 insert into businesses(name,slug,mode,created_by_user_id) select $1::text,$1::text||'-'||i,'omnichannel',$2 from generate_series(1,100)i returning id),
 s as (insert into subscriptions(business_id,plan_id,status,starts_at,current_period_start,current_period_end) select id,$3,'trialing',now(),now(),now()+interval '3 days' from b)
 insert into webhook_endpoints(business_id,name,url,events,"secretEncrypted") select id,$1,$4,array['order.created','inventory.updated'],$5 from b cross join generate_series(1,10)`,
      [token, seed.actor, seed.plan, dest, encryptSecret(key)],
    );
    const created = elapsed();
    const rows = await q(
      `with e as (select id,business_id from webhook_endpoints where name=$1),d as (
 insert into webhook_deliveries(business_id,endpoint_id,event,payload,status,attempts,response_status)
 select e.business_id,e.id,case when n%2=1 then 'order.created' else 'inventory.updated' end,
 jsonb_build_object('__event',jsonb_build_object('id',$1::text||'-'||e.id||'-'||n),'orderId',n,'available',n,'variantId',n),case when n<=10 then 'failed' else 'delivered' end,1,case when n<=10 then 503 else 204 end
 from e cross join generate_series(1,100) n returning id,endpoint_id,business_id,status)
 select min(id) id,endpoint_id,business_id from d where status='failed' group by business_id,endpoint_id`,
      [token],
    );
    assert.equal(rows.length, 1000);
    stats.insertMs = elapsed() - created;
    const before = elapsed();
    let n = 0;
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        while (n < rows.length) {
          const x = rows[n++];
          let ok = false;
          await recoverDeliveries(
            {
              params: { endpointId: x.endpoint_id },
              body: { action: "replay", items: [{ id: x.id, replay: 0 }] },
              user: { id: seed.actor },
              membership: { businessId: x.business_id },
            },
            {
              status() {
                return this;
              },
              json(result) {
                ok = result.success;
              },
            },
          );
          assert.ok(ok);
        }
      }),
    );
    stats.replayMs = elapsed() - before;
    const due = elapsed();
    let sweeps = 0;
    while (ids.size < 1000 && sweeps++ < 18) {
      await Promise.all(Array.from({ length: 10 }, () => processWebhookDeliveries()));
    }
    stats.drainMs = elapsed() - due;
    stats.sweeps = sweeps;
    stats.signed = ids.size;
    stats.workerPeak = peak;
    assert.equal(errors.length, 0);
    assert.equal(ids.size, 1000);
    const [counts] = await q(
      `select count(*)::int events,count(distinct endpoint_id)::int endpoints,count(distinct business_id)::int businesses,count(*) filter(where status='failed')::int remaining,count(*) filter(where status='pending')::int pending from webhook_deliveries where event_id like $1`,
      [token + "%"],
    );
    assert.deepEqual(counts, {
      events: 100000,
      endpoints: 1000,
      businesses: 100,
      remaining: 9000,
      pending: 0,
    });
    const [timing] = await q(
      `select percentile_cont(array[0.5,0.95,0.99]) within group(order by duration_ms) ms from webhook_delivery_attempts a join webhook_deliveries d on a.delivery_id=d.id where d.event_id like $1`,
      [token + "%"],
    );
    const [e] = await q(
      "select id,business_id from webhook_endpoints where name=$1 order by id limit 1",
      [token],
    );
    await q(
      `insert into webhook_deliveries(business_id,endpoint_id,event,payload) values($1,$2,'order.created',$3)`,
      [e.business_id, e.id, { __event: { id: token + "-restore" } }],
    );
    console.log(
      JSON.stringify({ ...stats, ...counts, ...timing, maxRssKiB: process.resourceUsage().maxRSS }),
    );
  }
} finally {
  server.close();
  await pool.end();
}
