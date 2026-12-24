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
let restored = false;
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
  branches: [{ id: 4, name: "Dhanmondi counter", locationType: "store" }],
  zones: [],
  checks: [{ key: "host", status: "pass", message: "URL" }],
  issues: [],
  lowStock: [{ id: 1, name: "Notebook", stock: 3 }],
};
let savedPolicy;
let attempts = [],
  revision = 1;
const row = {
  designRevision: 1,
  draftConfig: {
    tokens: { primaryColor: "#000000" },
    sections: [
      { id: "hero", type: "hero", enabled: true, props: { heading: "Hello" } },
      { id: "bar", type: "announcement", enabled: true, props: { text: "Sale" } },
    ],
  },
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
let growth = {
  settings: {
    couponIds: [],
    campaigns: [],
    test: true,
    segment: "all",
    points: 1,
    support: "",
    shipping: false,
    stackShipping: false,
    reviews: false,
    referrals: false,
    recovery: false,
    alerts: false,
    feed: false,
    social: false,
    ga: false,
    capi: false,
    pixel: false,
  },
  requests: [
    { id: 1, kind: "review", subject_id: 10, body: "Great book", rating: 5, status: "pending" },
  ],
  coupons: [{ id: 8, code: "TEN", value: 10, discount_type: "percent", used_count: 0, usage_limit: 4 }],
  groups: [],
  events: [],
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
        "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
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
  if (p.endsWith("/12/growth")) {
    if (r.request().method() === "PUT") growth.settings = r.request().postDataJSON();
    if (r.request().method() === "POST") growth.requests[0].status = r.request().postDataJSON().status;
    return send({ success: true, data: growth });
  }
  if (p.endsWith("/storefronts")) return send({ success: true, data: { stores: [row], access } });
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
  if (p.endsWith("/payment-methods")) {
    if (r.request().method() === "PUT") savedPolicy = r.request().postDataJSON();
    return send({ success: true, data: [{ method: "cod", enabled: true, config: {} }] });
  }
  if (p.endsWith("/versions/8/restore") && r.request().method() === "POST") {
    restored = true;
    return send({ success: true, data: { versionNumber: 3 } });
  }
  if (p.endsWith("/versions"))
    return send({
      success: true,
      data: [{ id: 8, versionNumber: restored ? 3 : 1, publishedAt: "2026-01-01" }],
    });
  if (p.endsWith("/delivery-zones")) return send({ success: true, data: [] });
  if (p.endsWith("/test-checkout"))
    return send({ success: true, data: { test: true, total: 120, subtotal: 120, deliveryFee: 0 } });
  if (p.endsWith("/publish")) {
    status = "published";
    return send({ success: true, data: { versionNumber: 2 } });
  }
  if (p.endsWith("/catalog")) {
    if (r.request().method() === "POST") {
      const { items } = r.request().postDataJSON();
      attempts.push(items.map((i) => i.id));
      return send({
        success: true,
        data: items.map((i) =>
          i.id === 2 && attempts.length === 1 ? { id: 2, error: "Check variant" } : { id: i.id },
        ),
      });
    }
    return send({
      success: true,
      data:
        url.searchParams.get("mode") === "ids"
          ? [1, 2]
          : {
              total: 2,
              categories: [],
              rows: [1, 2].map((id) => ({
                id,
                name: "Test product " + id,
                images: 1,
                pixels: 800,
                variants: [
                  {
                    id,
                    sku: "SKU" + id,
                    price: 120,
                    branches: [],
                    offer: { price: 115, source: "Web", stock: 8 },
                  },
                ],
              })),
            },
    });
  }
  if (p.endsWith("/draft-config")) {
    const { draftConfig, expectedRevision } = r.request().postDataJSON();
    if (expectedRevision !== revision) return send({ success: false, message: "Conflict" }, 409);
    row.designRevision = ++revision;
    row.draftConfig = draftConfig;
    return send({ success: true, data: row });
  }
  if (p.endsWith("/preview-token")) return send({ success: true, data: { token: "simulated" } });
  if (p.endsWith("/analytics"))
    return broken
      ? send({}, 500)
      : send({ success: true, data: url.searchParams.has("period") ? { ...stats, orders: 3 } : stats });
  return send({ success: true, data: [] });
});
const check = async (s) => page.getByText(s, { exact: false }).first().waitFor();
const size = async () =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

