// Test a running, local website using a clean browser profile and real files.
const puppeteer = require("../ezPosBackend/node_modules/puppeteer");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const edition = require("./public/documentation/manifest.json");
const origin = new URL(process.env.DOCS_TEST_URL || "http://127.0.0.1:3301");
assert(["127.0.0.1", "localhost"].includes(origin.hostname));
const link = (p) => new URL(p, origin).href;
const downloads = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "doc-test-"));
const latest = "/documentation/latest/";

async function checkDownloads(page) {
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  for (const g of edition.guides) {
    const target = latest + g.file;
    const res = await fetch(link(target));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/pdf/);
    const result = Buffer.from(await res.arrayBuffer());
    assert.equal(createHash("sha256").update(result).digest("hex"), g.sha256);
    const segment = await fetch(link(target), { headers: { Range: "bytes=0-4" } });
    assert.equal(segment.status, 206);
    assert.equal(await segment.text(), "%PDF-");
    const preview = "/documentation/" + edition.version + "/" + g.file;
    assert(await page.$('a[target="_blank"][href="' + preview + '"]'));
    assert.deepEqual(Buffer.from(await (await fetch(link(preview))).arrayBuffer()), result);
    await page.click('a[download][href="' + target + '"]');
    const file = path.join(downloads, g.file);
    for (let i = 0; i < 80 && !fs.existsSync(file); i++)
      await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(fs.readFileSync(file), result);
    console.log("Download and preview OK", g.file);
  }
}

async function main() {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setRequestInterception(true);
    let fail = false;
    page.on("request", (req) => {
      if (req.url().startsWith("http") && new URL(req.url()).origin !== origin.origin)
        return req.abort();
      if (fail && req.url().includes(latest)) return req.respond({ status: 503, body: "Offline" });
      return req.continue();
    });
    await browser
      .defaultBrowserContext()
      .overridePermissions(origin.origin, [
        "clipboard-read",
        "clipboard-write",
        "clipboard-sanitized-write",
      ]);
    await page.setViewport({ width: 1250, height: 920 });
    await page.goto(link("/developers"), { waitUntil: "networkidle2" });
    await page.waitForSelector("#library");
    if (process.env.DOCS_SCREEN) await page.screenshot({ path: process.env.DOCS_SCREEN + ".png" });
    await page.bringToFront();
    await page.click("#library button");
    await page
      .waitForFunction(
        () => document.querySelector("#library [role=status]").textContent.length > 0,
        { timeout: 5000 },
      )
      .catch(async (e) => {
        console.log(
          errors,
          await page.evaluate(() => document.querySelector("#library [role=status]").outerHTML),
        );
        throw e;
      });

    await page.waitForFunction(() => document.body.innerText.includes("PDF link copied"));
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      link(latest + edition.guides[0].file),
    );
    const search = "#library input";
    for (const q of ["409", "inventory.updated", "/api/v2/storefront/split", "WooCommerce"]) {
      await page.type(search, q);
      await page.waitForSelector('#library a[href*="#page="]');
      const dest = await page.$eval('#library a[href*="#page="]', (a) => a.hash);
      const hit = edition.index.find((t) =>
        (t.title + " " + t.terms + " " + t.group).toLowerCase().includes(q.toLowerCase()),
      );
      assert.equal(dest, "#page=" + hit.page);
      await page.keyboard.press("Escape");
    }
    await page.type(search, "abcdefg-no-match");
    await page.waitForFunction(() => document.body.innerText.includes("No matching chapter"));
    await page.keyboard.press("Escape");

    const check = async () => {
      await page.waitForSelector("#library");
      await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
      const results = await page.evaluate(async () =>
        (
          await window.axe.run("#library", {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
          })
        ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
      );
      assert.deepEqual(results, []);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "Horizontal overflow",
      );
    };
    await check();
    await page.setViewport({ width: 360, height: 800, isMobile: true, hasTouch: true });
    await page.waitForNetworkIdle();
    await page.evaluate(() => scrollTo(0, 0));
    await check();
    if (process.env.DOCS_SCREEN)
      await page.screenshot({ path: process.env.DOCS_SCREEN + "-mobile.png" });
    await checkDownloads(page);
    fail = true;
    await page.setCacheEnabled(false);
    await page.click('a[download="ezpos-complete-guide.pdf"]');
    await page.waitForFunction(() => document.body.innerText.includes("Download unavailable"));
    fail = false;
    await page.goto(link("/developers/webhooks"), { waitUntil: "networkidle2" });
    await page.waitForSelector('a[download="ezpos-webhooks.pdf"]');
    assert.deepEqual(errors, []);
    console.log(
      "Search, copy link, fallback, webhook, mobile and library accessibility checks passed.",
    );
  } finally {
    await browser.close();
    fs.rmSync(downloads, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
