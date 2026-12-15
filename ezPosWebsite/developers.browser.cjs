const { build } = require("esbuild");
const puppeteer = require("../ezPosBackend/node_modules/puppeteer");
const assert = require("node:assert/strict");
(async () => {
  const compiled = await build({
    stdin: {
      contents: `import {createRoot} from "react-dom/client";
import {ApiExplorer} from "./src/app/developers/api-explorer";
import {StorefrontPlayground} from "./src/app/developers/storefront-playground";
createRoot(document.getElementById("root")).render(<><ApiExplorer/><StorefrontPlayground/></>)`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    jsx: "automatic",
    bundle: true,
    write: false,
    platform: "browser",
  });
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const network = [];
    await page.setRequestInterception(true);
    page.on("request", (r) => {
      network.push(r.url());
      r.abort();
    });
    await page.setViewport({ width: 360, height: 780 });
    await page.setContent(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>',
    );
    const fs = require("node:fs");
    const tw = require("tailwindcss");
    const css = await tw.compile(fs.readFileSync(require.resolve("tailwindcss/index.css"), "utf8"));
    const styles = ["api-explorer", "storefront-playground"]
      .map((name) => fs.readFileSync("src/app/developers/" + name + ".tsx", "utf8"))
      .join(" ");
    await page.addStyleTag({ content: css.build(styles.split(/[\s"{}()]+/)) });
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (x) => (window.copied = x) },
      }),
    );
    await page.addScriptTag({ content: compiled.outputFiles[0].text });
    page.setDefaultTimeout(5000);
    await page.waitForSelector("#explorer select");
    const buttons = async (t) =>
      page.evaluate(
        (word) =>
          Array.from(document.querySelectorAll("button"))
            .find((e) => e.innerText === word)
            .click(),
        t,
      );
    const has = async (t) =>
      page.waitForFunction((word) => document.body.innerText.includes(word), {}, t);
    const count = await page.$$eval("#explorer option", (a) => a.length);
    assert.equal(count, 22);
    await require("./channel-accessibility.cjs")(page,"API explorer");
    for (let i = 0; i < count; i++) {
      await page.select("#explorer select", String(i));
      for (const lang of ["Node.js", "Next.js", "PHP", "Laravel"]) {
        await buttons(lang);
        await buttons("Copy " + lang);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 360));
        assert.ok(
          await page.evaluate(
            () =>
              window.copied === document.querySelector("#explorer pre").innerText &&
              window.copied.includes("/storefront/") &&
              window.copied.includes("X-Ezpos-Environment"),
          ),
        );
      }
    }
    await buttons("Submit demo order");
    await has("Available · 8 / 10");
    await buttons("Retry demo-order-01");
    await has('"duplicated": true');
    await page.select("section:not(#explorer) select", "3");
    await buttons("Retry demo-order-01");
    await has('"status": 409');
    await has("Available · 8 / 10");
    await buttons("Reset simulation");
    await has("Available · 10 / 10");
    assert.deepEqual(errors, []);
    assert.deepEqual(network, []);
    console.log(
      "Passed 88 snippet previews and clipboard copies, simulation, retry, conflict and reset without network access.",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
