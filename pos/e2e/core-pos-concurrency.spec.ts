import { expect, test } from "@playwright/test";
import { BACKEND, createStaffUser, injectSession, seedBusiness, seedProduct } from "./helpers";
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
