import { test, expect, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows weighs, overrides, restores packages and settles delivery quotations", async ({request}) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_DELIVERY", "EZPOS_NATIVE_ADVANCED", "EZPOS_NATIVE_DUE", "EZPOS_NATIVE_SPLIT", "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_NATIVE_PRICING", "EZPOS_NATIVE_CASH",
  ].some(key => process.env[key] !== "true"), "Requires the packaged connected pricing pilot");
  test.setTimeout(180_000);
  const shop = await seedBusiness(request);
  const b = shop.businessId;
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, {data, headers: authHeaders(shop)});
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const product = "Lunch tea " + Date.now();
  const first = await seedProduct(request, shop, product);
  const boxed="Carton test "+Date.now();
  const pack=await seedProduct(request,shop,boxed,12,"none",60);
  runE2ESql(`WITH u AS (INSERT INTO units(business_id,name,abbreviation) VALUES(${b},'Tea box','bx') RETURNING id)
    INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
      SELECT ${b},${pack.productId},${pack.variantId},u.id,3,165 FROM u;`);
  runE2ESql(`INSERT INTO customers(business_id,name,phone) VALUES(${b},'Credit shopper','01710000222');
    UPDATE product_variants SET sold_by_weight=true WHERE id=${first.variantId} AND business_id=${b};
    WITH shop AS (
    INSERT INTO storefronts(business_id,name,subdomain,theme_id)
    VALUES(${b},'Delivery lab','delivery-${b}','fashion-aura') RETURNING id)
    INSERT INTO storefront_delivery_zones(storefront_id,name,areas,rate)
    SELECT id,'Lab zone','{Lab}',30 FROM shop;`);
  const returns=process.env.EZPOS_NATIVE_RETURNS==="true";
  const partialExchange=returns && process.env.EZPOS_NATIVE_BASKETS==="true" &&
    process.env.EZPOS_NATIVE_EXCHANGES==="true";
  const trackedSwap=partialExchange && process.env.EZPOS_WINDOWS_TRACKING==="true";
  const chargeSwap=trackedSwap && process.env.EZPOS_NATIVE_DELIVERY==="true";
  const batchName="Replacement tea", serialName="Replacement mug";
  if(trackedSwap){
    const lot=await seedProduct(request,shop,batchName,5,"batch");
    const mugCount=process.env.EZPOS_E2E_GATEWAY_FIXTURE?5:3;
    const mug=await seedProduct(request,shop,serialName,mugCount);
    runE2ESql(`UPDATE inventory_batches SET batch_number='EX-FIRST',quantity_received=2,quantity_remaining=2,expiry_date=current_date+30
      WHERE business_id=${b} AND variant_id=${lot.variantId};
      INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
        VALUES(${b},${shop.locationId},${lot.variantId},'EX-SECOND',40,3,3,current_date+80);
      WITH u AS (INSERT INTO units(business_id,name,abbreviation) VALUES(${b},'Twin pack','duo') RETURNING id)
      INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
        SELECT ${b},v.product_id,v.id,u.id,2,200 FROM product_variants v,u
        WHERE v.business_id=${b} AND v.id IN (${lot.variantId},${mug.variantId});
      UPDATE products SET tracking_type='serial' WHERE business_id=${b} AND id=${mug.productId};
      INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT business_id,location_id,variant_id,id,'EX-SN-'||i,'in_stock'
        FROM inventory_batches CROSS JOIN generate_series(1,${mugCount}) i WHERE business_id=${b} AND variant_id=${mug.variantId};`);
  }
  if(returns) await post("manager-approval/pin",{pin:"142857"});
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
    await button("Edit basket").click();
    await page.getByRole("textbox",{name:"Quantity",exact:true}).fill("0.375");
    await button("Apply basket edits").click();
    if(process.env.EZPOS_NATIVE_BASKETS==="true"){
      await button("Holds and quotations").click();
      await page.getByLabel("Hold name",{exact:true}).fill("Loose tea");
      await button("Hold basket").click();
      await expect(page.getByText(/Basket held · #/)).toBeVisible();
      await button("Done").click();
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/Loose tea · Shared · #/}).click();
      await expect(page.getByText(/× 0\.375 /)).toBeVisible();
      await button("Open basket").click();
      await button("Holds and quotations").click();
      await button("Review quotation").click();
      await button("Save draft quotation").click();
      await expect(page.getByText(/Draft saved/)).toBeVisible();
      await button("Done").click();
    }
    await button("Override price").click();
    await page.locator("#override-price-"+first.variantId).fill("80");
    await page.locator("#override-reason-"+first.variantId).fill("Lab counter price");
    await button("Apply").click();
    if(process.env.EZPOS_NATIVE_BASKETS==="true"){
      await button("Holds and quotations").click();
      await page.getByLabel("Hold name",{exact:true}).fill("Price match");
      await button("Hold basket").click();
      await expect(page.getByText(/Basket held · #/)).toBeVisible();
      await button("Done").click();
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/Price match · Installed only · #/}).click();
      await expect(page.getByText(/Override 80\.00/)).toBeVisible();
      await button("Open basket").click();
    }
    await page.getByPlaceholder("Select a customer").fill("Credit shopper");
    await page.getByRole("option",{name:"Credit shopper"}).click();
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
    if(process.env.EZPOS_NATIVE_BASKETS==="true"){
      await page.keyboard.press("Escape");
      await button("Holds and quotations").click();
      await page.getByLabel("Hold name",{exact:true}).fill("Tea delivery");
      await button("Hold basket").click();
      await expect(page.getByText(/Basket held · #/)).toBeVisible();
      await button("Done").click();
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/Tea delivery · Installed only · #.*Delivery/}).click();
      await expect(page.getByText(/Demo recipient · Delivery lab lane/)).toBeVisible();
      await expect(page.getByText(/Credit shopper · #/)).toBeVisible();
      await button("Open basket").click();
      await button("Holds and quotations").click();
      await button("Review quotation").click();
      await expect(page.getByRole("dialog").getByText("Delivery · 30.00",{exact:true})).toBeVisible();
      await expect(page.getByRole("dialog").getByText("Packing · 5.00",{exact:true})).toBeVisible();
      await button("Save draft quotation").click();
      await expect(page.getByText(/Draft saved .*65\.00/)).toBeVisible();
      await button("Done").click();
      await page.getByRole("button",{name:/charge customer/i}).click();
    }
    await button("More delivery payments").click();
    await button("Customer due").click();
    await page.getByLabel("Cash portion (optional)").fill("25");
    await expect(page.getByText("Customer due · 40.00")).toBeVisible();
    await button("Confirm customer due").click();
    await expect(page.getByText("Total 65.00 · Cash 25.00 · Due 40.00")).toBeVisible();
    await button("Done").click();
    if(process.env.EZPOS_NATIVE_BASKETS==="true" && process.env.EZPOS_NATIVE_RECEIPTS==="true"){
      await button("Holds and quotations").click();
      await button("Receipt history").click();
      await page.getByLabel("Refund status").selectOption("completed");
      await button("Find receipts").click();
      await page.getByRole("button",{name:/INV-.*65\.00/}).click();
      await expect(button("Print receipt")).toBeVisible();
      await expect(button("Copy receipt")).toBeVisible();
      await expect(page.getByText(/Overridden price · 80\.00/)).toBeVisible();
    }
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${b})<>1 OR
      (SELECT count(*) FROM sales s JOIN sale_items i ON s.id=i.sale_id WHERE s.business_id=${b}
       AND s.counter_delivery AND s.delivery_fee=30 AND s.final_total=65 AND s.due_amount=40
       AND i.quantity=0.375 AND i.selling_price=80 AND i.price_adjustments::text LIKE '%Lab counter price%')<>1 OR
      (SELECT count(*) FROM sale_charges WHERE business_id=${b} AND label='Packing' AND amount=5)<>1 OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM 9.625 OR
      EXISTS(SELECT FROM hardware_commands WHERE business_id=${b})
      THEN RAISE EXCEPTION 'Weighted checkout mismatch'; END IF; END $$;`);
    if(process.env.EZPOS_NATIVE_BASKETS==="true"){
      await page.keyboard.press("Escape");
      const quote=()=>page.getByRole("button",{name:/ · (draft|accepted) · 65\.00/});
      await button("Holds and quotations").click();
      await quote().click();
      await button("Mark as accepted").click();
      await button("Confirm status").click();
      await button("Done").click();
      await button("Holds and quotations").click();
      await quote().click();
      await button("Cash + Customer due").click();
      await page.getByLabel("Cash portion",{exact:true}).fill("65");
      await expect(button("Confirm split payment")).toBeDisabled();
      await page.getByLabel("Cash portion",{exact:true}).fill("25");
      await expect(page.getByText("Cash 25.00 · Customer due 40.00")).toBeVisible();
      await button("Confirm split payment").click();
      await expect(page.getByText(/Part paid · INV-/)).toBeVisible();
      await button("Done").click();
      runE2ESql(`DO $$ BEGIN IF
        (SELECT count(*) FROM sales WHERE business_id=${b})<>2 OR
        (SELECT count(*) FROM quotations q JOIN sales s ON s.id=q.converted_sale_id
         WHERE q.business_id=${b} AND q.status='converted' AND s.counter_delivery AND s.delivery_fee=30
           AND s.final_total=65 AND s.due_amount=40 AND s.customer_id=q.customer_id)<>1 OR
        (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM 9.250
        THEN RAISE EXCEPTION 'Quotation payment mismatch'; END IF; END $$;`);
    }
    if(process.env.EZPOS_NATIVE_BASKETS==="true"){
      await page.getByText(boxed,{exact:true}).first().click();
      await button("Change sell unit").click();
      await page.getByRole("button",{name:/Tea box/}).click();
      await expect(button("Change sell unit")).toHaveText("bx");
      await button("Override price").click();
      await page.locator("#override-price-"+pack.variantId).fill("159");
      await page.locator("#override-reason-"+pack.variantId).fill("Lab box price");
      await button("Apply").click();
      const park=async(name:string)=>{
        await button("Holds and quotations").click();
        await expect(button("Review quotation")).toBeVisible();
        await page.getByLabel("Hold name",{exact:true}).fill(name);
        await button("Hold basket").click();
        await expect(page.getByText(/Basket held · #/)).toBeVisible();
        await button("Done").click();
      };
      await park("Box for pickup");
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/Box for pickup · Installed only · #/}).click();
      await expect(page.getByText(/× 1 bx/)).toBeVisible();
      await button("Open basket").click();
      await expect(button("Change sell unit")).toHaveText("bx");
      await add();
      await button("Holds and quotations").click();
      await button("Review quotation").click();
      await expect(page.getByText(/1 bx × 3 · 159\.00 \/ bx/)).toBeVisible();
      await button("Save draft quotation").click();
      await expect(page.getByText(/Draft saved · .*259\.00/)).toBeVisible();
      await button("Done").click();
      await park("Rechecked carton");
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/ · draft · 259\.00/}).click();
      await expect(page.getByText(/\[bx × 3\].*1 × 159\.00/)).toBeVisible();
      await expect(button("Print quotation")).toBeVisible();
      await expect(button("Copy quotation")).toBeVisible();
      await button("Mark as accepted").click();
      await button("Confirm status").click();
      await button("Done").click();
      await button("Holds and quotations").click();
      await page.getByRole("button",{name:/ · accepted · 259\.00/}).click();
      await button("Convert to cash sale").click();
      await button("Confirm cash payment").click();
      const paid=page.getByText(/Paid · INV-.*259\.00/);
      await expect(paid).toBeVisible();
      const invoice=(await paid.innerText()).split(" · ")[1]!;
      await button("Done").click();
      runE2ESql(`DO $$ BEGIN IF
        (SELECT count(*) FROM quotations q JOIN sale_items i ON q.converted_sale_id=i.sale_id
          WHERE q.business_id=${b} AND q.status='converted' AND i.variant_id=${pack.variantId}
          AND i.quantity=3 AND i.entered_quantity=1 AND i.conversion_factor=3 AND i.entered_unit_price=159
          AND i.price_adjustments::text LIKE '%Lab box price%')<>1 OR
        (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${pack.variantId}) IS DISTINCT FROM 9
        THEN RAISE EXCEPTION 'Packaged quotation mismatch'; END IF; END $$;`);
      if(returns){
        await button("Payments & returns").click();
        await button("Return items").click();
        await page.getByLabel("Original invoice").fill(invoice);
        await button("Find sale").click();
        const originalLine=page.getByLabel("Original line");
        const carton=originalLine.getByRole("option",{name:/Carton test/});
        await originalLine.selectOption(await carton.getAttribute("value") as string);
        await page.getByLabel("Base units to restock").fill("2");
        await page.getByLabel("Return unit").selectOption("pack");
        const quantity=page.getByLabel("Whole packages to restock");
        await expect(quantity).toHaveValue("");
        await quantity.fill("1");
        await expect(page.getByText(/^Restock 3 /)).toBeVisible();
        await button("Add another line").click();
        await expect(originalLine.getByRole("option")).toHaveCount(2);
        await originalLine.selectOption({index:1});
        await page.getByLabel("Weight to restock").fill("0.125");
        await expect(page.getByText(/^Restock 0\.125 /)).toBeVisible();
        await page.getByLabel("Reason category").selectOption("wrong_item");
        await expect(page.getByLabel("Stock disposition")).toHaveValue("restock");
        await expect(page.getByLabel("Refund destination")).toHaveValue("original_tenders");
        await page.getByLabel("Reason",{exact:true}).fill("Sealed box and loose tea");
        await page.getByLabel("Your manager PIN").fill("142857");
        await button("Confirm return items").click();
        await expect(page.getByText("Cash out 171.50 · Due reduced 0.00 · Electronic 0.00")).toBeVisible();
        await button("Done").click();
        runE2ESql(`DO $$ BEGIN IF
          (SELECT count(*) FROM sale_refunds WHERE business_id=${b} AND refund_total=171.5)<>1 OR
          (SELECT count(*) FROM sale_refund_items WHERE business_id=${b} AND quantity=0.125 AND refund_total=12.5)<>1 OR
          (SELECT count(*) FROM sale_refund_items WHERE business_id=${b} AND quantity=3 AND refund_total=159)<>1 OR
          (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${pack.variantId}) IS DISTINCT FROM 12
          THEN RAISE EXCEPTION 'Packaged return mismatch'; END IF; END $$;`);
        if(partialExchange){
          if(trackedSwap){
            await page.getByText(batchName,{exact:true}).first().click();
            await page.getByRole("button",{name:/Choose batch/}).click();
            await page.getByRole("dialog",{name:"Choose batch"}).getByRole("button",{name:/EX-SECOND/}).click();
            await button("Change sell unit").click();
            await page.getByRole("button",{name:/Twin pack/}).click();
            await expect(button("Change sell unit")).toHaveText("duo");
            await button("Override price").click();
            await page.locator('[id^="override-price-"]').fill("210");
            await page.locator('[id^="override-reason-"]').fill("Exchange pair");
            await button("Apply").click();
            await page.getByText(serialName,{exact:true}).first().click();
            const picker=page.getByRole("dialog",{name:"Select serial numbers"});
            await picker.getByRole("button",{name:/EX-SN-2/}).click();
            await picker.getByRole("button",{name:process.env.EZPOS_E2E_GATEWAY_FIXTURE?/EX-SN-5/:/EX-SN-3/}).click();
            await picker.getByRole("button",{name:/Apply serials/}).click();
            await button("Change sell unit").filter({hasNotText:"duo"}).click();
            await page.getByRole("button",{name:/Twin pack/}).click();
            await expect(button("Change sell unit").filter({hasText:"duo"})).toHaveCount(2);
            if(chargeSwap){
              await button("Add charges").click();
              await page.locator("#charge-label").fill("Exchange fee");
              await page.locator("#charge-amount").fill("41");
              await page.locator("#charge-amount").locator("../..").getByRole("button").click();
              await button("Done").click();
            }
          }else await page.getByText(boxed,{exact:true}).first().click();
          await button("Payments & returns").click();
          if(trackedSwap){
            await expect(page.getByRole("dialog").getByText(/EX-SN-2.*× 1 × 2 pieces/)).toBeVisible();
            await expect(page.getByRole("dialog").getByText(/Unit price 210\.00 · Exchange pair/)).toBeVisible();
          }
          await button("Exchange").click();
          await page.getByLabel("Original invoice").fill(invoice);
          await button("Find sale").click();
          await expect(originalLine.getByRole("option")).toHaveCount(2);
          await originalLine.selectOption({index:1});
          const weight=page.getByLabel("Weight to restock");
          await expect(weight).toHaveValue("");
          await weight.fill("0.5");
          await expect(page.getByText(/^Restock 0\.5 /)).toBeVisible();
          await expect(button("Confirm exchange")).toHaveCount(0);
          await button("Preview exchange").click();
          await expect(page.getByText("Collect "+(chargeSwap?"401.00":trackedSwap?"360.00":"10.00"),{exact:true})).toBeVisible();
          await expect(page.getByLabel("Collection method")).toHaveValue("cash");
          await page.getByLabel("Reason",{exact:true}).fill("Exchange loose tea");
          await page.getByLabel("Your manager PIN").fill("142857");
          await button("Confirm exchange").click();
          await expect(page.getByText("Exchange · completed")).toBeVisible();
          await expect(page.getByText("Cash difference "+(chargeSwap?"401.00":trackedSwap?"360.00":"10.00"))).toBeVisible();
          const replacement=(await page.getByText(/ → /).innerText()).split(" → ")[1]!;
          await button("Done").click();
          runE2ESql(`DO $$ BEGIN IF
            (SELECT count(*) FROM sale_refund_items WHERE business_id=${b} AND quantity=0.5 AND refund_total=50)<>1 OR
            (SELECT count(*) FROM sales WHERE business_id=${b} AND exchange_of_sale_id IS NOT NULL AND final_total=${chargeSwap?451:trackedSwap?410:60})<>1 OR
            (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${first.variantId}) IS DISTINCT FROM 8.875
            THEN RAISE EXCEPTION 'Partial exchange mismatch'; END IF; END $$;`);
          if(trackedSwap) runE2ESql(`DO $$ BEGIN IF
            (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-FIRST') IS DISTINCT FROM 2 OR
            (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-SECOND') IS DISTINCT FROM 1 OR
            (SELECT count(*) FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.business_id=${b}
              AND s.exchange_of_sale_id IS NOT NULL AND i.conversion_factor=2 AND i.entered_quantity=1 AND i.quantity=2)<>2 OR
            (SELECT count(*) FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.business_id=${b}
              AND s.exchange_of_sale_id IS NOT NULL AND i.entered_unit_price=210 AND i.selling_price=105
              AND i.price_adjustments @> '[{"kind":"manual","reason":"Exchange pair"}]'::jsonb)<>1 OR
            (SELECT count(*) FROM serial_numbers sn JOIN sale_items i ON i.id=sn.sale_item_id JOIN sales s ON s.id=i.sale_id
             WHERE sn.business_id=${b} AND sn.serial_number='EX-SN-2' AND sn.status='sold' AND s.exchange_of_sale_id IS NOT NULL)<>1
            THEN RAISE EXCEPTION 'Tracked exchange mismatch'; END IF; END $$;`);
          if(chargeSwap){
            const code=process.env.EZPOS_E2E_GATEWAY_FIXTURE?"EX-SN-5":"EX-SN-3";
            await button("Payments & returns").click();
            await button("Return items").click();
            await page.getByLabel("Original invoice").fill(replacement);
            await button("Find sale").click();
            const mugs=originalLine.getByRole("option",{name:/Replacement mug/});
            await originalLine.selectOption(await mugs.getAttribute("value") as string);
            await page.getByLabel("Base units to restock").fill("1");
            await page.getByRole("checkbox",{name:code}).check();
            await page.getByLabel("Reason",{exact:true}).fill("Single mug");
            await page.getByLabel("Your manager PIN").fill("142857");
            await button("Confirm return items").click();
            await expect(page.getByText("Cash out 110.00 · Due reduced 0.00 · Electronic 0.00")).toBeVisible();
            await button("Done").click();
            runE2ESql(`DO $$ BEGIN IF
              (SELECT count(*) FROM sale_charges c JOIN sales s ON s.id=c.sale_id WHERE s.business_id=${b}
                AND s.exchange_of_sale_id IS NOT NULL AND c.label='Exchange fee' AND c.amount=41)<>1 OR
              (SELECT status FROM serial_numbers WHERE business_id=${b} AND serial_number='${code}') IS DISTINCT FROM 'in_stock' OR
              (SELECT status FROM serial_numbers WHERE business_id=${b} AND serial_number='EX-SN-2') IS DISTINCT FROM 'sold'
              THEN RAISE EXCEPTION 'Partial serial return mismatch'; END IF; END $$;`);
          }
        }
      }
    }
    // Optional local-only simulated processor. The isolated API must have
    // loaded the fixture before enabling this part of the rehearsal.
    if(process.env.EZPOS_E2E_GATEWAY_FIXTURE){
      expect(new URL(BACKEND).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      const fixture=JSON.stringify(JSON.parse(process.env.EZPOS_E2E_GATEWAY_FIXTURE)).replaceAll("'","''");
      runE2ESql(`INSERT INTO payment_provider_configs(business_id,provider,credentials_encrypted)
        VALUES(${b},'sslcommerz','${fixture}');`);
      for(const method of ["Card","Bangla QR"]){
        const quote=await post("quotations",{customerId:null,items:[{quantity:1,unitPrice:60,variantId:pack.variantId}],vatPercent:0});
        runE2ESql(`UPDATE quotations SET status='accepted' WHERE business_id=${b} AND id=${quote.id};`);
        await button("Holds and quotations").click();
        await page.getByRole("button",{name:/ · accepted · 60\.00/}).click();
        await button("Pay by "+method).click();
        if(method==="Card") await page.getByLabel("Cash portion (optional)").fill("5");
        await button("Start verified payment").click();
        await expect(page.getByAltText("Customer payment QR")).toBeVisible();
        await page.keyboard.press("Escape");
        await button("Holds and quotations").click();
        await button("Check payment").click();
        await expect(page.getByText(/Paid · INV-.*60\.00/)).toBeVisible();
        await button("Done").click();
      }
      runE2ESql(`DO $$ BEGIN IF
        (SELECT count(*) FROM pos_card_checkouts c JOIN quotations q ON q.converted_sale_id=c.sale_id
          WHERE c.business_id=${b} AND c.status='completed' AND q.status='converted'
          AND ((c.payment_method='card' AND c.amount=55) OR (c.payment_method='bangla_qr' AND c.amount=60)))<>2 OR
        (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${pack.variantId}) IS DISTINCT FROM ${partialExchange && !trackedSwap ? 9 : process.env.EZPOS_NATIVE_BASKETS==="true" && !returns ? 7 : 10}
        THEN RAISE EXCEPTION 'Verified quotation mismatch'; END IF; END $$;`);
    }
    if(trackedSwap){
      await page.getByPlaceholder("Select a customer").fill("Credit shopper");
      await page.getByRole("option",{name:"Credit shopper"}).click();
      await page.getByText(batchName,{exact:true}).first().click();
      await page.getByRole("button",{name:/Choose batch/}).click();
      await page.getByRole("dialog",{name:"Choose batch"}).getByRole("button",{name:/EX-SECOND/}).click();
      await page.getByText(serialName,{exact:true}).first().click();
      const serialPicker=page.getByRole("dialog",{name:"Select serial numbers"});
      await serialPicker.getByRole("button",{name:/EX-SN-1/}).click();
      await serialPicker.getByRole("button",{name:/Apply serials/}).click();
      await button("Payments & returns").click();
      await expect(page.getByRole("dialog").getByText(/EX-SN-1 × 1/)).toBeVisible();
      if(process.env.EZPOS_E2E_GATEWAY_FIXTURE) await expect(button("Verified card")).toBeVisible();
      await button("Customer due").click();
      await page.getByLabel("Cash portion (optional)").fill("65");
      await expect(page.getByText("Customer due · 135.00")).toBeVisible();
      await button("Confirm customer due").click();
      await expect(page.getByText("Total 200.00 · Cash 65.00 · Due 135.00")).toBeVisible();
      await button("Done").click();
      runE2ESql(`DO $$ BEGIN IF
        (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-FIRST') IS DISTINCT FROM 2 OR
        (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-SECOND') IS DISTINCT FROM 0 OR
        (SELECT count(*) FROM serial_numbers sn JOIN sale_items i ON i.id=sn.sale_item_id JOIN sales s ON s.id=i.sale_id
          JOIN customers c ON c.id=s.customer_id JOIN sale_payments p ON p.sale_id=s.id
          WHERE sn.business_id=${b} AND sn.serial_number='EX-SN-1' AND sn.status='sold' AND c.name='Credit shopper'
          AND s.due_amount=135 AND s.final_total=200 AND p.payment_method='cash' AND p.amount=65)<>1
        THEN RAISE EXCEPTION 'Tracked customer payment mismatch'; END IF; END $$;`);
      if(process.env.EZPOS_E2E_GATEWAY_FIXTURE) for(const method of ["Verified card","Bangla QR"]){
        const card=method==="Verified card", sn=card?"EX-SN-4":"EX-SN-3";
        await page.getByText(batchName,{exact:true}).first().click();
        await page.getByRole("button",{name:/Choose batch/}).click();
        await page.getByRole("dialog",{name:"Choose batch"}).getByRole("button",{name:/EX-FIRST/}).click();
        await button("Override price").click();
        await page.locator('[id^="override-price-"]').fill("110");
        await page.locator('[id^="override-reason-"]').fill("Lab rate");
        await button("Apply").click();
        await page.getByText(serialName,{exact:true}).first().click();
        await serialPicker.getByRole("button",{name:new RegExp(sn)}).click();
        await serialPicker.getByRole("button",{name:/Apply serials/}).click();
        await button("Add charges").click();
        await page.locator("#charge-label").fill("Packing");
        await page.locator("#charge-amount").fill("5");
        await page.locator("#charge-amount").locator("../..").getByRole("button").click();
        await button("Done").click();
        if(card){
          await page.getByRole("button",{name:/charge customer/i}).click();
          await page.getByLabel("Deliver this sale").check();
          await zone.selectOption({index:1});
          await page.locator("#checkout-delivery-name").fill("Delivery tester");
          await page.locator("#checkout-delivery-phone").fill("01700000000");
          await page.locator("#checkout-delivery-address").fill("Tracked lab lane");
          await button("More delivery payments").click();
          await expect(page.getByText("Delivery · 30.00 · Delivery tester")).toBeVisible();
        } else {
          await button("Payments & returns").click();
        }
        await expect(page.getByRole("dialog").getByText("Packing · 5.00",{exact:true})).toBeVisible();
        await expect(page.getByRole("dialog").getByText(/Unit price 110\.00 · Lab rate/)).toBeVisible();
        await expect(button("Exchange")).toHaveCount(!card && chargeSwap ? 1 : 0);
        await expect(page.getByRole("dialog").getByText(sn+" × 1")).toBeVisible();
        await button(method).click();
        if(card) await page.getByLabel("Cash portion (optional)").fill("15");
        await button("Confirm "+method.toLowerCase()).click();
        await expect(page.getByAltText("Payment QR",{exact:true})).toBeVisible();
        runE2ESql(`DO $$ BEGIN IF
          (SELECT count(*) FROM pos_card_stock_holds h JOIN pos_card_checkouts c USING(business_id,checkout_id)
            WHERE h.business_id=${b} AND c.status='pending' AND c.amount=${card?230:215})<>2 OR
          (SELECT status FROM serial_numbers WHERE business_id=${b} AND serial_number='${sn}') IS DISTINCT FROM 'in_stock' OR
          (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-FIRST') IS DISTINCT FROM ${card?2:1}
          THEN RAISE EXCEPTION 'Verified stock hold mismatch'; END IF; END $$;`);
        await button("Check original transaction").click();
        await expect(page.getByText(method+" · completed")).toBeVisible();
        await button("Done").click();
        runE2ESql(`DO $$ BEGIN IF
          EXISTS(SELECT FROM pos_card_stock_holds WHERE business_id=${b}) OR
          (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${b} AND batch_number='EX-FIRST') IS DISTINCT FROM ${card?1:0} OR
          (SELECT count(*) FROM serial_numbers sn JOIN sale_items i ON i.id=sn.sale_item_id JOIN sales s ON s.id=i.sale_id
            JOIN pos_card_checkouts c ON c.sale_id=s.id WHERE sn.business_id=${b} AND sn.serial_number='${sn}' AND sn.status='sold'
            AND s.due_amount=0 AND s.final_total=${card?245:215} AND s.counter_delivery=${card}
            AND (SELECT count(*) FROM sale_items x WHERE x.sale_id=s.id AND x.selling_price=110
              AND x.price_adjustments @> '[{"kind":"manual","reason":"Lab rate"}]'::jsonb)=1
            AND s.delivery_fee=${card?30:0} AND (SELECT count(*) FROM sale_charges sc WHERE sc.sale_id=s.id AND sc.label='Packing' AND sc.amount=5)=1
            AND c.status='completed' AND c.payment_method='${card?"card":"bangla_qr"}'
            AND c.amount=${card?230:215})<>1
          THEN RAISE EXCEPTION 'Verified tracked sale mismatch'; END IF; END $$;`);
      }
    }
  } finally {await app.close().catch(()=>{});}
});
