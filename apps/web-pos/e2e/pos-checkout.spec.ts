import { expect, test } from "@playwright/test";
import { BACKEND, createSaleViaApi, createStaffUser, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

// Workflow 3 (core): login → open POS → add product → cart reflects it.
// The full payment step is asserted at the API contract level in the backend
// suites; here we verify the register UI end-to-end against a real backend.

test("POS boots the session and adds a seeded product to the cart", async ({
  page,
  request,
}) => {
  const biz = await seedBusiness(request);
  const name = `E2E Widget ${Date.now()}`;
  await seedProduct(request, biz, name);

  await injectSession(page.context(), biz);
  await page.goto("/");

  // The POS catalog shows the seeded product (catalog fetch on bootstrap).
  const card = page.getByText(name).first();
  await expect(card).toBeVisible({ timeout: 20_000 });

  const terminalSetup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
  await terminalSetup.getByRole("button", { name: "Not now" }).click();
  await expect(terminalSetup).toHaveCount(0);
  for (const label of [/^Hold\b/i, /Save as quotation/i, /Add a new customer/i])
    await expect(page.getByRole("button", { name: label })).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh stock", exact: true })).toHaveCount(0);
  const payment = page.getByRole("dialog", { name: "Payment" });
  await page.keyboard.press("F6");
  await expect(payment).not.toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search products by name, SKU, or barcode" });
  await page.keyboard.press("F1");
  await expect(search).toBeFocused();
  await card.click();
  await expect(page.getByText(/added to cart/i)).toBeVisible();
  await page.keyboard.press("F2");
  await expect(page.getByRole("button",{name:/Save as quotation/i})).toBeDisabled();
  await page.keyboard.press("F3");
  const holds = page.getByRole("dialog",{name:"Held Carts"});
  await holds.getByText(/^Hold /).first().click();
  await expect(holds).not.toBeVisible();
  await expect(page.getByRole("button",{name:/Save as quotation/i})).toBeEnabled();
  await page.keyboard.press("F8");
  await expect(search).toBeFocused();
  await page.keyboard.press("F6");
  await expect(payment).toBeVisible();
  const cash = payment.getByRole("spinbutton", { name: "Cash Receive" });
  await expect(cash).toBeVisible();
  await cash.fill("120");
  await page.keyboard.press("Escape");
  await expect(payment).not.toBeVisible();
  await page.keyboard.press("F6");
  await expect(cash).toHaveValue("");
  await expect(payment.getByRole("button", { name: "Confirm Payment" })).toBeDisabled();
});

test("dashboard times out a stalled refresh and never exports another period's figures", async ({ page, request }) => {
  test.setTimeout(65_000);
  const business = await seedBusiness(request);
  await injectSession(page.context(), business);
  await page.goto("/dashboard");
  const download = page.getByRole("button", { name: "Export report" });
  await expect(download).toBeEnabled({ timeout: 20_000 });
  // Let the client's timeout cancel this request. The retry goes to the API.
  await page.route("**/api/dashboard_summary**", () => {}, { times: 1 });
  await page.getByLabel("Dashboard date range").selectOption("yesterday");
  await expect(download).toBeDisabled();
  await expect(page.getByText(/Dashboard data could not be refreshed/)).toBeVisible({ timeout: 21_000 });
  await expect(page.getByRole("region", { name: /financial summary/i })).toHaveCount(0);
  await expect(download).toBeDisabled();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("region", { name: "Yesterday financial summary" })).toBeVisible();
  await expect(download).toBeEnabled();
});

