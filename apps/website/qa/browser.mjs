import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import {
  chromium,
  firefox,
  webkit,
} from "../../web-pos/node_modules/playwright/index.mjs";

const base = "http://127.0.0.1:3197";
const one = {
  id: 2,
  slug: "sample",
  name: "Example Retail",
  price: 500,
  currency: "BDT",
  interval: "monthly",
  limits: { maxUsers: 3, maxProducts: 500, maxLocations: 1 },
  features: { exports: true },
  onlinePayment: false,
};
const plans = [
  {
    ...one,
    slug: "trial",
    id: 1,
    name: "Example trial",
    signupTrialDays: 14,
    price: 0,
  },
  one,
  { ...one, id: 3, slug: "year", interval: "yearly", price: 5000 },
];
let unavailable = false,
  auth = false,
  created = false,
  expired = false,
  checkoutCalls = 0,
  simulateCheckout = false,
  planUnavailable = false,
  scheduleUnavailable = false,
  scheduled = false,
  delivery = "unavailable",
  historyStatus = null,
  verificationRequests = 0,
  contact = 0,
  changes = [];
const api = createServer((req, res) => {
  res.writeHead(unavailable ? 503 : 200, {
    "Content-Type": "application/json",
  });
  res.end(JSON.stringify(plans));
});
await new Promise((resolve) => api.listen(3198, "127.0.0.1", resolve));
const next = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "-p", "3197", "-H", "127.0.0.1"],
  {
    env: { ...process.env, API_BASE_URL: "http://127.0.0.1:3198" },
    stdio: "inherit",
    windowsHide: true,
  },
);
const engine = process.argv[2] ?? "chromium";
const browser = await { chromium, firefox, webkit }[engine].launch(
  // Windows text scaling can leave Firefox waiting for a fractional viewport.
  engine === "firefox"
    ? { firefoxUserPrefs: { "browser.display.os-zoom-behavior": 0 } }
    : {},
);
const p = await browser.newPage(),
  errors = [],
  overflows = [];
p.on("pageerror", (e) => {
  console.log("pageerror", p.url(), e.message);
  errors.push(e.message);
});
p.setDefaultTimeout(15000);
async function audit(path) {
  await p.addScriptTag({ path: "node_modules/axe-core/axe.min.js" });
  const issues = await p.evaluate(async () =>
    (
      await window.axe.run({
        runOnly: {
          type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
        },
      })
    ).violations.map((v) => [v.id, v.nodes.length, v.nodes[0].target]),
  );
  console.log("axe", path, JSON.stringify(issues));
  assert.deepEqual(issues, []);
}
const dir = engine === "chromium" ? "coverage/screens" : "coverage/" + engine;
mkdirSync(dir, { recursive: true });
const shot = async (name) =>
  p.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
const go = async (path) => {
  if (engine === "webkit" && p.url() !== "about:blank")
    await p.waitForLoadState("networkidle");
  const r = await p.goto(base + path);
  assert.equal(r.status(), 200, path);
  await p.locator("main h1,main form,main .market").first().waitFor();
  await p.evaluate(() => document.fonts.ready);
};
const text = () => p.locator("main").innerText();
const click = (name) =>
  p
    .getByRole("button", { name, exact: true })
    .filter({ visible: true })
    .first()
    .click();
