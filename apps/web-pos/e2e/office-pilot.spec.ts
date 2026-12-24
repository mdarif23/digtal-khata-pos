import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows recovers an unpaid expense and reconciles the branch report", async ({
  request,
}) => {
  test.skip(
    !process.env.EZPOS_PILOT_EXE ||
      process.env.EZPOS_NATIVE_CASH !== "true" ||
      process.env.EZPOS_NATIVE_DAILY_REPORTS !== "true" ||
      process.env.EZPOS_NATIVE_EXPENSES !== "true" ||
      process.env.EZPOS_NATIVE_EXPENSE_ENTRY !== "true",
    "Requires Wave D pilot and disposable schema",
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
  const name = "Wave D item " + Date.now();
  await seedProduct(request, shop, name);
  const terminal = await post("terminals", { name: "Cash management counter" });
  await post("registers", { name: "Main drawer" });
  const { code } = await post("devices/issue", {
    kind: "station",
    terminalId: terminal.id,
    confirmed: true,
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-wave-d-"));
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
    await button("Reports").click();
    await expect(page.getByText("Net sales")).toBeVisible();
    await button("Yesterday").click();
    await button("Today").click();
    await button("Expenses").click();
    await button("Record unpaid expense").click();
    await page.getByLabel("Expense title").fill("Courier bags");
    await page.getByLabel("Amount", { exact: true }).fill("12.75");
    await button("Review draft").click();
    const check = (count: number) =>
      runE2ESql(
        "DO $$ BEGIN IF (SELECT COUNT(*) FROM expenses WHERE business_id=" +
          shop.businessId +
          " AND title='Courier bags' AND amount=12.75 AND paid_amount=0)<>" +
          count +
          " THEN RAISE EXCEPTION 'Wrong expense count'; END IF; END $$;",
      );
    check(0);
    // Drop the response only after the real API has committed the expense.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (
          res.url.endsWith("/auth/device/office") &&
          res.ok &&
          JSON.parse(String(args[1]?.body)).action === "expense"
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
    await button("Confirm record unpaid expense").click();
    await button("Check previous expense or order").click();
    await expect(page.getByText(/Expense recorded.*12.75/)).toBeVisible();
    check(1);
    await button("Daily totals").click();
    await expect(
      page
        .locator("dt")
        .filter({ hasText: "Expenses" })
        .locator("..")
        .locator("dd"),
    ).toHaveText("12.75");
    await button("Expenses").click();
    await expect(page.getByText("Courier bags", { exact: true })).toBeVisible();
    check(1);
  } finally {
    await app.close();
  }
});
