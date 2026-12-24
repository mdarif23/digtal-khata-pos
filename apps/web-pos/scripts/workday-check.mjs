// Run in apps/web-pos after a production build. Isolated browser, fixture API, actual
// components and built CSS. No user profile, site or physical device access.
import {chromium} from "playwright";
import {build} from "esbuild";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import assert from "node:assert/strict";

const dist=resolve(process.env.EZPOS_BROWSER_DIST||"dist");
const index=await readFile(resolve(dist,"index.html"),"utf8");
const style=index.match(/href="\/(assets\/[^"]+\.css)"/)?.[1];
assert.ok(style);
const css=await readFile(resolve(dist,style),"utf8");
const bundle=await build({jsx:"automatic",bundle:true,write:false,alias:{"@":resolve("src")},
  define:{"process.env.NODE_ENV":'"production"'},plugins:[{name:"fixtures",setup(tool){
    tool.onResolve({filter:/^(react-i18next|@\/api\/axios)$/},({path})=>({path,namespace:"fixture"}));
    tool.onLoad({filter:/.*/,namespace:"fixture"},({path})=>({contents:path==="react-i18next"?
      "export function useTranslation(){return {i18n:{language:document.documentElement.lang}}}":
      "export default {post:async(url,body)=>window.actions.push({url,body})}"}));
  }}],stdin:{loader:"tsx",resolveDir:process.cwd(),contents:`
    import {createRoot} from "react-dom/client";
    import {CaseIntake,CaseReview,Signoff} from "./src/features/hardware/components/WorkdayReview";
    window.actions=[];
    const bn=document.documentElement.lang==="bn";
    const props={bn,busy:false,decide:(url,body)=>window.actions.push({url,body})};
    const item={origin:crypto.randomUUID(),id:crypto.randomUUID(),kind:"refund",reason:"damaged",delivered:true,
      store_invoice:"LOCAL-3100010-ABCDEF-123456",confirmed_invoice:"CLOUD-18",currency:"BDT",total:"120.00",created_at:new Date().toISOString()};
    createRoot(document.querySelector("main")).render(<>
      <CaseIntake origin={item.origin}/>
      <CaseReview {...props} item={item} canResolve postings={[{kind:"refund",event_id:"exact",origin:item.origin,ref:14,amount:12,state:"restock"}]}/>
      <Signoff {...props} canSign shift={{event_id:"event",register_id:19,session_id:3001,expected:"12",counted:"11",variance:"-1",delivered:true}}/>
    </>);
  `}});
const browser=await chromium.launch({headless:true});
try{
  for(const lang of ["en","bn"])for(const [width,height] of [[1024,600],[360,640]]){
    const page=await browser.newPage({viewport:{width,height}});
    page.setDefaultTimeout(6500);
    await page.route("**/*",route=>route.request().url()==="http://127.0.0.1:8812/"?route.fulfill({status:200,contentType:"text/html",
        body:'<!doctype html><html lang="'+lang+'"><main class="p-4 text-sm"></main></html>'}):route.abort());
    await page.goto("http://127.0.0.1:8812/");
    await page.addStyleTag({content:css});
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.locator("summary").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(()=>document.activeElement.name),"kind");
    await page.locator('select[name="kind"]').selectOption("exchange");
    await page.locator("details button").click();
    await page.getByRole("status").waitFor();
    await page.locator('[name="decision"]').selectOption("exact");
    await page.locator("article button").first().click();
    await page.locator("article button").last().click();
    assert.equal(await page.evaluate(()=>window.actions.length),2);
    await page.getByRole("checkbox").check();
    await page.getByRole("textbox").fill("Cash counted twice");
    await page.locator("article button").last().click();
    assert.deepEqual(await page.evaluate(()=>window.actions.map(a=>a.url)),["/sync/cases","/sync/cases/resolve","/sync/signoff"]);
    assert.equal(await page.evaluate(()=>window.actions[0].body.kind),"exchange");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    console.log("PASS",lang,width,height,"keyboard, intake, decision, sign-off and horizontal fit");
    await page.close();
  }
}finally{await browser.close();}