await page.route("https://*.ezpos.store/**", (r) =>
  r.fulfill({ contentType: "text/html", body: "Draft" }),
);
try {
  await page.goto(origin + "/12/products", { timeout: 60000 });
  await check("Test product 1");
  await size();
  await page.getByText("Select all matching").click();
  await page.getByText("Publish", { exact: true }).click();
  await page.getByText("Apply changes").click();
  await check("Check variant");
  await page.getByText("Retry failures").click();
  await check("1 saved · 0 failed");
  assert.deepEqual(attempts, [[1, 2], [2]]);
  console.log("PASS select all, review and retry only failed IDs");
  await page.goto(origin + "/12/customize", { timeout: 60000 });
  await page.getByLabel("Move hero down").click();
  await page.getByText("Draft saved", { exact: true }).first().waitFor();
  assert.equal(row.draftConfig.sections[0].id, "bar");
  await page.getByText("↶ Undo").click();
  await page.getByText("↷ Redo").click();
  console.log("PASS reorder, autosave, undo and redo");
  await page.getByText("Preview draft").click();
  const frame = page.locator('iframe[title="Storefront draft preview"]');
  await frame.waitFor();
  for (const [device, w] of [
    ["Tablet", 768],
    ["Desktop", 1280],
    ["Mobile", 390],
  ]) {
    await page.getByText(device, { exact: true }).click();
    await page.waitForFunction(
      (w) => document.querySelector("iframe[title='Storefront draft preview']").offsetWidth === w,
      w,
    );
  }
  console.log("PASS preview sizing");
  revision++;
  await page.getByLabel("Move hero up").click();
  await check("Another editor saved");
  await check("Download my edits");
  console.log("PASS stale save blocked with recovery");
  await page.goto(origin + "/12/settings", { timeout: 60000 });
  await page.getByLabel("Dhanmondi counter").check();
  await page.getByLabel("sms", { exact: true }).check();
  await page.getByLabel("Message language").selectOption("bn");
  await page.getByText("Save order policy", { exact: true }).click();
  await page.waitForTimeout(700);
  assert.equal(savedPolicy.methods[0].pickupBranches[0].id, 4);
  assert.equal(savedPolicy.methods[0].serviceLanguage, "bn");
  assert.deepEqual(savedPolicy.methods[0].serviceChannels, ["sms"]);
  await page.getByLabel("Dispatch branch").selectOption("4");
  console.log("PASS branch policy, service channels and routing controls");
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByText("v3", { exact: true }).waitFor();
  assert(restored);
  console.log("PASS restore a design version and refresh history");
  await page.goto(origin + "/12/growth", { timeout: 90000 });
  await page.getByLabel(/TEN ·/).check();
  await page.getByLabel(/Free shipping including/).check();
  await page.getByLabel(/Allowed campaign tags/).fill("winter, repeat");
  await page.getByLabel(/Google Analytics purchases/).check();
  await page.getByText("Preview sample events").click();
  await page.getByText(/GA purchase/).waitFor();
  await page.getByText("Save offers", { exact: true }).click();
  await page.getByText("Offers saved.").waitFor();
  assert.deepEqual(growth.settings.couponIds, [8]);
  assert(growth.settings.test && growth.settings.shipping);
  assert.deepEqual(growth.settings.campaigns, ["winter", "repeat"]);
  await page.getByRole("button", { name: /^approved$/i }).click();
  await page.getByText("Request updated.").waitFor();
  assert.equal(growth.requests[0].status, "approved");
  console.log("PASS save online offers, preview test measurement and moderate a review");
  assert.deepEqual(errors, []);
} catch (e) {
  console.log((await page.locator("body").innerText()).slice(0, 850), errors.slice(0, 2));
  throw e;
} finally {
  await browser.close();
}
