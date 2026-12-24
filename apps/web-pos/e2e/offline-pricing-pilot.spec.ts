import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

import { interruptRegister } from "./windows-interruption";

test("Windows preserves reserved prices across outage, restart and a lost upload reply", async ({request}) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_WINDOWS_OFFLINE", "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_NATIVE_PRICING", "EZPOS_NATIVE_CASH",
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
  const terminal = await post("terminals",{name:"Pricing counter"});
  await post("registers",{name:"Pricing drawer"});
  const {code} = await post("devices/issue",{kind:"station", terminalId:terminal.id, confirmed:true});
  const dir = mkdtempSync(join(tmpdir(),"ezpos-pricing-"));
  const launch = () => _electron.launch({
    executablePath:process.env.EZPOS_PILOT_EXE!, args:["--user-data-dir="+dir], timeout:20000,
  });
  let app = await launch();
  try {
    let page = await app.firstWindow();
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
    runE2ESql(`INSERT INTO android_offline_approvals
      SELECT r.business_id,t.location_id,t.id,r.user_id,split_part(t.station_hash,':',2)::uuid,r.user_id,now()+interval '5 minutes'
      FROM register_sessions r JOIN pos_terminals t ON t.id=r.terminal_id
      WHERE r.business_id=${b} AND t.id=${terminal.id} AND r.status='open';`);
    await add();
    await button("Add bundle").click();
    await button("Offline cash").click();
    await button("Reserve basket").click();
    const panel=()=>page.getByRole("dialog",{name:"Offline cash"});
    await expect(panel()).toContainText("Saved 20.00");
    await expect(panel()).toContainText("BDT 140.00");
    await app.evaluate(()=>{
      const send=globalThis.fetch;
      globalThis.fetch=async(...args)=>{
        if(!String(args[0]).endsWith("/windows/upload")) throw Error("Test outage");
        globalThis.fetch=send;
        const res=await send(...args);
        await res.json();
        throw Error("Test lost upload response");
      };
    });
    await button("Take cash").click();
    await page.getByLabel("Cash received (BDT)").fill("150");
    await button("Confirm cash").click();
    await expect(panel()).toContainText("Cash saved · upload pending");
    await expect(panel()).toContainText("Change 10.00");
    runE2ESql(`UPDATE product_variants SET selling_price=300 WHERE id=${first.variantId} AND business_id=${b};
      UPDATE pricing_promotions SET is_active=false WHERE id=${promo.id} AND business_id=${b};
      DO $$ BEGIN IF EXISTS(SELECT FROM sales WHERE business_id=${b}) THEN RAISE EXCEPTION 'Not offline'; END IF; END $$;`);
    await button("Sync receipts").click();
    await expect(panel()).toContainText("Sync before retrying");
    runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM android_offline_grants WHERE business_id=${b} AND state='posted')<>1
      THEN RAISE EXCEPTION 'Expected one unconfirmed upload'; END IF; END $$;`);
    await interruptRegister(app);
    app=await launch();
    page=await app.firstWindow();
    await page.getByText("Resume protected session").click();
    await page.getByRole("button",{name:/Offline cash/}).click({timeout:20000});
    await expect(panel()).toContainText("Confirmed");
    await button("Sync receipts").click();
    await expect(button("Sync receipts")).toBeEnabled();
    await expect(panel()).toContainText("BDT 140.00");
    await expect(button("Take cash")).toHaveCount(0);
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${b})<>1 OR
      (SELECT count(*) FROM android_offline_grants g JOIN sales s ON g.sale_id=s.id
        WHERE g.business_id=${b} AND g.state='confirmed' AND s.final_total=140)<>1 OR
      (SELECT count(*) FROM promotion_usage WHERE business_id=${b} AND promotion_id=${promo.id})<>1 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM 9 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${second.variantId}) IS DISTINCT FROM 9 OR
      EXISTS(SELECT FROM hardware_commands WHERE business_id=${b})
      THEN RAISE EXCEPTION 'Offline recovery mismatch'; END IF; END $$;`);
  } finally {await app.close().catch(()=>{});}
});
