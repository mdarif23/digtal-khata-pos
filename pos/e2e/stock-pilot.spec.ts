import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows recovers an interrupted adjustment and approves one count", async ({
  request,
}) => {
  test.skip(
    !process.env.EZPOS_PILOT_EXE ||
      process.env.EZPOS_NATIVE_CASH !== "true" ||
      process.env.EZPOS_NATIVE_COUNTS !== "true" ||
      process.env.EZPOS_NATIVE_ADJUSTMENTS !== "true",
    "Requires Wave C pilot and disposable schema",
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
  const name = "Wave C item " + Date.now();
  const product = await seedProduct(request, shop, name);
  const terminal = await post("terminals", { name: "Cash management counter" });
  await post("registers", { name: "Main drawer" });
  const { code } = await post("devices/issue", {
    kind: "station",
    terminalId: terminal.id,
    confirmed: true,
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-wave-c-"));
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
    await button("Stock").click();
    await button("On hand").click();
    await page.getByLabel("Product, barcode or reference").fill(name);
    await button("Find").click();
    await button("Adjust stock").click();
    await page.getByLabel("New on-hand quantity").fill("9");
    await page.getByLabel("Reason category").selectOption("lost");
    await page.getByLabel("Reason", { exact: true }).fill("Missing unit");
    await button("Review draft").click();
    const check = (quantity: number) =>
      runE2ESql(
        "DO $$ BEGIN IF (SELECT quantity FROM inventory_stock WHERE business_id=" +
          shop.businessId +
          " AND variant_id=" +
          product.variantId +
          ") IS DISTINCT FROM " +
          quantity +
          " THEN RAISE EXCEPTION 'Wrong on hand'; END IF; END $$;",
      );
    check(10);
    // Drop the response only after the real API has committed the adjustment.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (
          res.url.endsWith("/auth/device/stock") &&
          res.ok &&
          JSON.parse(String(args[1]?.body)).action === "adjust"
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
    await button("Confirm adjust stock").click();
    await button("Check previous stock action").click();
    await expect(page.getByText(/Stock adjusted.*10 → 9/)).toBeVisible();
    check(9);
    await button("Find").click();
    await button("Submit count").click();
    await page.getByLabel("Counted units").fill("8");
    await page.getByLabel("Reason", { exact: true }).fill("Shelf audit");
    await button("Review draft").click();
    await button("Confirm submit count").click();
    await expect(page.getByText(/Count saved for approval/)).toBeVisible();
    check(9);
    await button("Count approvals").click();
    await button("Find").click();
    await button("Approve count").click();
    await button("Review draft").click();
    await button("Confirm approve count").click();
    await expect(page.getByText(/Count approved.*9 → 8/)).toBeVisible();
    check(8);
  } finally {
    await app.close();
  }
});
