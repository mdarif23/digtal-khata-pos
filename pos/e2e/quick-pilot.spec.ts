import { expect, test, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";

test("Windows edits personal speed keys and retrieves a hold using the keyboard", async ({request})=>{
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_ENROLLMENT","EZPOS_WINDOWS_PILOT","EZPOS_NATIVE_ADVANCED","EZPOS_NATIVE_BASKETS",
  ].some(key=>process.env[key]!=="true"),"Requires packaged Windows with the native basket pilot");
  test.setTimeout(85000);
  const shop=await seedBusiness(request);
  const post=async(path:string,data:unknown)=>{
    const res=await request.post(BACKEND+"/api/"+path,{data,headers:authHeaders(shop)});
    expect(res.ok(),path+" HTTP "+res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const product="Quick tea "+Date.now();
  await seedProduct(request,shop,product);
  const terminal=await post("terminals",{name:"Quick counter"});
  await post("registers",{name:"Quick drawer"});
  const {code}=await post("devices/issue",{kind:"station",terminalId:terminal.id,confirmed:true});
  const profile=mkdtempSync(join(tmpdir(),"ezpos-quick-"));
  const app=await _electron.launch({
    executablePath:process.env.EZPOS_PILOT_EXE!,args:["--user-data-dir="+profile],timeout:20000,
  });
  try {
    const page=await app.firstWindow();
    const button=(name:string)=>page.getByRole("button",{name,exact:true});
    await expect(page.getByText(/Local storage ready/)).toBeVisible({timeout:25000});
    for(const [key,value] of Object.entries({
      origin:BACKEND,businessId:shop.businessId,locationId:shop.locationId,terminalId:terminal.id,
      code,email:shop.email,password:shop.password,
    })) await page.locator('input[name="'+key+'"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(product,{exact:true}).first()).toBeVisible({timeout:18000});
    const search=page.getByRole("searchbox",{name:/Search products/});
    await page.keyboard.press("F1");
    await expect(search).toBeFocused();
    await search.fill("old");
    await page.keyboard.press("F8");
    await expect(search).toBeFocused();
    await page.keyboard.type("tea");
    await expect(search).toHaveValue("tea");
    await search.clear();
    await page.keyboard.press("F5");
    await expect(page.getByPlaceholder("Select a customer")).toBeFocused();
    await page.keyboard.press("Escape");
    await button("Edit speed keys").click();
    await page.getByRole("combobox",{name:"Add a variant"}).click();
    await page.getByRole("option",{name:new RegExp(product)}).click();
    const label=page.getByLabel("Label 1",{exact:true});
    await label.fill("Tea · চা");
    await page.keyboard.press("F8");
    await expect(label).toBeFocused();
    await button("Save layout").click();
    await button("Tea · চা").click();
    const refresh=button("Refresh stock");
    await expect(refresh).toBeDisabled();
    if (process.env.EZPOS_NATIVE_PRICING==="true") {
      await page.keyboard.press("F4");
      const discount=page.getByRole("dialog",{name:"Discounts & VAT"});
      await expect(discount).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(discount).toHaveCount(0);
    }
    const dialog=page.getByRole("dialog",{name:"Holds and quotations",exact:true});
    await page.keyboard.press("F2");
    await dialog.getByLabel("Hold name",{exact:true}).fill("Keyboard hold");
    await button("Hold basket").click();
    await expect(dialog.getByText(/Basket held/)).toBeVisible();
    await button("Done").click();
    await expect(dialog).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await page.keyboard.press("F3");
    await dialog.getByRole("button",{name:/Keyboard hold/}).click();
    await button("Open basket").click();
    await expect(refresh).toBeDisabled();
  } finally {
    await app.close();
  }
});
