// Local end-to-end harness. Start apps/website at localhost:3001. Only a disposable
// migrated wh_rehearsal DB on loopback is accepted. Use a private test TLS key and
// certificate for 127.0.0.1, trusted only for this process via NODE_EXTRA_CA_CERTS.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as httpServer } from "node:http";
import { randomUUID, createHmac } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import puppeteer from "puppeteer";

const env = process.env;
const url = new URL(env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/wh_rehearsal");
assert.equal(env.INTEGRATION_TESTS, "1");
assert.equal(env.NODE_ENV, "test");
assert.equal(env.EMAIL_PROVIDER, "none");
assert.equal(env.PAYMENT_PROVIDER, "mock");
assert.equal(env.JOBS_ENABLED, "false");
assert.ok(env.DOTENV_CONFIG_PATH && !env.DOTENV_CONFIG_OVERRIDE);
const { pool } = await import("../src/db/schema/index.js");
const { buildApp } = await import("../src/app.js");
const { processWebhookDeliveries } = await import("../src/modules/webhooks/webhookDelivery.service.js");
const { createOnlineOrder } = await import("../src/modules/commerce/orders.service.js");
const { ensureRbacSeed } = await import("../src/rbac/seed.js");
const q = async (sql, args = []) => (await pool.query(sql, args)).rows;
const log = (...args) => console.log("QA", ...args);
const [{ db, n }] = await q(
  "select current_database() db,(select count(*)::int from webhook_deliveries where status='pending') n",
);
assert.equal(db, "wh_rehearsal");
assert.equal(n, 0, "Start from a clean rehearsal copy with no pending deliveries.");
await ensureRbacSeed();
let server, receiver, browser, page, b, secret, next, prev;
const received = [],
  problems = [];
let response = 204;
const email = "webhook-" + randomUUID() + "@example.test",
  password = randomUUID() + "-Pass7!";
const site = "http://localhost:3001";
const listen = async (s) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
try {
  receiver = createServer(
    { key: readFileSync(env.WEBHOOK_TLS_KEY), cert: readFileSync(env.WEBHOOK_TLS_CERT) },
    async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const mac = (key, text) => createHmac("sha256", key).update(text).digest("hex");
      const sign = (k) => "v2=" + mac(k, req.headers["x-ezpos-sent-at"] + "." + raw);
      const data = JSON.parse(raw);
      if (
        !secret ||
        req.headers["x-ezpos-signature-v2"] !== sign(secret) ||
        req.headers["x-ezpos-signature"] !== "sha256=" + mac(secret, raw) ||
        (next && data.test && req.headers["x-ezpos-signature-next"] !== sign(next)) ||
        (prev && req.headers["x-ezpos-signature-previous"] !== sign(prev))
      ) {
        problems.push("signature mismatch");
        res.writeHead(401);
        res.end();
        return;
      }
      received.push(data);
      if (data.test)
        res.setHeader("X-Ezpos-Confirmation", mac(next ?? secret, req.headers["x-ezpos-attempt-id"]));
      res.writeHead(response);
      res.end();
    },
  );
  const endpoint = "https://127.0.0.1:" + (await listen(receiver)) + "/ezpos";
  server = httpServer(buildApp());
  const port = await listen(server);
  const base = "http://127.0.0.1:" + port;
  let token;
  const send = async (path, body, method = "POST") => {
    const r = await fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(b ? { "X-Business-Id": String(b) } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await r.json();
    if (!r.ok) throw Error(path + " " + r.status + " " + result.message);
    return result;
  };
  await send("/api/auth/register", { fullName: "Webhook QA", email, password });
  token = (await send("/api/auth/login", { email, password })).accessToken;
  b = (await send("/api/businesses", { name: "Local Webhook QA " + randomUUID().slice(0, 8) })).business
    .id;
  await send("/api/locations", { name: "Downtown" });
  await send("/api/businesses/" + b + "/mode", { mode: "omnichannel" }, "PATCH");
  await q("update users set email_verified_at=now() where email=$1", [email]);
  log("fixture created");
  browser = await puppeteer.launch({ headless: true });
  page = await browser.newPage();
  page.setDefaultTimeout(18000);
  page.setDefaultNavigationTimeout(60000);
  await page.setViewport({ width: 1380, height: 920 });
  await page.setRequestInterception(true);
  // Real portal requests go to this process's local API. Do not stub any API response.
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin === "http://localhost:3000" || u.origin === "http://127.0.0.1:3000") {
      u.port = String(port);
      u.hostname = "localhost";
      return void r.continue({ url: u.href });
    }
    if (u.origin === site || ["blob:", "data:"].includes(u.protocol)) return void r.continue();
    void r.abort();
  });
  page.on("pageerror", (e) => {
    problems.push("browser " + e.message.slice(0, 160));
  });
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400 && u.pathname.startsWith("/api/") && !u.pathname.endsWith("/refresh")) {
      log("response", r.status(), u.pathname);
      problems.push(u.pathname + " " + r.status());
    }
  });
  const visible = async (s) =>
    page
      .waitForFunction((x) => document.body.innerText.includes(x), {}, s)
      .catch(() => {
        throw Error("Expected visible text " + s);
      });
  const click = async (label, which = 0) => {
    const button = await page
      .waitForFunction(
        (text, i) =>
          Array.from(document.querySelectorAll("button,summary")).filter(
            (x) => x.offsetWidth > 0 && !x.disabled && x.innerText.trim() === text,
          )[i] || false,
        {},
        label,
        which,
      )
      .catch(() => {
        throw Error("Missing control " + label);
      });
    await button.asElement().click();
    await button.dispose();
  };
  const fits = async () =>
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "Page overflows viewport",
    );
  const visit = async (path) => {
    const r = await page.goto(site + path, { waitUntil: "domcontentloaded" });
    assert.ok(r.ok(), "Page " + path + " " + r.status());
  };
  const refresh = async () => {
    const p = page.waitForResponse((r) => r.url().endsWith("/deliveries") && r.status() === 200);
    await page.evaluate(() =>
      [...document.querySelectorAll("button")].find((x) => x.innerText.includes("Refresh"))?.click(),
    );
    await p;
  };
  const run = async () => {
    const result = await processWebhookDeliveries();
    assert.deepEqual(problems, []);
    log("worker", JSON.stringify(result));
    return result;
  };
  const key = async () => {
    await visible("I saved it");
    const s = await page.$eval('section[role="alert"] code', (el) => el.textContent);
    assert.ok(s.startsWith("ezpos_whsec_"));
    await page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(
        (el) => el.innerText.includes("Refresh") && !el.disabled,
      ),
    );
    await page.evaluate(() =>
      [...document.querySelectorAll('section[role="alert"] button')]
        .find((el) => el.innerText.trim() === "I saved it")
        .focus(),
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.body.innerText.includes("I saved it"));
    return s;
  };
  page.on("dialog", (d) => {
    if (d.type() === "confirm") void d.accept();
    else void d.dismiss();
  });
  const hydrated = page.waitForResponse(
    (r) => r.url().includes("/api/auth/refresh") && r.request().method() === "POST",
  );
  await visit("/sign-in");
  await hydrated;
  await page.waitForNetworkIdle({ idleTime: 350 });
  await page.waitForSelector("#email");
  await page.type("#email", email);
  await page.type("#password", password);
  await page.click('form button[type="submit"]');
  await page.waitForFunction(
    () => location.pathname.startsWith("/dashboard") || location.pathname.startsWith("/account"),
    { timeout: 40000 },
  );
  log("signed in through website");
  await visit("/account/webhooks");
  await visible("Connect your first website");
  await fits();
  await click("Add endpoint");
  await click("Commercial website");
  await page.waitForSelector('input[type="url"]');
  await page.type('input[maxlength="100"]', "QA orders");
  await page.type('input[type="url"]', endpoint);
  await page.select("form select", "live");
  await click("Next");
  await visible("order.created");
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("fieldset label input")) {
      if (
        el.checked &&
        !el.closest("legend") &&
        !el.closest("label").innerText.includes("order.created")
      )
        el.click();
    }
  });
  await click("Next");
  await click("Create and show secret");
  secret = await key();
  await visible("Send test event");
  await click("Send test event");
  await click("Cancel pending");
  await visible("Test · cancelled");
  assert.equal((await run()).delivered, 0);
  const bizPath = "/api/businesses/" + b;
  const review = (await send(bizPath + "/operations", undefined, "GET")).operations.channels.impact;
  await send(bizPath + "/mode", { mode: "physical_only", revision: review.revision }, "PATCH");
  await visit("/account/webhooks");
  await visible("Choose an online mode first.");
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll("button")].every(
        (x) => !["Add endpoint", "Resume", "Send test event"].includes(x.innerText.trim()) || x.disabled,
      ),
    ),
  );
  await send(bizPath + "/mode", { mode: "omnichannel" }, "PATCH");
  await visit("/account/webhooks");
  await click("Resume");
  await visible("Waiting for verification");
  assert.ok(!(await page.evaluate(() => document.body.innerText.includes("Activate endpoint"))));
  log("cancelled pending sample and verified physical-only pause, resume and activation gate");
  await click("Send test event");
  await visible("Cancel pending");
  assert.equal((await run()).delivered, 1);
  await visible("Activate endpoint");
  await click("Activate endpoint");
  await visible("Pause");
  assert.equal(received[0].test, true);
  log("verified signed test and activated");
  const [hook] = await q("select id,events,status from webhook_endpoints where business_id=$1", [b]);
  assert.equal(hook.status, "active");
  assert.deepEqual(hook.events, ["order.created"]);
  const [{ id: location }] = await q(
    "select id from locations where business_id=$1 and is_default=true",
    [b],
  );
  const [{ id: product }] = await q(
    "insert into products(business_id,name,product_type,tracking_type,status) values ($1,'QA shirt','physical','batch','active') returning id",
    [b],
  );
  const [{ id: variantId }] = await q(
    "insert into product_variants(business_id,product_id,sku,selling_price,is_default,status) values ($1,$2,$3,150,true,'active') returning id",
    [b, product, "WH-" + b],
  );
  await q(
    "insert into inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity) values($1,$2,$3,10,0)",
    [b, variantId, location],
  );
  await q(
    "insert into inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) values($1,$2,$3,'QA',90,10,10)",
    [b, variantId, location],
  );
  const order = () =>
    createOnlineOrder({
      businessId: b,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: null,
      locationId: null,
      customer: { name: "Local sample" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: randomUUID(),
    });
  const created = await order();
  response = 503;
  for (let i = 0; i < 5; i++) {
    const sweep = await processWebhookDeliveries(new Date(Date.now() + i * 3600000));
    assert.equal(sweep.failed, 1);
  }
  log("failed five attempts");
  assert.equal(received.length, 6);
  const live = received[1];
  assert.equal(live.test, false);
  assert.equal(live.data.orderId, created.saleId);
  assert.equal(live.source.channel, "custom_storefront");
  assert.ok(received.slice(1).every((x) => x.id === live.id));
  await refresh();
  await visible("HTTP 503");
  await visible("5 attempts");
  const [delivery] = await q("select id from webhook_deliveries where business_id=$1 and event_id=$2", [
    b,
    live.id,
  ]);
  await click("#" + delivery.id + " · order.created");
  await visible(live.id);
  await visible("X-Ezpos-Event");
  await click("Filters");
  await page.select('select[name="status"]', "failed");
  await page.type('input[name="eventId"]', live.id);
  await click("Apply");
  await page.waitForFunction(() => !document.body.innerText.includes("HTTP 204"));
  await page.waitForSelector('input[aria-label^="Replay #"]', { visible: true });
  await page.click('input[aria-label^="Replay #"]');
  await click("Review and replay (1)");
  await visible("Replay queued");
  response = 204;
  assert.equal((await run()).delivered, 1);
  assert.equal(received.at(-1).id, live.id);
  assert.equal((await q("select count(*)::int n from sales where business_id=$1", [b]))[0].n, 1);
  await click("Clear");
  await refresh();
  await visible("Live · delivered");
  await click("Live performance & alerts");
  await visible("HTTP availability");
  await page.select('select[name="digest"]', "weekly");
  await click("Save alerts");
  await visible("Alert preferences saved");
  await click("Recent activity");
  await visible("webhook.replay");
  await visible("webhook.monitor");
  await page.waitForFunction(() => document.querySelector('select[name="digest"]')?.value === "weekly");
  log("replayed the same live event with one sale, checked filters, stats, settings and audit");
  await click("Edit settings");
  await page.click('input[maxlength="100"]', { clickCount: 3 });
  await page.keyboard.type("Orders verified");
  await click("Next");
  await click("Next");
  await click("Save");
  await visible("Orders verified");
  await click("Pause");
  await visible("Resume");
  await order();
  assert.equal((await run()).delivered, 0);
  await click("Resume");
  await visible("Pause");
  await click("Signing keys · v1");
  await click("Generate next key");
  next = await key();
  await click("Send test event");
  await visible("Cancel pending");
  assert.equal((await run()).delivered, 1);
  await refresh();
  await click("Promote verified key");
  prev = secret;
  secret = next;
  next = undefined;
  await visible("Signing keys · v2");
  await order();
  assert.equal((await run()).delivered, 1);
  assert.equal(received.at(-1).test, false);
  await click("Retire previous key");
  await page.waitForFunction(() => !document.body.innerText.includes("Retire previous key"));
  prev = undefined;
  log("editing, pause, resume, staged key promotion and dual signing passed");
  await page.setViewport({ width: 360, height: 820, isMobile: true });
  await visible("Orders verified");
  await fits();
  await page.setViewport({ width: 1360, height: 900 });
  await visit("/account/integrations");
  await visible("Outgoing webhooks");
  await visible("successful · 24h");
  await page.click('main a[href="/account/webhooks"]');
  await visible("Orders verified");
  assert.ok(!(await page.evaluate(() => document.body.innerText.includes("ezpos_whsec_"))));
  await click("Archive", 1);
  await visible("Connect your first website");
  await click("Archive");
  await visible("Orders verified");
  await visible("HTTP 204");
  assert.equal(
    (await q("select status from webhook_endpoints where id=$1", [hook.id]))[0].status,
    "archived",
  );
  await visit("/developers/webhooks");
  await visible("Run simulation");
  await click("Run simulation");
  await visible("Sample accepted");
  assert.deepEqual(problems, []);
  log("mobile, integrations dashboard, archive history and live explorer passed");
  log("passed");
} catch (e) {
  if (page) {
    log("page", new URL(page.url()).pathname);
    log(
      "controls",
      await page
        .evaluate(() =>
          [...document.querySelectorAll("button")]
            .filter((x) => x.offsetWidth)
            .map((x) => x.innerText.trim().slice(0, 35))
            .join(" · "),
        )
        .catch(() => "unavailable"),
    );
  }
  log(
    "error",
    String(e.message)
      .replace(/ezpos_whsec_\w+/g, "[redacted]")
      .slice(0, 190),
    e.stack
      ?.split("\n")
      .filter((x) => x.includes("webhook-browser-e2e"))
      .at(-1),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  receiver?.closeAllConnections();
  receiver?.close();
  if (b)
    await q(
      "update webhook_deliveries set status='cancelled' where business_id=$1 and status='pending'",
      [b],
    );
  await pool.end();
}
process.exit(process.exitCode ?? 0);
