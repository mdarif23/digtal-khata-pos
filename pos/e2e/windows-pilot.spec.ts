import { test, expect, _electron } from "@playwright/test";
import { runE2ESql } from "./global-setup";
import { interruptRegister } from "./windows-interruption";
import { constants,copyFileSync,lstatSync,mkdtempSync,readFileSync,realpathSync,statSync,existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname,isAbsolute,join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct, createCustomer } from "./helpers";

function packageDigest(exe:string) {
  expect(isAbsolute(exe)).toBe(true);
  return createHash("sha256").update(readFileSync(join(dirname(exe),"resources","app.asar"))).digest("hex");
}

// Only called with Electron stopped. SQLite backup includes committed WAL
// frames without copying Chromium locks, transient files or a live database.
async function interruptedJournal(profile:string,copyTo?:string) {
  const {DatabaseSync,backup}=await import("node:sqlite");
  const file=join(profile,"register.sqlite");
  expect(lstatSync(file).isFile()).toBe(true);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(0);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    const operations=db.prepare("SELECT * FROM operations ORDER BY rowid").all();
    const receipts=db.prepare("SELECT * FROM receipts ORDER BY rowid").all();
    expect(operations.map(row=>row.state)).toEqual(["applied","sent"]);
    expect(receipts.map(row=>row.id)).toEqual([operations[0]!.id]);
    const sent=operations[1]!;
    if(typeof sent.scope!=="string" || !sent.scope) throw Error("Missing interrupted register scope");
    const pending=JSON.parse(String(sent.record));
    expect(pending.payload.idempotencyKey).toBe(sent.id);
    const shift=Number(db.prepare("SELECT body FROM cache WHERE scope=? AND name='shift'").get(sent.scope)?.body);
    expect(Number.isSafeInteger(shift)&&shift>0).toBe(true);
    if(copyTo) {
      expect(dirname(realpathSync(profile))).toBe(realpathSync(tmpdir()));
      expect(dirname(realpathSync(copyTo))).toBe(realpathSync(tmpdir()));
      expect(realpathSync(copyTo)).not.toBe(realpathSync(profile));
      for(const name of ["Local State","device.bin"]) {
        const source=join(profile,name);
        expect(lstatSync(source).isFile()).toBe(true);
        copyFileSync(source,join(copyTo,name),constants.COPYFILE_EXCL);
      }
      const target=join(copyTo,"register.sqlite");
      expect(existsSync(target)).toBe(false);
      await backup(db,target);
    }
    return {operations,receipts,pending,shift};
  } finally {db.close();}
}

