// Run after building the example. Only synthetic, local, sandbox transactions.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import puppeteer from "puppeteer";
import audit from "../../ezPosWebsite/channel-accessibility.cjs";
import { ensureRbacSeed } from "../src/rbac/seed.ts";
import { buildApp } from "../src/app.ts";
import { createOwnerCtx } from "../src/test/helpers/fixtures.ts";

const target = new URL(process.env.DATABASE_URL);
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.INTEGRATION_TESTS, "1");
assert.equal(process.env.PAYMENT_PROVIDER, "mock");
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.pathname, "/ezpos_test");
assert.equal(target.search, "");
await ensureRbacSeed();
const server = buildApp().listen(0, "127.0.0.1");
await once(server, "listening");
const api = "http://127.0.0.1:" + server.address().port;
let browser, shop;
let success = false;
try {
  const owner = await createOwnerCtx(api, "Starter demo");
  async function portal(path, method, body) {
    const r = await fetch(api + "/api/businesses/" + owner.businessId + path, {
      method,
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        "X-Business-Id": String(owner.businessId),
        Authorization: "Bearer " + owner.token,
      },
    });
    assert.ok(r.ok, path + " HTTP " + r.status);
    return r.json();
  }
  await portal("/mode", "PATCH", { mode: "omnichannel" });
  const { data: key } = await portal("/storefront/keys", "POST", {
    name: "Sample checkout",
    sandboxOnly: true,
    scopes: ["products:read", "orders:write", "inventory:read", "orders:read"],
  });
  assert.equal(key.environment, "sandbox");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|systemroot|temp|tmp|home|userprofile|appdata|localappdata|windir)$/i.test(
        k,
      ),
    ),
  );
  Object.assign(env, {
    EZPOS_API_URL: api,
    EZPOS_SECRET_KEY: key.secretKey,
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_ENV: "production",
  });
  const folder = (name) =>
    fileURLToPath(new URL("../../examples/" + name + "/", import.meta.url));
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const port = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  shop = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      cwd: folder("nextjs-storefront"),
      env,
      windowsHide: true,
      stdio: "inherit",
    },
  );
  for (let i = 0; i < 80; i++) {
    if (
      await fetch(origin)
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(150);
  }
  const post = (body, from = origin) =>
    fetch(origin + "/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: from },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await post({ action: "track", orderId: 1, proof: "wrong" })).status,
    400,
  );
  assert.equal((await post({ action: "quote", quantity: 11 })).status, 400);
  assert.equal(
    (await post({ action: "quote", quantity: 1 }, "https://example.invalid"))
      .status,
    403,
  );
  browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.setViewport({ width: 360, height: 780 });
  await page.goto(origin);
  const wait = (t) =>
    page.waitForFunction((s) => document.body.innerText.includes(s), {}, t);
  await wait("10 left");
  await audit(page,"Sandbox 10 left","main");
  await page.select("#qty", "2");
  await page.click("button");
  await wait("Total BDT 500");
  await audit(page,"Sandbox Total BDT 500","main");
  // Simulate losing a successful response. The client must replay its original reference.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      window.fetch = original;
      if (response.ok) throw Error("dropped response");
      return response;
    };
  });
  await page.click("button");
  await wait("Could not confirm");
  await page.reload();
  await wait("Retry same order");
  await page.click("button");
  await wait("Payment unpaid");
  await audit(page,"Sandbox Payment unpaid","main");
  const tracking = page.waitForResponse(
    (r) => r.url() === origin + "/api/checkout",
  );
  await page.click("button");
  const response = await tracking;
  assert.equal(response.status(), 200);
  assert.ok(!(await response.text()).includes(key.secretKey));
  assert.ok(!(await page.content()).includes(key.secretKey));
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= 360),
  );
  await page.goto(origin);
  await wait("8 left");
  console.log(
    "Next.js passed · receipt, lost response replay, order tracking, stock and mobile",
  );
  if (process.argv.includes("--php")) {
    for (const mode of process.argv.includes("--laravel")
      ? [[], ["--laravel"]]
      : [[]]) {
      for (const state of ["created", "replay"]) {
        const { stdout } = await promisify(execFile)(
          "php",
          ["checkout.php", "--confirm-sample", ...mode],
          { cwd: folder("php-storefront"), env, windowsHide: true },
        );
        assert.match(stdout, new RegExp("pending · unpaid · " + state));
      }
      console.log(mode[0] ?? "PHP", "passed · order and replay");
    }
  }
  const { checkSnippets } = await import("./channel-snippets-check.mjs");
  await checkSnippets(env, folder, () =>
    portal("/storefront/keys/" + key.id + "/reset", "POST", {}),
  );
  success = true;
} catch (error) {
  console.error(error);
} finally {
  await browser?.close();
  shop?.kill();
  server.close();
  process.exit(success ? 0 : 1);
}