const fill = (id, value) => p.locator("#" + id).fill(value);
const size = (width) => p.setViewportSize({ width, height: 875 });
const testSizes = async (path) => {
  if (process.argv.includes("--journey")) return;
  for (const w of [
    320, 360, 375, 390, 414, 768, 1024, 1280, 1366, 1440, 1920,
  ]) {
    await size(w);
    if (path === "/account/billing" && w < 768) {
      const records = p.locator(".billing-records");
      assert.equal(await records.count(), 2);
      assert.ok(
        await records.evaluateAll((tables) =>
          tables.every((t) => t.scrollWidth <= t.parentElement.clientWidth + 1),
        ),
      );
    }
    await p.evaluate(
      () =>
        new Promise((resolve) => requestAnimationFrame(() => resolve(true))),
    );
    const overflow = await p.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    );
    if (overflow > 1) overflows.push([path, w, overflow]);
    if ([390, 768, 1440].includes(w))
      await shot((path.slice(1).replaceAll("/", "-") || "home") + "-" + w);
  }
};
try {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(base + "/robots.txt");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  let platformAdmin = false;
  let billingUnavailable = false,
    partialHistory = false;
  let settingsUnavailable = false;
  let resendStatus = 500,
    verified = true;
  await p.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname;
    if (url.origin === base) return route.continue();
    if (!path.startsWith("/api/")) return route.abort();
    function send(json, status = 200) {
      return route.fulfill({
        status,
        json,
        headers: {
          "Access-Control-Allow-Origin": base,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Headers":
            "authorization,content-type,x-business-id",
          "Access-Control-Allow-Methods": "GET,PUT,POST,PATCH,OPTIONS",
        },
      });
    }
    if (req.method() === "OPTIONS") return send({});
    if (path.endsWith("/subscription-plans"))
      return send(
        simulateCheckout
          ? plans.map((p) => ({ ...p, onlinePayment: true, checkoutMode: "sandbox" }))
          : plans,
      );
    if (path.endsWith("/payments/initiate")) {
      checkoutCalls++;
      return send({
        success: true,
        data: {
          paymentId: 7,
          amount: 501,
          currency: "BDT",
          gatewayUrl: "https://sandbox.sslcommerz.com/fixture",
        },
      });
    }
    if (path.endsWith("/support/contact")) {
      contact++;
      return send({ success: true }, 201);
    }
    if (path.endsWith("/forgot-password") || path.endsWith("/reset-password"))
      return send({ success: true });
    if (path.endsWith("/verify-email")) return send({ success: true });
    if (path.endsWith("/verify")) {
      verificationRequests++;
      return send({
        success: true,
        data: {
          paymentId: Number(path.split("/").at(-2)),
          verified: /\/(8|9|10|11)\//.test(url.pathname),
          subscriptionEffect: path.includes("/10/")
            ? "renewed"
            : path.includes("/11/")
              ? "unchanged"
              : "activated",
          alreadyVerified: url.pathname.includes("/9/"),
          subscriptionStatus: "active",
        },
      });
    }
    if (path.endsWith("/register")) return send({ success: true }, 201);
    if (path.endsWith("/login")) auth = true;
    if (!auth) return send({}, 401);
    if (path.endsWith("/resend-verification"))
      return send({ success: resendStatus === 200, delivery }, resendStatus);
    const subscription = {
      status: expired ? "expired" : "trialing",
      trial: true,
      currentPeriodEnd: "2027-01-01",
      accessMode: expired ? "read_only" : "full",
    };
    const business = {
      businessId: 42,
      businessName: "Example Shop",
      mode: "physical_only",
      roleSlug: "owner",
      roleName: "Owner",
      subscription,
    };
    if (path.endsWith("/login") || path.endsWith("/refresh"))
      return send({ accessToken: "fixture" });
    if (path.endsWith("/me"))
      return send({
        user: {
          id: 10,
          fullName: "Demo Owner",
          emailVerified: verified,
          platformRole: platformAdmin ? "platform_admin" : null,
          email: "demo@example.com",
        },
        businesses: created
          ? [
              { ...business, businessId: 23, businessName: "Other Shop" },
              business,
            ]
          : [],
      });
    if (path === "/api/businesses") {
      created = true;
      return send({ business: { id: 42 }, subscription }, 201);
    }
    if (/^\/api\/businesses\/\d+$/.test(path) && req.method() === "GET")
      return settingsUnavailable
        ? send({}, 503)
        : send({
            business: {
              ...business,
              id: Number(path.split("/").pop()),
              name: "Example Shop",
              currency: "BDT",
            },
          });
    // Workspace requests include permissions alongside the store list.
    if (path.endsWith("/storefronts") && url.searchParams.get("workspace") === "1") {
      return send({
        success: true,
        data: {
          stores: [],
          access: {
            manage: true,
            hosted: true,
            limit: 1,
            design: true,
            catalog: true,
            orders: true,
            customers: true,
            marketing: true,
            reports: true,
            domains: true,
            premium: false,
          },
        },
      });
    }
    if (
      path.endsWith("/storefronts") ||
      path.endsWith("/storefront-themes") ||
      path.endsWith("/audit-logs")
    )
      return send({ success: true, data: [] });
    if (path.endsWith("/subscription/open"))
      return scheduleUnavailable
        ? send({ success: false }, 503)
        : send({
            success: true,
            data: {
              id: 1,
              planId: 1,
              cancelAtPeriodEnd: scheduled,
              pendingPlanId: null,
            },
          });
    if (path.endsWith("/subscription"))
      return planUnavailable
        ? send({ success: false }, 503)
        : send({
            subscription,
            plan: plans[0],
            usage: { users: 1, products: 0, locations: 1 },
          });
    if (path.endsWith("/change-plan")) {
      changes.push([path, req.postDataJSON()]);
      return send({ success: false, message: "Plan changed" }, 409);
    }
    if (path.endsWith("/payments") && partialHistory)
      return send({ success: true, data: [{ id: 7, status: "succeeded" }] });
    if (path.endsWith("/payments") && historyStatus)
      return send({
        success: true,
        data: [
          {
            id: 7,
            status: historyStatus,
            amount: 500,
            currency: "BDT",
            invoiceNumber: "INV-SAMPLE-001",
          },
        ],
      });
    if (path.endsWith("/invoices") || path.endsWith("/payments"))
      return billingUnavailable
        ? send({ success: false }, 503)
        : send({
            success: true,
            data: [
              {
                id: 1,
                invoiceNumber: "INV-SAMPLE-001",
                total: 500,
                amount: 500,
                currency: "BDT",
                status: simulateCheckout ? "pending" : "paid",
                paidAt: "2026-01-02",
                provider: "Sample",
              },
            ],
          });
    return send({
      success: true,
      business: { mode: "physical_only" },
      data: null,
    });
  });
  await p.addInitScript(() => {
    window.metrics = { cls: 0 };
    window.observedEvents = [];
    window.addEventListener("ezpos:event", (e) =>
      window.observedEvents.push(e.detail),
    );
    if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift"))
      return;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries())
        if (!e.hadRecentInput) window.metrics.cls += e.value;
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) window.metrics.lcp = e.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  });
  if (process.argv.includes("--gallery")) {
    for (const lang of ["en", "bn"]) {
      await go("/demo?lang=" + lang);
      const gallery = p.locator('section[aria-labelledby="screens"]');
      assert.equal(await gallery.locator('a[href="/pricing"]').count(), 1);
      const canonical = await p
        .locator('link[rel="canonical"]')
        .getAttribute("href");
      assert.equal(new URL(canonical).search, lang === "bn" ? "?lang=bn" : "");
      const images = gallery.locator("a img");
      assert.equal(await images.count(), 2);
      for (const img of await images.all()) {
        await img.scrollIntoViewIfNeeded();
        await img.evaluate((node) => node.decode());
        assert.ok(
          await img.evaluate(
            (node) =>
              node.naturalWidth > 0 &&
              node.alt.length > 0 &&
              node.parentElement.href === node.src,
          ),
        );
      }
      const footer = p.locator("footer.foot");
      await footer.scrollIntoViewIfNeeded();
      for (const path of ["/pricing", "/terms", "/privacy", "/refund-policy"]) {
        await footer
          .locator('a[href="' + path + '"]')
          .first()
          .waitFor();
      }
      await audit("/demo?lang=" + lang);
      for (const width of [320, 390, 768, 1440]) {
        await size(width);
        await p.evaluate(() => document.fonts.ready);
        assert.ok(
          await p.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        );
        if (width === 1440 || width === 390)
          await gallery.screenshot({
            path: dir + "/gallery-" + lang + "-" + width + ".png",
          });
      }
      await p.waitForLoadState("networkidle");
    }
    assert.deepEqual(errors, []);
    for (const path of ["/terms", "/privacy", "/refund-policy"]) {
      await go(path + "?lang=bn");
      const links = p.locator('main nav[lang="bn"] a');
      assert.equal(await links.count(), path === "/refund-policy" ? 5 : 7);
      assert.ok(
        await links.evaluateAll((items) =>
          items.every(
            (a) =>
              /[\u0980-\u09ff]/.test(a.textContent) &&
              document.getElementById(a.hash.slice(1))?.tagName === "H2",
          ),
        ),
      );
      const canonical = await p
        .locator('link[rel="canonical"]')
        .getAttribute("href");
      assert.equal(new URL(canonical).search, "?lang=bn");
      const originals = p.locator("main details");
      assert.equal(await originals.count(), 1 + (await links.count()));
      for (const section of await p
        .locator("main section[aria-labelledby]")
        .all()) {
        assert.match(await section.locator("h2").innerText(), /[অ-হ]/);
        const translated = section.locator(":scope > div > p");
        assert.equal(
          await translated.count(),
          await section.locator("details p").count(),
        );
        for (const paragraph of await translated.allInnerTexts())
          assert.match(paragraph, /[অ-হ]/);
      }
      await originals.first().locator("summary").click();
      await originals.first().locator("p").waitFor();
      await size(320);
      assert.ok(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      await audit(path + "?lang=bn");
      await shot("bn-" + path.slice(1) + "-320");
    }
    assert.deepEqual(errors, []);
    console.log("gallery passed", engine);
  } else await runJourneys();

  async function runJourneys() {
    await size(1440);
    await go("/");
    await p.getByText("Start 14-day free trial").first().waitFor();
    await p.waitForTimeout(600);
    console.log(
      "home lab",
      await p.evaluate(() => ({
        ...window.metrics,
        bytes: performance
          .getEntriesByType("resource")
          .reduce((a, r) => a + r.transferSize, 0),
      })),
    );
    const preview = p.locator(".home .register");
    const rice = preview.getByRole("button", { name: /Rice/ });
    await rice.click();
    await preview.locator('[aria-live="polite"]').getByText("৳415").waitFor();
    await preview
      .locator("aside")
      .screenshot({ path: dir + "/register-rail.png" });
    const industry = p.locator('.home a[href="/industries/grocery"].panel');
    await industry.scrollIntoViewIfNeeded();
    await p.evaluate(async () => {
      const urls = [".register aside span", ".directory-icon"].map(
        (selector) =>
          getComputedStyle(document.querySelector(selector)).backgroundImage,
      );
      for (const url of urls) {
        const img = new Image();
        img.src = url.slice(5, -2);
        await img.decode();
        if (!img.naturalWidth) throw Error("Missing preview graphic");
      }
    });
    await industry.screenshot({ path: dir + "/industry-grocery.png" });
    await p.evaluate(() => window.scrollTo(0, 0));
    await click("Product");
    await p.keyboard.press("Escape");
    assert.equal(
      await p.locator("#group0").getAttribute("aria-expanded"),
      "false",
    );
    await size(375);
    await click("Menu");
    await click("Solutions");
    await p.locator("header").getByText("Grocery", { exact: true }).click();
    await p.waitForURL("**/industries/grocery");
    await go("/demo");
    await click("Next");
    await click("Previous");
    await go("/features");
    await p.locator("main a[href='/features/inventory']").first().click();
    await p.waitForURL("**/features/inventory");
    await p.waitForFunction(() => document.title.includes("Inventory"));
    await go("/faq");
    await p.locator("summary").first().click();
    await go("/contact-sales");
    await click("Send message");
    assert.equal(contact, 0);
    await fill("contact-name", "Test Shop");
    await fill("contact-email", "test@example.com");
    await fill("contact-message", "Example question for a fixture only");
    await click("Send message");
    await p.getByText("Message received").waitFor();
    assert.equal(contact, 1);
    await go("/");
    await p.waitForLoadState("networkidle");
    await p.locator("header .lang").click();
    await p.waitForURL("**/*lang=bn");
    await go("/pricing");
    await p.waitForLoadState("networkidle");
    await p.reload();
    assert.equal(await p.locator("html").getAttribute("lang"), "bn");
    await testSizes("/bangla-pricing");
    await go("/?lang=bn");
    await testSizes("/bangla");
    await go("/forgot-password");
    await click("লিংক পাঠান");
    await p.getByText("সঠিক ইমেইল দিন").waitFor();
    await fill("forgot-email", "test@example.com");
    await click("লিংক পাঠান");
    await p.getByText("ইমেইল দেখুন").waitFor();
    await go("/reset-password");
    await p.getByRole("link", { name: "নতুন লিংক নিন" }).waitFor();
    await go("/reset-password?token=fixture");
    await fill("reset-password", "fixtureonly");
    await fill("reset-confirm", "fixtureonly");
    await click("পাসওয়ার্ড বদলান");
    await p.getByText("পাসওয়ার্ড বদলেছে").waitFor();
    await go("/verify-email");
    await p.getByText("ইমেইলের সম্পূর্ণ লিংক খুলুন।").waitFor();
    await go("/?lang=en");
    await click("Online");
    await go("/sign-up");
    await p
      .locator('button[aria-pressed="true"]')
      .filter({ hasText: "Online only" })
      .waitFor();
    await click("Physical shop Counter sales at a store.");
    if (!process.argv.includes("--journey")) {
      for (const path of [
        "/",
        "/demo",
        "/features",
        "/features/inventory",
        "/industries",
        "/industries/grocery",
        "/pricing",
        "/contact",
        "/contact-sales",
        "/faq",
        "/about",
        "/security",
        "/hardware",
        "/help",
        "/migration",
        "/blog",
        "/tutorials",
        "/getting-started",
        "/integrations",
        "/sign-up",
        "/sign-in",
        "/forgot-password",
        "/developers",
        "/terms",
        "/privacy",
        "/refund-policy",
      ]) {
        await go(path);
        await testSizes(path);
        if (
          [
            "/",
            "/pricing",
            "/sign-up",
            "/demo",
            "/contact-sales",
            "/faq",
          ].includes(path)
        )
          await audit(path);
        console.log(path, await p.title());
      }
      const xml = await (await fetch(base + "/sitemap.xml")).text();
      for (const [, link] of xml.matchAll(/<loc>(.*?)<\/loc>/g)) {
        const u = new URL(link);
        if (u.search || !/^\/(features|industries)\//.test(u.pathname))
          continue;
        await go(u.pathname);
        await testSizes(u.pathname);
      }
    }
    console.log("public", overflows, errors);
    unavailable = true;
    await go("/pricing");
    assert.match(await text(), /load prices/);
    unavailable = false;
    await p.getByRole("link", { name: "Retry pricing", exact: true }).click();
    await p.getByText("Find your plan").click();
    await click("Check fit");
    await p.getByText(/Matches your/).waitFor();
    await size(375);
    await p.getByText("Choose Example Retail").click();
    await p.getByText(/Example Retail.*monthly/).waitFor();
    await go("/verify-email?token=fixture");
    await p.getByText("Email verified", { exact: true }).waitFor();
    await p.getByText(/Example Retail.*monthly/).waitFor();
    await go("/pricing");
    await click("Yearly");
    await p.getByText("Choose Example Retail").click();
    await p.waitForURL("**/sign-up");
    await p.getByText(/Example Retail.*yearly/).waitFor();
    for (const [id, v] of Object.entries({
      fullName: "Demo Owner",
      businessName: "Example Shop",
      email: "demo@example.com",
      password: "FixtureOnly12",
      confirmPassword: "FixtureOnly12",
    }))
      await fill(id, v);
    await click("Create account");
    await p.waitForURL("**/dashboard*");
    await click("Create business");
    await p.waitForURL("**/onboarding*");
    await p
      .locator("#onboarding-business-name, #onboarding-name, input")
      .first()
      .waitFor();
    await testSizes("/onboarding");
    planUnavailable = true;
    for (let i = 0; i < 3; i++) await click("Continue");
    await p.getByText(/Plan details unavailable/).waitFor();
    assert.doesNotMatch(await text(), /Your free trial is active/);
    planUnavailable = false;
    await click("Retry");
    await p.getByText(/Your free trial is active/).waitFor();
    await click("Review subscription");
    await p.getByText(/Example Retail · Selected/).waitFor();
    await testSizes("/subscription");
    assert.equal(await p.locator("main select").first().inputValue(), "42");
    p.once("dialog", (d) => d.accept());
    await click("Switch to this plan");
    await p.waitForFunction(() =>
      document.querySelector("main")?.textContent.includes("Plan changed"),
    );
    assert.equal(changes[0][0], "/api/businesses/42/subscription/change-plan");
    assert.equal(changes[0][1].quote.interval, "yearly");
    scheduleUnavailable = true;
    await go("/account/subscription");
    await p.getByText(/Subscription unavailable/).waitFor();
    assert.equal(
      await p.getByRole("button", { name: "Cancel", exact: true }).count(),
      0,
    );
    scheduleUnavailable = false;
    scheduled = true;
    await click("Retry");
    await p.getByText(/Cancellation is scheduled/).waitFor();
    await size(390);
    await p.waitForFunction(() => {
      const current = document.querySelector('main nav [aria-current="page"]');
      if (!current) return false;
      const rect = current.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth;
    });
    await shot("scheduled-cancellation-390");
    await click("End access early");
    await p
      .getByRole("button", { name: "Cancel immediately", exact: true })
      .waitFor();
    assert.equal(
      await p
        .getByRole("button", { name: "Cancel at period end", exact: true })
        .count(),
      0,
    );
    await click("Keep scheduled date");
    await p.getByRole("button", { name: "Reactivate", exact: true }).waitFor();
    assert.equal(
      await p.getByRole("button", { name: "Cancel", exact: true }).count(),
      0,
    );
    scheduled = false;
    expired = true;
    await go("/account/subscription");
    await p.getByText(/Read-only access/).waitFor();
    verified = false;
    settingsUnavailable = true;
    await go("/account/settings?lang=bn");
    await p.getByText(/ব্যবসার তথ্য লোড হয়নি/).waitFor();
    assert.equal(await p.locator("#settings-biz-name").count(), 0);
    settingsUnavailable = false;
    await click("আবার চেষ্টা করুন");
    await p.locator("#settings-biz-name").waitFor();
    await click("যাচাইয়ের ইমেইল পাঠান");
    await p.getByText("ইমেইল পাঠানো যায়নি। আবার চেষ্টা করুন।").waitFor();
    resendStatus = 429;
    await click("যাচাইয়ের ইমেইল পাঠান");
    await p.getByText("এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।").waitFor();
    resendStatus = 200;
    await click("যাচাইয়ের ইমেইল পাঠান");
    await p.getByText(/ইমেইল পাঠানোর সেবা এখন চালু নেই/).waitFor();
    delivery = "accepted";
    await click("যাচাইয়ের ইমেইল পাঠান");
    await p.getByText(/অনুরোধ গ্রহণ করা হয়েছে। ইনবক্স দেখুন/).waitFor();
    verified = true;
    await go("/account/subscription");
    await p.getByText(/এখন শুধু দেখতে পারবেন/).waitFor();
    await testSizes("/bangla-subscription");
    await go("/account/online-store");
    await p
      .getByRole("heading", { name: "অনলাইন স্টোর", exact: true })
      .waitFor();
    await p.getByRole("heading", { name: "আপনার স্টোর তৈরি করুন" }).waitFor();
    await click("স্টোর তৈরি করুন");
    await p.locator("#store-name").waitFor();
    await testSizes("/bangla-store");
    await p.waitForLoadState("networkidle");
    await p.goto(base + "/saas-admin/audit-logs");
    await p.getByText("প্ল্যাটফর্ম প্রশাসকের অনুমতি প্রয়োজন।").waitFor();
    await p.waitForLoadState("networkidle");
    platformAdmin = true;
    await p.reload();
    await p.getByText("প্রশাসকের কোনো কাজ এখনও নথিভুক্ত হয়নি।").waitFor();
    await testSizes("/bangla-audit");
    platformAdmin = false;
    billingUnavailable = true;
    await go("/account?lang=en");
    await p.getByText(/Billing history is incomplete/).waitFor();
    assert.doesNotMatch(await text(), /No payments recorded/);
    await p.waitForLoadState("networkidle");
    await p.goto(base + "/account/billing");
    await p.getByText(/Billing history is incomplete/).waitFor();
    billingUnavailable = false;
    partialHistory = true;
    await click("Retry billing");
    await p.getByText(/Billing history is incomplete/).waitFor();
    await p.waitForLoadState("networkidle");
    partialHistory = false;
    await click("Retry billing");
    await p.getByText("INV-SAMPLE-001").first().waitFor();
    simulateCheckout = true;
    await go("/account/billing");
    await click("Test payment");
    await p.getByText(/Checkout details could not be confirmed/).waitFor();
    assert.equal(checkoutCalls, 1);
    assert.equal(p.url(), base + "/account/billing");
    simulateCheckout = false;
    for (const path of ["/account", "/account/billing", "/dashboard"]) {
      await go(path);
      await p.locator("main h1").first().waitFor();
      await testSizes(path);
    }
    await size(1440);
    await go("/");
    await p
      .locator("header")
      .getByText("Account", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    await p.locator('.home .plans a[href="/dashboard"]').first().waitFor();
    await p.locator('footer a[href="/account/subscription"]').waitFor();
    assert.equal(await p.locator('.home a.action[href="/sign-up"]').count(), 0);
    await go("/payment/failed?businessId=42&paymentId=7");
    assert.match(await text(), /Back to billing/);
    await go("/payment/canceled");
    await p.getByRole("heading", { name: "Payment not confirmed" }).waitFor();
    assert.match(await text(), /This link is missing its payment reference/);
    assert.equal(
      await p.getByRole("link", { name: "Back to billing" }).getAttribute("href"),
      "/account/billing",
    );
    const beforeVerify = verificationRequests;
    await go("/payment/success?paymentId=7&businessId=77&val_id=sample");
    await p.getByText(/Sign in with an account that has access/).waitFor();
    assert.equal(verificationRequests, beforeVerify);
    await go("/payment/success?paymentId=7&businessId=42&val_id=sample");
    assert.doesNotMatch(await text(), /Payment confirmed/);
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    await go("/payment/success?paymentId=8&businessId=42&val_id=sample");
    await p.getByText("Payment confirmed", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.observedEvents), [
      "subscription_activated",
    ]);
    await go("/payment/success?paymentId=10&businessId=42&val_id=sample");
    await p.getByText("Payment confirmed", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.observedEvents), [
      "subscription_renewed",
    ]);
    await go("/payment/success?paymentId=11&businessId=42&val_id=sample");
    await p.getByText("Payment confirmed", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    await go("/payment/success?paymentId=9&businessId=42&val_id=sample");
    await p.getByText("This payment was already verified.").waitFor();
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    const beforeHistory = verificationRequests;
    await go("/payment/success?paymentId=7&businessId=42&lang=bn");
    await p.getByText("পেমেন্টের তথ্য পাওয়া যায়নি।", { exact: true }).waitFor();
    assert.equal(verificationRequests, beforeHistory);
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    historyStatus = "pending";
    await go("/payment/success?paymentId=7&businessId=42&lang=bn");
    await p.getByText("পেমেন্ট প্রক্রিয়াধীন", { exact: true }).waitFor();
    await click("আবার যাচাই করুন");
    await p.getByText("পেমেন্ট প্রক্রিয়াধীন", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    historyStatus = "succeeded";
    await click("আবার যাচাই করুন");
    await p.getByText("এই পেমেন্ট আগেই যাচাই হয়েছে।").waitFor();
    assert.equal(verificationRequests, beforeHistory);
    assert.deepEqual(await p.evaluate(() => window.observedEvents), []);
    await go("/payment/canceled");
    await p.getByRole("link", { name: "বিলে ফিরুন" }).waitFor();
    await go("/?lang=bn");
    await go("/account");
    await p.locator("main select").first().waitFor();
    assert.equal(await p.locator("html").getAttribute("lang"), "bn");
    await go("/sign-in?lang=en");
    await fill("email", "demo@example.com");
    await fill("password", "FixtureOnly12");
    await click("Sign in to ezPos");
    await p.waitForURL("**/dashboard*");
    await p.waitForLoadState("networkidle");
    console.log("all", overflows, errors);
    assert.deepEqual(errors, []);
    assert.deepEqual(overflows, []);
  }
} catch (e) {
  console.log(
    p.url(),
    (await text().catch(() => "")).slice(0, 600),
    overflows,
    errors,
  );
  await shot("error");
  throw e;
} finally {
  await browser.close();
  next.kill();
  api.close();
}
