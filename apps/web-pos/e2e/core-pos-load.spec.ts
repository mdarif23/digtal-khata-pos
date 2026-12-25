import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, freemem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { authHeaders, BACKEND, createStaffUser, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

const phase15 = process.env.E2E_PHASE15 === "1";
const extended = phase15 || process.env.E2E_PHASE14 === "1";
const scale = process.env.E2E_COMMERCIAL_SCALE === "1";
const productCount = phase15 ? 150_000 : extended ? 100_000 : scale ? 50_000 : 10_000;
const saleCount = phase15 ? 250_000 : extended ? 100_000 : scale ? 50_000 : 6_000;
const purchaseCount = 2_000;
const cashierCount = phase15 ? 50 : extended ? 30 : scale ? 20 : 8;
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
    const reply = await request.fetch(`${BACKEND}/api${path}`, { headers, ...(extended && path === "/products" ? {timeout: 90_000} : {}), ...(data ? { method: "POST", data } : {}) });
    try {
      const raw = await reply.body();
      const body = JSON.parse(raw.toString("utf8"));
      return { sample: { ms: performance.now() - start, bytes: raw.length, status: reply.status() }, body };
    } finally {
      await reply.dispose();
    }
  };
}

function seedHistory(business: number, location: number, variant: number, catalogOnly = false) {
  if (![business, location, variant].every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error("Expected IDs from the new load-test business");
  }
  const catalogSql = `BEGIN;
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
    SELECT ${business}, id, ${location}, 10, 0 FROM variants;`;
  if (catalogOnly) return runE2ESql(catalogSql + ' ANALYZE products, product_variants, inventory_stock; COMMIT;');
  runE2ESql(catalogSql + `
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
    COMMIT;
    ANALYZE products, product_variants, inventory_stock, sales, sale_items, sale_payments, purchases, purchase_items;`);
}

