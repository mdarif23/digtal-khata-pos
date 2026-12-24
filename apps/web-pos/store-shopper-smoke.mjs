// Run from apps/web-pos with node store-shopper-smoke.mjs. Uses isolated local fixture services.
import { createRequire } from "node:module";
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import next from "../storefront/node_modules/next/dist/server/next.js";
const root = path.resolve("../storefront");
const production = process.env.EZPOS_QUALIFICATION_BUILD === "1";
let dir = root;
if (!production) {
  fs.mkdirSync(path.join(root, ".next"), { recursive: true });
  dir = fs.mkdtempSync(path.join(root, ".next/phase5-"));
  for (const file of ["package.json", "tsconfig.json", "src"])
    fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
  // The webpack test server bypasses the production Turbopack loader. Build the
  // copied stylesheet with the same installed Tailwind compiler and source files.

  const localRequire = createRequire(path.join(root, "package.json"));
  const { compile } = localRequire("@tailwindcss/node");
  const { Scanner } = localRequire("@tailwindcss/oxide");
  const css = path.join(dir, "src/app/globals.css");
  const compiler = await compile(fs.readFileSync(css, "utf8"), {
    base: path.dirname(css),
    onDependency: () => {},
  });
  const candidates = new Scanner({ sources: [] }).scanFiles(
    fs
      .readdirSync(path.join(root, "src"), { recursive: true })
      .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
      .map((f) => ({
        content: fs.readFileSync(path.join(root, "src", f), "utf8"),
        extension: path.extname(f).slice(1),
      })),
  );
  fs.writeFileSync(css, compiler.build(candidates));
}
const endpoint = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const preview = !!url.searchParams.get("preview");
  const data = url.pathname.endsWith("/resolve")
    ? { resolved: true, storefront: { storefrontId: 1 } }
    : url.pathname.endsWith("/config")
      ? {
          available: true,
          source: preview ? "preview" : "published",
          pages: [{ id: 44, slug: "refund-policy", title: "Refund policy" }],
          growth: { feed: true, coupons: true, social: true, support: "https://wa.me/8801111111111" },
          zones: [
            {
              id: 1,
              name: "Dhaka",
              areas: ["Dhaka"],
              rate: 40,
              freeThreshold: null,
              estimatedDaysMin: 1,
              estimatedDaysMax: 3,
            },
            {
              id: 2,
              name: "Remote",
              areas: ["Dhaka/Savar"],
              rate: 40,
              remoteFee: 20,
              freeThreshold: 100,
              estimatedDaysMin: 2,
              estimatedDaysMax: 4,
            },
          ],
          pickupBranches: [
            { id: 7, name: "Central" },
            { id: 8, name: "Second" },
          ],
          pickupLocation: { name: "Central", preparationMinutes: 30, holdHours: 1, readyHours: 24 },
          paymentMethods: [{ method: "cod", label: null }],
          storefront: {
            id: 1,
            name: "Paper House",
            subdomain: "paper",
            themeId: "cornerstone-general",
            flags: {
              storePickupEnabled: true,
              analyticsEnabled: false,
              searchIndexingEnabled: !preview,
            },
            config: {
              tokens: { fontHeading: "bengali" },
              sections: [
                {
                  type: "hero",
                  id: "hero",
                  enabled: true,
                  props: { heading: preview ? "Private draft" : "Welcome" },
                },
              ],
              navigation: { header: [{ label: "বই", href: "/products?collection=Books" }] },
            },
          },
        }
      : url.searchParams.has("sitemap")
        ? { ids: [41, 42] }
        : {
            products: [
              {
                name: "Books & More",
                images: ["https://example.com/image.png"],
                id: 41,
                variants: [
                  { id: 5, availability: 4, price: 100 },
                  { id: 8, availability: 0, price: 90 },
                ],
              },
            ],
            categories: [],
            brands: [],
            total: 1,
            pageSize: 12,
            page: 1,
          };
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ success: true, data }));
});
await new Promise((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
process.env.STOREFRONT_DEV_SUBDOMAIN = "paper";
process.env.BACKEND_URL = "http://127.0.0.1:" + endpoint.address().port;
process.env.STOREFRONT_RENDERER_TOKEN = "isolated";
const app = next({
  hostname: "127.0.0.1",
  dev: !production,
  dir,
  webpack: true,
  conf: {
    allowedDevOrigins: ["127.0.0.1"],
    distDir: production ? ".next/qualification" : ".next",
    devIndicators: false,
    cacheComponents: false,
  },
});
let browser, server, page;
try {
  await app.prepare();
  server = http.createServer(app.getRequestHandler());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 375, height: 810 } });
  page.on("console", (m) => {
    if (m.type() === "error") console.log("console", m.text().slice(0, 150));
  });
  page.on("pageerror", (e) => console.log("browser", e.message.slice(0, 160)));
  page.setDefaultTimeout(50000);
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 100000 });
  await page.getByText("Welcome", { exact: true }).first().waitFor();
  await page.getByText("Shop", { exact: true }).last().waitFor();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("button")).some((el) =>
      Object.keys(el).some((k) => k.startsWith("__reactProps")),
    ),
  );
  assert.equal(await page.getByText("Shop", { exact: true }).first().isVisible(), false);
  await page.getByText("বাংলা", { exact: true }).first().click();
  await page.getByText("পণ্য", { exact: true }).last().waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.getByText("বই", { exact: true }).last().click();
  await page.waitForURL("**/products?collection=Books");
  await page.getByText("পণ্য", { exact: true }).last().waitFor();
  console.log("PASS mobile English, Bangla and named collection navigation");
  const sitemap = await page.request.get(origin + "/sitemap.xml");
  assert.match(await sitemap.text(), /products\/41/);
  console.log("PASS product sitemap");
  const feed = await page.request.get(origin + "/feed.xml");
  const xml = await feed.text();
  assert.equal(feed.status(), 200);
  assert(xml.includes("Books &amp; More") && xml.includes("100.00 BDT") && !xml.includes("90.00 BDT"));
  console.log("PASS published feed XML escaping, pricing and availability");
  await page.goto(origin + "/?preview=fixture");
  await page.getByText("Private draft", { exact: true }).first().waitFor();
  assert.match(await page.locator('meta[name="robots"]').last().getAttribute("content"), /noindex/);
  for (const p of ["/api/analytics", "/api/checkout", "/api/track", "/api/pay/verify"])
    assert.equal((await page.request.post(origin + p, { data: { storefrontId: 1 } })).status(), 403);
  console.log("PASS preview isolation, no indexing, analytics, payment verification or orders");
  await page.goto(origin + "/?exitPreview=1");
  await page.getByText("Welcome", { exact: true }).first().waitFor();
  console.log("PASS return to published content");
  await page.evaluate(() =>
    localStorage.setItem(
      "ezpos-cart-1",
      JSON.stringify([
        {
          variantId: 5,
          productId: 41,
          price: 100,
          name: "Book",
          quantity: 1,
          variantLabel: "Book",
          image: null,
        },
      ]),
    ),
  );
  await page.getByText("English", { exact: true }).first().click();
  await page.getByText("বাংলা", { exact: true }).first().waitFor();
  let sends = 0;
  page.on("request", (r) => {
    if (/api\/analytics|facebook\.com|google-analytics/.test(r.url())) sends++;
  });
  if (production) {
    for (const path of ["/", "/products", "/checkout"]) {
      const samples = [];
      for (let i = 0; i < 21; i++) {
        const start = performance.now();
        const response = await page.request.get(origin + path);
        assert.equal(response.status(), 200);
        if (i) samples.push(Math.round(performance.now() - start));
      }
      samples.sort((a, b) => a - b);
      console.log(
        "QUALIFY production fixture " + path + " n=20 p50_ms=" + samples[9] + " p95_ms=" + samples[18],
      );
    }
  }
  let order, lostKey;
  await page.route("**/api/checkout", async (route) => {
    const payload = route.request().postDataJSON();
    await new Promise((r) => setTimeout(r, 220));
    if (!payload.reviewOnly) order = payload;
    if (payload.customer?.name === "Retry Buyer") {
      if (!lostKey) {
        lostKey = payload.idempotencyKey;
        return route.abort("connectionreset");
      }
      assert.equal(payload.idempotencyKey, lostKey);
    }
    if (payload.coupon && payload.reviewedTotal !== 110)
      return route.fulfill({
        status: 409,
        json: {
          ok: false,
          quote: {
            subtotal: 100,
            total: 110,
            deliveryFee: 20,
            couponDiscount: 10,
            lines: [{ variantId: 5, unitPrice: 100, lineTotal: 100 }],
          },
        },
      });
    return route.fulfill({
      json: {
        ok: true,
        data: payload.reviewOnly
          ? { rows: [{ variantId: 5, pickup: true, price: 100, reason: null }] }
          : { invoiceNumber: "LOCAL-1", total: payload.reviewedTotal, deliveryFee: 20 },
      },
    });
  });
  await page.goto(origin + "/cart", { timeout: 90000 });
  await page.getByText("Checkout", { exact: true }).last().waitFor();
  const cart = await page.evaluate(() => localStorage.getItem("ezpos-cart-1"));
  await page.goto(origin + "/checkout", { timeout: 90000 });
  await page.getByLabel("Full name").fill("Fixture buyer");
  await page.getByLabel("Phone *").fill("01712345678");
  await page.getByLabel("Address *").fill("Road 1");
  await page.getByLabel("District / city").fill("Dhaka");
  await page.getByLabel("Area", { exact: true }).fill("Savar");
  assert(await page.getByLabel(/Remote.*Savar/).isChecked());
  await page.getByLabel(/Store pickup/).check();
  await page.getByLabel("Pickup branch").selectOption("8");
  await page.getByText("Switch to delivery").click();
  await page.getByText("Place order", { exact: true }).click();
  await page
    .getByText(/LOCAL-1/)
    .first()
    .waitFor();
  assert.equal(order.deliveryZoneId, 2);
  assert.equal(order.reviewedTotal, 120);
  console.log("PASS mobile checkout routing, pickup switch and free-threshold surcharge");
  await page.goBack();
  // Wait for the cart provider to restore the completed order's empty cart
  // before seeding a different basket for the next checkout.
  await page.getByRole("heading", { name: "Your cart is empty", exact: true }).waitFor();
  await page.evaluate((value) => localStorage.setItem("ezpos-cart-1", value), cart);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: 125000,
    uploadThroughput: 62500,
  });
  await page.goto(origin + "/checkout?utm_source=whatsapp");
  await page.getByLabel("Full name").waitFor();
  await page.getByText("বাংলা", { exact: true }).first().click();
  await page.getByLabel("পুরো নাম").fill("পরীক্ষা ক্রেতা");
  await page.getByLabel("ফোন *").fill("01712345678");
  await page.getByLabel("ঠিকানা *").fill("বাড়ি ১, রাস্তা ২");
  await page.getByLabel("জেলা / শহর").fill("Dhaka");
  await page.getByLabel("এলাকা", { exact: true }).fill("Savar");
  await page.getByLabel("কুপন").fill("TEN");
  await page.getByText("Refund policy", { exact: true }).first().waitFor();
  await page.getByText("সহায়তা", { exact: true }).first().waitFor();
  const place = page.getByText("অর্ডার করুন", { exact: true });
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("button")).some(
      (b) => b.textContent === "অর্ডার করুন" && !b.disabled,
    ),
  );
  await page.setViewportSize({ width: 320, height: 720 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  const ratio = await place.evaluate((el) => {
    const lum = (color) =>
      color
        .match(/\d+/g)
        .slice(0, 3)
        .reduce((a, v, i) => {
          const c = Number(v) / 255;
          return (
            a + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
    const css = getComputedStyle(el),
      a = lum(css.color),
      b = lum(css.backgroundColor);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
  assert(ratio >= 4.5);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => (document.body.style.zoom = "200%"));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.evaluate(() => (document.body.style.zoom = ""));
  await page.setViewportSize({ width: 375, height: 810 });
  console.log("PASS 320px reflow, 200% CSS zoom and checkout button contrast " + ratio.toFixed(2));
  await place.focus();
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("button", { name: "নতুন মোট নিশ্চিত করুন", exact: true });
  await confirm.waitFor();
  const key = order.idempotencyKey;
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await confirm.click();
  await page
    .getByText(/LOCAL-1/)
    .first()
    .waitFor();
  assert.equal(order.coupon, "TEN");
  assert.equal(Object.hasOwn(order, "returnOrigin"), false);
  assert.equal(order.source, "whatsapp");
  assert.equal(order.reviewedTotal, 110);
  assert.equal(order.idempotencyKey, key);
  assert.equal(sends, 0);
  console.log(
    "PASS Bangla mobile checkout, delayed quote, back navigation, keyboard, confirmation, social source and disabled analytics",
  );

  await page.evaluate((value) => {
    localStorage.removeItem("ezpos-cart-1");
    sessionStorage.setItem("payment-cart-1", JSON.stringify({ saleId: 71, items: JSON.parse(value) }));
  }, cart);
  await page.goto(origin + "/orders/pay/return?sale=71&outcome=cancel");
  await page.getByRole("button", { name: "কার্ট ফিরিয়ে আনুন" }).click();
  await page.waitForFunction(
    () => JSON.parse(localStorage.getItem("ezpos-cart-1") || "[]").length === 1,
  );
  assert.equal(await page.evaluate(() => sessionStorage.getItem("payment-cart-1")), null);
  await page.route("**/api/pay/verify", (r) =>
    r.fulfill({ json: { ok: true, data: { paid: true, invoiceNumber: "LOCAL-PAID", amount: 110 } } }),
  );
  await page.goto(origin + "/orders/pay/return?sale=72&val_id=fixture");
  await page.getByText("LOCAL-PAID").waitFor();
  assert.equal(await page.getByRole("button", { name: "কার্ট ফিরিয়ে আনুন" }).count(), 0);
  console.log("PASS cancelled payment cart restoration and verified success UI");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await page.getByText("English", { exact: true }).first().click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.goto(origin + "/checkout");
    await page.getByLabel("Full name").fill("Retry Buyer");
    await page.getByLabel("Phone *").fill("01712345678");
    await page.getByLabel("Address *").fill("Road 1");
    await page.getByLabel("District / city").fill("Dhaka");
    await page.getByText("Place order", { exact: true }).click();
    if (!attempt) await page.getByText(/Order status unknown/).waitFor();
  }
  await page.getByText("LOCAL-1", { exact: true }).waitFor();
  assert.equal(lostKey, order.idempotencyKey);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("store-checkout-1")), null);
  console.log("PASS response loss and reload reuse one checkout key");
} catch (e) {
  process.exitCode = 1;
  console.error(e);
  if (page && !page.isClosed()) {
    console.error((await page.locator("body").innerText({timeout:1500}).catch(() => "")).slice(-720));
  }
} finally {
  await browser?.close();
  server?.close();
  endpoint.close();
  await app.close();
  process.exit(process.exitCode || 0);
}