test("Windows pilot launches, pairs and records a connected cash sale", async ({ request }) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || process.env.EZPOS_WINDOWS_PILOT!=="true", "Packaged test build only");
  const prior=process.env.EZPOS_PRIOR_PILOT_EXE || undefined;
  test.setTimeout(prior?210000:135000);
  if(prior) {
    expect(["localhost","127.0.0.1","[::1]"]).toContain(new URL(BACKEND).hostname);
    expect(packageDigest(prior)).not.toBe(packageDigest(process.env.EZPOS_PILOT_EXE!));
  }
  const shop=await seedBusiness(request);
  const name="Pilot product "+Date.now();
  const replacement=process.env.EZPOS_REPLACEMENT_DRILL==="1";
  const {variantId}=await seedProduct(request,shop,name,replacement?25:10);
  const post=async(path:string,data:unknown)=>{
    const res=await request.post(BACKEND+"/api/"+path,{data,headers:authHeaders(shop)});
    expect(res.ok(),path+" HTTP "+res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const terminal=await post("terminals",{name:"Test counter"});
  const drawer=await post("registers",{name:"Test shift"});
  const claim=await post("devices/issue",{kind:"station",terminalId:terminal.id,confirmed:true});
  const dir=mkdtempSync(join(tmpdir(),"ezpos-till-"));
  const launch=async(profile=dir,executablePath=process.env.EZPOS_PILOT_EXE!,offlineCopy=false)=>{
    const app=await _electron.launch({executablePath,args:["--user-data-dir="+profile],timeout:20000});
    try {
      if(offlineCopy) {
        await app.evaluate(()=>{
          Reflect.set(globalThis,"returnRequests",0);
          globalThis.fetch=async()=>{
            Reflect.set(globalThis,"returnRequests",Reflect.get(globalThis,"returnRequests")+1);
            throw Error("The return profile is offline.");
          };
        });
        await app.context().setOffline(true);
      }
      if(prior) expect(await app.evaluate(({app})=>app.getPath("userData"))).toBe(profile);
      const page=await app.firstWindow();
      return {app,page};
    } catch(error) {
      await app.close().catch(()=>{});
      throw error;
    }
  };
  const {app,page}=await launch(dir,prior);
  try {
    await expect(page.getByText(/Local storage ready/)).toBeVisible({timeout:25000});
    const file=join(dir,"support.json");
    await app.evaluate(({dialog},file)=>{
      dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
    },file);
    await page.getByRole("button",{name:"Export support summary"}).click();
    await expect.poll(()=>{try{return Object.keys(JSON.parse(readFileSync(file,"utf8"))).sort();}catch{return [];}})
      .toEqual(["architecture","confirmed","os","pending","printerConfigured","recorded","screens","storage","version"]);
    await app.context().setOffline(true);
    await page.reload();
    await expect(page.getByText(/Local storage ready/)).toBeVisible();
    await app.context().setOffline(false);
    for(const [key,value] of Object.entries({origin:BACKEND,businessId:shop.businessId,locationId:shop.locationId,
      terminalId:terminal.id,code:claim.code,email:shop.email,password:shop.password}))
      await page.locator('input[name="'+key+'"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(name,{exact:true}).first()).toBeVisible({timeout:17000});
    for (const label of [/^Hold\b/i, /Save as quotation/i, /Add a new customer/i])
      await expect(page.getByRole("button",{name:label})).toHaveCount(0);
    const refresh = page.getByRole("button",{name:"Refresh stock"});
    const rename = (suffix:string) => runE2ESql(`UPDATE products SET name='${name}${suffix}'
      WHERE business_id=${shop.businessId} AND id=(SELECT product_id FROM product_variants WHERE id=${variantId})`);
    rename(" refreshed");
    await refresh.click();
    await expect(page.getByText("Stock refreshed",{exact:true}).first()).toBeVisible();
    await expect(page.getByText(name+" refreshed",{exact:true}).first()).toBeVisible();
    rename("");
    await refresh.click();
    await page.getByRole("button",{name:"Keyboard shortcuts",exact:true}).click();
    const help = page.getByRole("dialog",{name:/Keyboard shortcuts/i});
    await expect(help.getByText("F6",{exact:true})).toBeVisible();
    await expect(help.getByText(/^F9$/)).toHaveCount(0);
    await expect(help.getByText(/^F[23]$/)).toHaveCount(process.env.EZPOS_NATIVE_BASKETS==="true"?2:0);
    await page.keyboard.press("Escape");
    await expect(help).toHaveCount(0);
    await page.getByText(name,{exact:true}).first().click();
    await expect(refresh).toBeDisabled();
    if (process.env.EZPOS_NATIVE_BASKETS==="true") {
      const tools=page.getByRole("button",{name:"Holds and quotations",exact:true});
      const dialog=page.getByRole("dialog",{name:"Holds and quotations",exact:true});
      await tools.click();
      await dialog.getByRole("button",{name:"Review quotation"}).click();
      await dialog.getByRole("button",{name:"Save draft quotation"}).click();
      await expect(dialog.getByText(/Draft saved · QT-/)).toBeVisible();
      await dialog.getByRole("button",{name:"Done"}).click();
      await tools.click();
      await dialog.getByLabel("Hold name",{exact:true}).fill("Window table");
      await dialog.getByRole("button",{name:"Hold basket"}).click();
      await expect(dialog.getByText(/Basket held/)).toBeVisible();
      await dialog.getByRole("button",{name:"Done"}).click();
      await expect(refresh).toBeEnabled();
      await tools.click();
      await dialog.getByRole("button",{name:/QT-.*draft/}).click();
      await expect(dialog.getByText(/Total 100\.00/)).toBeVisible();
      await dialog.getByRole("button",{name:"Mark as sent"}).click();
      await dialog.getByRole("button",{name:"Confirm status"}).click();
      await expect(dialog.getByText(/Status updated · QT-.*sent/)).toBeVisible();
      await dialog.getByRole("button",{name:"Done"}).click();
      await tools.click();
      await dialog.getByRole("button",{name:/Window table/}).click();
      await dialog.getByRole("button",{name:"Open basket"}).click();
      await expect(refresh).toBeDisabled();
      runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM quotations WHERE business_id=${shop.businessId} AND status='sent')<>1 OR
        EXISTS(SELECT FROM held_sales WHERE business_id=${shop.businessId}) OR
        EXISTS(SELECT FROM sales WHERE business_id=${shop.businessId}) THEN RAISE EXCEPTION 'unexpected basket side effects'; END IF; END $$;`);
    }
    if(process.env.EZPOS_NATIVE_BASKETS!=="true") {
      // Stock refresh notifications also have role="dialog". Exclude only
      // those non-modal toasts and check each shortcut independently.
      const dialogs = page.getByRole("dialog").and(page.locator(':not([data-slot="toast"][aria-modal="false"])'));
      await expect(page.getByRole("button",{name:"Holds and quotations",exact:true})).toHaveCount(0);
      for (const key of ["F2", "F3"]) {
        await page.keyboard.press(key);
        await expect(dialogs).toHaveCount(0);
        await expect(refresh).toBeDisabled();
      }
    }
    await expect(page.getByRole("dialog",{name:"Held Carts"})).toHaveCount(0);
    await page.getByRole("button",{name:/charge customer/i}).click();
    await expect(page.getByText(/Reconnect and open your shift/)).toBeVisible();
    await expect(page.getByRole("button",{name:"Confirm Payment"})).not.toBeVisible();
    const open=await page.evaluate(async id=>(await fetch("/api/registers/"+id+"/open",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({openingCash:0})})).status,drawer.id);
    expect(open).toBe(201);
    await page.getByRole("button",{name:/charge customer/i}).click({timeout:5000});
    await page.getByRole("spinbutton",{name:"Cash Receive"}).fill("120");
    const submitted=page.waitForResponse(res=>res.url().endsWith("/api/sales"),{timeout:12000});
    await page.getByRole("button",{name:"Confirm Payment"}).click();
    const response=await submitted;
    expect(response.status(),(await response.json()).message).toBe(201);
    expect(await page.evaluate(()=>window.ezposDesktop!.pending())).toBeNull();
    const saleId=(await response.json()).data.sale.id;
    // No printer is selected in a clean profile. This must not send a real job.
    const copy=await page.evaluate(async id=>{
      try {await window.ezposDesktop!.print(id,true);return true;} catch {return false;}
    },saleId);
    expect(copy).toBe(false);
    expect(await page.evaluate(()=>window.ezposDesktop!.pending())).toBeNull();
    runE2ESql(`DO $$ BEGIN IF EXISTS (SELECT FROM hardware_commands WHERE business_id=${shop.businessId})
      THEN RAISE EXCEPTION 'Unexpected drawer command on reprint'; END IF; END $$;`);
  } finally { await app.close(); }
  let interrupted=0,reconciled=0;
  const again=await launch(dir,prior);
  try {
    await expect(again.page.getByText("0 pending · 1 saved receipts")).toBeVisible();
    await again.page.getByText("Resume protected session").click();
    await expect(again.page.getByText(name,{exact:true}).first()).toBeVisible({timeout:15000});
    // Delay delivery to SQLite only after the real HTTP response. This
    // failure injection runs solely in Playwright's disposable main process.
    await again.app.evaluate(()=>{
      const send=globalThis.fetch;
      globalThis.fetch=async (...args)=>{
        const response=await send(...args);
        if (response.url.endsWith("/api/sales") && response.status===201) {
          await response.json();
          (globalThis as any).accepted=true;
          return new Promise<Response>(()=>{});
        }
        return response;
      };
    });
    await again.page.getByText(name,{exact:true}).first().click();
    await again.page.getByRole("button",{name:/charge customer/i}).click();
    await again.page.getByRole("spinbutton",{name:"Cash Receive"}).fill("120");
    await again.page.getByRole("button",{name:"Confirm Payment"}).click();
    await expect.poll(()=>again.app.evaluate(()=>Boolean((globalThis as any).accepted))).toBe(true);
    interrupted=performance.now();
    await interruptRegister(again.app);
  } finally {await again.app.close().catch(()=>{});}
  const frozen=prior?await interruptedJournal(dir):undefined;
  const verifyLedger=()=>{
    if(!frozen)return;
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM sales WHERE business_id=${shop.businessId})<>2 OR
      (SELECT count(*) FROM sale_payments WHERE business_id=${shop.businessId})<>2 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${shop.businessId}) IS DISTINCT FROM 200 OR
      (SELECT count(*) FROM register_transactions WHERE business_id=${shop.businessId} AND type='sale')<>2 OR
      (SELECT sum(amount) FROM register_transactions WHERE business_id=${shop.businessId}
        AND session_id=${frozen.shift} AND type='sale') IS DISTINCT FROM 200
      THEN RAISE EXCEPTION 'Unexpected upgrade ledger or shift'; END IF; END $$;`);
  };
  if(prior && frozen) {
    verifyLedger();
    const upgraded=await launch();
    try {
      await expect(upgraded.page.getByText("1 pending · 1 saved receipts")).toBeVisible();
      await upgraded.page.getByText("Resume protected session").click();
      await expect(upgraded.page.getByRole("button",{name:"Retry checkout"})).toBeVisible({timeout:15000});
      expect(await upgraded.page.evaluate(()=>window.ezposDesktop!.pending())).toEqual(frozen.pending);
    } finally {await upgraded.app.close();}
    const copy=mkdtempSync(join(tmpdir(),"ezpos-till-return-"));
    expect(await interruptedJournal(dir,copy)).toEqual(frozen);
    expect(await interruptedJournal(copy)).toEqual(frozen);
    // Setup reads the protected vault and journal locally. Never resume the
    // duplicate installation: doing so would rotate the original session.
    const returned=await launch(copy,prior,true);
    try {
      await expect(returned.page.getByText("1 pending · 1 saved receipts")).toBeVisible();
      await expect(returned.page.getByRole("button",{name:"Resume protected session"})).toBeEnabled();
      await expect(returned.page.locator('input[name="terminalId"]')).toHaveValue(String(terminal.id));
      expect(await returned.app.evaluate(()=>Reflect.get(globalThis,"returnRequests"))).toBe(0);
    } finally {await returned.app.close();}
    expect(await interruptedJournal(copy)).toEqual(frozen);
    verifyLedger();
  }
  const recovered=await launch();
  try {
    const {page}=recovered;
    await expect(page.getByText("1 pending · 1 saved receipts")).toBeVisible();
    await page.getByText("Resume protected session").click();
    const retry=page.getByRole("button",{name:"Retry checkout"});
    await expect(retry).toBeVisible({timeout:15000});
    const original=await page.evaluate(()=>window.ezposDesktop!.pending());
    expect(original?.payload.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/i);
    if(frozen) {
      expect(original).toEqual(frozen.pending);
      await recovered.app.evaluate(()=>{
        const send=globalThis.fetch;
        globalThis.fetch=async (...args)=>{
          if(String(args[0]).endsWith("/api/sales"))
            Reflect.set(globalThis,"retryShift",new Headers(args[1]?.headers).get("X-Register-Session-Id"));
          return send(...args);
        };
      });
    }
    const reply=page.waitForResponse(res=>res.url().endsWith("/api/sales"),{timeout:12000});
    await retry.click();
    const replay=await reply;
    expect(replay.status()).toBe(201);
    expect(replay.request().postDataJSON()).toEqual(original!.payload);
    expect(await page.evaluate(()=>window.ezposDesktop!.pending())).toBeNull();
    runE2ESql(`DO $$ BEGIN
      IF (SELECT count(*) FROM sales WHERE business_id=${shop.businessId})<>2 OR
        (SELECT count(*) FROM sales WHERE business_id=${shop.businessId} AND idempotency_key='${original!.payload.idempotencyKey}')<>1
        THEN RAISE EXCEPTION 'Unexpected payment count'; END IF;
    END $$;`);
    if(frozen) {
      expect(await recovered.app.evaluate(()=>Reflect.get(globalThis,"retryShift"))).toBe(String(frozen.shift));
      verifyLedger();
      console.log("WINDOWS_UPGRADE",JSON.stringify({pendingBefore:1,pendingAfter:0,returnRequests:0,shiftPreserved:true,sales:2}));
    }
    if(replacement){
      const tooSoon=await request.post(BACKEND+"/api/devices/issue",{headers:authHeaders(shop),
        data:{kind:"station",terminalId:terminal.id,confirmed:true}});
      expect(tooSoon.status()).toBe(409);
      const closed=await page.evaluate(async()=>{
        const current=(await (await fetch("/api/sessions/current")).json()).data;
        const response=await fetch("/api/sessions/"+current.id+"/close",{
          method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({countedCash:200})});
        return response.status;
      });
      expect([200,201]).toContain(closed);
      runE2ESql(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM register_sessions
        WHERE business_id=${shop.businessId} AND terminal_id=${terminal.id} AND status='closed'
        AND difference=0 AND expected_cash=200) THEN RAISE EXCEPTION 'Unreconciled shift'; END IF; END $$;`);
      reconciled=performance.now();
      await post("devices/revoke",{kind:"station",terminalId:terminal.id});
      const denied=await page.evaluate(async()=>(await fetch("/api/sessions/current")).status);
      expect([401,403]).toContain(denied);
    }
  } finally {await recovered.app.close();}
  if(!replacement)return;
  const track=process.env.EZPOS_WINDOWS_TRACKING==="true" && process.env.EZPOS_NATIVE_BASKETS==="true" &&
    process.env.EZPOS_NATIVE_CONVERSION==="true" && process.env.EZPOS_NATIVE_RECEIPTS==="true";
  const buyer="RC10 buyer";
  const batchName="Lab tracked tea", serialName="Lab serial mug";
  if(track){
    await createCustomer(request,shop,buyer);
    const lot=await seedProduct(request,shop,batchName,4,"batch");
    const serial=await seedProduct(request,shop,serialName,3);
    runE2ESql(`UPDATE inventory_batches SET batch_number='WIN-FIRST',quantity_received=2,quantity_remaining=2,expiry_date=current_date+30
      WHERE business_id=${shop.businessId} AND variant_id=${lot.variantId};
      INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date)
        VALUES(${shop.businessId},${shop.locationId},${lot.variantId},'WIN-SECOND',40,2,2,current_date+80);
      UPDATE products SET tracking_type='serial' WHERE business_id=${shop.businessId} AND id=${serial.productId};
      INSERT INTO serial_numbers(business_id,location_id,variant_id,batch_id,serial_number,status)
        SELECT business_id,location_id,variant_id,id,'WIN-SN-'||i,'in_stock'
        FROM inventory_batches CROSS JOIN generate_series(1,3) i WHERE business_id=${shop.businessId} AND variant_id=${serial.variantId};`);
  }
  const fresh=await post("devices/issue",{kind:"station",terminalId:terminal.id,confirmed:true});
  const profile=mkdtempSync(join(tmpdir(),"ezpos-new-till-"));
  const next=await launch(profile);
  try{
    const {page}=next;
    for(const [key,value] of Object.entries({origin:BACKEND,businessId:shop.businessId,locationId:shop.locationId,
      terminalId:terminal.id,code:fresh.code,email:shop.email,password:shop.password}))
      await page.locator('input[name="'+key+'"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText(name,{exact:true}).first()).toBeVisible({timeout:17000});
    const opened=await page.evaluate(async id=>(await fetch("/api/registers/"+id+"/open",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({openingCash:0})})).status,drawer.id);
    expect(opened).toBe(201);
    const samples:number[]=[];
    let end=0;
    for(let i=0;i<20;i++){
      if(i)await page.getByRole("button",{name:/New Sale/i}).click({timeout:5000});
      await page.getByText(name,{exact:true}).first().click();
      await page.getByRole("button",{name:/charge customer/i}).click();
      await page.getByRole("spinbutton",{name:"Cash Receive"}).fill("120");
      const done=page.waitForResponse(r=>r.url().endsWith("/api/sales"));
      const started=performance.now();
      await page.getByRole("button",{name:"Confirm Payment"}).click();
      expect((await done).status()).toBe(201);
      await expect(page.getByText("Sale Completed Successfully!",{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>window.ezposDesktop!.pending())).toBeNull();
      const completed=performance.now();
      samples.push(completed-started);
      if(i===0)end=completed;
    }
    runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM sales WHERE business_id=${shop.businessId})<>22 OR
      (SELECT count(*) FROM sale_payments WHERE business_id=${shop.businessId})<>22 OR
      (SELECT sum(amount) FROM sale_payments WHERE business_id=${shop.businessId}) IS DISTINCT FROM 2200 OR
      (SELECT sum(quantity) FROM inventory_stock WHERE business_id=${shop.businessId} AND variant_id=${variantId}) IS DISTINCT FROM 3
      THEN RAISE EXCEPTION 'Incorrect replacement ledger'; END IF; END $$;`);
    if(process.env.EZPOS_NATIVE_CONVERSION==="true" && process.env.EZPOS_NATIVE_RECEIPTS==="true"){
      await page.getByRole("button",{name:/New Sale/i}).click();
      const tools=page.getByRole("button",{name:"Holds and quotations",exact:true});
      const dialog=page.getByRole("dialog",{name:"Holds and quotations",exact:true});
      await tools.click();
      await dialog.getByRole("button",{name:/QT-.*sent/}).click();
      await dialog.getByRole("button",{name:"Convert to cash sale"}).click();
      await dialog.getByRole("button",{name:"Confirm cash payment"}).click();
      const paid=dialog.getByText(/^Paid · /);
      await expect(paid).toBeVisible();
      const invoice=(await paid.innerText()).split(" · ")[1]!;
      await dialog.getByRole("button",{name:"Done",exact:true}).click();
      await tools.click();
      await dialog.getByRole("button",{name:/QT-.*converted/}).click();
      await expect(dialog.getByRole("button",{name:"Convert to cash sale"})).toHaveCount(0);
      await dialog.getByRole("button",{name:"View linked receipt"}).click();
      await expect(dialog.getByText(invoice,{exact:false})).toBeVisible();
      await dialog.getByRole("button",{name:"Back",exact:true}).click();
      await dialog.getByRole("button",{name:"Back to list"}).click();
      await dialog.getByRole("button",{name:"Receipt history"}).click();
      await expect(dialog.getByRole("button",{name:"Load more"})).toHaveCount(1);
      await dialog.getByRole("button",{name:"Load more"}).click();
      await expect(dialog.getByRole("button",{name:"Load more"})).toHaveCount(0);
      await dialog.getByLabel("Invoice number").fill(invoice);
      await dialog.getByRole("button",{name:"Find receipts"}).click();
      await dialog.getByRole("button",{name:new RegExp(invoice)}).click();
      await expect(dialog.getByText("Total 100.00",{exact:true})).toBeVisible();
      runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM sales WHERE business_id=${shop.businessId})<>23 OR
        (SELECT count(*) FROM quotations WHERE business_id=${shop.businessId} AND status='converted' AND converted_sale_id IS NOT NULL)<>1 OR
        (SELECT sum(amount) FROM sale_payments WHERE business_id=${shop.businessId}) IS DISTINCT FROM 2300 OR
        (SELECT sum(quantity) FROM inventory_stock WHERE business_id=${shop.businessId} AND variant_id=${variantId}) IS DISTINCT FROM 2
        THEN RAISE EXCEPTION 'Incorrect converted ledger'; END IF; END $$;`);
    }
    if(track){
      await page.keyboard.press("Escape");
      const customer=async()=>{
        await page.getByPlaceholder("Select a customer").fill(buyer);
        await page.getByRole("option",{name:buyer}).click();
        await page.getByRole("button",{name:"Customer balances and Buy again"}).click();
        await expect(page.getByText("Loyalty points · 0")).toBeVisible();
        await expect(page.getByText(/^Store credit ·/)).toBeVisible();
      };
      if(process.env.EZPOS_WINDOWS_CUSTOMERS==="true"){
        await customer();
        await page.getByRole("button",{name:"Customer balances and Buy again"}).click();
      }
      await page.getByText(batchName,{exact:true}).first().click();
      await page.getByRole("button",{name:/Choose batch/}).click();
      const picker=page.getByRole("dialog",{name:"Choose batch"});
      await expect(picker.getByRole("button",{name:/WIN-FIRST/})).toBeVisible();
      await picker.getByRole("button",{name:/WIN-SECOND/}).click();
      await page.getByText(serialName,{exact:true}).first().click();
      const serials=page.getByRole("dialog",{name:"Select serial numbers"});
      await serials.getByRole("button",{name:/WIN-SN-1/}).click();
      await serials.getByLabel("Stock number").fill("SN-3");
      await serials.getByRole("button",{name:"Search stock"}).click();
      await serials.getByRole("button",{name:/WIN-SN-3/}).click();
      await serials.getByRole("button",{name:/Apply serials .2/}).click();
      await page.getByRole("button",{name:/charge customer/i}).click();
      await expect(page.getByText(/× 2 · WIN-SN-1, WIN-SN-3/)).toBeVisible();
      await expect(page.getByText(/× 1 · WIN-SECOND/)).toBeVisible();
      await page.getByRole("spinbutton",{name:"Cash Receive"}).fill("300");
      const done=page.waitForResponse(r=>r.url().endsWith("/api/sales"));
      await page.getByRole("button",{name:"Confirm Payment"}).click();
      const paid=await done;
      expect(paid.status(),paid.ok()?"":await paid.text()).toBe(201);
      await expect(page.getByText("Sale Completed Successfully!",{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>window.ezposDesktop!.pending())).toBeNull();
      runE2ESql(`DO $$ BEGIN IF
        (SELECT count(*) FROM serial_numbers WHERE business_id=${shop.businessId} AND serial_number IN ('WIN-SN-1','WIN-SN-3') AND status='sold')<>2 OR
        (SELECT count(*) FROM serial_numbers WHERE business_id=${shop.businessId} AND serial_number='WIN-SN-2' AND status='in_stock')<>1 OR
        (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${shop.businessId} AND batch_number='WIN-SECOND') IS DISTINCT FROM 1 OR
        (SELECT quantity_remaining FROM inventory_batches WHERE business_id=${shop.businessId} AND batch_number='WIN-FIRST') IS DISTINCT FROM 2 OR
        (SELECT sum(amount) FROM sale_payments WHERE business_id=${shop.businessId}) IS DISTINCT FROM 2600
        THEN RAISE EXCEPTION 'Incorrect tracked inventory'; END IF; END $$;`);
      if(process.env.EZPOS_WINDOWS_CUSTOMERS==="true"){
        await page.getByRole("button",{name:/New Sale/i}).click();
        await customer();
        await expect(page.getByText(/Lab tracked tea.*Bought 1/)).toBeVisible();
        await page.getByRole("button",{name:"Add",exact:true}).first().click();
        await expect(page.getByRole("button",{name:/Choose batch/})).toBeVisible();
        await page.getByRole("button",{name:"Clear Cart",exact:true}).click();
        await page.getByRole("button",{name:"Yes",exact:true}).click();
        await expect(page.getByRole("button",{name:"Clear Cart",exact:true})).toBeDisabled();
      }
      const closed=await page.evaluate(async()=>{
        const current=(await (await fetch("/api/sessions/current")).json()).data;
        return (await fetch("/api/sessions/"+current.id+"/close",{
          method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({countedCash:2400})
        })).status;
      });
      expect([200,201]).toContain(closed);
      runE2ESql(`DO $$ BEGIN IF
        (SELECT count(*) FROM register_sessions WHERE business_id=${shop.businessId} AND status='closed' AND difference=0)<>2 OR
        (SELECT sum(expected_cash) FROM register_sessions WHERE business_id=${shop.businessId}) IS DISTINCT FROM 2600 OR
        (SELECT count(*) FROM sales WHERE business_id=${shop.businessId})<>24
        THEN RAISE EXCEPTION 'Unreconciled tracked sale'; END IF; END $$;`);
    }
    const files=["register.sqlite","register.sqlite-wal","register.sqlite-shm"].map(name=>join(profile,name));
    const sqliteBytes=files.filter(file=>existsSync(file)).reduce((sum,file)=>sum+statSync(file).size,0);
    expect(sqliteBytes).toBeGreaterThan(0);
    samples.sort((a,b)=>a-b);
    const workingSetKiB=await next.app.evaluate(({app})=>app.getAppMetrics().reduce((sum,p)=>sum+p.memory.workingSetSize,0));
    console.log("WINDOWS_REPLACEMENT",JSON.stringify({reconciliationMs:Math.ceil(reconciled-interrupted),
      replacementMs:Math.ceil(end-reconciled),checkouts:samples.length,p95Ms:Math.ceil(samples[Math.ceil(samples.length*.95)-1]!),workingSetKiB,sqliteBytes}));
    expect(end-reconciled).toBeLessThanOrEqual(60*60000);
  }finally{await next.app.close();}
});
