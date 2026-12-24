import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";
import { interruptRegister } from "./windows-interruption";

test("Windows retains an unpaid basket and reconciles one blind close after a lost reply", async ({ request }) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || process.env.EZPOS_NATIVE_CASH !== "true",
    "Requires the packaged Windows register and disposable schema");
  test.setTimeout(100000);
  const shop = await seedBusiness(request);
  const name = "Draft " + Date.now();
  const { variantId } = await seedProduct(request, shop, name, 10);
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, {
      data, headers: authHeaders(shop),
    });
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const terminal = await post("terminals", { name: "Recovery counter" });
  await post("registers", { name: "Pilot drawer" });
  const { code } = await post("devices/issue", {
    kind: "station", terminalId: terminal.id, confirmed: true,
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-recovery-"));
  const launch = async () => {
    const app = await _electron.launch({
      executablePath: process.env.EZPOS_PILOT_EXE!,
      args: ["--user-data-dir=" + dir], timeout: 20000,
    });
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    return { app, page, button };
  };
  const first = await launch();
  try {
    const { page, button } = first;
    await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
    for (const [key, value] of Object.entries({
      origin: BACKEND, businessId: shop.businessId, locationId: shop.locationId,
      terminalId: terminal.id, code, email: shop.email, password: shop.password,
    })) await page.locator('input[name="' + key + '"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible({ timeout: 18000 });
    await expect(page.getByText(/^Stock checked/)).toBeVisible();
    await button("Register").click();
    await button("Open shift").click();
    await button("Count denominations").click();
    await page.getByLabel("Count × 100.00", { exact: true }).fill("1");
    await button("Confirm open shift").click();
    await button("Done").click();
    await expect(page.getByText("Expected cash 100.00")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByText(name, { exact: true }).first().click();
    await interruptRegister(first.app);
  } finally {
    await first.app.close().catch(() => {});
  }
  const again = await launch();
  try {
    const { page, button } = again;
    await page.getByText("Resume protected session").click();
    await expect(page.getByText(/Unpaid draft restored/)).toBeVisible({ timeout: 18000 });
    await expect(button("Refresh stock")).toBeDisabled();
    expect(await page.evaluate(() => window.ezposDesktop!.pending())).toBeNull();
    const draft = await page.evaluate(() => window.ezposDesktop!.draft());
    expect(draft?.cart[0]?.variants[0]?.id).toBe(variantId);
    await button("Clear Cart").click();
    await button("Yes").click();
    await expect(button("Refresh stock")).toBeEnabled();
    runE2ESql(`INSERT INTO pos_settings(business_id, register_reconciliation_policy)
      VALUES (${shop.businessId}, '{"blindClose":true,"shortageThreshold":40,"overageThreshold":100}')
      ON CONFLICT (business_id) DO UPDATE SET register_reconciliation_policy=excluded.register_reconciliation_policy`);
    await button("Register").click();
    await expect(page.getByText(/Blind count/)).toBeVisible();
    await button("Close shift").click();
    await button("Count denominations").click();
    await page.getByLabel("Count × 50.00", { exact: true }).fill("1");
    await page.getByLabel("Count × 20.00", { exact: true }).fill("2");
    await page.getByLabel("Closing notes (optional)").fill("Recount complete");
    await expect(page.getByText("Sheet total 90.00")).toBeVisible();
    await expect(page.getByText(/Expected cash|Short by|Over by/)).toHaveCount(0);
    // Lose the successful response after commit, then resolve the exact local key.
    await again.app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (res.url.endsWith("/auth/device/operations") && res.ok &&
            JSON.parse(String(args[1]?.body)).action === "close") {
          await res.json();
          globalThis.fetch = send;
          return new Response(JSON.stringify({ message: "Interrupted" }), {
            status: 503, headers: { "Content-Type": "application/json" },
          });
        }
        return res;
      };
    });
    await button("Confirm close shift").click();
    await expect(button("Check original operation")).toBeVisible();
    await page.reload();
    await expect(page.getByText(/Review before closing · Register/)).toBeVisible();
    await button("Register").click();
    await button("Check original operation").click();
    await expect(page.getByText("Expected 100.00 · Difference -10.00")).toBeVisible();
    runE2ESql(`DO $$ BEGIN
      IF (SELECT count(*) FROM register_sessions WHERE business_id=${shop.businessId}
        AND status='closed' AND opening_cash=100 AND expected_cash=100 AND counted_cash=90
        AND difference=-10 AND opening_denominations IS NOT NULL AND counted_denominations IS NOT NULL
        AND notes='Recount complete') <> 1
        OR EXISTS(SELECT 1 FROM sales WHERE business_id=${shop.businessId})
      THEN RAISE EXCEPTION 'Check drawer reconciliation and unpaid cart'; END IF;
    END $$;`);
  } finally {
    await again.app.close();
  }
});
