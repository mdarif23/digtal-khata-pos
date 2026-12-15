const { build } = require("esbuild");
const puppeteer = require("../ezPosBackend/node_modules/puppeteer");
const assert = require("node:assert/strict");
(async () => {
  const built = await build({
    stdin: {
      contents: `
import {createRoot} from "react-dom/client";
import {IntegrationsCenter} from "./src/components/account/integrations-center";
window.failed=true;window.mode="omnichannel";window.changes=[];window.stores=[];window.live=[];window.tenant=1;
window.fetch=async (input,init={})=>{
const url=new URL(input);
if(window.failed&&window.failed!==2) return Response.json({success:false,message:'Expired'},{status:401});
if(url.pathname.endsWith("/keys") && init.method==="POST"){
window.live.push(JSON.parse(init.body));
return Response.json({success:true,data:{secretKey:"sensitive-value",publishableKey:"browser-key"}});
}
if(url.pathname.endsWith("/keys")) return Response.json({success:true,data:[]});
if(url.pathname.endsWith("/integrations"))return window.failed===2?Response.json({success:false},{status:503}):Response.json({success:true,data:window.stores});
if(url.pathname.endsWith("/woocommerce/connect")){
  const sent=JSON.parse(init.body);
  window.connectionWrites=(window.connectionWrites||0)+1;
  window.connectionAttempt={
    locationId:sent.locationId,
    url:sent.storeUrl,
    supplied:sent.consumerKey==="test-merchant-key"&&sent.consumerSecret==="temporary-test-value",
    cleared:Array.from(document.querySelectorAll('input[type="password"]')).every(field=>!field.value)
  };
  return Response.json({success:false},{status:503});
}
if(url.pathname.endsWith("/logs"))return window.logRows?Response.json({success:true,data:window.logRows}):Response.json({success:false},{status:503});
if(url.pathname.endsWith("/mode")){window.changes.push(JSON.parse(init.body));window.mode=window.changes.at(-1).mode;return Response.json({success:true})}
if(url.pathname.endsWith("/operations")){
 const q={used:0,max:3};
 return Response.json({success:true,operations:{channels:{
 businessId:window.tenant,plan:"Professional",verifiedAt:"2026-12-10T18:00:00Z",manageKeys:true,sharedKeys:true,manageWoo:true,canReview:true,sources:[{id:1,name:"Dhaka",type:"warehouse",isDefault:true}],quotas:{woo:q,webhooks:q,hosted:q},blocked:{mode:null,woo:null,keys:null,webhooks:null,hosted:null,sync:null},
 impact:{name:"Dhaka Market "+window.tenant,mode:window.mode,shifts:0,carts:0,allocations:0,terminals:1,orders:0,holds:0,unpaid:0,stores:window.stores,hosted:[],keys:1,hooks:1,sources:1,revision:window.mode+"-rev",registers:0}
 }}});
}
return Response.json({business:{id:window.tenant,mode:"omnichannel"}});
};
const root=createRoot(document.getElementById("root"));
window.redraw=()=>root.render(<IntegrationsCenter/>);
window.redraw();
`,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    bundle: true,
    platform: "browser",
    jsx: "automatic",
    write: false,
    define: {
      "process.env": "{}",
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_API_BASE_URL": '"http://localhost:3001"',
    },
    plugins: [
      {
        name: "fixture",
        setup(b) {
          b.onResolve({ filter: /useActiveBusiness$|\/locale$|^next\/link$/ }, (a) => ({
            path: a.path,
            namespace: "fake",
          }));
          b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
            resolveDir: process.cwd(),
            contents:
              'export function useActiveBusiness(){return {businessId:window.tenant}};export function useBn(){return window.bn||false};export default function Link(p){return require("react").createElement("a",p)}',
          }));
        },
      },
    ],
  });
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (err) => console.log(err.message));
    await page.setRequestInterception(true);
    page.on("request", (req) =>
      req.respond({
        contentType: "text/html",
        body: '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div style="padding:16px" id="root"></div></body></html>',
      }),
    );
    await page.goto("http://localhost:3001/account/integrations");
    const fs = require("fs");
    const tw = require("tailwindcss");
    const css = fs.readFileSync(require.resolve("tailwindcss/index.css"), "utf8");
    const src = ["integrations-center", "mode-review", "sync-monitor", "setup-guide", "store-operations", "sync-history", "nightly-review", "guide-help", "../document-link"]
      .map((x) => fs.readFileSync("src/components/account/" + x + ".tsx", "utf8"))
      .join(" ");
    const compiler = await tw.compile(css);
    await page.addStyleTag({ content: compiler.build(src.split(/[\s"{}()]+/)) });
    await page.addScriptTag({ content: built.outputFiles[0].text });
    const has = (txt) =>
      page
        .waitForFunction((t) => document.body.innerText.includes(t), {}, txt)
        .catch(async (err) => {
          console.log(txt);
          throw err;
        });
    const click = (txt) =>
      page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll("button"))
            .find((b) => b.innerText === t)
            .click(),
        txt,
      );
    const press = (t) =>
      page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll("button"))
            .find((b) => b.innerText.includes(t))
            .click(),
        t,
      );
    await has("Sign in again");
    assert(!(await page.content()).includes('id="api-key-name"'));
    await page.evaluate(() => {
      window.failed = 2;
      window.tenant = 2;
      window.redraw();
    });
    await has("Stores unavailable");
    await page.evaluate(() => {
      window.failed = false;
    });
    await click("Retry");
    await has("Connect WooCommerce");
    for(const slug of ["quick-start","complete-guide","woocommerce"])
      assert(await page.$('a[download="ezpos-'+slug+'.pdf"]'));
    assert.equal(await page.$$eval('a[href*="pdf#page="]',links=>links.length),5);
    // Documentation captures always run with intercepted requests and fictional inputs.
    if (process.env.EZPOS_GUIDE_IMAGES === "1") {
      const folder = "../docs/developer/images/";
      fs.mkdirSync(folder, {recursive:true});
      await page.setViewport({width:840,height:1250,deviceScaleFactor:1.5});
      const capture = async (id, name) => {
        const field = await page.waitForSelector(id);
        const form = await field.evaluateHandle(el => el.closest("form"));
        await form.screenshot({path:folder+name+".png"});
      };
      await click("Connect WooCommerce");
      await capture("#wc-secret","woocommerce");
      await click("Cancel");
      await press("I have a developer");
      await page.waitForSelector('a[download="ezpos-api-reference.pdf"]');
      await click("Create sandbox key");
      await capture("#api-key-name","sandbox");
      return;
    }
    await page.setViewport({width:360,height:780});
    await press("Guided setup");
    await has("Setup checklist");
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
    await page.click('#guided-setup input[type=checkbox]');
    await has("Review business mode");
    assert.equal(await page.evaluate(()=>window.changes.length),0);
    await page.click('#guided-setup input[type=checkbox]');
    await click("Enter store details");
    await page.waitForSelector("#wc-secret");
    await click("Cancel");
    await page.select('#guided-setup select',"api");
    await click("Set up sandbox");
    await has("Issue sandbox key");
    await click("Cancel");
    await press("Guided setup");
    // Move focus before the scheduled panel scroll runs, as a fast keyboard user can.
    const retained = await page.evaluate(async () => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const tab = buttons.find((b) => b.innerText.includes("WooCommerce & websites"));
      const mode = buttons.find((b) => b.innerText.includes("Online only"));
      tab.focus();
      tab.click();
      mode.focus();
      await new Promise(requestAnimationFrame);
      return document.activeElement === mode;
    });
    assert.equal(retained,true,"Opening setup should preserve subsequent keyboard focus");
    await page.keyboard.press("Enter");
    await has("Confirm change");
    assert.equal(await page.evaluate(() => window.changes.length), 0);
    assert(
      await page.evaluate(
        () =>
          Array.from(document.querySelectorAll("button")).find((b) => b.innerText === "Confirm change")
            .disabled,
      ),
    );
    await page.click("input[type=checkbox]");
    await click("Confirm change");
    await page.waitForFunction(
      () =>
        window.changes.length === 1 &&
        document.querySelector("button[aria-pressed=true]").innerText.includes("Online only") &&
        !document.body.innerText.includes("Confirm change"),
    );
    assert.deepEqual(await page.evaluate(() => window.changes[0]), {
      mode: "online_only",
      revision: "omnichannel-rev",
      devicesSynced: true,
    });
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("button")).some(
        (b) => b.innerText === "Connect WooCommerce" && !b.disabled,
      ),
    );
    await click("Connect WooCommerce");
    await page.waitForSelector("#wc-secret").catch(async (err) => {
      throw err;
    });
    await page.type("#wc-secret", "temporary-test-value");
    await page.type('input[name="name"]',"Test shop");
    await page.type('input[name="url"]',"https://test.example/shop");
    await page.type('input[name="key"]',"test-merchant-key");
    const confirmation = new Promise(resolve=>page.once("dialog",async dialog=>{
      const prompt=dialog.message();
      await dialog.dismiss();
      resolve(prompt);
    }));
    await click("Verify and connect");
    const prompt=await confirmation;
    assert.match(prompt,/Test shop · https:\/\/test.example\/shop/);
    assert.match(prompt,/Dhaka \(#1\)/);
    assert.doesNotMatch(prompt,/temporary-test-value|test-merchant-key/);
    await click("Cancel");
    await page.waitForSelector("#wc-secret", { hidden: true });
    assert.equal(await page.$("#wc-secret"), null);
    assert.equal(await page.evaluate(()=>window.connectionAttempt), undefined);
    await click("Connect WooCommerce");
    await page.waitForSelector("#wc-secret");
    await page.type('input[name="name"]',"Test shop");
    await page.type('input[name="url"]',"https://test.example/shop");
    await page.type('input[name="key"]',"test-merchant-key");
    await page.type("#wc-secret","temporary-test-value");
    page.once("dialog",dialog=>dialog.accept());
    await click("Verify and connect");
    await has("Result still unknown");
    await has("Reference ");
    assert.equal(await page.evaluate(()=>window.connectionWrites),1);
    assert.deepEqual(await page.evaluate(()=>window.connectionAttempt), {
      locationId:1, url:"https://test.example/shop", supplied:true, cleared:true
    });
    await page.waitForSelector("#wc-secret",{hidden:true});
    await press("I have a developer");
    await page.waitForSelector('a[download="ezpos-api-reference.pdf"]');
    await has("Create API key · Live");
    async function issue() {
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("button")).some(
          (b) => b.innerText === "Create API key · Live" && !b.disabled,
        ),
      );
      await click("Create API key · Live");
      await page.waitForSelector("#api-key-name");
      await page.type("#api-key-name", "My website");
      await page.type("input[name=domain]", "shop.example.com");
      await click("Issue live key");
      assert(await page.evaluate(() => !document.querySelector("form").checkValidity()));
      await page.click("input[required][type=checkbox]");
      await click("Issue live key");
      await has("sensitive-value");
    }
    await issue();
    assert.deepEqual(await page.evaluate(() => window.live[0]), {
      name: "My website",
      scopes: ["products:read", "inventory:read"],
      expiresInDays: 90,
      allowedDomains: ["shop.example.com"],
      acknowledgeLiveData: true,
    });
    await click("Dismiss secret");
    await page.waitForFunction(() => !document.body.innerText.includes("sensitive-value"));
    await issue();
    await page.evaluate(() => {
      window.tenant = 3;
      window.stores = [{ id: 3, name: "Uttara", trend:[{day:"2026-12-13",ok:9,failed:1}],incidents:[{id:93,kind:"order_review",at:"2026-12-13T01:00:00Z",message:"restricted details"}], operations:{failed:2,queued:1,running:0,delayed:1,orders:1},changes:[{id:53,action:"integration.retry",actor:42,at:"2026-12-13T01:00:00Z"}], status: "paused", locationId: 1, nightly:{day:"2026-12-13",status:"review",summary:{issues:1,counts:{stock:1},examples:[{problem:"stock",id:421}]}} }];
      window.redraw();
    });
    await has("Dhaka Market 3");
    await has("Store operations");
    await has("Stores needing attention · 1");
    await page.evaluate(()=>{
      Array.from(document.querySelectorAll("summary")).find(el=>el.innerText.includes("Sync history")).click();
      URL.createObjectURL=blob=>{blob.text().then(t=>window.diagnostic=t);return "blob:test"};
      HTMLAnchorElement.prototype.click=function(){};
    });
    await has("Order review · #93");
    await require("./channel-accessibility.cjs")(page,"Mobile store history");
    await page.evaluate(()=>Array.from(document.querySelectorAll("button")).find(b=>b.innerText.includes("Download diagnostics")).focus());
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>window.diagnostic);
    const report=await page.evaluate(()=>window.diagnostic);
    assert(!/restricted details|Uttara|actor|secret|message/.test(report));
    assert.equal(JSON.parse(report).daily[0].ok,9);
    await page.evaluate(()=>{window.failed=2;document.dispatchEvent(new Event("visibilitychange"))});
    await has("Update failed");
    await page.waitForFunction(()=>Array.from(document.querySelectorAll("button")).some(b=>b.innerText.includes("Download diagnostics")&&b.disabled));
    await page.evaluate(()=>{window.failed=false;window.stores[0].operations.queued=9;document.dispatchEvent(new Event("visibilitychange"))});
    await has("Waiting · 9");
    await page.evaluate(()=>{
      const selector=Array.from(document.querySelectorAll("select")).find(s=>s.innerText.includes("Payments only"));
      selector.value="payment";selector.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await page.waitForFunction(()=>!document.body.innerText.includes("Stores needing attention"));

    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=360));
    await click("Payments · 0");
    await has("No matching alerts");
    await click("Inventory · 1");
    await has("Failed in 24h · 2");
    await has("Unlinked orders · 1");
    await click("Investigate · #3");
    await page.waitForFunction(()=>document.activeElement.id==="connection-3");
    await page.evaluate(()=>Array.from(document.querySelectorAll("summary")).find(el=>el.innerText.includes("Recent changes")).click());
    await has("Retried a sync task");
    await has("User #42");
    assert(
      !(await page.evaluate(() => document.getElementById("root").innerHTML)).includes(
        "sensitive-value",
      ),
    );
    await press("I need a website");
    await has("Open online store");
    assert.equal(
      await page.$eval("a[href='/account/online-store']", (a) => a.pathname),
      "/account/online-store",
    );
    await press("WooCommerce & websites");
    await has("Disconnect");
    await has("Needs review (1)");
    await page.evaluate(()=>Array.from(document.querySelectorAll("summary")).find(el=>el.innerText.includes("Nightly check")).click());
    await has("Stock differs · variant");
    await has("#421");
    await has("Compare the store variation");
    await page.evaluate(()=>{
      window.stores[0].nightly.summary={issues:3,counts:{gateway_amount:1,gateway_settlement:1,refund_settlement:1},examples:[{problem:"refund_settlement",id:422}]};
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await has("Gateway amount or currency differs");
    await has("Check refund statement");
    await has("Match the order, reference and gross amount");
    await has("#422");
    await has("Stores with payment alerts · 1");
    await page.evaluate(()=>{ window.stores[0].nightly.currentCycle=false; });
    await click("Refresh");
    await has("Previous check");
    await page.evaluate(()=>{
      const summary=Array.from(document.querySelectorAll("summary")).find(el=>el.innerText.includes("Previous check"));
      if(!summary.parentElement.open) summary.click();
    });
    await has("No result for this connection");
    await press("Check sync activity");
    await has("Activity unavailable");
    await page.evaluate(()=>{window.logRows=[{id:1,jobType:"refund_review",status:"error",direction:"webhook",message:"Review required",createdAt:"2026-12-11T00:00:00Z"}]});
    await press("Check sync activity");
    await has("Refund review");
    await has("Avoid a duplicate payment or refund");
    await page.evaluate(()=>{window.bn=true;window.redraw()});
    await has("রিফান্ড যাচাই");
    await has("একই টাকা দুবার");
    await require("./channel-accessibility.cjs")(page,"Bangla store review");
    await page.evaluate(()=>{window.bn=false;window.redraw()});
    await has("Refund review");
    await press("Physical shop only");
    await has("Resolve before switching");
    assert(
      await page.evaluate(
        () =>
          Array.from(document.querySelectorAll("button")).find((b) => b.innerText === "Confirm change")
            .disabled,
      ),
    );
    await click("Hosted stores");
    await has("Open online store");
    await click("Connected stores");
    await has("Disconnect");
    await click("Cancel");
    await page.evaluate(() => {
      window.bn = true;
      window.redraw();
    });
    await has("বিক্রির ধরন");
    await has("স্টোর পরিচালনা");
    await press("ধাপে ধাপে সেটআপ");
    await has("সেটআপ তালিকা");
    await page.setViewport({ width: 360, height: 780 });
    await require("./channel-accessibility.cjs")(page,"Bangla guided setup");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= 360));
    await press("ধাপে ধাপে সেটআপ");
    await page.setViewport({ width: 1000, height: 960 });
    await page.evaluate(() => {
      window.bn = false;
      window.redraw();
    });
    await has("Business mode");
    await page.evaluate(() => {
      window.tenant = 4;
      window.stores = [];
      window.redraw();
    });
    await has("Dhaka Market 4");
    const labels = {
      online_only: "Online only",
      physical_only: "Physical shop only",
      omnichannel: "Physical + online",
    };
    for (const target of [
      "physical_only",
      "online_only",
      "omnichannel",
      "physical_only",
      "omnichannel",
    ]) {
      await press(labels[target]);
      await has("Confirm change");
      if (target === "online_only") await page.click("input[type=checkbox]");
      await click("Confirm change");
      await page.waitForFunction(
        (label) =>
          document.querySelector("button[aria-pressed=true]").innerText.includes(label) &&
          !document.body.innerText.includes("Confirm change"),
        {},
        labels[target],
      );
    }
    assert.deepEqual(await page.evaluate(() => window.changes.map((c) => [c.revision, c.mode])), [
      ["omnichannel-rev", "online_only"],
      ["online_only-rev", "physical_only"],
      ["physical_only-rev", "online_only"],
      ["online_only-rev", "omnichannel"],
      ["omnichannel-rev", "physical_only"],
      ["physical_only-rev", "omnichannel"],
    ]);
    await page.evaluate(() => window.scrollTo(0, 0));
    if (process.env.CHECK_SCREENSHOT) await page.screenshot({ path: process.env.CHECK_SCREENSHOT });
    console.log(
      "Passed EN + BN · 360px · expired session · partial failure · cancel · review · key scopes/ack · dismissal · tenant switch · logs · paused store",
    );
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
