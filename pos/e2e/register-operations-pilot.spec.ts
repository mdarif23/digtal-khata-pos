import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness } from "./helpers";
import { runE2ESql } from "./global-setup";

test("register tools recover a committed due payment and reconcile the counted drawer", async ({
  request,
}) => {
  test.skip(
    !process.env.EZPOS_PILOT_EXE ||
      process.env.EZPOS_NATIVE_CASH !== "true" ||
      process.env.EZPOS_NATIVE_CUSTOMERS !== "true" ||
      process.env.EZPOS_NATIVE_COLLECTIONS !== "true",
    "Requires Wave A pilot and disposable schema",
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
  const terminal = await post("terminals", { name: "Cash management counter" });
  await post("registers", { name: "Main drawer" });
  const { code } = await post("devices/issue", {
    kind: "station",
    terminalId: terminal.id,
    confirmed: true,
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-wave-a-"));
  const app = await _electron.launch({
    executablePath: process.env.EZPOS_PILOT_EXE!,
    args: ["--user-data-dir=" + dir],
    timeout: 20000,
  });
  const page = await app.firstWindow();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  try {
    await expect(page.getByText(/Local storage ready/)).toBeVisible({
      timeout: 25000,
    });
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
    for (const [kind, value, note] of [
      ["Cash in", "10", "Float"],
      ["Cash out", "5", "Courier"],
    ]) {
      await button(kind!).click();
      await page.getByLabel("Amount", { exact: true }).fill(value!);
      await page.getByLabel("Reason", { exact: true }).fill(note!);
      await button("Confirm " + kind!.toLowerCase()).click();
      await button("Done").click();
    }
    await expect(page.getByText("Expected cash 105.00")).toBeVisible();
    await button("New customer").click();
    await page
      .getByLabel("Customer name", { exact: true })
      .fill("Wave customer");
    await page.getByLabel("Phone", { exact: true }).fill("01712345678");
    await button("Confirm new customer").click();
    await expect(page.getByText(/Customer #\d+/)).toBeVisible();
    await button("Done").click();
    runE2ESql(`INSERT INTO sales(business_id,location_id,customer_id,status,invoice_number,purchase_date,subtotal,final_total,due_amount,payment_status)
   SELECT business_id,${shop.locationId},id,'completed','DUE-WAVE-A',now(),60,60,60,'unpaid'
   FROM customers WHERE business_id=${shop.businessId} AND phone='01712345678'`);
    await button("Collect due").click();
    await page.getByLabel("Invoice, name or phone").fill("DUE-WAVE-A");
    await button("Find invoices").click();
    await page.getByRole("button", { name: /DUE-WAVE-A.*60.00/ }).click();
    await page.getByLabel("Amount", { exact: true }).fill("40");
    await expect(
      page.getByText("Take exact cash. Remaining 20.00"),
    ).toBeVisible();
    // Drop the response only after the real API has committed the collection.
    const dropCollectionReply = () =>
      app.evaluate(() => {
        const send = globalThis.fetch;
        globalThis.fetch = async (...args) => {
          const res = await send(...args);
          if (
            res.url.endsWith("/auth/device/operations") &&
            res.ok &&
            JSON.parse(String(args[1]?.body)).action === "collect"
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
    await dropCollectionReply();
    await button("Confirm collect due").click();
    await expect(button("Check original operation")).toBeVisible();
    await page.reload();
    await button("Register").click();
    await button("Check original operation").click();
    await expect(page.getByText("DUE-WAVE-A · Remaining 20.00")).toBeVisible();
    await button("Done").click();
    await expect(page.getByText("Expected cash 145.00")).toBeVisible();
    // Collect two invoices in order, including a partial balance. An existing
    // single-invoice receipt must survive until the new request resolves.
    runE2ESql(`INSERT INTO sales(business_id,location_id,customer_id,status,invoice_number,purchase_date,subtotal,final_total,due_amount,payment_status)
      SELECT business_id,${shop.locationId},id,'completed','DUE-WAVE-B',now(),12.35,12.35,12.35,'unpaid'
      FROM customers WHERE business_id=${shop.businessId} AND phone='01712345678'`);
    await button("Collect due").click();
    await page.getByLabel("Invoice, name or phone").fill("Wave customer");
    await button("Find invoices").click();
    await page.getByRole("button", { name: /DUE-WAVE-A.*20.00/ }).click();
    await button("Add another invoice").click();
    await button("Add DUE-WAVE-B · Due 12.35").click();
    await page.getByLabel("Amount", { exact: true }).fill("20");
    await expect(button("Confirm collect due")).toBeDisabled();
    await page.getByLabel("Amount", { exact: true }).fill("25");
    await expect(
      page.getByText("DUE-WAVE-A · Pay 20.00 · Remaining 0.00"),
    ).toBeVisible();
    await expect(
      page.getByText("DUE-WAVE-B · Pay 5.00 · Remaining 7.35"),
    ).toBeVisible();
    await dropCollectionReply();
    await button("Confirm collect due").click();
    await expect(button("Check original operation")).toBeVisible();
    await page.reload();
    await button("Register").click();
    await button("Check original operation").click();
    await expect(
      page.getByText("DUE-WAVE-A · Paid 20.00 · Remaining 0.00"),
    ).toBeVisible();
    await expect(
      page.getByText("DUE-WAVE-B · Paid 5.00 · Remaining 7.35"),
    ).toBeVisible();
    await button("Done").click();
    await expect(page.getByText("Expected cash 170.00")).toBeVisible();
    await button("Close shift").click();
    await page.getByLabel("Counted cash").fill("169");
    await button("Confirm close shift").click();
    await expect(
      page.getByText("Expected 170.00 · Difference -1.00"),
    ).toBeVisible();
    runE2ESql(`DO $$ BEGIN
     IF (SELECT COUNT(*) FROM sale_payments p JOIN sales s ON s.id=p.sale_id WHERE s.business_id=${shop.businessId}
      AND s.invoice_number='DUE-WAVE-A' AND p.amount IN (40,20) AND s.due_amount=0)<>2
      OR (SELECT COUNT(*) FROM sale_payments p JOIN sales s ON s.id=p.sale_id WHERE s.business_id=${shop.businessId}
      AND s.invoice_number='DUE-WAVE-B' AND p.amount=5 AND s.due_amount=7.35)<>1
      OR (SELECT COUNT(*) FROM register_transactions WHERE business_id=${shop.businessId}
      AND reference_type='sale_payment')<>3 THEN RAISE EXCEPTION 'Verify payment and drawer'; END IF;
     END $$;`);
  } finally {
    await app.close();
  }
});
