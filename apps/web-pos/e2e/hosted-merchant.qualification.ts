import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createStaffUser, createCustomer, authHeaders, BACKEND, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

const shop = process.env.E2E_ISOLATED_PORTS === "1" ? "http://localhost:3017" : "http://localhost:3002";
const site = process.env.E2E_ISOLATED_PORTS === "1" ? "http://localhost:3016" : "http://localhost:3001";
function query(sql: string) {
  return JSON.parse(
    execFileSync(
      "psql",
      [
        process.env.E2E_DATABASE_URL!,
        "-XAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "select row_to_json(q) from (" + sql + ") q",
      ],
      { encoding: "utf8" },
    ),
  );
}
const member = process.env.MERCHANT_GUEST !== "1";
test(`merchant publishes, ${member ? "member" : "guest"} orders and staff reconcile a COD sale`, async ({
  browser,
  request,
  page,
}) => {
  const buyer = await browser.newPage({ viewport: { width: 375, height: 812 } });
  const errors: string[] = [];
  for (const client of [page, buyer]) {
    await client.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== "localhost") return route.abort();
      // Next public API origins are compiled into the local preview bundle.
      // Never send a fixture cookie to an existing developer server.
      if (url.port === "3000" && BACKEND !== url.origin) {
        return route.continue({ url: BACKEND + url.pathname + url.search });
      }
      return [site, shop, BACKEND, process.env.E2E_POS_ORIGIN ?? "http://localhost:5173"].includes(url.origin)
        ? route.continue() : route.abort();
    });
    client.on("pageerror", (err) => errors.push(err.message.slice(0, 180)));
    client.on("response", (res) => {
      if (res.status() >= 400) console.log(res.status(), new URL(res.url()).pathname);
    });
  }
  try {
    runE2ESql(
      `UPDATE subscription_plans SET features=features||'{"hostedStorefront":true,"storefrontAnalytics":true}'::jsonb where slug='free-trial'`,
    );
    const owner = await seedBusiness(request);
    const b = owner.businessId;
    const root = BACKEND + "/api/businesses/" + b;
    async function api(method: string, url: string, data?: unknown) {
      const res = await request.fetch(url, { method, data, headers: authHeaders(owner) });
      expect(res.ok(), method + " " + url + " " + (await res.text()).slice(0, 230)).toBeTruthy();
      return (await res.json()).data;
    }
    await api("PATCH", root + "/mode", { mode: "omnichannel" });
    const { productId, variantId } = await seedProduct(request, owner, "Jamdani notebook");
    if (member) await api("POST", BACKEND + "/api/finance/activation", {
      accounts: [{ name: "Till", type: "cash", openingBalance: 1000 }, { name: "Bank", type: "bank", openingBalance: 0 }],
      inventoryValue: 400, ownerCapital: 1400,
    });
    const drawer = await api("POST", BACKEND + "/api/registers", { name: "Counter" });
    const shift = await api("POST", BACKEND + "/api/registers/" + drawer.id + "/open", {
      openingCash: 500,
    });
    const drawerBalance = async () =>
      Number((await api("GET", BACKEND + "/api/sessions/current")).expectedCash);
    expect(await drawerBalance()).toBe(500);
    await injectSession(page.context(), owner);
    await page.goto(site + "/account/online-store?lang=en");
    const create = page.getByRole("button", { name: "Create store", exact: true });
    await create.click();
    await page.locator("#store-name").fill("Paper and Ink");
    await page.locator("#store-subdomain").fill(process.env.MERCHANT_FIXTURE!);
    await create.click();
    await page.waitForURL(/online-store\/\d+/, { timeout: 12000 });
    const id = Number(page.url().match(/online-store\/(\d+)/)![1]);
    const sf = root + "/storefronts/" + id;
    await api("PUT", sf + "/payment-methods", { methods: [{ method: "cod", enabled: true }] });
    await api("PUT", sf + "/products/" + productId, { published: true });
    await api("POST", sf + "/delivery-zones", { name: "Dhaka", areas: ["Dhaka"], rate: 60 });
    runE2ESql(
      `INSERT INTO coupons(business_id,code,discount_type,value,usage_limit) VALUES(${b},'TEN','percentage',10,1)`,
    );
    const coupon = query("select id from coupons where business_id=" + b);
    await api("PUT", sf + "/growth", { couponIds: [coupon.id], social: true, campaigns: ["winter"] });
    await api("PATCH", sf, { analyticsEnabled: true, shopperAccountsEnabled: true });
    await page.reload();
    await page.locator("summary").filter({ hasText: "Test checkout" }).first().click();
    await page.getByRole("button", { name: "Run test", exact: true }).first().click();
    await expect(page.getByText(/Test passed/).first()).toBeVisible();
    expect(query("select count(*) as n from sales where business_id=" + b).n).toBe(0);
    await expect(page.getByText(/Shift handover/).first()).toBeVisible();
    console.log("PASS merchant checkout simulation without a sale, shift handover visible");
    await page.getByRole("button", { name: "Publish store", exact: true }).click();
    await expect(page.getByText("Store updated.", { exact: true })).toBeVisible();
    console.log("Published");

    if (member) {
      await buyer.goto(shop + "/account");
      await buyer.getByRole("button", { name: /Create one/ }).click();
      await buyer.getByLabel("Full name").fill("Local buyer");
      await buyer.getByLabel("Email", { exact: true }).fill("buyer" + b + "@example.test");
      await buyer.getByLabel("Password").fill(crypto.randomUUID());
      await buyer.getByRole("button", { name: "Create account" }).click();
      await expect(buyer.getByText("No orders yet.")).toBeVisible();
    }
    await buyer.goto(shop + "/products/" + productId + "?utm_source=whatsapp&utm_campaign=winter");
    await buyer.getByRole("button", { name: "Increase quantity" }).click();
    await buyer.getByRole("button", { name: "Add to cart" }).click();
    await buyer.getByRole("link", { name: /view cart/i }).click();
    await buyer.getByText("Checkout", { exact: true }).last().click();
    await buyer.getByLabel("Full name").fill("Local buyer");
    await buyer.getByLabel("Phone *").fill("01712345678");
    await buyer.getByLabel("Address *").fill("Road 1");
    await buyer.getByLabel("District / city").fill("Dhaka");
    await buyer.getByLabel("Coupon code").fill("TEN");
    async function submit(label: string) {
      const [res] = await Promise.all([
        buyer.waitForResponse(
          (r) => r.url() === shop + "/api/checkout" && !r.request().postDataJSON().reviewOnly,
          { timeout: 13000 },
        ),
        buyer.getByText(label, { exact: true }).click(),
      ]);
      const body = await res.json();
      return { ...body, status: res.status(), submitted: res.request().postDataJSON() };
    }
    if (!member) await api("PATCH", sf, { refundDeliveryOnFullReturn: true });
    const quote = await submit("Place order");
    expect(quote.status, quote.message).toBe(409);
    expect(quote.quote.total).toBe(240);
    await expect(buyer.getByText(member ? /Item refunds include/ : /Delivery is refunded in full/)).toBeVisible();
    expect(query("select count(*) as n from sales where business_id=" + b).n).toBe(0);
    if (!member) {
      // Lose the response *after* the real backend commits. No fabricated checkout response.
      let receiptStatus = 0;
      await buyer.route(shop + "/api/checkout", async (route) => {
        if (route.request().postDataJSON().reviewOnly) return route.fallback();
        if (receiptStatus) return route.fallback();
        const committed = await route.fetch({ maxRetries: 0 });
        receiptStatus = committed.status();
        await route.abort("connectionreset");
      });
      await buyer.getByText("Confirm updated total", {exact:true}).click();
      await expect(buyer.getByText(/Order status unknown/)).toBeVisible();
      expect(receiptStatus).toBe(201);
      expect(query("select count(*) as n from sales where business_id=" + b).n).toBe(1);
      console.log("PHASE10 lost response after a committed checkout. Retrying through the storefront.");
    }
    const result = await submit("Confirm updated total");
    expect(result.ok, result.message).toBeTruthy();
    expect(result.status).toBe(201);
    expect(result.submitted.idempotencyKey).toBe(quote.submitted.idempotencyKey);
    const { saleId, invoiceNumber } = result.data;
    expect(Number.isSafeInteger(saleId)).toBeTruthy();
    await expect(buyer.getByText(invoiceNumber, { exact: true })).toBeVisible();
    expect(result.submitted).not.toHaveProperty("returnOrigin");
    const replay = await buyer.request.post(shop + "/api/checkout", { data: result.submitted });
    expect((await replay.json()).data?.saleId).toBe(saleId);
    expect(query("select count(*) as n from sales where business_id=" + b).n).toBe(1);
    console.log("Placed and replayed once", saleId, invoiceNumber);
    await page.goto("/online-orders?business=" + b + "&storefrontId=" + id);
    await expect(page.getByText(invoiceNumber, { exact: true }).first()).toBeVisible();
    await page.getByText(invoiceNumber, { exact: true }).first().click();
    const action = async (name: string) => page.getByRole("button", { name, exact: true }).click();
    await action("Start processing");
    await action("Add package");
    await action("Mark as ready to ship");
    await page.getByLabel("Courier company").fill("Manual");
    await page.getByLabel("Tracking / consignment").fill("TEST1234");
    const [dispatch] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/orders/" + saleId + "/ship")),
      action("Mark as shipped"),
    ]);
    expect(dispatch.request().postDataJSON().expectedDeliveryDate).toBeNull();
    expect(dispatch.ok(), await dispatch.text()).toBeTruthy();
    await action("Collect COD on delivery");
    const [cod] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/orders/" + saleId + "/deliver")),
      action("Collect & mark delivered"),
    ]);
    expect(cod.ok(), await cod.text()).toBeTruthy();
    const collection = cod.request().postDataJSON();
    expect(collection.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/i);
    await api("POST", root + "/orders/" + saleId + "/deliver", collection);
    expect(await drawerBalance()).toBe(740);
    const detailUrl = page.url();
    const state = () =>
      query(`select s.status,s.payment_status,s.fulfillment_status,s.final_total,s.due_amount,
  s.shopper_id is not null as member,s.origin_storefront_id,s.delivery_fee,a.source,a.campaign,i.quantity,i.reserved_quantity,
  (select sum(amount) from sale_payments where sale_id=s.id) collected,
  (select sum(refund_total) from sale_refunds where sale_id=s.id) refunded
  from sales s join storefront_attribution a on a.sale_id=s.id
  join inventory_stock i on i.business_id=s.business_id and i.variant_id=${variantId} and i.location_id=s.location_id
  where s.id=${saleId} and s.business_id=${b}`);
    await expect.poll(() => state().fulfillment_status).toBe("delivered");
    console.log("Delivered", state());
    expect(state()).toMatchObject({
      member,
      payment_status: "paid",
      final_total: 240,
      delivery_fee: 60,
      origin_storefront_id: id,
      due_amount: 0,
      collected: 240,
      quantity: 8,
      reserved_quantity: 0,
      source: "whatsapp",
      campaign: "winter",
    });
    const mismatch = await buyer.request.post(shop + "/api/track", {
      data: { storefrontId: id + 1, invoiceNumber, phone: "01712345678" },
    });
    expect(mismatch.status()).toBe(400);
    await buyer.goto(shop + "/orders/track");
    await buyer.getByLabel("Order number").fill(invoiceNumber);
    await buyer.getByLabel("Phone used at checkout").fill("01700000000");
    await buyer.getByRole("button", { name: "Find my order" }).click();
    await expect(buyer.getByRole("alert")).toBeVisible();
    await expect(buyer.getByText(invoiceNumber, { exact: true })).toHaveCount(0);
    await buyer.getByLabel("Phone used at checkout").fill("01712345678");
    await buyer.getByLabel("Phone used at checkout").press("Enter");
    await expect(buyer.getByText(/Fulfillment · delivered/i)).toBeVisible();
    await buyer.setViewportSize({ width: 320, height: 720 });
    await buyer.getByText("বাংলা", { exact: true }).first().click();
    await expect(buyer.getByText("ডেলিভারি · পৌঁছে দেওয়া হয়েছে")).toBeVisible();
    expect(await buyer.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
      true,
    );
    await buyer.getByText("English", { exact: true }).first().click();
    await buyer.getByLabel("Phone used at checkout").clear();
    await expect(buyer.getByText(invoiceNumber, { exact: true })).toHaveCount(0);
    await buyer.setViewportSize({ width: 375, height: 812 });
    console.log("Tracking keyboard, Bangla status, 320px layout and cleared result passed");
    const ticket = page.getByRole("article").filter({ hasText: invoiceNumber });
    if (member) {
      await buyer.goto(shop + "/account");
      await expect(buyer.getByText(invoiceNumber, { exact: true })).toBeVisible();
      await buyer.getByPlaceholder("Items and reason").fill("One damaged notebook");
      await buyer.getByRole("button", { name: "Request return" }).click();
      await expect(buyer.getByText(/return #.+ · /)).toBeVisible();
      await page.goto(site + "/account/online-store/" + id + "/growth?lang=en");
      await expect(ticket).toContainText("One damaged notebook");
      await ticket.getByRole("button", { name: /^approved$/i }).click();
      await expect(ticket).toContainText("· approved");
      expect(state().refunded).toBeNull();
    }
    const delivered = await api("GET", sf + "/analytics");
    expect(delivered).toMatchObject({
      orders: 1,
      revenue: 180,
      shipping: 60,
      refunds: 0,
      netSalesIncludingShipping: 240,
      deliveredConversionRate: 100,
    });
    // POS uses the shared refund service. Replay exactly what the operator submitted.
    async function refundUnit(remaining: number) {
      await page.goto(detailUrl);
      await action("Reverse or return items");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByText(member ? /proportional share of delivery/ : /Delivery is refunded in full/)).toBeVisible();
      await dialog.getByLabel(new RegExp(remaining + " available")).fill("1");
      await dialog.getByLabel("Stock disposition").selectOption("restock");
      const endpoint = BACKEND + "/api/sold_products/refunds_all/" + saleId;
      const [receipt] = await Promise.all([
        page.waitForResponse((r) => r.url() === endpoint && r.request().method() === "POST", {
          timeout: 15000,
        }),
        action("Record return"),
      ]);
      expect(receipt.ok(), await receipt.text()).toBeTruthy();
      await expect(dialog).toHaveCount(0);
      await api("POST", endpoint, receipt.request().postDataJSON());
    }
    if (!member) await api("PATCH", sf, { refundDeliveryOnFullReturn: false });
    await refundUnit(2);
    expect(await drawerBalance()).toBe(member ? 620 : 650);
    console.log("Refunded", state());
    expect(state()).toMatchObject({
      refunded: member ? 120 : 90,
      fulfillment_status: "partially_returned",
      quantity: 9,
      reserved_quantity: 0,
    });
    if (member) {
      await page.goto(site + "/account/online-store/" + id + "/growth?lang=en");
      await ticket.getByRole("button", { name: /^closed$/i }).click();
      await expect(ticket).toContainText("· closed");
      await buyer.reload();
      await expect(buyer.getByText("return #" + saleId + " · closed")).toBeVisible();
      console.log("Merchant approved, refunded and closed the request. Shopper saw closure.");
    }
    const report = await api("GET", sf + "/analytics");
    // Shared finance records shipping gross and subtracts the entire ex-VAT refund from product sales.
    expect(report).toMatchObject({
      orders: 1,
      grossMerchandise: 200,
      discounts: 20,
      collected: 240,
      refunds: member ? 120 : 90,
      netSalesIncludingShipping: member ? 120 : 150,
      outstanding: 0,
      revenue: member ? 60 : 90,
      shipping: 60,
      deliveredConversionRate: 100,
      tracked: { sessions: 1, orders: 1, convertedSessions: 1 },
    });
    expect(report.revenue + report.shipping).toBe(report.collected - report.refunds);
    expect(report.bestSellers).toContainEqual(expect.objectContaining({ productId, quantity: 1 }));
    if (!member) {
      await refundUnit(1);
      expect(state()).toMatchObject({
        refunded: 240,
        quantity: 10,
        reserved_quantity: 0,
        fulfillment_status: "returned",
      });
      const returned = await api("GET", sf + "/analytics");
      expect(returned).toMatchObject({ refunds: 240, netSalesIncludingShipping: 0, outstanding: 0, deliveredConversionRate: 100 });
      expect(returned.revenue + returned.shipping).toBe(0);
      console.log("PASS stale policy requote, frozen rule, partial 90 plus final 150");
    }

    if (member) {
      // Keep the same tenant, SKU, coupon, ledger and inventory through closing.
      const base = BACKEND + "/api";
      const main = query("select location_id id from sales where id=" + saleId).id;
      const client = await createCustomer(request, owner, "Counter customer");
      const dueSale = await api("POST", base + "/sales", {
        customerId: client, saleDate: new Date().toISOString(), idempotencyKey: crypto.randomUUID(),
        vatPercent: null, discount: null, reviewedTotal: 100,
        payments: [{ method: "cash", amount: 40, tendered: 40 }, { method: "due", amount: 60 }],
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
      });
      expect(await drawerBalance()).toBe(660);
      const payment = { saleId: dueSale.sale.id, amount: 60, paymentMethod: "cash", idempotencyKey: crypto.randomUUID() };
      await Promise.all([1, 2].map(() => api("POST", base + "/due-management/customer-payment", payment)));
      expect(await drawerBalance()).toBe(720);
      const closeFirst = await api("POST", base + "/sessions/" + shift.id + "/close", { countedCash: 720 });
      expect(closeFirst.difference).toBe(0);
      const destination = await api("POST", base + "/locations", { name: "Riverside" });
      const branch = Number(destination.id);
      const transfer = await api("POST", base + "/stock-transfers", {
        fromLocationId: main, toLocationId: branch, items: [{ variantId, quantity: 4 }],
      });
      const transferPath = base + "/stock-transfers/" + transfer.id;
      await api("POST", transferPath + "/authorize", {});
      await api("POST", transferPath + "/ship", {});
      const branchStock = (location: number) => Number(query(
        `select coalesce(sum(quantity),0) qty from inventory_stock where business_id=${b} and variant_id=${variantId} and location_id=${location}`,
      ).qty);
      expect([branchStock(main), branchStock(branch)]).toEqual([4, 0]);
      await api("POST", transferPath + "/receive", {});
      expect([branchStock(main), branchStock(branch)]).toEqual([4, 4]);
      const setup = async (locationId: number, openingCash: number) => {
        runE2ESql(`insert into pos_terminals(business_id,location_id,name,status)
          values(${b},${locationId},'Register ${locationId}','active')`);
        const terminal = query(`select id from pos_terminals where business_id=${b} and location_id=${locationId}
          and name='Register ${locationId}'`).id;
        const staff = await createStaffUser(request, { ...owner, locationId }, "cashier");
        const login = await request.post(base + "/auth/login", { data: staff });
        expect(login.status()).toBe(200);
        const headers: Record<string, string> = { ...authHeaders(owner), "X-Location-Id": String(locationId), "X-Terminal-Id": String(terminal) };
        const reg = await request.post(base + "/registers", { headers, data: { name: "Shift " + locationId } });
        expect(reg.ok(), await reg.text()).toBeTruthy();
        const regId = (await reg.json()).data.id;
        headers.Authorization = "Bearer " + (await login.json()).accessToken;
        async function post(path: string, data: unknown) {
          const res = await request.post(base + path, { headers, data });
          expect(res.ok(), path + " " + (await res.text()).slice(0, 300)).toBeTruthy();
          return (await res.json()).data;
        }
        const session = await post("/registers/" + regId + "/open", { openingCash });
        const close = async () => {
          const countedCash = openingCash + 100;
          const record = await post("/sessions/" + session.id + "/close", { countedCash });
          expect(record).toMatchObject({ status: "closed", countedCash, expectedCash: countedCash, difference: 0 });
        };
        return { post, close, headers };
      };
      const a = await setup(main, 200);
      const second = await setup(branch, 300);
      const denied = await request.get(base + "/products?pageSize=1", {
        headers: { ...a.headers, "X-Location-Id": String(branch) },
      });
      expect(denied.status()).toBe(403);
      const grants = await second.post("/offline/allocations", { variantIds: [variantId], requestedOnly: true });
      // Browser preparation reserves a quarter of the four transferred units.
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({ variantId, remainingQty: 1 });
      const stockAfterGrant = query(
        `select quantity, browser_held_quantity(id) held, quantity - browser_held_quantity(id) available
          from inventory_stock where business_id=${b} and variant_id=${variantId} and location_id=${branch}`,
      );
      expect(stockAfterGrant).toEqual({ quantity: 4, held: 1, available: 3 });
      const sale = () => ({
        saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: null, reviewedTotal: 100,
        payments: [{ method: "cash", amount: 100, tendered: 100 }], idempotencyKey: crypto.randomUUID(),
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
      });
      const offline = sale();
      const batch = { ops: [{ opId: offline.idempotencyKey, type: "sale.create", payload: { sale: offline } }] };
      const [, sync] = await Promise.all([a.post("/sales", sale()), second.post("/offline/sync", batch)]);
      expect(sync.results[0].status, JSON.stringify(sync.results)).toBe("applied");
      expect((await second.post("/offline/sync", batch)).results[0].saleId).toBe(sync.results[0].saleId);
      const scopedHistory = await request.get(base + "/sold_products", { headers: second.headers });
      expect(scopedHistory.status()).toBe(200);
      const lines = await scopedHistory.json();
      expect(lines).toHaveLength(1);
      expect(lines[0].saleId).toBe(sync.results[0].saleId);
      expect(lines[0]).not.toHaveProperty("cost");
      await Promise.all([a.close(), second.close()]);
      expect([branchStock(main), branchStock(branch)]).toEqual([3, 3]);
      const totals = query(`select count(*) sales, sum(s.due_amount) due,
        (select sum(amount) from sale_payments where business_id=${b} and amount>0 and payment_method='cash') cash,
        (select sum(refund_total) from sale_refunds where business_id=${b}) refunds,
        (select sum(reserved_quantity) from inventory_stock where business_id=${b}) holds,
        (select sum(quantity_remaining) from inventory_batches where business_id=${b}) fifo,
        (select count(*) from sync_conflicts where business_id=${b}) conflicts
        from sales s where s.business_id=${b}`);
      const ledger = query(`select sum(l.debit-l.credit) balance,
        sum(l.credit-l.debit) filter(where c.code in ('4010','4020','4030')) revenue,
        sum(l.debit-l.credit) filter(where c.code='5010') cost
        from journal_entries j join journal_entry_lines l on l.entry_id=j.id
        join chart_of_accounts c on c.id=l.account_id where j.status='posted' and j.business_id=${b}`);
      const journals = query(`select count(*) posted, count(*) filter (where delta <> 0) unbalanced
        from (select j.id, coalesce(sum(l.debit-l.credit), 1) delta
          from journal_entries j left join journal_entry_lines l on l.entry_id=j.id
          where j.status='posted' and j.business_id=${b} group by j.id) entries`);
      expect(journals.posted).toBeGreaterThan(0);
      expect(journals.unbalanced).toBe(0);
      console.log("PHASE12 day", JSON.stringify({ totals, ledger, journals, main: 3, branch: 3, closes: [720,300,400] }));
      expect(totals).toMatchObject({ sales: 4, due: 0, cash: 540, refunds: 120, holds: 0, fifo: 6, conflicts: 0 });
      expect(ledger).toMatchObject({ balance: 0, revenue: 420, cost: 160 });
      expect((await api("GET", sf + "/analytics")).netSalesIncludingShipping).toBe(120);
    }
    else {
    const countedCash = 500;
    const closed = await api("POST", BACKEND + "/api/sessions/" + shift.id + "/close", { countedCash });
    expect(closed).toMatchObject({
      status: "closed",
      expectedCash: countedCash,
      countedCash,
      difference: 0,
    });
    console.log(
      "PHASE10 POS return, payment replay and close",
      JSON.stringify({
        member,
        countedCash,
        difference: closed.difference,
        stock: state().quantity,
        refunded: state().refunded,
      }),
    );
    }
    expect(errors).toEqual([]);
    console.log("Reconciled sale, refunds and delivered session");
    expect(report.campaigns).toContainEqual(
      expect.objectContaining({ campaign: "winter", refunds: member ? 120 : 90, collected: 240 }),
    );
  } finally {
    await buyer.close();
  }
});
