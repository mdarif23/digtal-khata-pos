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
  await expect(page.getByText("All in cart", {exact: true}).first()).toBeVisible();
  await search.fill("interrupt");
  await expect(page.getByText("Catalog unavailable. Retry")).toBeVisible();
  await search.fill("Scan exactly once");
  await expect(page.getByText("All in cart", {exact: true}).first()).toBeVisible();
  await expect(page.getByText("1 in cart · 0 available", {exact: true}).first()).toBeVisible();
  await expect(page.getByRole("button", {name: /charge customer/i})).toBeEnabled();
});

test("replays and competing carts reconcile across two API processes", async ({ request }) => {
  test.skip(process.env.E2E_MULTI_API !== "1", "Requires two isolated local API processes");
  const owner = await seedBusiness(request);
  const headers = authHeaders(owner);
  const b = owner.businessId;
  expect(Number.isSafeInteger(b) && b > 0).toBeTruthy();
  const roots = [BACKEND, "http://localhost:3018"];
  const variants: number[] = [];
  for (let i = 0; i < 6; i++) {
    variants.push((await seedProduct(request, owner, "Parallel receipt !%_ " + i, i < 2 ? 1 : 10)).variantId);
  }
  const post = async (path: string, data: object) => {
    const res = await request.post(BACKEND + "/api/" + path, { headers, data });
    expect(res.ok(), (await res.text()).slice(0, 220)).toBeTruthy();
    return (await res.json()).data;
  };
  await post("finance/activation", {
    accounts: [{ name: "Till", type: "cash", openingBalance: 1000 }, { name: "Bank", type: "bank", openingBalance: 0 }],
    inventoryValue: 1680, ownerCapital: 2680,
  });
  const drawer = await post("registers", { name: "Shared counter" });
  await post("registers/" + drawer.id + "/open", { openingCash: 500 });
  const sale = (variantId: number) => ({
    saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null,
    idempotencyKey: crypto.randomUUID(), reviewedTotal: 100,
    payments: [{ method: "cash", amount: 100, tendered: 100 }],
    items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
  });
  const send = (index: number, data: object) => request.post(roots[index % 2] + "/api/sales", { headers, data });
  const retry = sale(variants[0]!);
  const responses = await Promise.all([send(0, retry), send(1, retry)]);
  expect(responses.map(r => r.status())).toEqual([201, 201]);
  const ids = await Promise.all(responses.map(async r => (await r.json()).data.sale.id));
  expect(ids[0]).toBeGreaterThan(0);
  expect(ids[0]).toBe(ids[1]);
  expect((await send(1, { ...sale(variants[1]!), idempotencyKey: retry.idempotencyKey })).status()).toBe(409);
  const race = await Promise.all(roots.map((_, i) => send(i, sale(variants[1]!))));
  expect(race.map(r => r.status()).sort()).toEqual([201, 404]);
  expect((await race.find(r => r.status() === 404)!.json()).message).toMatch(/Insufficient stock/);
  const start = performance.now();
  const times = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const response = await send(i, sale(variants[2 + (i % 4)]!));
    expect(response.status(), (await response.text()).slice(0, 200)).toBe(201);
    return Math.round(performance.now() - start);
  }));
  console.log("Two-process ledger checkout ms", times.sort((a,b) => a-b)[37], Math.max(...times));
  const history = async (access: Record<string, string>, term: string) => {
    const res = await request.get(roots[1] + "/api/sold_products?pageSize=25&search=" + encodeURIComponent(term), { headers: access });
    expect(res.status()).toBe(200);
    return (await res.json()).items as Array<{ saleId: number; cost?: number }>;
  };
  const matches = await history(headers, "!%_ 0");
  expect(matches).toHaveLength(1);
  expect(matches[0]?.saleId).toBe(ids[0]);
  expect(matches[0]).toHaveProperty("cost");
  expect(await history(headers, "receipt % 0")).toEqual([]);
  const other = await seedBusiness(request);
  expect(await history(authHeaders(other), "!%_ 0")).toEqual([]);
  const employee = await createStaffUser(request, owner, "cashier");
  const login = await request.post(BACKEND + "/api/auth/login", { data: employee });
  const restricted = await history({ ...headers, Authorization: "Bearer " + (await login.json()).accessToken }, "!%_ 0");
  expect(restricted).toHaveLength(1);
  expect(restricted[0]).not.toHaveProperty("cost");
  const session = await request.get(roots[1] + "/api/sessions/current", { headers });
  expect(Number((await session.json()).data.expectedCash)).toBe(4700);
  runE2ESql(`DO $$ BEGIN
    IF current_database() <> 'ezpos_test'
      OR (SELECT count(DISTINCT idempotency_key) FROM sales WHERE business_id = ${b}) <> 42
      OR (SELECT count(*) FROM sale_payments WHERE business_id = ${b}) <> 42
      OR (SELECT sum(amount) FROM sale_payments WHERE business_id = ${b}) IS DISTINCT FROM 4200
      OR EXISTS (SELECT FROM inventory_stock WHERE business_id = ${b} AND quantity <> 0)
      OR (SELECT count(*) FROM journal_entries WHERE business_id = ${b} AND status = 'posted') < 42
      OR EXISTS (SELECT j.id FROM journal_entries j LEFT JOIN journal_entry_lines l ON l.entry_id=j.id
        WHERE j.business_id=${b} AND j.status='posted' GROUP BY j.id HAVING sum(l.debit-l.credit) IS DISTINCT FROM 0)
      THEN RAISE EXCEPTION 'Multi-process ledger, payments or stock did not reconcile'; END IF;
  END $$;`);
});

test("opens a public receipt and customer display without a staff session", async ({ page, request }) => {
  const owner = await seedBusiness(request);
  const headers = authHeaders(owner);
  const { variantId } = await seedProduct(request, owner, "Shared notebook");
  const sale = await request.post(BACKEND + "/api/sales", { headers, data: {
    saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null,
    idempotencyKey: crypto.randomUUID(), reviewedTotal: 100,
    payments: [{ method: "cash", amount: 100, tendered: 100 }],
    items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
  } });
  expect(sale.status()).toBe(201);
  const path = BACKEND + "/api/sales/" + (await sale.json()).data.sale.id + "/receipt-link";
  const link = await request.post(path, { headers, data: {} });
  expect(link.status()).toBe(201);
  const { url } = (await link.json()).data;
  const staffCalls: string[] = [];
  page.on("request", req => {
    const target = new URL(req.url());
    if (target.pathname.startsWith("/api/") && !target.pathname.startsWith("/api/public/")) staffCalls.push(target.pathname);
  });
  await page.goto(url);
  await expect(page.getByRole("button", { name: "Print / Save PDF" })).toBeVisible();
  await expect(page.frameLocator("iframe").getByText(/Shared notebook/).first()).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  expect((await request.post(path + "/revoke", { headers, data: {} })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByText("Receipt link unavailable")).toBeVisible();
  await page.goto("/cfd");
  await expect(page.getByRole("button", { name: "Pair this screen" })).toBeVisible();
  expect(staffCalls).toEqual([]);
  expect(await page.evaluate(async () => {
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      if ((await cache.keys()).some(req => req.url.includes("/receipt/t/"))) return false;
    }
    return true;
  })).toBe(true);
});