test("receipt printer controls fit narrow previews for both thermal sizes and A4", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const name = "Receipt width test";
  await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  await page.addInitScript(() => {
    if (!("usb" in navigator)) Object.defineProperty(navigator, "usb", { value: {} });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Not now" }).click();
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Document Preview & Print" });
  await dialog.getByLabel("Receipt printer").selectOption("usb");
  for (const width of [1440, 640, 375, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const paper of [/80mm/i, /58mm/i, /Invoice \(A4\)/i]) {
      await dialog.getByRole("button", { name: paper }).click();
      const connect = dialog.getByRole("button", { name: "Connect printer" });
      await connect.scrollIntoViewIfNeeded();
      await expect(connect).toBeInViewport({ ratio: 1 });
      await expect.poll(() => dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  }
});

test("laptop cart keeps five lines and checkout visible after creating a customer", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const business = await seedBusiness(request);
  const names = Array.from({ length: 8 }, (_, i) => `Cart test item ${i + 1}`);
  for (const name of names) await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  await page.goto("/");
  const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
  await setup.getByRole("button", { name: "Not now" }).click();
  const cart = page.locator("#cart-form");
  const charge = cart.getByRole("button", { name: /Charge customer/i });
  for (const name of names) {
    await page.getByText(name, { exact: true }).first().click();
    await expect(cart.getByText(name, { exact: true })).toHaveCount(1);
  }
  await cart.getByRole("button", { name: "Add a new customer" }).click();
  const dialog = page.getByRole("dialog", { name: "Add customer" });
  await dialog.getByLabel("Name", { exact: true }).fill("New shopper");
  await dialog.getByLabel("Phone", { exact: true }).fill("01712345678");
  await dialog.getByRole("button", { name: "Save customer" }).click();
  await expect(cart.getByLabel("Select a customer", { exact: true })).toHaveValue("New shopper");
  await expect(cart.locator("summary").filter({ hasText: "New shopper" })).toBeInViewport();
  const rows = cart.getByTestId("cart-line");
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(4)).toBeInViewport({ ratio: 1 });
  await expect(charge).toBeInViewport({ ratio: 1 });
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await expect(charge).toBeInViewport({ ratio: 1 });
  await expect(cart.getByText("Total due", { exact: true })).toBeInViewport();
});

test("restores the edited cart after a refresh before payment without submitting a sale", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const name = `Unpaid cart ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  const submissions: string[] = [];
  page.on("request", sent => {
    if (sent.method() === "POST" && sent.url() === `${BACKEND}/api/sales`) submissions.push(sent.url());
  });
  await page.goto("/");
  const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
  await setup.getByRole("button", { name: "Not now" }).click();
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole("button", { name: "Increase quantity" }).click();
  const quantity = page.getByRole("spinbutton", { name: "Quantity", exact: true });
  await expect(quantity).toHaveValue("2");

  // Wait for the debounced write to commit. This read never seeds or changes a draft.
  await expect.poll(() => page.evaluate(id => new Promise<number | null>((resolve, reject) => {
    const open = indexedDB.open("ezpos-offline");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const rows = db.transaction("active_cart", "readonly").objectStore("active_cart").getAll();
      db.close();
      rows.onerror = () => reject(rows.error);
      rows.onsuccess = () => {
        const draft = rows.result.find(row => row.scope.startsWith("cart:") &&
          row.cart?.length === 1 && row.cart[0].variants[0].id === id);
        resolve(draft?.cart[0].quantity ?? null);
      };
    };
  }), variantId)).toBe(2);

  await page.reload();
  await setup.getByRole("button", { name: "Not now" }).click();
  await expect(quantity).toHaveValue("2");
  await expect(page.getByRole("button", { name: "Retry checkout" })).toHaveCount(0);
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("200");
  await expect(page.getByRole("button", { name: "Confirm Payment" })).toBeEnabled();
  expect(submissions).toEqual([]);
});

test("a definitive stock rejection keeps the cart without a receipt or a retry", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const name = `Last item ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, name, 1);
  await injectSession(page.context(), business);
  await page.goto("/");
  await page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" })
    .getByRole("button", { name: "Not now" }).click();
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  const payment = page.getByRole("dialog", { name: "Payment" });
  await payment.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");

  // Let a second authenticated transaction buy the last unit after the browser
  // has frozen its payment. Forward the original browser request unchanged.
  const saleUrl = `${BACKEND}/api/sales`;
  const submitted = Promise.withResolvers<import("@playwright/test").Route>();
  await page.route(saleUrl, route => {
    if (route.request().method() !== "POST") return route.continue();
    submitted.resolve(route);
  });
  await payment.getByRole("button", { name: "Confirm Payment" }).click();
  const browserSale = await submitted.promise;
  const competitor = await createSaleViaApi(request, business, {
    variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  const reply = page.waitForResponse(r => r.url() === saleUrl && r.request().method() === "POST");
  await browserSale.continue();
  const rejected = await reply;
  expect(rejected.status()).toBe(404);
  const failure = await rejected.json();
  expect(failure).toMatchObject({ success: false, message: expect.stringContaining("Insufficient stock") });
  await expect(page.getByText(failure.message, { exact: true }).first()).toBeVisible();
  await payment.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("spinbutton", { name: "Quantity", exact: true })).toHaveValue("1");
  await expect(page.getByText("Sale Completed Successfully!")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry checkout" })).toHaveCount(0);

  const winnerId = competitor.data.sale.id;
  for (const id of [business.businessId, winnerId]) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
  runE2ESql(`DO $$ BEGIN
    IF current_database() <> 'ezpos_test' THEN RAISE EXCEPTION 'Expected ezpos_test'; END IF;
    IF (SELECT count(*) FROM sales WHERE business_id = ${business.businessId}) <> 1 OR
      NOT EXISTS (SELECT 1 FROM sales WHERE business_id = ${business.businessId} AND id = ${winnerId})
      THEN RAISE EXCEPTION 'Only the competing sale should exist'; END IF;
  END $$;`);
});

test("session bootstrap rejects a missing refresh cookie (guarded route)", async ({
  page,
  request,
}) => {
  const biz = await seedBusiness(request);
  await seedProduct(request, biz, `E2E NoCookie ${Date.now()}`);
  // No cookie injected: the app cannot bootstrap and must not render the POS.
  await page.goto("/");
  await expect(page.getByText(/E2E NoCookie/)).not.toBeVisible({ timeout: 10_000 });
});

for (const interruption of ["reload", "network error"] as const) {
  test(`recovers a committed cash checkout after a lost response during ${interruption}`, async ({ page, request }) => {
    test.setTimeout(90_000);
    const business = await seedBusiness(request);
    await page.addInitScript(() => {
      Object.assign(window, { ezposConfig: { checkoutMode: sessionStorage.getItem("run-mode") ?? "shared" } });
    });
    const name = `Checkout retry ${Date.now()}`;
    const { variantId } = await seedProduct(request, business, name);
    await injectSession(page.context(), business);
    await page.goto("/");
    const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
    await setup.getByRole("button", { name: "Not now" }).click();
    await expect(setup).toHaveCount(0);
    await page.getByText(name, { exact: true }).first().click();

    const charge = page.getByRole("button", { name: /charge customer/i });
    const confirm = page.getByRole("button", { name: "Confirm Payment" });
    const cash = page.getByRole("spinbutton", { name: "Cash Receive" });
    const saleUrl = `${BACKEND}/api/sales`;
    const { promise: committed, resolve: confirmCommit, reject: rejectCommit } = Promise.withResolvers<{
      id: number; invoiceNumber: string; key: string; payload: unknown;
    }>();
    let dropResponse = true;
    await page.route(saleUrl, async (route) => {
      if (!dropResponse || route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      try {
        const serverResponse = await route.fetch();
        expect(serverResponse.status(), await serverResponse.text()).toBe(201);
        const { data: { sale } } = await serverResponse.json();
        const payload = route.request().postDataJSON();
        confirmCommit({ id: sale.id, invoiceNumber: sale.invoiceNumber, key: payload.idempotencyKey, payload });
        // A reload cancels the held browser request. In the other case, surface
        // a transport error while keeping the same document open.
        if (interruption === "network error") await route.abort("failed");
      } catch (error) {
        rejectCommit(error);
        await route.abort();
      }
    });

    await charge.click();
    await cash.fill("120");
    await confirm.click();
    const original = await committed;
    expect(original.key).toBeTruthy();
    dropResponse = false;
    if (interruption === "reload") {
      // Switch new work back to the old mapper while this request is unresolved.
      await page.evaluate(() => sessionStorage.setItem("run-mode", "legacy"));
      await page.reload();
      await setup.getByRole("button", { name: "Not now" }).click();
      await expect(setup).toHaveCount(0);
    }

    const reply = page.waitForResponse((response) => response.url() === saleUrl && response.request().method() === "POST");
    await page.getByRole("button", { name: "Retry checkout" }).click();
    const replay = await reply;
    expect(replay.request().postDataJSON()).toEqual(original.payload);
    expect(replay.status(), await replay.text()).toBe(201);
    const { data } = await replay.json();
    expect(data.sale.id).toBe(original.id);
    expect(data.receipt.change).toBe(20);
    await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();
    await expect(page.getByText(original.invoiceNumber, { exact: true })).toBeVisible();

    if (interruption === "reload") {
      await page.goto("/settings/hardware");
      await page.getByText("Receipt and payment recovery", { exact: true }).click();
      await expect(page.getByText("Unresolved payments", { exact: true })).toBeVisible();
      await page.getByLabel("Receipt reference", { exact: true }).fill(original.invoiceNumber);
      await page.getByRole("button", { name: "Check receipt", exact: true }).click();
      await expect(page.getByText("Receipt confirmed", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Record verified outcome" }).click();
      await expect(page.getByText(/Verification recorded/)).toBeVisible();
    }
    for (const id of [business.businessId, variantId, original.id]) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
    runE2ESql(`DO $$ BEGIN
      IF current_database() <> 'ezpos_test' THEN RAISE EXCEPTION 'Expected ezpos_test'; END IF;
      IF (SELECT count(*) FROM sales WHERE business_id = ${business.businessId}) <> 1
        THEN RAISE EXCEPTION 'Expected exactly one sale'; END IF;
      IF (SELECT count(*) FROM sale_payments WHERE sale_id = ${original.id}) <> 1
        OR (SELECT sum(amount) FROM sale_payments WHERE sale_id = ${original.id}) IS DISTINCT FROM 100
        THEN RAISE EXCEPTION 'Expected one cash payment of 100'; END IF;
      IF (SELECT sum(quantity) FROM inventory_stock WHERE business_id = ${business.businessId} AND variant_id = ${variantId}) IS DISTINCT FROM 9
        THEN RAISE EXCEPTION 'Expected stock of 9'; END IF;
    END $$;`);
  });
}

test("keeps the cart and sends no sale when checkout recovery storage is unavailable", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const name = `Checkout storage ${Date.now()}`;
  await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (value && typeof value === "object" && "scope" in value && "payload" in value &&
        typeof value.scope === "string" && value.scope.includes(":checkout:")) {
        throw new DOMException("Synthetic storage failure", "QuotaExceededError");
      }
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
  });
  const sales: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url() === `${BACKEND}/api/sales`) sales.push(sent.url());
  });
  await page.goto("/");
  await page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" })
    .getByRole("button", { name: "Not now" }).click();
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  await expect(page.getByText(/could not save this checkout for recovery/i)).toBeVisible();
  expect(sales).toEqual([]);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: /charge customer/i })).toBeEnabled();
});

