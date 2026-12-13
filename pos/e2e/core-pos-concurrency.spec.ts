import { expect, test } from "@playwright/test";
import { authHeaders, BACKEND, createStaffUser, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("two browser cashiers cannot sell and charge for the same last unit", async ({ browser, request }) => {
  test.setTimeout(120_000);
  const business = await seedBusiness(request);
  const product = `Last unit ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, product, 1);
  const { promise: ready, resolve: release } = Promise.withResolvers<void>();
  let arrived = 0;
  const cashiers = [];
  try {
    for (let i = 0; i < 2; i += 1) {
      const staff = await createStaffUser(request, business, "cashier");
      const login = await request.post(`${BACKEND}/api/auth/login`, { data: staff });
      expect(login.status()).toBe(200);
      const cookie = /ezpos_refresh_token=([^;]+)/.exec(login.headers()["set-cookie"] ?? "");
      expect(cookie).not.toBeNull();
      const context = await browser.newContext();
      cashiers.push(context);
      await injectSession(context, { ...business, refreshToken: cookie![1]! });
    }
    await Promise.all(cashiers.map(async (context) => {
      const page = await context.newPage();
      await page.route(`${BACKEND}/api/sales`, async (route) => {
        if (route.request().method() === "POST") {
          arrived += 1;
          if (arrived === 2) release();
          await ready;
        }
        await route.continue();
      });
      await page.goto(process.env.E2E_POS_ORIGIN ?? "http://localhost:5173");
      await page.getByText(product, { exact: true }).first().click();
      await page.getByRole("button", { name: /charge customer/i }).click();
      await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
    }));
    const results = await Promise.all(cashiers.map(async (context) => {
      const page = context.pages()[0]!;
      const response = page.waitForResponse((reply) => reply.url() === `${BACKEND}/api/sales` && reply.request().method() === "POST");
      await page.getByRole("button", { name: "Confirm Payment" }).click();
      const reply = await response;
      return { page, status: reply.status() };
    }));
    expect(results.filter(({ status }) => status === 201)).toHaveLength(1);
    expect(results.filter(({ status }) => status >= 400 && status < 500)).toHaveLength(1);
    await expect(results.find(({ status }) => status === 201)!.page.getByText("Sale Completed Successfully!")).toBeVisible();
    await expect(results.find(({ status }) => status !== 201)!.page.getByRole("dialog", { name: "Payment" })).toBeVisible();
    for (const id of [business.businessId, variantId]) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
    runE2ESql(`DO $$ BEGIN
      IF current_database() <> 'ezpos_test' THEN RAISE EXCEPTION 'Expected ezpos_test'; END IF;
      IF (SELECT count(*) FROM sales WHERE business_id = ${business.businessId}) <> 1
        OR (SELECT count(*) FROM sale_payments WHERE business_id = ${business.businessId}) <> 1
        OR (SELECT sum(amount) FROM sale_payments WHERE business_id = ${business.businessId}) IS DISTINCT FROM 100
        OR (SELECT sum(quantity) FROM inventory_stock WHERE business_id = ${business.businessId} AND variant_id = ${variantId}) IS DISTINCT FROM 0
        THEN RAISE EXCEPTION 'Last-unit cashiers did not reconcile'; END IF;
    END $$;`);
  } finally {
    release();
    await Promise.all(cashiers.map((context) => context.close()));
  }
});

test("scopes catalog pages and batch snapshots to the current merchant and branch", async ({ request }) => {
  const owner = await seedBusiness(request);
  const other = await seedBusiness(request);
  const item = await seedProduct(request, owner, "Private batch", 2, "batch");
  const own = { ...authHeaders(owner), "X-Location-Id": String(owner.locationId) };
  const foreign = { ...authHeaders(other), "X-Location-Id": String(other.locationId) };
  const query = BACKEND + "/api/products?pageSize=10&variantId=" + item.variantId;
  const batches = (headers: Record<string, string>) => request.post(BACKEND + "/api/variants/batch-snapshots", {
    headers, data: { variantIds: [item.variantId] },
  });
  expect((await (await request.get(query + "&stock=low-stock", { headers: own })).json()).items).toHaveLength(1);
  expect((await (await batches(own)).json()).data).toHaveLength(1);
  expect((await (await request.get(query, { headers: foreign })).json()).items).toEqual([]);
  expect((await (await batches(foreign)).json()).data).toEqual([]);
  const forged = { ...foreign, "X-Location-Id": String(owner.locationId) };
  for (const response of [await batches(forged), await request.get(query, { headers: forged }),
      await request.get(BACKEND + "/api/products/overview", { headers: forged })]) {
    expect([400, 403, 404]).toContain(response.status());
  }
  runE2ESql(`UPDATE products SET status='draft' WHERE id=${item.productId} AND business_id=${owner.businessId}`);
  expect((await (await request.get(query + "&status=active", { headers: own })).json()).items).toEqual([]);
  expect((await (await request.get(query + "&status=draft", { headers: own })).json()).items).toHaveLength(1);
});

test("resolves an off-page barcode, reserves once and recovers from a failed page", async ({ request, page }) => {
  const owner = await seedBusiness(request);
  const item = await seedProduct(request, owner, "Scan exactly once", 1);
  const code = "SCAN-" + item.variantId;
  runE2ESql(`UPDATE product_variants SET barcode='${code}' WHERE id=${item.variantId} AND business_id=${owner.businessId}`);
  await injectSession(page.context(), owner);
  let exactLookups = 0;
  await page.route("**/api/products?**", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has("variantId")) exactLookups++;
    if (params.get("search") === "interrupt") return route.abort("connectionreset");
    // The grid is empty while the code resolves from the server.
    if (!params.has("variantId") && (!params.get("search") || (!exactLookups && params.get("search") === code))) {
      return route.fulfill({ json: { items: [], nextAfterId: null } });
    }
    return route.continue();
  });
  await page.goto(process.env.E2E_POS_ORIGIN ?? "http://localhost:5173");
  const search = page.getByRole("searchbox", {name: "Search products by name, SKU, or barcode"});
  await page.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(page.getByText("No products found")).toBeVisible();
  await search.fill(code);
  await search.press("Enter");
  await expect(search).toHaveValue("");
  await expect(page.getByRole("button", {name: /charge customer/i})).toBeEnabled();
  expect(exactLookups).toBe(1);
  await search.fill(code);
  await expect(page.getByText("Out of stock", {exact: true}).first()).toBeVisible();
  await search.fill("interrupt");
  await expect(page.getByText("Catalog unavailable. Retry")).toBeVisible();
  await search.fill("Scan exactly once");
  await expect(page.getByText("Out of stock", {exact: true}).first()).toBeVisible();
  await expect(page.getByRole("button", {name: /charge customer/i})).toBeEnabled();
});
