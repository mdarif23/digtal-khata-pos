// Run from apps/web-pos with node --test e2e/realtime-stability.mjs.
// No credentials, dev server or database required. Use three HTTP/1.1 origins
// so Chromium must perform a real CORS preflight for the profile request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { chromium } from "@playwright/test";

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return "http://127.0.0.1:" + server.address().port;
}

test("register remounts release streams and leave room for profile preflight", { timeout: 30_000 }, async t => {
  let streams = 0, peak = 0, preflights = 0, tickets = 0;
  const api = await serve(t, async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization,content-type");
    if (req.method === "OPTIONS") {
      if (req.url === "/api/auth/me") preflights++;
      res.writeHead(204).end();
    } else if (req.url === "/api/realtime/ticket") {
      await delay(25);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { ticket: String(++tickets) } }));
    } else if (req.url.startsWith("/api/realtime/stream?")) {
      streams++;
      peak = Math.max(peak, streams);
      res.on("close", () => streams--);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
    } else res.end("ok");
  });
  const bundle = await build({
    entryPoints: ["src/features/pos/offline/realtime.ts"], bundle: true, write: false,
    tsconfig: "tsconfig.app.json", format: "iife", globalName: "realtime",
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"development"' },
  });
  const ui = await serve(t, (_, res) => res.end("<!doctype html><title>POS stream test</title>"));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const portal = await context.newPage();
  await portal.goto(await serve(t, (_, res) => res.end("<!doctype html><title>Sign in</title>")));
  await page.goto(ui);
  await page.evaluate(url => { window.ezposConfig = { apiUrl: url + "/api" }; }, api);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  let visits = 0;
  for (let visit = 1; visit <= 8; visit++) {
    // React StrictMode mounts, cleans up, then remounts before the first
    // asynchronous ticket can arrive. Leaving the POS must release all slots.
    await page.evaluate(() => {
      const register = realtime.useRealtimeStore.getState();
      register.start();
      register.stop();
      register.start();
    });
    try {
      await page.waitForFunction(() => realtime.useRealtimeStore.getState().connected, null, { timeout: 1500 });
    } catch { break; }
    await delay(60);
    await page.evaluate(() => realtime.useRealtimeStore.getState().stop());
    await delay(60);
    visits++;
    t.diagnostic("Register visit " + visit + ", streams after leaving " + streams);
  }
  const health = await fetch(api + "/healthz", { signal: AbortSignal.timeout(1500) });
  const profile = await portal.evaluate(async url => {
    try {
      return (await fetch(url + "/api/auth/me", {
        headers: { Authorization: "Bearer test" }, signal: AbortSignal.timeout(2000),
      })).status;
    } catch (err) { return err.name; }
  }, api);
  t.diagnostic(JSON.stringify({ health: health.status, profile, preflights, streams, peak, tickets }));
  assert.equal(health.status, 200);
  assert.equal(profile, 200);
  assert.equal(preflights, 1);
  assert.equal(streams, 0);
  assert.equal(peak, 1);
  assert.equal(visits, 8);
  assert.ok(tickets >= 8);
});