test("sustains mixed core POS traffic", async ({ request }, testInfo) => {
  test.skip(process.env.E2E_CORE_POS_SUSTAINED !== "1", "Opt in to sustained writes on the local test database");
  const minutes = Number(process.env.E2E_CORE_POS_LOAD_MINUTES ?? 5);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 30) {
    throw new Error("Set E2E_CORE_POS_LOAD_MINUTES to an integer from 5 to 30");
  }
  const durationMs = minutes * 60_000;
  test.setTimeout(durationMs + (phase15 ? 600_000 : 180_000));
  const dbUrl = process.env.E2E_DATABASE_URL;
  const url = dbUrl && new URL(dbUrl);
  if (!url || url.pathname !== "/ezpos_test" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Sustained load requires a local ezpos_test database");
  }
  const backendRequire = createRequire(new URL("../../api/package.json", import.meta.url));
  const { Client } = backendRequire("pg");
  const db = new Client({ connectionString: dbUrl, statement_timeout: 15_000, application_name: "ezpos_sustained_sampler" });
  await db.connect();
  try {
    expect((await db.query("SELECT current_database() AS name")).rows[0].name).toBe("ezpos_test");
    const business = await seedBusiness(request);
    const openingStock = minutes * 1000;
    const { variantId } = await seedProduct(request, business, "Sustained cashier item", openingStock);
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

    const receivingId = Number((await db.query("select id from purchases where business_id=$1 order by id limit 1", [business.businessId])).rows[0].id);
    const readers = {
      catalog: "/products?pageSize=500",
      salesHistory: "/sold_products?pageSize=25",
      purchaseList: "/purchases/list?page=1&pageSize=50",
      purchaseSearch: "/purchases/list?search=LOAD-PO-2000",
      receivingItems: "/purchases/items?purchaseId=" + receivingId,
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
        if (res.status === 200 && ((name === "receivingItems" && parsed.length !== 6) ||
            (name === "catalog" && parsed.items.length !== 500) ||
            (name === "salesHistory" && (!parsed.hasMore || new Set(parsed.items.map((r: {saleId: number}) => r.saleId)).size !== 25)))) {
          sample.error = "Unexpected page";
        }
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
      ...cashiers.map((cashier, index) => paced(index * 125, cashierCount * 125, () => measure("checkout", "/sales", cashier, {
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
        (SELECT count(distinct invoice_number)::int FROM sales WHERE business_id = $1) AS invoices,
        (SELECT count(distinct idempotency_key)::int FROM sales WHERE business_id = $1) AS keys,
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
    expect(reconciliation).toEqual({ sales: saleCount + checkoutIds.length, invoices: saleCount + checkoutIds.length, keys: checkoutIds.length, payments: checkoutIds.length, paid: checkoutIds.length * 100, stock: openingStock - checkoutIds.length });
    expect(telemetry.filter(({ dbActivity }) => dbActivity).length).toBeGreaterThan(30);
  } finally {
    await db.end();
  }
});

test("measures large catalogs, histories and orders alongside concurrent cashiers", async ({ browser: edge, page, request }, testInfo) => {
  test.skip(process.env.E2E_CORE_POS_LOAD !== "1", "Opt in to synthetic production-size fixtures");
  test.setTimeout(extended ? 900_000 : 360_000);
  page.setDefaultTimeout(20_000);
  const business = await seedBusiness(request);
  const initialStock = 200 + cashierCount * salesPerCashier;
  const sellingProduct = await seedProduct(request, business, "Cashier load item", initialStock);
  const location = business.locationId;
  expect(location).toBeTruthy();
  seedHistory(business.businessId, location!, sellingProduct.variantId);
  const scans =
    process.env.E2E_SCANNER_DRILL === "1"
      ? Array.from({ length: 20 }, (_, i) => ({
          code: "91" + business.businessId + "0" + (100 + i),
          name: "Load catalog item " + (productCount - 1 - 400 * i),
        }))
      : [];
  if (scans.length) {
    expect(Number.isSafeInteger(business.businessId)).toBe(true);
    runE2ESql(`DO $$ BEGIN
        IF current_database()<>'ezpos_test' THEN RAISE EXCEPTION 'Only isolated test data permitted'; END IF;
        UPDATE product_variants v SET barcode=t.code FROM products p,
          (VALUES ${scans.map((s) => "('" + s.code + "','" + s.name + "')").join(",")}) AS t(code,name)
        WHERE p.id=v.product_id AND p.name=t.name AND p.business_id=${business.businessId} AND v.business_id=p.business_id;
      END $$;`);
  }
  const headers = { ...authHeaders(business), "X-Location-Id": String(location) };
  const timed = responseTimer(request);

  const catalog = await timed("/products", headers);
  expect(catalog.sample.status).toBe(200);
  const products = Array.isArray(catalog.body) ? catalog.body : catalog.body.data;
  expect(products).toHaveLength(productCount + 1);
  expect(products.reduce((sum: number, entry: { variants: unknown[] }) => sum + entry.variants.length, 0)).toBe(productCount * 1.25 + 1);
  const pages: Sample[] = [];
  let cursor = 0;
  let offset = 0;
  const started = performance.now();
  do {
    const { body, sample } = await timed("/products?pageSize=500&afterId=" + cursor, headers);
    expect(sample.status).toBe(200);
    pages.push(sample);
    expect(body.items.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(body.items) === JSON.stringify(products.slice(offset, offset + body.items.length)),
      "Catalog diverged after product " + cursor).toBe(true);
    offset += body.items.length;
    if (body.nextAfterId === null) break;
    expect(body.nextAfterId).toBeGreaterThan(cursor);
    expect(body.nextAfterId).toBe(body.items.at(-1).id);
    cursor = body.nextAfterId;
  } while (offset < products.length);
  expect(offset).toBe(productCount + 1);
  expect(pages.length).toBe(Math.ceil((productCount + 1) / 500));
  const pagination = { ...summarize(pages, performance.now() - started), firstMs: Math.round(pages[0]!.ms),
    totalBytes: pages.reduce((sum, page) => sum + page.bytes, 0), original: catalog.sample };
  console.log("PHASE12 catalog " + JSON.stringify(pagination));
  for (const query of ["pageSize=501", "afterId=1", "pageSize=1&afterId=-1", "pageSize=1&pageSize=2"]) {
    expect((await timed("/products?" + query, headers)).sample.status).toBe(400);
  }
  const allocations: Sample[] = [];
  const history = await timed("/sold_products?pageSize=25", headers);
  expect(history.sample.status).toBe(200);
  expect(history.body.items).toHaveLength(75);
  const secondPage = await timed("/sold_products?pageSize=25&page=2", headers);
  expect(new Set([...history.body.items, ...secondPage.body.items].map(row => row.saleId)).size).toBe(50);
  const oldest = await timed("/sold_products?pageSize=25&search=LOAD-SALE-" + saleCount, headers);
  expect(oldest.body.items).toHaveLength(3);
  expect(oldest.body.hasMore).toBe(false);
  expect((await timed("/sold_products?pageSize=0", headers)).sample.status).toBe(400);
  expect((await timed("/sold_products?pageSize=25&refund=partial", headers)).body.items).toHaveLength(0);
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

  const restricted = await timed("/products?pageSize=5", cashierHeaders[0]!);
  expect(restricted.sample.status).toBe(200);
  expect(restricted.body.items[0].variants[0]).not.toHaveProperty("purchaseCost");
  const receivingId = Math.min(...purchaseItems.body.map((item: {purchaseId:number}) => item.purchaseId));
  const source = await timed("/purchases?purchaseId=" + receivingId, headers);
  expect(source.body.allPurchases).toHaveLength(1);
  expect(source.body.allPurchases[0].id).toBe(receivingId);
  expect((await timed("/purchases/items?purchaseId=" + receivingId, headers)).body).toHaveLength(6);
  expect((await timed("/purchases/items?purchaseId=-1", headers)).sample.status).toBe(400);
  console.log("PASS paged invoice boundaries, oldest receipt, refund filter and receiving beyond latest 500");
  const sku = products[1].variants[0].sku;
  const lookup = await timed("/products?pageSize=12&search=" + encodeURIComponent(sku), cashierHeaders[0]!);
  const overview = await timed("/products/overview", cashierHeaders[0]!);
  expect(overview.body.totalProducts).toBe(productCount + 1);
  expect(overview.body.totalVariants).toBe(productCount * 1.25 + 1);
  expect(overview.body).not.toHaveProperty("inventoryValue");
  expect(overview.body).not.toHaveProperty("potentialMargin");
  expect(lookup.body.items[0].id).toBe(products[1].id);
  expect(lookup.body.items[0].variants[0]).not.toHaveProperty("purchaseCost");
  const paths = {
    catalog: "/products?pageSize=500",
    salesHistory: "/sold_products?pageSize=25",
    ...(phase15 ? {
      invoiceSearch: "/sold_products?pageSize=25&search=LOAD-SALE-" + saleCount,
      purchaseSearch: "/purchases/list?search=LOAD-PO-2000",
      productSearch: "/products?pageSize=48&search=Load%20catalog%20item%20" + productCount,
    } : {}),
    purchaseList: "/purchases/list?page=1&pageSize=50",
    receivingItems: "/purchases/items?purchaseId=" + receivingId,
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
  const checkoutRounds: Sample[][] = Array.from({ length: salesPerCashier }, () => []);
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
        checkoutRounds[i]!.push(sample);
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

  const metrics = { pagination, allocations, productCount, variants: productCount * 1.25, saleCount, saleLines: saleCount * 3, purchaseCount, purchaseLines: 12_000,
    checkoutRoundsMs: checkoutRounds.map(round => round.map(s => Math.round(s.ms))),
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
        IS DISTINCT FROM ${initialStock - cashierCount * salesPerCashier}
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
    const unnecessary: string[] = [];
    checkout.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/products" && Number(new URL(request.url()).searchParams.get("pageSize")) !== 48) unnecessary.push(path);
      if (["/api/sold_products", "/api/purchases", "/api/purchases/items", "/api/purchases/return-items", "/api/due_by_customers"].includes(path)) unnecessary.push(path);
    });
    checkout.on("pageerror", error => console.warn("Cashier UI", error.message.slice(0, 150)));
    const navigation = performance.now();
    await checkout.goto(process.env.E2E_POS_ORIGIN ?? "http://localhost:5173");
    const search = checkout.getByRole("searchbox", { name: "Search products by name, SKU, or barcode" });
    await expect(search).toBeVisible({ timeout: 40_000 });
    const searchStarted = performance.now();
    try {
      await search.fill("Cashier load item");
    } catch (error) {
      console.warn("Cashier screen", (await checkout.locator("body").innerText({ timeout: 3000 })).slice(0, 300));
      throw error;
    }
    const result = checkout.getByRole("heading", { name: "Cashier load item", exact: true }).first();
    await expect(result).toBeVisible({ timeout: 40_000 });
    expect(unnecessary).toEqual([]);
    browser.firstMatchMs = Math.round(performance.now() - searchStarted);
    browser.coldToSellableMs = Math.round(performance.now() - navigation);
    await expect(result).toBeVisible();
    browser.checkoutSearchMs = Math.round(performance.now() - searchStarted);
    const readySearch = performance.now();
    await search.fill("Load catalog item " + productCount);
    await expect(checkout.getByText("Load catalog item " + productCount, {exact: true}).first()).toBeVisible();
    browser.readySearchMs = Math.round(performance.now() - readySearch);
    await search.fill("Cashier load item");
    await expect(result).toBeVisible();
    const addStarted = performance.now();
    await result.click();
    await expect(checkout.getByRole("button", { name: /charge customer/i })).toBeEnabled();
    expect(unnecessary).toEqual([]);
    browser.checkoutAddToCartMs = Math.round(performance.now() - addStarted);
    await search.clear();
    const pages = checkout.getByRole("navigation", { name: "Product pages" });
    await pages.getByText("Next", {exact: true}).click();
    await expect(pages).toContainText("Page 2");
    await expect(checkout.getByRole("heading", {name: "Load catalog item 48", exact: true})).toBeVisible();
    await pages.getByText("Previous", {exact: true}).click();
    await expect(result).toBeVisible();
    const remaining = initialStock - cashierCount * salesPerCashier - 1;
    await expect(checkout.getByRole("button", { name: new RegExp("Cashier load item.*1 in cart · " + remaining + " available") })).toBeVisible();
    await expect(checkout.getByRole("button", {name: /charge customer/i})).toBeEnabled();
    if (scans.length) {
      // Send real browser key events with focus outside the search field.
      // Use distinct off-page items so a cached visible tile cannot satisfy the check.
      const wedge = async (code: string) => {
        await checkout.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
        await checkout.keyboard.type(code, { delay: 3 });
        await checkout.keyboard.press("Enter");
      };
      const itemCount = checkout.getByRole("button", { name: "Remove item", exact: true });
      await expect(itemCount).toHaveCount(1);
      const first = scans[0]!;
      await checkout.route(
        "**/api/barcodes/lookup/" + first.code,
        (route) => route.abort("connectionreset"),
        { times: 1 },
      );
      const lost = checkout.waitForEvent("requestfailed", {
        predicate: (r) => r.url().endsWith("/barcodes/lookup/" + first.code),
        timeout: 6000,
      });
      await wedge(first.code);
      await lost;
      await expect(checkout.getByText(first.name, { exact: true })).toHaveCount(0);
      await expect(itemCount).toHaveCount(1);
      await delay(600);
      const times: number[] = [];
      for (const [index, item] of scans.entries()) {
        const began = performance.now();
        await wedge(item.code);
        await expect(checkout.locator("#cart-form").getByText(item.name, { exact: true })).toBeVisible({
          timeout: 5000,
        });
        times.push(performance.now() - began);
        await expect(itemCount).toHaveCount(index + 2);
      }
      const scansDuringPayment = checkout.getByRole("dialog", { name: "Payment" });
      await checkout.getByRole("button", { name: /charge customer/i }).click();
      await expect(scansDuringPayment).toBeVisible();
      await wedge(first.code);
      await checkout.keyboard.press("Escape");
      await expect(scansDuringPayment).not.toBeVisible();
      await expect(itemCount).toHaveCount(scans.length + 1);
      await expect(checkout.getByText("Qty: " + (scans.length + 1), { exact: true })).toBeVisible();
      times.sort((a, b) => a - b);
      browser.scanP95Ms = Math.ceil(times[Math.ceil(times.length * 0.95) - 1]!);
      console.log(
        "SCANNER_DRILL",
        JSON.stringify({
          scans: times.length,
          p95Ms: browser.scanP95Ms,
          maxMs: Math.ceil(times.at(-1)!),
        }),
      );
    }
  } finally {
    await cashierContext.close();
  }
  await injectSession(page.context(), business);
  for (const [name, path, label, query] of [
    ["catalog", "/product", "Search products", "Load catalog item " + productCount],
    ["salesHistory", "/sales", "Search sales", "LOAD-SALE-" + saleCount],
    ["purchaseList", "/purchases-list", "Search purchase orders", "LOAD-PO-2000"],
  ] as const) {
    const navigation = performance.now();
    await page.goto(path);
    const search = page.getByLabel(label, { exact: true });
    await expect(search).toBeVisible();
    const start = performance.now();
    await search.fill(query);
    await expect(page.getByText(query, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    browser[`${name}ColdMs`] = Math.round(performance.now() - navigation);
    browser[`${name}SearchMs`] = Math.round(performance.now() - start);
    if (name === "catalog") {
      await search.clear();
      await page.getByRole("button", { name: "Next products", exact: true }).click();
      await expect(page.getByText("Load catalog item 50", { exact: true }).first()).toBeVisible();
      await page.getByRole("button", { name: "Previous products", exact: true }).click();
      await expect(page.getByRole("row").filter({hasText: "Cashier load item"}).first()).toBeVisible();
      await page.getByLabel("Filter by product status").selectOption("draft");
      await expect(page.getByText("Cashier load item", { exact: true })).toHaveCount(0);
    }
  }

  const { Client } = createRequire(new URL("../../api/package.json", import.meta.url))("pg");
  const connection = new Client({ connectionString: process.env.E2E_DATABASE_URL });
  await connection.connect();
  let terminal: number;
  try {
    expect((await connection.query("select current_database() as name")).rows[0].name).toBe("ezpos_test");
    terminal = (await connection.query("insert into pos_terminals(business_id,location_id,name,status) values($1,$2,'Load test','active') returning id",
      [business.businessId, location])).rows[0].id;
  } finally {
    await connection.end();
  }
  const inventory = products.flatMap((item: { variants: { id: number }[] }) => item.variants.map(v => v.id))
    .filter((v: number) => v !== sellingProduct.variantId);
  const requested = extended ? inventory : inventory.slice(-2001);
  for (let i = 0; i < requested.length; i += 2_000) {
    const variantIds = requested.slice(i, i + 2_000);
    const { body, sample } = await timed("/offline/allocations", { ...headers, "X-Terminal-Id": String(terminal) },
      { variantIds, requestedOnly: true });
    expect(sample.status).toBe(200);
    expect(new Set(body.data.map((row: { variantId: number }) => row.variantId))).toEqual(new Set(variantIds));
    allocations.push(sample);
  }
  runE2ESql(`DO $$ BEGIN
    IF (SELECT count(DISTINCT variant_id) FROM offline_allocations WHERE business_id=${business.businessId}
      AND terminal_id=${terminal} AND location_id=${location} AND status='active') <> ${requested.length}
    THEN RAISE EXCEPTION 'Incomplete register allowances'; END IF;
  END $$;`);
  console.log("PASS grants for " + requested.length + " variants in " + allocations.length + " requests");
  await writeFile(filename, JSON.stringify(metrics, null, 2));
  await testInfo.attach("Core POS load results", { path: filename, contentType: "application/json" });
});

test("a bound register records cash offline and replays once after a tab closes", async ({ browser, request }) => {
  test.skip(process.env.E2E_BOUND_REGISTER !== "1", "Opt in to a complete browser download");
  test.setTimeout(600_000);
  const owner = await seedBusiness(request);
  const label = "Register notebook";
  const { variantId } = await seedProduct(request, owner, label, 10);
  const b = owner.businessId;
  const l = owner.locationId!;
  if (phase15) seedHistory(b, l, variantId, true);
  const { Client } = createRequire(new URL("../../api/package.json", import.meta.url))("pg");
  const db = new Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const context = await browser.newContext();
  try {
    expect((await db.query("select current_database() as name")).rows[0].name).toBe("ezpos_test");
    const user = (await db.query("select id from users where email=$1", [owner.email])).rows[0].id;
    const terminal = (await db.query("insert into pos_terminals(business_id,location_id,name,status) values($1,$2,'Offline test','active') returning id",
      [b, l])).rows[0].id;
    await injectSession(context, owner);
    await context.addInitScript(value => localStorage.setItem("ezpos-terminal", value), "u" + user + "b" + b + "t" + terminal);
    const page = await context.newPage();
    const started = performance.now();
    let pages = 0;
    let grants = 0;
    page.on("response", res => {
      const target = new URL(res.url());
      if (target.pathname === "/api/products" && target.searchParams.get("pageSize") === "500" && res.ok()) pages++;
      if (target.pathname === "/api/offline/allocations" && res.ok()) grants++;
    });
    await page.goto("/");
    const item = page.getByRole("heading", { name: label, exact: true }).first();
    await expect(item).toBeVisible({ timeout: 30000 });
    const firstMs = Math.round(performance.now() - started);
    const scope = "grants:" + user + ":" + b + ":l" + l + ":t" + terminal;
    await expect.poll(async () => page.evaluate(key => new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open("ezpos-offline");
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction("offline_grants").objectStore("offline_grants").get(key);
        read.onsuccess = () => resolve(!!read.result?.sharded);
        read.onerror = () => reject(read.error);
        db.close();
      };
    }), scope), { timeout: 300000, intervals: [500, 1000, 2000] }).toBe(true);
    const readyMs = Math.round(performance.now() - started);
    const expected = phase15 ? 187501 : 1;
    expect(grants).toBe(Math.ceil(expected / 2000));
    const allocated = await db.query("select count(*)::int as n from offline_allocations where business_id=$1 and terminal_id=$2 and status='active'", [b, terminal]);
    expect(allocated.rows[0].n).toBe(expected);
    console.log("Bound register download", JSON.stringify({ firstMs, readyMs, pages, grants, expected }));
    // Ten physical units give this register a two-unit allowance. A cart
    // built online must be rechecked if the network drops before payment.
    await item.click();
    const more = page.getByRole("button", { name: "Increase quantity" });
    await more.click();
    await more.click();
    await context.setOffline(true);
    const charge = page.getByRole("button", { name: /charge customer/i });
    await charge.click();
    await expect(page.getByText(/Offline allowance exceeded/).first()).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Payment" })).toHaveCount(0);
    const less = page.getByRole("button", { name: "Decrease quantity" });
    await less.click();
    await less.click();
    // With one unit left on this terminal, an offline product click must
    // succeed once. The next click must explain why the cart did not grow.
    const quantity = page.getByRole("spinbutton", { name: "Quantity", exact: true });
    await expect(quantity).toHaveValue("1");
    await item.click();
    await expect(quantity).toHaveValue("2");
    await item.click();
    await expect(page.getByText(/Offline allowance reached/).first()).toBeVisible();
    await expect(quantity).toHaveValue("2");
    await less.click();
    await charge.click();
    await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
    const confirm = page.getByRole("button", { name: "Confirm Payment" });
    // Abort after each staged write. Neither a partial allowance debit nor
    // a queued sale may survive. A retry must still be able to spend one.
    for (const point of ["bucket", "header", "outbox", "draft"] as const) {
      await page.evaluate(step => {
        const proto = IDBObjectStore.prototype;
        const put = proto.put;
        const add = proto.add;
        function interrupt(store: IDBObjectStore, value: unknown) {
          if (!store.transaction.objectStoreNames.contains("offline_grants") ||
              !store.transaction.objectStoreNames.contains("active_cart")) return;
          const scope = (value as { scope?: string }).scope ?? "";
          const current = store.name === "outbox" ? "outbox" : store.name === "active_cart"
            ? "draft" : scope.includes("/v/") ? "bucket" : "header";
          if (step !== current) return;
          proto.put = put;
          proto.add = add;
          throw new Error("Test interruption " + step);
        }
        proto.put = function(value, key?) {
          const req = key === undefined ? put.call(this, value) : put.call(this, value, key);
          interrupt(this, value);
          return req;
        };
        proto.add = function(value, key?) {
          const req = key === undefined ? add.call(this, value) : add.call(this, value, key);
          interrupt(this, value);
          return req;
        };
      }, point);
      await confirm.click();
      await expect(page.getByText("Test interruption " + point).first()).toBeVisible();
      await expect(page.getByText(/Sale Recorded Offline/i)).toHaveCount(0);
    }
    await confirm.click();
    await expect(page.getByText(/Sale Recorded Offline/i).first()).toBeVisible();
    await page.close();
    const reopened = await context.newPage();
    let sends = 0;
    const release = Promise.withResolvers<void>();
    const startedSync = Promise.withResolvers<void>();
    await context.route("**/api/offline/sync", async route => {
      if (route.request().method() === "POST") {
        sends++;
        startedSync.resolve();
        await release.promise;
      }
      await route.continue();
    });
    const synced = reopened.waitForResponse(r => r.url().endsWith("/api/offline/sync") && r.request().method() === "POST", { timeout: 45000 });
    await context.setOffline(false);
    await reopened.goto("/");
    await startedSync.promise;
    const competing = await context.newPage();
    try {
      await competing.goto("/");
      await expect(competing.getByRole("heading", { name: label, exact: true }).first()).toBeVisible();
      await competing.getByRole("button", { name: "Synchronization status" }).click();
      const now = competing.getByRole("button", { name: "Sync now" });
      await now.click();
      await expect(now).toBeEnabled();
      expect(sends).toBe(1);
    } finally {
      release.resolve();
      await competing.close();
    }
    const result = await synced;
    expect(result.ok()).toBeTruthy();
    const confirmed = (await result.json()).data.results[0];
    expect(confirmed.saleId).toBeGreaterThan(0);
    expect(confirmed.invoiceNumber).toBeTruthy();
    await reopened.getByRole("button", { name: "Synchronization status" }).click();
    await expect(reopened.getByText("Accepted by server " + confirmed.invoiceNumber, { exact: true })).toBeVisible();
    await reopened.reload();
    await expect(reopened.getByRole("heading", { name: label, exact: true }).first()).toBeVisible();
    await expect(reopened.getByRole("button", { name: /charge customer/i })).toBeDisabled();
    await reopened.getByRole("button", { name: "Synchronization status" }).click();
    await expect(reopened.getByText("Accepted by server " + confirmed.invoiceNumber, { exact: true })).toBeVisible();
    expect(sends).toBe(1);
    const totals = await db.query(`select
      (select count(*)::int from sales where business_id=$1 and terminal_id=$2) sales,
      (select sum(amount)::int from sale_payments where business_id=$1) cash,
      (select sum(quantity)::int from inventory_stock where business_id=$1 and variant_id=$3) stock`, [b, terminal, variantId]);
    expect(totals.rows[0]).toEqual({ sales: 1, cash: 100, stock: 9 });
  } finally {
    await context.close();
    await db.end();
  }
});
