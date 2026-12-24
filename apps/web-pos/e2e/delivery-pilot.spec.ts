import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows quotes delivery and packing and recovers a lost cash response", async ({request}) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_DELIVERY", "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_NATIVE_PRICING", "EZPOS_NATIVE_CASH",
  ].some(key => process.env[key] !== "true"), "Requires the packaged connected pricing pilot");
  test.setTimeout(100_000);
  const shop = await seedBusiness(request);
  const b = shop.businessId;
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, {data, headers: authHeaders(shop)});
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const product = "Lunch tea " + Date.now();
  const first = await seedProduct(request, shop, product);
  runE2ESql(`WITH shop AS (
    INSERT INTO storefronts(business_id,name,subdomain,theme_id)
    VALUES(${b},'Delivery lab','delivery-${b}','fashion-aura') RETURNING id)
    INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate)
    SELECT id,'Lab zone','{Lab}',30 FROM shop;`);
  const terminal = await post("terminals",{name:"Delivery counter"});
  await post("registers",{name:"Delivery drawer"});
  const {code} = await post("devices/issue",{kind:"station", terminalId:terminal.id, confirmed:true});
  const dir = mkdtempSync(join(tmpdir(),"ezpos-delivery-"));
  const launch = () => _electron.launch({
    executablePath:process.env.EZPOS_PILOT_EXE!, args:["--user-data-dir="+dir], timeout:20000,
  });
  const app = await launch();
  try {
    const page = await app.firstWindow();
    const button = (name:string) => page.getByRole("button",{name,exact:true});
    await expect(page.getByText(/Local storage ready/)).toBeVisible({timeout:25000});
    for (const [key,value] of Object.entries({
      origin:BACKEND,businessId:b,locationId:shop.locationId,terminalId:terminal.id,code,
      email:shop.email,password:shop.password,
    })) await page.locator('input[name="'+key+'"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await button("Register").click({timeout:18000});
    await button("Open shift").click();
    await page.getByLabel("Opening cash").fill("0");
    await button("Confirm open shift").click();
    await button("Done").click();
    await expect(button("Close shift")).toBeEnabled();
    await page.keyboard.press("Escape");
    const add = () => page.getByText(product,{exact:true}).first().click();
    await add();
    await button("Add charges").click();
    await page.locator("#charge-label").fill("Packing");
    await page.locator("#charge-amount").fill("5");
    await page.locator("#charge-amount").locator("../..").getByRole("button").click();
    await button("Done").click();
    await page.getByRole("button",{name:/charge customer/i}).click();
    await page.getByLabel("Deliver this sale").check();
    const zone=page.locator("#checkout-delivery-zone");
    await expect(zone).toContainText("Lab zone");
    await zone.selectOption({index:1});
    await page.locator("#checkout-delivery-name").fill("Demo recipient");
    await page.locator("#checkout-delivery-phone").fill("01700000000");
    await page.locator("#checkout-delivery-address").fill("Delivery lab lane");
    await page.getByRole("spinbutton",{name:"Cash Receive"}).fill("150");
    await app.evaluate(()=>{
      const send=globalThis.fetch;
      globalThis.fetch=async(...args)=>{
        const res=await send(...args);
        if(String(args[0]).endsWith("/api/sales") && res.status===201){
          globalThis.fetch=send;
          await res.json();
          return Response.json({message:"Interrupted"},{status:503});
        }
        return res;
      };
    });
    const lost=page.waitForResponse(r=>r.url().endsWith("/api/sales"));
    await button("Confirm Payment").click();
    const original=await lost;
    expect(original.status(),original.ok()?"":await original.text()).toBe(503);
    runE2ESql(`UPDATE storefront_delivery_zones SET rate=50 WHERE storefront_id IN
      (SELECT id FROM storefronts WHERE business_id=${b});`);
    const retry=page.waitForResponse(r=>r.url().endsWith("/api/sales"));
    await page.getByRole("button",{name:/retry checkout|check payment|retry payment|check checkout/i}).click();
    const response=await retry;
    expect(response.status(),response.ok()?"":await response.text()).toBe(201);
    const result=(await response.json()).data.receipt;
    expect(result).toMatchObject({deliveryFee:30,chargesTotal:5,finalTotal:135,change:15});
    await expect(page.getByText("Sale Completed Successfully!",{exact:true})).toBeVisible();
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${b})<>1 OR
      (SELECT count(*) FROM sales WHERE business_id=${b} AND counter_delivery AND delivery_fee=30
        AND shipping_name='Demo recipient' AND final_total=135 AND fulfillment_status='confirmed')<>1 OR
      (SELECT count(*) FROM sale_charges WHERE business_id=${b} AND label='Packing' AND amount=5)<>1 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM 9 OR
      EXISTS(SELECT FROM hardware_commands WHERE business_id=${b})
      THEN RAISE EXCEPTION 'Delivery recovery mismatch'; END IF; END $$;`);
  } finally { await app.close().catch(()=>{}); }
});
