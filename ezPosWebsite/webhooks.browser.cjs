const { build } = require("esbuild");
const puppeteer = require("../ezPosBackend/node_modules/puppeteer");
const assert = require("node:assert/strict");
(async () => {
  const built = await build({
    stdin: {
      contents: `
import {createRoot} from "react-dom/client";
import {Explorer} from "./src/app/developers/webhooks/explorer";
import {WebhooksCenter} from "./src/components/account/webhooks-center";
window.tenant=1;window.expired=true;window.restricted=false;window.hooks=[];window.deliveries=[];
window.fetch=async(input,init={})=>{
 const url=new URL(input);
 const path=url.pathname;
 const ok=(data)=>Response.json({success:true,data});
 if(window.expired)return Response.json({success:false,message:"Sign in again"},{status:401});
 if(path.endsWith("/operations"))return Response.json({success:true,operations:{channels:{businessId:window.tenant,impact:{name:"Test business"},quotas:{webhooks:{used:window.hooks.length,max:8}},sharedKeys:true,webhookAccess:window.restricted?["view"]:["view","history","edit","create","test","rotate","archive","audit","replay"],blocked:{webhooks:null},sources:[{id:3,name:"Main"}],webhookSites:[]}}});
 if(path.endsWith("/performance"))return ok([{total:0,worker:true,failed:0,delivered:0}]);
 if(path.endsWith("/activity"))return ok([]);
 if(path.endsWith("/deliveries"))return ok(window.deliveries);
 if(path.endsWith("/settings")){window.hooks[0].status="active";return ok({})}
 if(path.endsWith("/test")){
 window.hooks[0].verifiedAt=new Date().toISOString();
 window.deliveries=[{id:54,event:"order.created",status:"delivered",test:true,createdAt:new Date(),attempts:1,responseStatus:204}];return ok({deliveryId:54})}
 if(path.endsWith("/webhooks")&&init.method==="POST"){
 const body=JSON.parse(init.body);
 window.hooks=[{id:1,...body,status:"verifying",revision:1,keyVersion:1,counts:{delivered:0,failed:0,pending:0,last:null}}];
 return ok({id:1,secret:"fictional-once-only"})
 }
 if(path.endsWith("/webhooks"))return ok(window.hooks);
 throw Error(path)
};
const root=createRoot(document.getElementById("root"));
window.explore=()=>root.render(<Explorer code={{"node.mjs":"sample"}}/>);
window.redraw=()=>root.render(<WebhooksCenter/>);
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
    await page.goto("http://localhost:3001/account/webhooks");
    const fs = require("fs");
    const tw = require("tailwindcss");
    const css = fs.readFileSync(require.resolve("tailwindcss/index.css"), "utf8");
    const src =
      fs
        .readdirSync("src/components/account/")
        .filter((x) => x.startsWith("webhook"))
        .map((x) => fs.readFileSync("src/components/account/" + x, "utf8"))
        .join(" ") +
      " " +
      fs.readFileSync("src/app/developers/webhooks/explorer.tsx", "utf8");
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
    const audit = require("./channel-accessibility.cjs");
    const fits = async () =>
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "mobile overflow",
      );
    await page.setViewport({ width: 360, height: 780 });
    await has("Sign in again");
    await page.evaluate(() => {
      window.expired = false;
    });
    await click("Retry");
    await has("Connect your first website");
    assert(await page.$('a[download="ezpos-webhooks.pdf"]'));
    await fits();
    await audit(page, "Empty");
    await click("Add endpoint");
    await has("Commercial website");
    await click("Commercial website");
    await has("HTTPS URL");
    await page.type('input[maxlength="100"]', "Demo");
    await page.type('input[type="url"]', "https://example.test/" + "x".repeat(200));
    await audit(page, "Destination");
    await fits();
    await click("Next");
    await has("order.created");
    await fits();
    await click("Next");
    await has("Create and show secret");
    await click("Create and show secret");
    await has("fictional-once-only");
    await click("I saved it");
    await has("Send test event");
    assert(!(await page.evaluate(() => document.body.innerText.includes("fictional-once-only"))));
    await click("Send test event");
    await has("Activate endpoint");
    await click("Activate endpoint");
    await has("Pause");
    await has("HTTP 204");
    await fits();
    await audit(page, "Active endpoint");
    await click("Event catalog");
    await has("inventory.updated");
    await page.type('[aria-label="Find event"]', "order.created");
    await page.keyboard.press("Tab");
    await page.setViewport({ width: 1280, height: 900 });
    await audit(page, "Desktop catalog");
    await page.setViewport({ width: 360, height: 780 });
    await page.evaluate(() => {
      window.tenant = 2;
      window.bn = true;
      window.redraw();
    });
    await has("ডেলিভারি ইতিহাস");
    await fits();
    await audit(page, "Bangla endpoint");
    await page.evaluate(() => {
      window.restricted = true;
      window.tenant = 3;
      window.bn = false;
      window.redraw();
    });
    await has("No recent live success");
    assert(
      !(await page.evaluate(() =>
        /Add endpoint|Signing keys|Send test event|Delivery history/.test(document.body.innerText),
      )),
    );
    await page.evaluate(() => window.explore());
    await has("Run simulation");
    await click("Run simulation");
    await has("Sample accepted");
    await page.select('[aria-label="Scenario"]', "Invalid signature");
    await click("Run simulation");
    await has("Rejected signature");
    await page.select('[aria-label="Scenario"]', "Duplicate");
    await click("Run simulation");
    await has("Duplicate ignored");
    await page.select('[aria-label="Scenario"]', "Out of order");
    await click("Run simulation");
    await has("Stale version ignored");
    await fits();
    await audit(page, "Explorer");
    console.log(
      "Passed EN and BN, desktop and mobile, expired session, guided setup, restricted user and tenant switch",
    );
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
