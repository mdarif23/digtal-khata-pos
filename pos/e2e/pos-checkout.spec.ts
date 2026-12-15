import { expect, test } from "@playwright/test";
import { BACKEND, injectSession, seedBusiness, seedProduct } from "./helpers";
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
  const search = page.getByRole("searchbox", { name: "Search products by name, SKU, or barcode" });
  await page.keyboard.press("F1");
  await expect(search).toBeFocused();
  await card.click();
  await expect(page.getByText(/added to cart/i)).toBeVisible();
  await page.keyboard.press("F8");
  await expect(search).toBeFocused();
  await page.keyboard.press("F6");
  const payment = page.getByRole("dialog", { name: "Payment" });
  await expect(payment).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(payment).not.toBeVisible();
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
    const name = `Checkout retry ${Date.now()}`;
    const { variantId } = await seedProduct(request, business, name);
    await injectSession(page.context(), business);
    await page.goto("/");
    const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
    await setup.getByRole("button", { name: "Not now" }).click();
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
      await page.reload();
      await setup.getByRole("button", { name: "Not now" }).click();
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
