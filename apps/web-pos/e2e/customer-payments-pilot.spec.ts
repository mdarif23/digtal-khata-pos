import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, createCustomer, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";
import { interruptRegister } from "./windows-interruption";

test("Windows recovers redeemed points, spends store credit and reconciles customer history", async ({request}) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_WINDOWS_CUSTOMERS",
    "EZPOS_NATIVE_CUSTOMER_HISTORY", "EZPOS_NATIVE_CUSTOMER_PAYMENTS",
    "EZPOS_NATIVE_CASH", "EZPOS_NATIVE_SPLIT",
  ].some(key => process.env[key] !== "true"), "Requires the packaged connected customer payments pilot");
  test.setTimeout(100_000);
  const shop = await seedBusiness(request);
  const b = shop.businessId;
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, {data, headers: authHeaders(shop)});
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const product = "Reward tea " + Date.now();
  const {variantId} = await seedProduct(request, shop, product);
  const buyer = "Rewards shopper";
  const customer = await createCustomer(request, shop, buyer);
  runE2ESql(`
    INSERT INTO loyalty_programs(business_id,is_active,earn_rate,redeem_value,min_redemption_points,max_redemption_points_per_sale)
      VALUES(${b},true,0,2,2,45);
    INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type) VALUES(${b},${customer},55,'manual');
    INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining)
      VALUES(${b},${customer},55,55);
    INSERT INTO customer_credits(business_id,customer_id,amount,source_type) VALUES(${b},${customer},120.50,'manual');
  `);
  const terminal = await post("terminals",{name:"Rewards counter"});
  await post("registers",{name:"Rewards drawer"});
  const {code} = await post("devices/issue",{kind:"station", terminalId:terminal.id, confirmed:true});
  const dir = mkdtempSync(join(tmpdir(),"ezpos-rewards-"));
  const launch = () => _electron.launch({
    executablePath:process.env.EZPOS_PILOT_EXE!, args:["--user-data-dir="+dir], timeout:20000,
  });
  let app = await launch();
  try {
    let page = await app.firstWindow();
    const button = (name:string) => page.getByRole("button",{name,exact:true});
    const selectBuyer = async () => {
      await page.getByPlaceholder("Select a customer").fill(buyer);
      await page.getByRole("option",{name:buyer}).click();
      await button("Customer balances and Buy again").click();
    };
    await expect(page.getByText(/Local storage ready/)).toBeVisible({timeout:25000});
    for (const [key,value] of Object.entries({
      origin:BACKEND,businessId:b,locationId:shop.locationId,terminalId:terminal.id,code,
      email:shop.email,password:shop.password,
    })) await page.locator('input[name="'+key+'"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await button("Register").click({timeout:18000});
    await button("Open shift").click();
    await page.getByLabel("Opening cash").fill("100");
    await button("Confirm open shift").click();
    await button("Done").click();
    await expect(button("Close shift")).toBeEnabled();
    await page.keyboard.press("Escape");
    await selectBuyer();
    await expect(page.getByText("Loyalty points · 55")).toBeVisible();
    await expect(page.getByText("No counter sales found.")).toBeVisible();
    await button("Customer balances and Buy again").click();
    await page.getByText(product,{exact:true}).first().click();
    await button("Payments & returns").click();
    await button("Redeem loyalty points").click();
    await expect(page.getByText("Deduct the remaining amount from "+buyer+" #"+customer+".")).toBeVisible();
    await page.getByLabel("Cash portion (optional)").fill("20");
    await expect(page.getByText(/^40 points · Each worth 2/)).toBeVisible();

    // Lose only the committed payment response in the disposable Electron process.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (res.ok && res.url.endsWith("/auth/device/trade") &&
            JSON.parse(String(args[1]?.body)).action === "loyalty_points") {
          await res.json();
          globalThis.fetch = send;
          return Response.json({message:"Interrupted"}, {status:503});
        }
        return res;
      };
    });
    await button("Confirm redeem loyalty points").click();
    await expect(button("Check original transaction")).toBeVisible();
    runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM sales WHERE business_id=${b})<>1
      THEN RAISE EXCEPTION 'Original payment missing'; END IF; END $$;`);
    await interruptRegister(app);
    app = await launch();
    page = await app.firstWindow();
    await page.getByText("Resume protected session").click();
    await button("Check original transaction").click({timeout:18000});
    await expect(page.getByText("Total 100.00 · Cash 20.00 · Redeemed 80.00 · 40 points")).toBeVisible();
    const invoice = await page.locator("section p.font-mono").first().innerText();
    await button("Done").click();
    await expect(button("Clear Cart")).toBeDisabled();
    await selectBuyer();
    await expect(page.getByText("Loyalty points · 15")).toBeVisible();
    await expect(page.getByText(invoice+" · completed")).toBeVisible();
    await button("Add").first().click();
    await button("Payments & returns").click();
    await button("Pay with store credit").click();
    await expect(page.getByText("Pay with store credit · 100.00")).toBeVisible();
    await button("Confirm pay with store credit").click();
    await expect(page.getByText("Total 100.00 · Cash 0.00 · Redeemed 100.00")).toBeVisible();
    const second = await page.locator("section p.font-mono").first().innerText();
    expect(second).not.toBe(invoice);
    await button("Done").click();
    await expect(button("Clear Cart")).toBeDisabled();
    await selectBuyer();
    await expect(page.getByText(/^Store credit · .*20\.50/)).toBeVisible();
    const history = page.getByRole("article").filter({hasText:/· completed/});
    await expect(history).toHaveCount(2);
    await expect(history.first()).toContainText(second);
    await expect(history.first()).toContainText(/store credit · .*100/);
    await expect(history.last()).toContainText(invoice);
    await expect(history.last()).toContainText(/loyalty points · .*80/);
    await expect(history.last()).toContainText(/cash · .*20/);

    // Only 20.50 remains. Reject a third full payment without losing the basket
    // or leaving an unresolved journal entry that would block shift closure.
    await button("Add").first().click();
    await button("Payments & returns").click();
    await button("Pay with store credit").click();
    await button("Confirm pay with store credit").click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText(/Insufficient store credit/);
    await expect(button("Check original transaction")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await button("Clear Cart").click();
    await button("Yes").click();
    await expect(button("Clear Cart")).toBeDisabled();
    await button("Register").click();
    await button("Close shift").click();
    await page.getByLabel("Counted cash").fill("120");
    await button("Confirm close shift").click();
    await expect(page.getByText("Expected 120.00 · Difference 0.00")).toBeVisible();

    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${b})<>2 OR
      (SELECT count(DISTINCT idempotency_key) FROM sales WHERE business_id=${b} AND customer_id=${customer}
        AND terminal_id=${terminal.id} AND status='completed' AND final_total=100 AND due_amount=0)<>2 OR
      (SELECT count(*) FROM native_trade_operations WHERE business_id=${b})<>2 OR
      (SELECT sum(points) FROM loyalty_ledger WHERE business_id=${b}) IS DISTINCT FROM 15 OR
      (SELECT sum(points_remaining) FROM loyalty_points_batches WHERE business_id=${b}) IS DISTINCT FROM 15 OR
      (SELECT sum(amount) FROM customer_credits WHERE business_id=${b}) IS DISTINCT FROM 20.50 OR
      (SELECT count(*) FROM sale_payments WHERE business_id=${b})<>3 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${b} AND payment_method='loyalty_points') IS DISTINCT FROM 80 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${b} AND payment_method='cash') IS DISTINCT FROM 20 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${b} AND payment_method='store_credit') IS DISTINCT FROM 100 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${variantId}) IS DISTINCT FROM 8 OR
      (SELECT count(*) FROM register_transactions WHERE business_id=${b} AND type='sale')<>1 OR
      (SELECT sum(amount) FROM register_transactions WHERE business_id=${b} AND type='sale') IS DISTINCT FROM 20 OR
      (SELECT count(*) FROM register_sessions WHERE business_id=${b} AND status='closed' AND difference=0 AND expected_cash=120)<>1 OR
      EXISTS(SELECT FROM hardware_commands WHERE business_id=${b})
      THEN RAISE EXCEPTION 'Customer payment reconciliation failed'; END IF; END $$;`);
    console.log("WINDOWS_REWARDS",JSON.stringify({businessId:b,invoice,second}));
  } finally {
    await app.close().catch(()=>{});
  }
});
