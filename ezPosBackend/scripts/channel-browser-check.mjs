// From ezPosBackend, run node --import tsx scripts/channel-browser-check.mjs
// with the same isolated database and environment as the integration suite.
// Only business selection, locale and Next navigation use fixtures. All API
// traffic goes to the loopback Express server with a synthetic test identity.
import { buildApp } from "../src/app.ts";
import { createOwnerCtx } from "../src/test/helpers/fixtures.ts";
import { ensureRbacSeed } from "../src/rbac/seed.ts";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import assert from "node:assert/strict";
import pg from "pg";
import puppeteer from "puppeteer";
const dir = path.resolve("../ezPosWebsite");
const { build } = createRequire(path.join(dir, "package.json"))("esbuild");
const con = new pg.Client({ connectionString: process.env.DATABASE_URL });
if (
  process.env.NODE_ENV !== "test" ||
  process.env.INTEGRATION_TESTS !== "1" ||
  new URL(process.env.DATABASE_URL).hostname !== "127.0.0.1"
)
  throw Error("test only");
await con.connect();
assert.equal((await con.query("SELECT current_database() AS db")).rows[0].db, "ezpos_test");
await ensureRbacSeed();
const server = buildApp().listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;
const owner = await createOwnerCtx(base, "Test Market", { noLocation: true });
const built = await build({
  stdin: {
    contents:
      'import {createRoot} from "react-dom/client"; import {IntegrationsCenter} from "./src/components/account/integrations-center";createRoot(document.getElementById("root")).render(<IntegrationsCenter/>);',
    loader: "tsx",
    resolveDir: dir,
  },
  tsconfig: path.join(dir, "tsconfig.json"),
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  write: false,
  define: {
    "process.env.NODE_ENV": '"production"',
    "process.env": "{}",
    "process.env.NEXT_PUBLIC_API_BASE_URL": JSON.stringify(base),
  },
  plugins: [
    {
      name: "fixture",
      setup(b) {
        b.onResolve({ filter: /useActiveBusiness$|\/locale$|^next\/link$/ }, (a) => ({
          path: a.path,
          namespace: "fixture",
        }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          resolveDir: dir,
          contents:
            "export function useActiveBusiness(){return {businessId:" +
            owner.businessId +
            '}};export function useBn(){return false};export default function Link(p){return require("react").createElement("a",p)}',
        }));
      },
    },
  ],
});
const browser = await puppeteer.launch({ headless: true });
let code = 1;
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  await page.setRequestInterception(true);
  page.on("request", (r) => {
    if (r.url() === base + "/")
      return r.respond({ contentType: "text/html", body: '<div id="root"></div>' });
    if (!r.url().startsWith(base + "/api/")) return r.abort();
    r.continue({ headers: { ...r.headers(), authorization: "Bearer " + owner.token } });
  });
  page.on("response", (res) => {
    if (res.status() >= 400)
      console.log("Failed response", res.status(), new URL(res.url()).pathname.replace(/\d+/g, "#"));
  });
  page.on("dialog", (d) => d.accept());
  await page.goto(base + "/");
  await page.addScriptTag({ content: built.outputFiles[0].text });
  const has = (txt) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, txt);
  async function click(txt) {
    await page.waitForFunction(
      (t) =>
        Array.from(document.querySelectorAll("button")).some(
          (b) => !b.disabled && b.innerText.includes(t),
        ),
      {},
      txt,
    );
    await page.evaluate(
      (t) =>
        Array.from(document.querySelectorAll("button"))
          .find((b) => !b.disabled && b.innerText.includes(t))
          .click(),
      txt,
    );
  }
  async function mode(target) {
    await click(target);
    await click("Confirm change");
    await page.waitForFunction(
      (t) => document.querySelector("button[aria-pressed=true]")?.innerText.includes(t),
      {},
      target,
    );
  }
  await has("Test Market");
  await mode("Physical + online");
  await click("I have a developer");
  await click("Create API key");
  await page.waitForSelector("#api-key-name");
  await page.type("#api-key-name", "Main site");
  await page.click("input[required][type=checkbox]");
  await click("Issue live key");
  await has("Dismiss secret");
  await click("Dismiss secret");
  await has("Main site");
  await mode("Physical shop only");
  await has("Paused");
  await mode("Online only");
  await click("Resume");
  await page.waitForFunction(
    () => !document.body.innerText.includes("Paused") && !document.body.innerText.includes("Checking…"),
  );
  await click("Revoke");
  await has("Revoked");
  const inspect = await con.query(
    "SELECT COUNT(*)::int AS n,COUNT(*) FILTER(WHERE http_status between 200 and 299)::int AS ok FROM channel_operation_receipts WHERE business_id=$1",
    [owner.businessId],
  );
  assert.deepEqual(inspect.rows[0], { n: 6, ok: 6 });
  assert.equal(
    (await con.query("SELECT COUNT(*)::int n FROM locations WHERE business_id=$1", [owner.businessId]))
      .rows[0].n,
    1,
  );
  assert.equal(
    (
      await con.query(
        "SELECT COUNT(*)::int n FROM storefront_api_keys WHERE business_id=$1 AND revoked_at is not null",
        [owner.businessId],
      )
    ).rows[0].n,
    1,
  );
  console.log(
    "PASS · browser + Express + isolated PostgreSQL · six verified receipts · one stock source · issue, suspend, resume, revoke",
  );
  const spec = JSON.parse(fs.readFileSync(path.join(dir, "public/storefront.openapi.json"), "utf8"));
  const prefix = "/api/v2/storefront";
  const sample = (operation) =>
    spec.paths[prefix + operation].post.requestBody.content["application/json"].schema.example;
  const issue = await fetch(base + "/api/businesses/" + owner.businessId + "/storefront/keys", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + owner.token,
      "Content-Type": "application/json",
      "X-Business-Id": String(owner.businessId),
    },
    body: JSON.stringify({
      sandboxOnly: true,
      allowedDomains: ["127.0.0.1"],
      name: "Docs example",
      scopes: ["orders:read", "orders:write", "products:read", "inventory:read"],
    }),
  });
  assert.equal(issue.status, 201);
  const { secretKey: secret, publishableKey, id: sandboxId } = (await issue.json()).data;
  // Use a second loopback origin, so Chromium itself must accept the preflight.
  const shop = createServer((_req, res) => res.end("<!doctype html><title>Example shop</title>")).listen(
    0,
    "127.0.0.1",
  );
  await once(shop, "listening");
  try {
    const storefront = await browser.newPage();
    await storefront.goto("http://127.0.0.1:" + shop.address().port);
    const result = await storefront.evaluate(
      async (url, key) => {
        const response = await fetch(url, {
          credentials: "omit",
          headers: { Authorization: "Bearer " + key },
        });
        return response.json();
      },
      base + prefix + "/products",
      publishableKey,
    );
    assert.equal(result.sandbox, true);
    assert.equal(result.products[0].variants[0].id, 1);
    await storefront.close();
    console.log("PASS · Chromium cross-origin catalog with publishable key");
  } finally {
    shop.close();
  }

  async function request(url, body, status = 200) {
    const res = await fetch(base + prefix + url, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + secret,
        "Content-Type": "application/json",
        "Idempotency-Key": "demo-order-01",
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status);
    const response = await res.json();
    if (res.ok) assert.equal(response.sandbox, true);
    return response;
  }
  assert.equal((await request("/products")).products[0].variants[0].id, 1);
  const quoted = await request("/quote", sample("/quote"));
  assert.equal(quoted.data.total, 500);
  const cart = { ...sample("/orders"), quoteToken: quoted.data.quoteToken };
  const placed = await request("/orders", cart, 201);
  assert.equal((await request("/orders", cart, 201)).data.duplicated, true);
  await request("/orders", { ...cart, customer: { name: "Changed name" } }, 409);
  assert.equal((await request("/orders/" + placed.data.orderId)).data.paymentStatus, "unpaid");
  assert.equal((await request("/inventory?variantIds=1")).data.availability["1"], 8);
  const { storefront: makeClient } = await import("../../ezPosWebsite/public/ezpos-storefront.mjs");
  const sdk = makeClient({ origin: base, secret });
  const sdkCart = sample("/quote");
  const sdkQuote = await sdk.quote(sdkCart);
  const sdkOrder = await sdk.place(sdkCart, sdkQuote, "sdk-fixture-01");
  assert.equal((await sdk.place(sdkCart, sdkQuote, "sdk-fixture-01")).duplicated, true);
  assert.equal((await sdk.order(sdkOrder.orderId)).paymentStatus, "unpaid");
  assert.equal((await sdk.inventory([1])).availability["1"], 6);
  assert.equal((await sdk.shipping()).standard.fee, 0);
  await assert.rejects(makeClient({ origin: base, secret, environment: "live" }).quote(sdkCart), {
    status: 403,
  });
  const collection = JSON.parse(
    fs.readFileSync(path.join(dir, "public/ezpos-sandbox.postman_collection.json"), "utf8"),
  );
  const variables = { backend: base, reference: "collection-01" };
  const render = (value) => value.replace(/{{([a-zA-Z]+)}}/g, (_, key) => variables[key]);
  for (const { request: q } of collection.item) {
    const url = render(q.url);
    assert.equal(new URL(url).origin, base);
    const reply = await fetch(url, {
      method: q.method,
      redirect: "error",
      headers: {
        Authorization: "Bearer " + secret,
        ...Object.fromEntries(q.header.map((h) => [h.key, render(h.value)])),
      },
      body: q.body ? render(q.body.raw) : undefined,
    });
    const result = await reply.json();
    assert.equal(result.sandbox, true);
    assert.equal(result.success, true);
    if (result.data?.quoteToken)
      Object.assign(variables, { proof: result.data.quoteToken, total: result.data.total });
    if (result.data?.orderId) variables.orderId = result.data.orderId;
  }
  assert.ok(variables.orderId);
  assert.equal((await sdk.inventory([1])).availability["1"], 4);
  console.log("PASS · Postman request templates and sandbox stock");
  console.log("PASS · Node SDK order, replay and environment mismatch");
  console.log("PASS · sandbox examples from OpenAPI · quote, order, replay, conflict, lookup, stock");
  await click("Create API key");
  const target = await page.waitForSelector("select[name=website] option[value^='new-']");
  await page.select("select[name=website]", await target.evaluate((el) => el.value));
  await page.type("#api-key-name", "Dedicated");
  await page.click("input[name=payments]");
  await page.click("input[required][type=checkbox]");
  await click("Issue live key");
  await click("Dismiss secret");
  await click("WooCommerce & websites");
  await click("Monitor sync queue");
  await has("Completed · 24h");
  await click("Hide sync queue");
  console.log("PASS · sync queue summary");
  await click("Review catalog & stock settings");
  await has("Website checkout");
  const section = "fieldset";
  await page.type(section + " input[type=url]", "https://shop.example.test/");
  await page.click(section + " input[type=checkbox]");
  await page.type('input[placeholder="WEB10"]', "web10");
  await click("Add delivery area");
  await page.type("input[name=deliveryArea]", "Dhaka");
  const invalid = await page.evaluate(() =>
    Array.from(
      document.querySelector("fieldset input[type=url]").form.querySelectorAll("input:invalid"),
    ).map((el) => [el.type, el.validationMessage]),
  );
  assert.deepEqual(invalid, []);
  const saved = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/policy") && r.request().method() === "PUT",
  );
  await click("Save settings");
  assert.equal((await saved).status(), 200);
  await click("Review catalog & stock settings");
  await has("Website checkout");
  assert.deepEqual(
    await page.evaluate(() => [
      document.querySelector("fieldset input[type=url]").value,
      document.querySelector('input[placeholder="WEB10"]').value,
    ]),
    ["https://shop.example.test", "WEB10"],
  );
  assert.equal(await page.$eval("input[name=deliveryArea]", (e) => e.value), "Dhaka");
  console.log("PASS · dedicated payment key and saved checkout settings reopened in browser");
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("summary"))
      .find((el) => el.innerText.includes("Set up SSLCommerz"))
      .click(),
  );
  await page.type("input[name=storeId]", "fixture-browser");
  await page.type("input[name=storePassword]", "fixture-only-value");
  await page.click("input[name=confirm]");
  await click("Save merchant account");
  await has("Credentials saved for this business");
  assert.equal(await page.$("input[name=storePassword]"), null);
  assert.equal((await page.content()).includes("fixture-only-value"), false);
  console.log("PASS · owner merchant account setup and credential clearing");
  // Simulate two Dhaka business days. A previously queued job that only
  // failed today must be visible, even though it was created days ago.
  const { scheduleNightly } = await import("../src/modules/integrations/nightly.ts");
  const { processSyncJobs } = await import("../src/modules/integrations/integrations.service.ts");
  const sites = await con.query(
    "SELECT id FROM integrations WHERE business_id=$1 AND platform='custom_storefront' AND status='connected'",
    [owner.businessId],
  );
  assert.equal(sites.rowCount, 1);
  const site = sites.rows[0].id;
  const task = await con.query(
    `INSERT INTO integration_sync_jobs
      (integration_id,business_id,job_type,source_key,status,payload,created_at,updated_at)
      VALUES ($1,$2,'stock_push','pilot-fixture','dead','{}',now()-interval '3 days',now()) RETURNING id`,
    [site, owner.businessId],
  );
  const today = new Date();
  async function cycle(at) {
    const n = await Promise.all([scheduleNightly(at, site), scheduleNightly(at, site)]);
    assert.equal(n[0] + n[1], 1);
    await processSyncJobs(new Date(Date.now() + 1000), "nightly", site);
    assert.equal(await scheduleNightly(at, site), 0);
    await click("Refresh");
  }
  await cycle(new Date(today.getTime() - 86400000));
  await has("Previous check");
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("summary"))
      .find((el) => el.innerText.includes("Nightly check"))
      .click(),
  );
  await has("Retries exhausted");
  await has("#" + task.rows[0].id);
  // This is the artificial failure we just inserted in the isolated fixture.
  await con.query(
    "UPDATE integration_sync_jobs SET status='cancelled' WHERE id=$1 AND integration_id=$2",
    [task.rows[0].id, site],
  );
  await cycle(today);
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("summary")).some(
      (el) => el.innerText.includes("Nightly check") && el.innerText.includes("Passed"),
    ),
  );
  const history = await con.query(
    "SELECT status,summary FROM channel_reconciliation_runs WHERE integration_id=$1 ORDER BY business_day",
    [site],
  );
  assert.deepEqual(
    history.rows.map((row) => row.status),
    ["review", "passed"],
  );
  assert.equal(history.rows[0].summary.counts.dead_job, 1);
  assert.equal(history.rows[1].summary.issues, 0);
  console.log("PASS · one run per cycle · previous job failure visible · clean current cycle");
  // Check that a key used outside this tab is picked up on refresh and
  // the guide targets the selected record without issuing a replacement.
  const {
    rows: [meter],
  } = await con.query("SELECT request_count FROM storefront_api_keys WHERE business_id=$1 AND id=$2", [
    owner.businessId,
    sandboxId,
  ]);
  assert.ok(meter.request_count > 0);
  await click("Guided setup");
  await page.select("#guided-setup select", "api");
  if (await page.$eval("#guided-setup input", (input) => input.checked))
    await page.click("#guided-setup input");
  await click("Review setup");
  await page.waitForFunction((id) => document.activeElement?.id === "api-key-" + id, {}, sandboxId);
  const card = await page.$eval("#api-key-" + sandboxId, (el) => el.innerText);
  assert.ok(card.includes("Docs example"));
  assert.ok(card.includes("Requests recorded · " + meter.request_count));
  assert.ok(card.includes("Shared minute limit"));
  assert.ok(!card.includes(secret));
  console.log("PASS · guided sandbox selection and recorded usage match the database");
  code = 0;
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
  server.close();
  await con.end();
  process.exit(code);
}
