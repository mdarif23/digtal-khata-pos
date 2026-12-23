import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows recovers one split sale and approves a partial return", async ({
  request,
}) => {
  test.skip(
    !process.env.EZPOS_PILOT_EXE ||
      process.env.EZPOS_NATIVE_CASH !== "true" ||
      process.env.EZPOS_NATIVE_DUE !== "true" ||
      process.env.EZPOS_NATIVE_RETURNS !== "true",
    "Requires Wave B pilot and disposable schema",
  );
  test.setTimeout(75000);
  const shop = await seedBusiness(request);
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, {
      data,
      headers: authHeaders(shop),
    });
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const name = "Wave B item " + Date.now();
  const product = await seedProduct(request, shop, name);
  await post("manager-approval/pin", { pin: "142857" });
  runE2ESql(
    `INSERT INTO customers(business_id,name,phone) VALUES(${shop.businessId},'Credit shopper','01710000222')`,
  );
  const terminal = await post("terminals", { name: "Cash management counter" });
  await post("registers", { name: "Main drawer" });
  const { code } = await post("devices/issue", {
    kind: "station",
    terminalId: terminal.id,
    confirmed: true,
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-wave-b-"));
  const app = await _electron.launch({
    executablePath: process.env.EZPOS_PILOT_EXE!,
    args: ["--user-data-dir=" + dir],
    timeout: 20000,
  });
  const page = await app.firstWindow();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  try {
    await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
    for (const [key, value] of Object.entries({
      origin: BACKEND,
      businessId: shop.businessId,
      locationId: shop.locationId,
      terminalId: terminal.id,
      code,
      email: shop.email,
      password: shop.password,
    }))
      await page.locator('input[name="' + key + '"]').fill(String(value));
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
    await page.getByText(name, { exact: true }).first().click();
    await page.getByText(name, { exact: true }).first().click();
    await expect(button("Payments & returns")).toBeVisible();
    const priced = page.waitForResponse(
      (res) =>
        res.url().endsWith("/sales/quote") &&
        res.ok() &&
        !!res.request().postDataJSON()?.customerId,
    );
    await page.getByPlaceholder("Select a customer").fill("Credit shopper");
    await page.getByRole("option", { name: "Credit shopper" }).click();
    await priced;
    await button("Payments & returns").click();
    await button("Customer due").click({ timeout: 6000 });
    await page.getByLabel("Cash portion (optional)").fill("50");
    await expect(page.getByText("Customer due · 150.00")).toBeVisible();
    // Drop the response only after the real API has committed the sale.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (
          res.url.endsWith("/auth/device/trade") &&
          res.ok &&
          JSON.parse(String(args[1]?.body)).action === "due"
        ) {
          await res.json();
          globalThis.fetch = send;
          return new Response(JSON.stringify({ message: "Interrupted" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return res;
      };
    });
    await button("Confirm customer due").click();
    await expect(button("Check original transaction")).toBeVisible();
    await page.reload();
    await button("Check original transaction").click({ timeout: 12000 });
    await expect(
      page.getByText("Total 200.00 · Cash 50.00 · Due 150.00"),
    ).toBeVisible();
    const invoice = await page
      .locator("section p.font-mono")
      .first()
      .innerText();
    await button("Done").click();
    await button("Payments & returns").click();
    await button("Return items").click();
    await page.getByLabel("Original invoice").fill(invoice);
    await button("Find sale").click();
    await page.getByLabel("Original line").selectOption({ index: 1 });
    await page.getByLabel("Reason",{exact:true}).fill("Unopened");
    await page.getByLabel("Your manager PIN").fill("142857");
    await button("Confirm return items").click();
    await expect(
      page.getByText("Cash out 0.00 · Due reduced 100.00 · Electronic 0.00"),
    ).toBeVisible();
    runE2ESql(`DO $$ BEGIN
      IF (SELECT COUNT(*) FROM sales WHERE business_id=${shop.businessId})<>1
      OR (SELECT due_amount FROM sales WHERE business_id=${shop.businessId})<>50
      OR (SELECT quantity FROM inventory_stock WHERE business_id=${shop.businessId} AND variant_id=${product.variantId})<>9
      THEN RAISE EXCEPTION 'Check sale, stock and receivable'; END IF; END $$;`);
  } finally {
    await app.close();
  }
});
