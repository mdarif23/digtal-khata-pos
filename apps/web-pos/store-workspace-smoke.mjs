// Start the website on localhost:3001. Run node store-workspace-smoke.mjs from pos.
// Isolated browser with simulated API responses. No merchant credentials required.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
page.setDefaultTimeout(15000);
const site = process.env.E2E_ISOLATED_PORTS === "1" ? "http://localhost:3016" : "http://localhost:3001";
const origin = site + "/account/online-store";
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
let status = "published",
  packing = false,
  track = true,
  broken = false;
let creation;
const access = {
  manage: true,
  catalog: true,
  design: true,
  customers: true,
  orders: true,
  marketing: true,
  reports: true,
  domains: true,
  premium: true,
  hosted: true,
  limit: 1,
};
const health = {
  ready: true,
  checkedAt: new Date().toISOString(),
  published: 5,
  purchasable: 4,
  soldOut: 1,
  sample: { id: 1, name: "Test item", delivery: false, pickup: true },
  methods: [],
  zones: [],
  checks: [{ key: "host", status: "pass", message: "URL" }],
  issues: [],
  lowStock: [{ id: 1, name: "Notebook", stock: 3 }],
};
const row = {
  businessId: 42,
  id: 12,
  name: "Meghna Paper Co",
  subdomain: "meghna",
  status,
  themeId: "cornerstone",
  changed: true,
  publishedVersionId: 1,
  publishedAt: new Date().toISOString(),
  publishedProductCount: 5,
  purchasable: 4,
  attention: 1,
  color: "#267657",
};
const stats = {
  timezone: "Asia/Dhaka",
  revenue: 23456,
  collected: 12200,
  orders: 8,
  tracked: { sessions: 56 },
  conversionRate: 3.1,
};
await page.route("**/api/**", async (r) => {
  const url = new URL(r.request().url()),
    p = url.pathname;
  const send = (json, code = 200) =>
    r.fulfill({
      status: code,
      json,
      headers: {
        "access-control-allow-origin": site,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "authorization,x-business-id,content-type",
      },
    });
  if (r.request().method() === "OPTIONS") return send({});
  if (p.endsWith("/auth/refresh")) return send({ accessToken: "browser-fixture" });
  if (p.endsWith("/auth/me"))
    return send({
      user: { id: 9, fullName: "Tester", email: "tester@example.com" },
      businesses: [
        { businessId: 42, businessName: "First business" },
        { businessId: 43, businessName: "Other business" },
      ],
    });
  if (p.includes("/43/")) return send({ success: false }, 404);
  if (p.endsWith("/storefront-themes"))
    return send({
      success: true,
      data: [
        {
          id: "cornerstone-general",
          name: "Cornerstone",
          category: "general",
          description: "Fixture",
          premium: false,
        },
      ],
    });
  if (p.endsWith("/storefronts") && r.request().method() === "POST") {
    creation = r.request().postDataJSON();
    return send({ success: true, data: { id: 13 } });
  }
  if (p.endsWith("/unpublish")) {
    status = "draft";
    return send({ success: true, data: {} });
  }
  if (p.endsWith("/storefronts")) return send({ success: true, data: { stores: [row], access } });
  if (p.endsWith("/storefronts/13"))
    return send({
      success: true,
      data: { ...row, id: 13, name: "Meghna Second Shop", domains: [], access, readiness: health },
    });
  if (p.endsWith("/storefronts/12"))
    return send({
      success: true,
      data: {
        ...row,
        status,
        domains: [],
        access: packing ? { orders: true } : access,
        readiness: health,
        analyticsEnabled: track,
        operations: packing
          ? undefined
          : {
              money: 1,
              dispatch: 2,
              overdue: 0,
              notices: 1,
              payouts: 0,
              orders: 8,
              untracked: 1,
              alerts: ["money"],
              methods: [
                {
                  method: "cod",
                  attempts: 11,
                  accepted: 9,
                  changed: 1,
                  errors: 0,
                  placed: 8,
                  completed: 7,
                },
              ],
            },
        queues: {
          confirmation: 2,
          open: 7,
          dispatch: 3,
          failed: 0,
          pickup: 2,
          returns: 1,
          cod: 4,
          codDue: packing ? null : 2100,
        },
      },
    });
  if (p.endsWith("/test-checkout"))
    return send({ success: true, data: { test: true, total: 120, subtotal: 120, deliveryFee: 0 } });
  if (p.endsWith("/publish")) {
    status = "published";
    return send({ success: true, data: { versionNumber: 2 } });
  }
  if (p.endsWith("/analytics"))
    return broken
      ? send({}, 500)
      : send({ success: true, data: url.searchParams.has("period") ? { ...stats, orders: 3 } : stats });
  return send({ success: true, data: [] });
});
const check = async (s) => page.getByText(s, { exact: false }).first().waitFor();
const size = async () =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
try {
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 60000 });
  await check("Meghna Paper Co");
  await size();
  const url = await page.locator('a[href*="queue=confirmation"]').first().getAttribute("href");
  assert.equal(new URL(url).searchParams.get("business"), "42");
  assert.equal(new URL(url).searchParams.get("storefrontId"), "12");
  assert.equal(await page.locator("button").filter({ hasText: "Create store" }).count(), 0);
  console.log("PASS plan cap and direct queue");
  access.limit = 2;
  await page.reload();
  await page.getByRole("button", { name: "Create store", exact: true }).click();
  await page.getByLabel("Store name").fill("Meghna Second Shop");
  await page.getByRole("button", { name: "Create store", exact: true }).click();
  await check("Meghna Second Shop");
  assert.equal(creation.name, "Meghna Second Shop");
  assert.equal(creation.themeId, "cornerstone-general");
  console.log("PASS entitled merchant creates second store");
  await page.goto(origin);
  await check("Meghna Paper Co");
  await page.locator('a[href="/account/online-store/12"]').first().click();
  await check("Asia/Dhaka");
  await size();

  await check("Pause new orders");
  await page.getByText(/Checkout · current hour/).click();
  await check("Requotes");
  await page.goto(origin + "/13");
  await check("Meghna Second Shop");
  assert.equal(await page.getByText("Pause new orders", { exact: false }).count(), 0);
  await page.goto(origin + "/12");
  await check("Meghna Paper Co");
  assert.equal(await page.getByText("Meghna Second Shop").count(), 0);
  console.log("PASS owner alerts and same-business store switching");
  console.log("PASS desktop live");
  await page.setViewportSize({ width: 375, height: 810 });
  track = false;
  await page.reload();
  await check("Visitor tracking is disabled");
  await size();

  console.log("PASS mobile tracking off");
  broken = true;
  await page.reload();
  await check("Totals unavailable");
  broken = false;
  await page.getByText("Retry", { exact: true }).first().click();
  await check("Asia/Dhaka");
  console.log("PASS error recovery");
  packing = true;
  await page.reload();
  await check("Current workload");
  assert.equal(await page.getByText("Unpublish", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Sales and traffic").count(), 0);
  console.log("PASS packing view");
  packing = false;
  await page.reload();
  await page.getByRole("button", { name: "Unpublish", exact: true }).click();
  await check("Launch your store");
  assert.equal(status, "draft");
  console.log("PASS pause existing store");
  await page.reload();
  await check("Launch your store");
  await size();
  await page.locator("summary").filter({ hasText: "Test checkout" }).click();
  await page.getByText("Run test", { exact: true }).click();
  await check("Test passed");
  await page.reload();
  await check("✓ Test checkout");
  await page.getByText("Publish store", { exact: true }).click();
  await check("Asia/Dhaka");
  console.log("PASS checkout simulation progress survives reload and publishing refreshes dashboard");
  await page.goto(origin + "/12?lang=bn");
  await check("এখনকার কাজ");
  await check("ভিজিটর ট্র্যাকিং বন্ধ আছে।");
  await size();
  console.log("PASS Bangla mobile workspace");
  status = "suspended";
  await page.goto(origin + "/12?lang=en");
  await check("Store suspended");
  assert.equal(await page.getByText("Publish store", { exact: true }).count(), 0);
  console.log("PASS draft and suspended");
  await page
    .locator("select")
    .filter({ has: page.locator('option[value="43"]') })
    .first()
    .selectOption("43");
  await check("Could not open this store");
  assert.equal(await page.getByText("Meghna Paper Co").count(), 0);
  console.log("PASS switch business");
  assert.deepEqual(errors, []);
} catch (e) {
  console.log((await page.locator("body").innerText()).slice(0, 720), errors.slice(0, 2));
  throw e;
} finally {
  await browser.close();
}
