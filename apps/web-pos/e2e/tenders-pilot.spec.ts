import { expect, test, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, createCustomer, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows recovers a VAT-reviewed gift, store credit and due split without drawer cash", async ({ request }) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_WINDOWS_CUSTOMERS",
    "EZPOS_NATIVE_CUSTOMER_PAYMENTS", "EZPOS_NATIVE_CASH", "EZPOS_NATIVE_SPLIT",
    "EZPOS_NATIVE_DUE", "EZPOS_NATIVE_PRICING", "EZPOS_NATIVE_ADVANCED",
  ].some(key => process.env[key] !== "true"), "Requires the packaged lab with native-tenders-pilot.sql");
  test.setTimeout(100_000);
  const shop = await seedBusiness(request);
  const b = shop.businessId;
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, { data, headers: authHeaders(shop) });
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const product = "Gift tea " + Date.now();
  const { variantId } = await seedProduct(request, shop, product);
  const buyer = "Mixed tenders shopper";
  const customer = await createCustomer(request, shop, buyer);
  const card = await post("gift-cards", { initialAmount: 140.25 });
  runE2ESql(`INSERT INTO customer_credits(business_id,customer_id,amount,source_type)
    VALUES(${b},${customer},30.75,'manual');`);
  runE2ESql(`WITH person AS (
      INSERT INTO users(email,password_hash,full_name) VALUES('commission-${b}@example.test','disabled','Sales colleague') RETURNING id
    ), member AS (
      INSERT INTO business_memberships(business_id,user_id,role_id)
      SELECT ${b},person.id,r.id FROM person CROSS JOIN roles r WHERE r.business_id=${b} AND r.slug='cashier'
      RETURNING user_id
    ) INSERT INTO user_location_assignments(business_id,user_id,location_id)
      SELECT ${b},user_id,${shop.locationId} FROM member;`);
  const terminal = await post("terminals", { name: "Gift counter" });
  await post("registers", { name: "Gift drawer" });
  const { code } = await post("devices/issue", { kind: "station", terminalId: terminal.id, confirmed: true });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-tenders-"));
  const app = await _electron.launch({
    executablePath: process.env.EZPOS_PILOT_EXE!, args: ["--user-data-dir=" + dir], timeout: 20000,
  });
  try {
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const gift = async (value: string) => {
      await page.getByLabel("Gift card amount").fill(value);
      const input = page.getByLabel("Gift card code");
      await expect(input).toHaveAttribute("type", "password");
      await input.fill(card.code);
    };
    await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
    for (const [key, value] of Object.entries({
      origin: BACKEND, businessId: b, locationId: shop.locationId, terminalId: terminal.id, code,
      email: shop.email, password: shop.password,
    })) await page.locator('input[name="' + key + '"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await button("Register").click({ timeout: 18000 });
    await button("Open shift").click();
    await page.getByLabel("Opening cash").fill("100");
    await button("Confirm open shift").click();
    await button("Done").click();
    await expect(button("Close shift")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByText(product, { exact: true }).first().click();
    const priced = page.waitForResponse(res => res.url().endsWith("/sales/quote")
      && res.ok() && res.request().postDataJSON()?.customerId === customer);
    await page.getByPlaceholder("Select a customer").fill(buyer);
    await page.getByRole("option", { name: buyer }).click();
    await priced;
    await button("Payments & returns").click();
    await button("Gift card, split and reviewed cash").click();
    await page.getByText("Salesperson and commission", {exact:true}).click();
    const primary = page.getByRole("combobox", {name:"Sale salesperson"});
    await primary.selectOption({index:1});
    await page.getByRole("combobox", {name:"Share commission with"}).selectOption({index:1});
    await page.getByLabel("Primary commission %").fill("62.5");
    await expect(page.getByText("Second share · 37.50%")).toBeVisible();
    await page.getByLabel("Manual VAT % (optional)").fill("5");
    await button("Review prices and VAT").click();
    await expect(page.getByText("Reviewed total 105.00 · VAT 5.00")).toBeVisible();
    await gift("40.25");
    await page.getByLabel("Store credit amount").fill("30.75");
    await page.getByLabel("Leave due").fill("34.01");
    await expect(page.getByText("Over by 0.01")).toBeVisible();
    await expect(button("Confirm payment")).toBeDisabled();
    await page.getByLabel("Leave due").fill("34");
    await expect(page.getByText("Remaining 0.00")).toBeVisible();
    // Drop the successful response after the real sale has posted.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (res.ok && res.url.endsWith("/auth/device/trade") &&
            JSON.parse(String(args[1]?.body)).action === "tenders") {
          await res.json();
          globalThis.fetch = send;
          return Response.json({ message: "Interrupted" }, { status: 503 });
        }
        return res;
      };
    });
    await button("Confirm payment").click();
    await expect(button("Check original transaction")).toBeVisible();
    await page.reload();
    await button("Check original transaction").click({ timeout: 18000 });
    await expect(page.getByText("Total 105.00 · Cash 0.00 · Due 34.00")).toBeVisible();
    await expect(page.getByText("Gift card · 40.25")).toBeVisible();
    await expect(page.getByText("Store credit · 30.75")).toBeVisible();
    await button("Done").click();
    await expect(button("Clear Cart")).toBeDisabled();

    // Spend the remainder as a standalone tender.
    await page.getByText(product, { exact: true }).first().click();
    await button("Payments & returns").click();
    await button("Gift card, split and reviewed cash").click();
    await gift("100");
    await button("Confirm payment").click();
    await expect(page.getByText("Gift card · 100.00")).toBeVisible();
    await button("Done").click();
    await expect(button("Clear Cart")).toBeDisabled();
    await button("Register").click();
    await button("Close shift").click();
    await page.getByLabel("Counted cash").fill("100");
    await button("Confirm close shift").click();
    await expect(page.getByText("Expected 100.00 · Difference 0.00")).toBeVisible();
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${b})<>2 OR
      (SELECT count(*) FROM sales WHERE business_id=${b} AND customer_id=${customer}
        AND final_total=105 AND vat=5 AND due_amount=34 AND status='completed'
        AND commission_attribution->0->>'shareBps'='6250' AND commission_attribution->1->>'shareBps'='3750')<>1 OR
      (SELECT count(*) FROM native_trade_operations WHERE business_id=${b} AND action='tenders')<>2 OR
      (SELECT count(*) FROM sale_payments WHERE business_id=${b})<>3 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${b}
         AND payment_method='gift_card' AND reference IS NULL) IS DISTINCT FROM 140.25 OR
      (SELECT sum(amount) FROM gift_card_transactions WHERE business_id=${b}) IS DISTINCT FROM 0 OR
      (SELECT sum(amount) FROM customer_credits WHERE customer_id=${customer}) IS DISTINCT FROM 0 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${variantId}) IS DISTINCT FROM 8 OR
      EXISTS (SELECT FROM register_transactions WHERE business_id=${b} AND type='sale')
      THEN RAISE EXCEPTION 'Check invoice, tenders, VAT, stock and drawer'; END IF; END $$;`);
  } finally {
    await app.close();
  }
});
