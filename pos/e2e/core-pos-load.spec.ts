import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, freemem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { authHeaders, BACKEND, createStaffUser, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

const productCount = 10_000;
const saleCount = 6_000;
const purchaseCount = 2_000;
const cashierCount = 8;
const salesPerCashier = 10;
const largeOrderLines = 80;

type Sample = { ms: number; bytes: number; status: number };

function summarize(samples: Sample[], elapsedMs: number) {
  const sorted = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(sorted[Math.ceil(p * sorted.length) - 1]!);
  return {
    count: samples.length,
    medianMs: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: percentile(1),
    responseBytes: Math.max(...samples.map(({ bytes }) => bytes)),
    nonSuccesses: samples.filter(({ status }) => status < 200 || status >= 300).length,
    elapsedMs: Math.round(elapsedMs),
    requestsPerSecond: Math.round(samples.length * 10000 / elapsedMs) / 10,
  };
}

function responseTimer(request: APIRequestContext) {
  return async function timed(path: string, headers: Record<string, string>, data?: object) {
    const start = performance.now();
    const reply = await request.fetch(`${BACKEND}/api${path}`, { headers, ...(data ? { method: "POST", data } : {}) });
    try {
      const raw = await reply.body();
      const body = JSON.parse(raw.toString("utf8"));
      return { sample: { ms: performance.now() - start, bytes: raw.length, status: reply.status() }, body };
    } finally {
      await reply.dispose();
    }
  };
}

function seedHistory(business: number, location: number, variant: number) {
  if (![business, location, variant].every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error("Expected IDs from the new load-test business");
  }
  runE2ESql(`BEGIN;
    DO $$ BEGIN
      IF current_database() <> 'ezpos_test' OR NOT EXISTS (
        SELECT 1 FROM locations WHERE id = ${location} AND business_id = ${business}
      ) THEN RAISE EXCEPTION 'Expected isolated load-test database and business location'; END IF;
    END $$;
    WITH catalog AS (
      INSERT INTO products (business_id, name, has_variants, product_type, tracking_type, status)
      SELECT ${business}, 'Load catalog item ' || n, n % 20 = 0, 'physical', 'none', 'active'
      FROM generate_series(1, ${productCount}) AS n RETURNING id, has_variants
    ), variants AS (
      INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
      SELECT ${business}, p.id, 'LOAD-' || p.id || '-' || v, 100, v = 1, 'active'
      FROM catalog p CROSS JOIN LATERAL generate_series(1, CASE WHEN p.has_variants THEN 6 ELSE 1 END) AS v
      RETURNING id
    )
    INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
    SELECT ${business}, id, ${location}, 10, 0 FROM variants;

    WITH invoices AS (
      INSERT INTO sales (business_id, location_id, invoice_number, created_at, purchase_date, subtotal, final_total)
      SELECT ${business}, ${location}, 'LOAD-SALE-' || n, now() - n * interval '1 minute', now() - n * interval '1 minute', 300, 300
      FROM generate_series(1, ${saleCount}) AS n RETURNING id
    ), lines AS (
      INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale, line_total)
      SELECT ${business}, id, ${variant}, 1, 100, 40, 100 FROM invoices CROSS JOIN generate_series(1, 3)
    )
    INSERT INTO sale_payments (business_id, sale_id, payment_method, amount)
    SELECT ${business}, id, 'cash', 300 FROM invoices;

    WITH orders AS (
      INSERT INTO purchases (business_id, location_id, purchase_order_number, purchase_date, currency, subtotal, total_amount, due_amount)
      SELECT ${business}, ${location}, 'LOAD-PO-' || n, now() - n * interval '3 minutes', 'BDT', 240, 240, 240
      FROM generate_series(1, ${purchaseCount}) AS n RETURNING id
    )
    INSERT INTO purchase_items (business_id, purchase_id, variant_id, quantity, received_quantity, unit_cost)
    SELECT ${business}, id, ${variant}, 1, 0, 40 FROM orders CROSS JOIN generate_series(1, 6);
    COMMIT;`);
}

test("sustains mixed core POS traffic", async ({ request }, testInfo) => {
  test.skip(process.env.E2E_CORE_POS_SUSTAINED !== "1", "Opt in to sustained writes on the local test database");
  const minutes = Number(process.env.E2E_CORE_POS_LOAD_MINUTES ?? 5);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10) {
    throw new Error("Set E2E_CORE_POS_LOAD_MINUTES to an integer from 5 to 10");
  }
  const durationMs = minutes * 60_000;
  test.setTimeout(durationMs + 180_000);
  const dbUrl = process.env.E2E_DATABASE_URL;
  const url = dbUrl && new URL(dbUrl);
  if (!url || url.pathname !== "/ezpos_test" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Sustained load requires a local ezpos_test database");
  }
  const backendRequire = createRequire(new URL("../../ezPosBackend/package.json", import.meta.url));
  const { Client } = backendRequire("pg");
  const db = new Client({ connectionString: dbUrl, statement_timeout: 4_000, application_name: "ezpos_sustained_sampler" });
  await db.connect();
  try {
    expect((await db.query("SELECT current_database() AS name")).rows[0].name).toBe("ezpos_test");
    const business = await seedBusiness(request);
    const { variantId } = await seedProduct(request, business, "Sustained cashier item", 5000);
    const locationId = business.locationId;
    expect(locationId).toBeTruthy();
    seedHistory(business.businessId, locationId!, variantId);
    const headers = { ...authHeaders(business), "X-Location-Id": String(locationId) };
    const cashiers: Record<string, string>[] = [];
    for (let i = 0; i < cashierCount; i += 1) {
      const staff = await createStaffUser(request, business, "cashier");
      const login = await request.post(`${BACKEND}/api/auth/login`, { data: staff });
      expect(login.status()).toBe(200);
      cashiers.push({ ...headers, Authorization: `Bearer ${(await login.json()).accessToken}` });
    }

    const readers = {
      catalog: "/products",
      salesHistory: "/sold_products",
      purchaseList: "/purchases/list?page=1&pageSize=50",
      purchaseSearch: "/purchases/list?search=LOAD-PO-2000",
      receivingItems: "/purchases/items",
    };
    for (const path of Object.values(readers)) {
      const warm = await fetch(`${BACKEND}/api${path}`, { headers, signal: AbortSignal.timeout(30000) });
      expect(warm.status).toBe(200);
      await warm.arrayBuffer();
    }

    const samples: Record<string, (Sample & { startedMs: number; headersMs: number; readMs: number; parseMs: number; error?: string })[]> = {
      checkout: [], catalog: [], salesHistory: [], purchaseList: [], purchaseSearch: [], receivingItems: [],
    };
    const checkoutIds: number[] = [];
    const telemetry: { atMs: number; hostFreeBytes: number; hostCpuBusyPct: number; dbActivity?: unknown; sampleError?: string }[] = [];
    const measurementStarted = performance.now();
    const deadline = measurementStarted + durationMs;
    function cpuTotals() {
      return cpus().reduce(({ total, idle }, { times }) => ({
        total: total + Object.values(times).reduce((sum, time) => sum + time, 0), idle: idle + times.idle,
      }), { total: 0, idle: 0 });
    }
    let previousCpu = cpuTotals();

    async function paced(offset: number, interval: number, work: () => Promise<void>) {
      await delay(offset);
      while (performance.now() < deadline) {
        const started = performance.now();
        await work();
        await delay(Math.max(0, Math.min(deadline, started + interval) - performance.now()));
      }
    }

    async function measure(name: string, path: string, auth: Record<string, string>, data?: object) {
      const started = performance.now();
      const sample = { startedMs: Math.round(started - measurementStarted), ms: 0, bytes: 0, status: 0, headersMs: 0, readMs: 0, parseMs: 0, error: undefined as string | undefined };
      try {
        const res = await fetch(`${BACKEND}/api${path}`, {
          headers: auth, ...(data ? { method: "POST", body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30_000),
        });
        sample.headersMs = Math.round(performance.now() - started);
        sample.status = res.status;
        const raw = await res.arrayBuffer();
        sample.readMs = Math.round(performance.now() - started) - sample.headersMs;
        sample.bytes = raw.byteLength;
        const parseStart = performance.now();
        const parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
        sample.parseMs = Math.round(performance.now() - parseStart);
        if (name === "checkout" && res.status === 201) checkoutIds.push(parsed.data.sale.id);
        if (name === "purchaseSearch" && res.status === 200) {
          if (parsed.data.length !== 1 || parsed.data[0].purchaseOrderNumber !== "LOAD-PO-2000") sample.error = "Unexpected search result";
        }
      } catch (error) {
        sample.error = error instanceof Error ? error.name : "Unknown error";
      } finally {
        sample.ms = Math.round(performance.now() - started);
        samples[name]!.push(sample);
      }
    }

    await Promise.all([
      ...cashiers.map((cashier, index) => paced(index * 125, 1000, () => measure("checkout", "/sales", cashier, {
        saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null,
        idempotencyKey: crypto.randomUUID(), reviewedTotal: 100,
        payments: [{ method: "cash", amount: 100, tendered: 100 }],
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
      }))),
      ...Object.entries(readers).map(([name, path], index) => paced(index * 650, 3000, () => measure(name, path, headers))),
      paced(0, 2000, async () => {
        const cpu = cpuTotals();
        const totalDelta = cpu.total - previousCpu.total;
        const idleDelta = cpu.idle - previousCpu.idle;
        previousCpu = cpu;
        const sample: (typeof telemetry)[number] = {
          atMs: Math.round(performance.now() - measurementStarted), hostFreeBytes: freemem(),
          hostCpuBusyPct: totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0,
        };
        try {
          sample.dbActivity = (await db.query(`
            SELECT state, wait_event_type, wait_event, count(*)::int AS connections,
              round(max(extract(epoch from clock_timestamp() - query_start)) * 1000)::int AS oldest_query_ms,
              sum(cardinality(pg_blocking_pids(pid)))::int AS blocking_edges,
              CASE WHEN state = 'idle' THEN 'idle'
                WHEN query ILIKE '%WITH matches AS MATERIALIZED%' THEN 'purchase_list'
                WHEN query ILIKE '%jsonb_build_object%' AND query ILIKE '%inventory_stock%' THEN 'catalog'
                WHEN query ILIKE '%sale_items%' THEN 'sale_items'
                WHEN query ILIKE '%purchase_items%' THEN 'purchase_items'
                ELSE 'other' END AS operation
            FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
            GROUP BY state, wait_event_type, wait_event, operation
          `)).rows;
        } catch (error) {
          sample.sampleError = error instanceof Error ? error.name : "Unknown error";
        }
        telemetry.push(sample);
      }),
    ]);

    const elapsedMs = Math.round(performance.now() - measurementStarted);
    const reconciliation = (await db.query(`
      SELECT (SELECT count(*)::int FROM sales WHERE business_id = $1) AS sales,
        (SELECT count(*)::int FROM sale_payments WHERE business_id = $1 AND sale_id = ANY($3::int[])) AS payments,
        (SELECT sum(amount)::float8 FROM sale_payments WHERE business_id = $1 AND sale_id = ANY($3::int[])) AS paid,
        (SELECT sum(quantity)::float8 FROM inventory_stock WHERE business_id = $1 AND variant_id = $2) AS stock
    `, [business.businessId, variantId, checkoutIds])).rows[0];
    const workloads = Object.fromEntries(Object.entries(samples).map(([name, entries]) => [name, summarize(entries, elapsedMs)]));
    const path = testInfo.outputPath("core-pos-sustained.json");
    await writeFile(path, JSON.stringify({ durationMs, elapsedMs, fixture: { products: productCount + 1, saleCount, purchaseCount, cashierCount, readers: Object.keys(readers).length }, workloads, reconciliation, samples, telemetry }, null, 2));
    await testInfo.attach("Sustained load results", { path, contentType: "application/json" });
    for (const [name, entries] of Object.entries(samples)) {
      expect.soft(entries.length, name).toBeGreaterThan(20);
      expect.soft(entries.filter(({ status, error }) => status < 200 || status >= 300 || error), name).toHaveLength(0);
    }
    expect(new Set(checkoutIds).size).toBe(checkoutIds.length);
    expect(reconciliation).toEqual({ sales: saleCount + checkoutIds.length, payments: checkoutIds.length, paid: checkoutIds.length * 100, stock: 5000 - checkoutIds.length });
    expect(telemetry.filter(({ dbActivity }) => dbActivity).length).toBeGreaterThan(30);
  } finally {
    await db.end();
  }
});

test("measures large catalogs, histories and orders alongside eight cashiers", async ({ browser: edge, page, request }, testInfo) => {
  test.skip(process.env.E2E_CORE_POS_LOAD !== "1", "Opt in to synthetic production-size fixtures");
  test.setTimeout(360_000);
  page.setDefaultTimeout(20_000);
  const business = await seedBusiness(request);
  const sellingProduct = await seedProduct(request, business, "Cashier load item", 500);
  const location = business.locationId;
  expect(location).toBeTruthy();
  seedHistory(business.businessId, location!, sellingProduct.variantId);
  const headers = { ...authHeaders(business), "X-Location-Id": String(location) };
  const timed = responseTimer(request);

  const catalog = await timed("/products", headers);
  expect(catalog.sample.status).toBe(200);
  const products = Array.isArray(catalog.body) ? catalog.body : catalog.body.data;
  expect(products).toHaveLength(productCount + 1);
  expect(products.reduce((sum: number, entry: { variants: unknown[] }) => sum + entry.variants.length, 0)).toBe(12_501);
  const history = await timed("/sold_products", headers);
  expect(history.sample.status).toBe(200);
  expect(history.body).toHaveLength(saleCount * 3);
  const purchaseList = await timed("/purchases/list?page=1&pageSize=50", headers);
  expect(purchaseList.sample.status).toBe(200);
  expect(purchaseList.body.data).toHaveLength(50);
  const purchaseItems = await timed("/purchases/items", headers);
  expect(purchaseItems.sample.status).toBe(200);
  expect(purchaseItems.body).toHaveLength(purchaseCount * 6);

  const cashierHeaders: Record<string, string>[] = [];
  let cashierCookie: string | undefined;
  for (let i = 0; i < cashierCount; i += 1) {
    const staff = await createStaffUser(request, business, "cashier");
    const login = await request.post(`${BACKEND}/api/auth/login`, { data: staff });
    expect(login.status()).toBe(200);
    const { accessToken } = await login.json();
    cashierHeaders.push({ ...headers, Authorization: `Bearer ${accessToken}` });
    cashierCookie ??= /ezpos_refresh_token=([^;]+)/.exec(login.headers()["set-cookie"] ?? "")?.[1];
  }

  const paths = {
    catalog: "/products",
    salesHistory: "/sold_products",
    purchaseList: "/purchases/list?page=1&pageSize=50",
    receivingItems: "/purchases/items",
  };
  const workloads: Record<string, ReturnType<typeof summarize>> = {};
  for (const [name, path] of Object.entries(paths)) {
    const start = performance.now();
    const samples: Sample[] = [];
    for (let i = 0; i < 12; i += 1) samples.push((await timed(path, headers)).sample);
    workloads[`warm_${name}`] = summarize(samples, performance.now() - start);
  }

  const mixedStart = performance.now();
  const checkoutSamples: Sample[] = [];
  const checkoutIds: number[] = [];
  const readSamples: Record<string, Sample[]> = Object.fromEntries(Object.keys(paths).map((name) => [name, []]));
  await Promise.all([
    ...cashierHeaders.map(async (cashier) => {
      for (let i = 0; i < salesPerCashier; i += 1) {
        const { sample, body } = await timed("/sales", cashier, {
          saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null,
          idempotencyKey: crypto.randomUUID(), reviewedTotal: 100,
          payments: [{ method: "cash", amount: 100, tendered: 100 }],
          items: [{ variantId: sellingProduct.variantId, quantity: 1, unitPrice: 100, discount: null }],
        });
        checkoutSamples.push(sample);
        if (sample.status === 201) checkoutIds.push(body.data.sale.id);
      }
    }),
    ...Object.entries(paths).map(async ([name, path]) => {
      for (let i = 0; i < 6; i += 1) readSamples[name]!.push((await timed(path, headers)).sample);
    }),
  ]);
  const mixedElapsed = performance.now() - mixedStart;
  workloads.mixed_checkout = summarize(checkoutSamples, mixedElapsed);
  for (const [name, samples] of Object.entries(readSamples)) workloads[`mixed_${name}`] = summarize(samples, mixedElapsed);

  const requestedLines = products.filter((entry: { name: string }) => entry.name.startsWith("Load catalog item "))
    .slice(0, largeOrderLines).map((entry: { variants: { id: number }[] }) => ({ variantId: entry.variants[0]!.id, quantity: 2, purchasePrice: 40 }));
  const largeWrites: Sample[] = [];
  const largeReceipts: Sample[] = [];
  const receivedOrders: number[] = [];
  const largeStart = performance.now();
  for (let i = 0; i < 5; i += 1) {
    const order = await timed("/purchases", headers, { idempotencyKey: crypto.randomUUID(), supplierId: null, purchaseDate: new Date().toISOString(), items: requestedLines });
    largeWrites.push(order.sample);
    expect(order.sample.status, JSON.stringify(order.body)).toBe(201);
    const id = order.body.data.id;
    const detail = await timed(`/purchases/${id}`, headers);
    expect(detail.body.items).toHaveLength(largeOrderLines);
    const receipt = await timed("/purchases/receive", headers, {
      idempotencyKey: crypto.randomUUID(), purchaseId: id, paymentAmount: 0, paymentMethod: "cash",
      items: detail.body.items.map((line: { id: number }) => ({ itemId: line.id, trackingType: "none", receiveNow: 2, unitCost: 40, sellingPrice: 100, batches: [], serialNumbers: [] })),
    });
    largeReceipts.push(receipt.sample);
    expect(receipt.sample.status, JSON.stringify(receipt.body)).toBe(201);
    expect(receipt.body.data.status).toBe("received");
    receivedOrders.push(id);
  }
  const largeElapsed = performance.now() - largeStart;
  workloads.large_purchase = summarize(largeWrites, largeElapsed);
  workloads.large_receive = summarize(largeReceipts, largeElapsed);

  const metrics = { productCount, variants: 12_500, saleCount, saleLines: 18_000, purchaseCount, purchaseLines: 12_000,
    cashierCount, salesPerCashier, largeOrderLines, mixedElapsedMs: Math.round(mixedElapsed), workloads, browser: {} as Record<string, number> };
  const filename = testInfo.outputPath("core-pos-load.json");
  await writeFile(filename, JSON.stringify(metrics, null, 2));
  for (const [name, workload] of Object.entries(workloads)) expect.soft(workload.nonSuccesses, name).toBe(0);
  expect(checkoutIds).toHaveLength(cashierCount * salesPerCashier);
  expect(new Set(checkoutIds).size).toBe(checkoutIds.length);
  for (const id of [...checkoutIds, ...receivedOrders]) expect(Number.isSafeInteger(id) && id > 0).toBe(true);

  runE2ESql(`DO $$ BEGIN
    IF current_database() <> 'ezpos_test' THEN RAISE EXCEPTION 'Expected ezpos_test'; END IF;
    IF (SELECT count(*) FROM sales WHERE business_id = ${business.businessId}) <> ${saleCount + cashierCount * salesPerCashier}
      OR (SELECT sum(quantity) FROM inventory_stock WHERE business_id = ${business.businessId} AND variant_id = ${sellingProduct.variantId})
        IS DISTINCT FROM ${500 - cashierCount * salesPerCashier}
      THEN RAISE EXCEPTION 'Cashier writes did not reconcile to the expected sales and stock'; END IF;
    IF (SELECT count(*) FROM sale_payments WHERE business_id = ${business.businessId} AND sale_id IN (${checkoutIds.join(",")})) <> ${checkoutIds.length}
      OR (SELECT sum(amount) FROM sale_payments WHERE business_id = ${business.businessId} AND sale_id IN (${checkoutIds.join(",")}))
        IS DISTINCT FROM ${checkoutIds.length * 100}
      THEN RAISE EXCEPTION 'Cashier payments did not reconcile'; END IF;
    IF (SELECT count(*) FROM purchase_receiving_records WHERE business_id = ${business.businessId} AND purchase_id IN (${receivedOrders.join(",")}))
        <> ${receivedOrders.length * largeOrderLines}
      OR (SELECT sum(accepted_quantity) FROM purchase_receiving_records WHERE business_id = ${business.businessId} AND purchase_id IN (${receivedOrders.join(",")}))
        IS DISTINCT FROM ${receivedOrders.length * largeOrderLines * 2}
      THEN RAISE EXCEPTION 'Large-order receipts did not reconcile'; END IF;
  END $$;`);

  const browser = metrics.browser;
  expect(cashierCookie).toBeTruthy();
  const cashierContext = await edge.newContext();
  try {
    await injectSession(cashierContext, { ...business, refreshToken: cashierCookie! });
    const checkout = await cashierContext.newPage();
    await checkout.goto(process.env.E2E_POS_ORIGIN ?? "http://localhost:5173");
    const search = checkout.getByRole("searchbox", { name: "Search products by name, SKU, or barcode" });
    await expect(search).toBeVisible({ timeout: 40_000 });
    const searchStarted = performance.now();
    await search.fill("Cashier load item");
    const result = checkout.getByText("Cashier load item", { exact: true }).first();
    await expect(result).toBeVisible({ timeout: 40_000 });
    browser.checkoutSearchMs = Math.round(performance.now() - searchStarted);
    const addStarted = performance.now();
    await result.click();
    await expect(checkout.getByRole("button", { name: /charge customer/i })).toBeEnabled();
    browser.checkoutAddToCartMs = Math.round(performance.now() - addStarted);
  } finally {
    await cashierContext.close();
  }
  await injectSession(page.context(), business);
  for (const [name, path, label, query] of [
    ["catalog", "/product", "Search products", "Load catalog item 10000"],
    ["salesHistory", "/sales", "Search sales", "LOAD-SALE-6000"],
    ["purchaseList", "/purchases-list", "Search purchase orders", "LOAD-PO-2000"],
  ] as const) {
    await page.goto(path);
    const search = page.getByLabel(label, { exact: true });
    await expect(search).toBeVisible();
    const start = performance.now();
    await search.fill(query);
    await expect(page.getByText(query, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    browser[`${name}SearchMs`] = Math.round(performance.now() - start);
  }

  await writeFile(filename, JSON.stringify(metrics, null, 2));
  await testInfo.attach("Core POS load results", { path: filename, contentType: "application/json" });
});