test("a saved sale remains private across cashier changes before the first send", async ({ page, request, context }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const cashier = await createStaffUser(request, business, "cashier");
  const label = "Interrupted request " + Date.now();
  await seedProduct(request, business, label);
  await injectSession(context, business);
  await page.goto("/");
  await page.getByRole("button", { name: "Not now" }).click();
  await page.getByText(label, { exact: true }).first().click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");

  const { promise, resolve } = Promise.withResolvers<unknown>();
  const url = BACKEND + "/api/sales";
  await page.route(url, async route => {
    if (route.request().method() !== "POST") return route.continue();
    resolve(route.request().postDataJSON());
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const original = await promise;
  await page.close();

  async function signIn(credentials: { email: string; password: string }) {
    // The application's rotated cookie lives at /api/auth. Use the same
    // browser jar for login and verify which cashier actually bootstrapped.
    await context.clearCookies({ name: "ezpos_refresh_token" });
    const reply = await context.request.post(BACKEND + "/api/auth/login", {
      data: { email: credentials.email, password: credentials.password },
    });
    expect(reply.status()).toBe(200);
    const next = await context.newPage();
    const me = next.waitForResponse(r => r.url() === BACKEND + "/api/auth/me" && r.request().method() === "GET");
    await next.goto("/");
    expect((await (await me).json()).user.email).toBe(credentials.email);
    if (credentials === business) await next.getByRole("button", { name: "Not now" }).click();
    await expect(next.getByText(label, { exact: true }).first()).toBeAttached();
    return next;
  }

  const other = await signIn(cashier);
  const setup = other.getByRole("button", { name: "Not now" });
  if (await setup.isVisible()) await setup.click();
  await expect(other.getByRole("button", { name: "Retry checkout", includeHidden: true })).toHaveCount(0);
  await expect(other.getByRole("button", { name: /charge customer/i })).toBeDisabled();
  await other.close();
  const owner = await signIn(business);
  const response = owner.waitForResponse(res => res.url() === url && res.request().method() === "POST");
  await owner.getByRole("button", { name: "Retry checkout" }).click();
  const reply = await response;
  expect(reply.request().postDataJSON()).toEqual(original);
  expect(reply.status()).toBe(201);
  await expect(owner.getByText("Sale Completed Successfully!")).toBeVisible();
});

test("legacy, comparison and shared modes each submit once and agree on the receipt", async ({ page, request, context }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const label = "Parity " + Date.now();
  await seedProduct(request, business, label);
  await injectSession(context, business);
  await page.addInitScript(() => {
    Object.assign(window, { ezposConfig: { checkoutMode: location.search.slice(1) } });
  });
  const sales: unknown[] = [];
  const receipts: unknown[] = [];
  const warnings: string[] = [];
  page.on("console", message => {
    if (message.text().includes("Checkout preparation differs")) warnings.push(message.text());
  });
  const url = BACKEND + "/api/sales";
  page.on("request", req => {
    if (req.method() !== "POST" || req.url() !== url) return;
    const { saleDate, idempotencyKey, ...body } = req.postDataJSON();
    expect(saleDate && idempotencyKey).toBeTruthy();
    sales.push(body);
  });
  for (const mode of ["legacy", "compare", "shared"]) {
    await page.goto("/?" + mode);
    await page.getByRole("button", { name: "Not now" }).click();
    await page.getByText(label, { exact: true }).first().click();
    await page.getByRole("button", { name: /charge customer/i }).click();
    await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("120");
    const response = page.waitForResponse(res => res.url() === url && res.request().method() === "POST");
    await page.getByRole("button", { name: "Confirm Payment" }).click();
    const { data: { receipt } } = await (await response).json();
    receipts.push([receipt.finalTotal, receipt.dueAmount, receipt.change, receipt.items[0].variantId]);
    await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();
  }
  expect(warnings).toEqual([]);
  expect(sales).toEqual([sales[0], sales[0], sales[0]]);
  expect(receipts).toEqual([receipts[0], receipts[0], receipts[0]]);
  expect(receipts[0]).toMatchObject([100, 0, 20, expect.any(Number)]);
});

test("a lost card start is checked by its durable reference without another charge", async ({ page, request }) => {
  test.setTimeout(60_000);
  const business = await seedBusiness(request);
  const name = "Card recovery " + Date.now();
  await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  let starts = 0;
  let reference = "";
  let checks = 0;
  const path = BACKEND + "/api/sales/card-checkout";
  await page.route(path, async route => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { enabled: true, banglaQr: false } });
    }
    if (route.request().method() !== "POST") return route.continue();
    starts++;
    reference = route.request().postDataJSON().idempotencyKey;
    await route.abort("failed");
  });
  await page.route(path + "/*/status", async route => {
    checks++;
    expect(route.request().url()).toBe(path + "/" + reference + "/status");
    await route.fulfill({ json: { checkoutId: reference, status: "pending", paymentMethod: "card",
      holdExpired: false, transactionId: "VERIFIED-LOOKUP", amount: 100, receipt: null } });
  });
  const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
  await page.goto("/");
  await setup.getByRole("button", { name: "Not now" }).click();
  await expect(setup).toHaveCount(0);
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("button", { name: "Card", exact: true }).click();
  await page.getByRole("button", { name: /Pay with SSLCommerz/i }).click();
  await expect(page.getByText("VERIFIED-LOOKUP")).toBeVisible();
  const before = checks;
  // Remove the URL marker to force recovery from IndexedDB alone.
  await page.goto("/");
  await setup.getByRole("button", { name: "Not now" }).click();
  await expect(setup).toHaveCount(0);
  await expect(page.getByText("VERIFIED-LOOKUP")).toBeVisible();
  expect(checks).toBeGreaterThan(before);
  expect(starts).toBe(1);
  await expect(page.getByText("Sale Completed Successfully!")).toHaveCount(0);
});
