import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows completes a bundle, edits discounts and reconciles a coupon", async ({request}) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_NATIVE_PRICING", "EZPOS_NATIVE_CASH",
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
  const second = await seedProduct(request, shop, "Lunch bun "+Date.now(), 10, "none", 60);
  const promo = await post("promotions", {
    name:"Lunch pair", promoKind:"bundle", discountType:"fixed", discountValue:0,
    rule:{bundlePrice:140}, isActive:true,
    components:[first, second].map(({variantId})=>({variantId,quantity:1})),
  });
  await post("coupons", {code:"WIN13",discountType:"fixed",value:7});
  const terminal = await post("terminals",{name:"Pricing counter"});
  await post("registers",{name:"Pricing drawer"});
  const {code} = await post("devices/issue",{kind:"station", terminalId:terminal.id, confirmed:true});
  const dir = mkdtempSync(join(tmpdir(),"ezpos-pricing-"));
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
    const pay = async (amount:number) => {
      await page.getByRole("button",{name:/charge customer/i}).click();
      await page.getByRole("spinbutton",{name:"Cash Receive"}).fill(String(amount));
      const done = page.waitForResponse(r=>r.url().endsWith("/api/sales"));
      await button("Confirm Payment").click();
      const paid = await done;
      expect(paid.status(),paid.ok() ? "" : await paid.text()).toBe(201);
      await expect(page.getByText("Sale Completed Successfully!",{exact:true})).toBeVisible();
      expect((await paid.json()).data.receipt.discount).toBe(amount===140 ? 20 : amount===175 ? 25 : 7);
      await expect(page.getByText("Check the cash drawer").first()).toHaveCount(0);
      await page.getByRole("button",{name:/New Sale/i}).click();
    };
    await add();
    await button("Add bundle").click();
    await button("Edit basket").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Quantity")).toHaveCount(2);
    await dialog.getByRole("button",{name:"Remove",exact:true}).first().click();
    await button("Undo removal").click();
    await button("Apply basket edits").click();
    await pay(140);

    await add();
    await button("Edit basket").click();
    await dialog.getByLabel("Quantity").fill("2");
    await dialog.getByLabel("Line discount",{exact:true}).fill("10");
    await dialog.getByLabel("Basket discount type").selectOption("fixed");
    await dialog.getByLabel("Basket discount",{exact:true}).fill("5");
    await button("Apply basket edits").click();
    await pay(175);

    await add();
    await button("Edit basket").click();
    await dialog.getByLabel("Coupon code").fill("win13");
    await button("Apply basket edits").click();
    const saved = process.env.EZPOS_NATIVE_BASKETS==="true" && process.env.EZPOS_NATIVE_CONVERSION==="true";
    const tools=button("Holds and quotations");
    if(saved) {
      await button("Edit basket").click();
      await dialog.getByLabel("Line discount",{exact:true}).fill("10");
      await button("Apply basket edits").click();
      await tools.click();
      await dialog.getByLabel("Hold name",{exact:true}).fill("Discounted table");
      await button("Hold basket").click();
      await button("Done").click();
      await tools.click();
      await dialog.getByRole("button",{name:/Discounted table/}).click();
      await button("Open basket").click();
      await tools.click();
      await button("Review quotation").click();
      await expect(dialog.getByText(/Discount 17\.00 .*Total 83\.00/)).toBeVisible();
      await button("Save draft quotation").click();
      await button("Done").click();
      await button("Edit basket").click();
      await expect(dialog.getByLabel("Coupon code")).toHaveValue("WIN13");
      await dialog.getByLabel("Line discount",{exact:true}).fill("");
      await button("Apply basket edits").click();
    }
    await pay(93);
    if(saved) {
      await tools.click();
      await dialog.getByRole("button",{name:/QT-.*draft/}).click();
      await button("Mark as sent").click();
      await button("Confirm status").click();
      await button("Done").click();
      await tools.click();
      await dialog.getByRole("button",{name:/QT-.*sent/}).click();
      await button("Convert to cash sale").click();
      await button("Confirm cash payment").click();
      await expect(dialog.getByText(/^Paid · /)).toBeVisible();
      await button("Done").click();
    }
    const expected=saved?491:408;
    await button("Register").click();
    await button("Close shift").click();
    await page.getByLabel("Counted cash").fill(String(expected));
    await button("Confirm close shift").click();
    await expect(page.getByText(`Expected ${expected}.00 · Difference 0.00`)).toBeVisible();
    runE2ESql(`DO $$ BEGIN IF
      (SELECT array_agg(final_total ORDER BY id) FROM sales WHERE business_id=${b})
        IS DISTINCT FROM ARRAY[140,175,93${saved?",83":""}]::numeric[] OR
      (SELECT used_count FROM coupons WHERE business_id=${b} AND code='WIN13') IS DISTINCT FROM ${saved?2:1} OR
      EXISTS(SELECT FROM held_sales WHERE business_id=${b}) OR
      (SELECT count(*) FROM promotion_usage WHERE business_id=${b} AND promotion_id=${promo.id})<>1 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM ${saved?5:6} OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${second.variantId}) IS DISTINCT FROM 9 OR
      EXISTS(SELECT FROM hardware_commands WHERE business_id=${b})
      THEN RAISE EXCEPTION 'Pricing rehearsal failed'; END IF; END $$;`);
  } finally {
    await app.close().catch(()=>{});
  }
});
