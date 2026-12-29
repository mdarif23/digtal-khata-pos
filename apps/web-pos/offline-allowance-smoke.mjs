// Local IndexedDB race using the production outbox + allowance modules.
// Only the remote grant response and the signed-in terminal are fixtures.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/features/pos/offline/allocations.ts"; export * from "./src/features/pos/offline/db.ts"; export { useOfflineStore } from "./src/features/pos/offline/offlineStore.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true, format: "iife", globalName: "offline", write: false,
  define: { "import.meta.env.VITE_API_URL": JSON.stringify("/api") },
  plugins: [{
    name: "fixture",
    setup(b) {
      b.onResolve({ filter: /\/(prepared-catalog|useSalesStore|batchSnapshots|catalog|resume)\.js$/ }, () => ({ path: "empty", namespace: "empty" }));
      b.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: `
        export const readPreparedProducts = () => [], forgetResume = () => {}, refreshStockAfterTransaction = () => {},
          cacheVariantBatches = () => {}, fetchBatchSnapshots = () => [];
      ` }));
      b.onResolve({ filter: /api\/axios\.js$/ }, () => ({ path: "fixture", namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        export function getBoundTerminalId() { return 4; }
        export function getActiveLocationId() { return 2; }
        export function onStoreServer() { return false; }
        export const bootstrapSession = async () => {}, isOfflineFallbackActive = () => false, publicApi = {};
        export default { get: async () => ({data:{data:{ready:true,canSell:true,business:7,location:2,user:5}}}),
          post: async (_, body) => {
          if (body.releaseExpiredOnly) {
            (window.checks ??= []).push(body);
            return {data:{data:{released:1}}};
          }
          window.lastCheckpoint = {id:body.browserCacheId, through:body.drainedThrough};
          (window.calls ??= []).push(body.variantIds.length);
          if (window.fail && body.variantIds.includes(2001)) throw new Error("interrupted");
          const requested = new Set(body.variantIds);
          const rows = window.large
            ? body.variantIds.map(variantId => ({ ...window.grants[0], variantId }))
            : window.grants.filter(g => requested.has(g.variantId));
          return { data: { data: window.badResponse ?? rows } };
        } };
      ` }));
    },
  }],
});
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  await context.route("**/*", r => r.fulfill({ contentType: "text/html", body: "<title>Offline fixture</title>" }));
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of pages) {
    await page.goto("http://localhost:5173/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      offline.bindSessionScope(5, 7);
      offline.bindOutboxScope(2, 4);
      window.grants = [{ variantId: 12, policy: "allocated", allocatedQty: 3, consumedQty: 0, remainingQty: 3,
        expiresAt: new Date(Date.now() + 60000).toISOString() }];
      window.sell = id => offline.reserveOfflineSale({
        destination: location.origin + "/api",
        scope: offline.registerScope("outbox"), clientSaleId: id, kind: "sale", status: "pending", recordedAt: new Date().toISOString(),
      }, [{ variantId: 12, baseQty: 1 }, { variantId: 12, baseQty: 2 }]);
    });
  }
  const [page] = pages;
  await page.evaluate(() => offline.prepareOffline([12]));
  const original = await page.evaluate(() => window.lastCheckpoint);
  assert.ok(original.id && original.through > 0);
  const results = await Promise.allSettled(pages.map((p, i) => p.evaluate(id => window.sell(id), "sale-" + i)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /allowance exceeded/);
  const evidence = await page.evaluate(async () => {
    await offline.prepareOffline([12]);
    const rows = await offline.listOutbox();
    const [grant] = await offline.getGrants();
    const replay = await window.sell(rows[0].clientSaleId).then(() => false, e => /already recorded/.test(e.message));
    offline.bindOutboxScope(2, 6);
    return [rows.length, grant.remainingQty, replay, (await offline.listOutbox()).length, (await offline.getGrants()).length];
  });
  assert.deepEqual(evidence, [1, 0, true, 0, 0]);
  const blocked = await page.evaluate(() => window.lastCheckpoint);
  assert.equal(blocked.id,original.id);
  assert.equal(blocked.through,undefined);
  await pages[1].evaluate(() => offline.releaseExpiredReservations());
  assert.equal(await pages[1].evaluate(() => window.checks?.length ?? 0), 0);
  console.log("PASS two tabs, one sale, three base units debited, refresh and duplicate blocked, other terminal isolated");
  const restored = pages[1];
  await restored.reload();
  await restored.addScriptTag({ content: bundle.outputFiles[0].text });
  await context.setOffline(true);
  const afterReload = await restored.evaluate(async () => {
    offline.bindSessionScope(5, 7);
    offline.bindOutboxScope(2, 4);
    const pending = await offline.listOutbox();
    const [grant] = await offline.getGrants();
    offline.bindOutboxScope(2, 7);
    return [navigator.onLine, pending.length, pending[0]?.status, grant.remainingQty, (await offline.listOutbox()).length];
  });
  await context.setOffline(false);
  assert.deepEqual(afterReload, [false, 1, "pending", 0, 0]);
  console.log("PASS offline after reload retains the pending sale and spent grant on its original terminal");
  const drain = await restored.evaluate(async () => {
    offline.bindOutboxScope(2, 4);
    window.grants = [{variantId:12,policy:"allocated",allocatedQty:3,consumedQty:0,remainingQty:3,
      expiresAt:new Date(Date.now()+60_000).toISOString()}];
    const [row] = await offline.listOutbox();
    await offline.idbPut(offline.STORE_OUTBOX,{...row,status:"failed"});
    await offline.releaseExpiredReservations();
    if (window.checks?.length) throw Error("A failed payment must block release");
    await offline.prepareOffline([12]);
    const failed = window.lastCheckpoint;
    await offline.idbPut(offline.STORE_OUTBOX,{...row,status:"synced"});
    await offline.prepareOffline([12]);
    const clean = window.lastCheckpoint;
    const real = Date.now;
    try {
      Date.now = () => real()+120_000;
      window.fail = true;
      await offline.prepareOffline([2001]).catch(() => {});
      Date.now = real;
      const refused = await offline.reserveOfflineSale({
        destination:location.origin+"/api",scope:offline.registerScope("outbox"),
        clientSaleId:"clock-reset",kind:"sale",status:"pending",recordedAt:new Date().toISOString(),
      },[{variantId:12,baseQty:1}]).then(()=>false,e=>/Reconnect/.test(e.message));
      return {failed,clean,refused};
    } finally { Date.now = real; }
  });
  assert.equal(drain.failed.through,undefined);
  assert.equal(drain.clean.id,original.id);
  assert.ok(drain.clean.through >= original.through && drain.refused);
  assert.equal(await restored.evaluate(async () => (await offline.getGrants()).length), 0);
  console.log("PASS queue drain survives reload, withholds failed sales and blocks clock rollback after a lost response");
  const emptyCatalog = await context.newPage();
  await emptyCatalog.goto("http://localhost:5173/");
  await emptyCatalog.addScriptTag({content:bundle.outputFiles[0].text});
  await emptyCatalog.evaluate(() => {
    offline.bindSessionScope(5,7);
    offline.bindOutboxScope(2,4);
    offline.useOfflineStore.getState().startWatchers();
  });
  await emptyCatalog.waitForFunction(() => window.checks?.length === 1, null, {timeout:5000});
  const [request] = await emptyCatalog.evaluate(() => window.checks);
  assert.deepEqual(request.variantIds, []);
  assert.equal(request.browserCacheId, original.id);
  assert.ok(request.requestedOnly && request.releaseExpiredOnly && request.drainedThrough >= drain.clean.through);
  await emptyCatalog.close();
  console.log("PASS signed-in heartbeat checks expired reservations with an empty catalog after outbox recovery");
  const invalid = await page.evaluate(() => {
    const grant = window.grants[0];
    const attempt = (g, baseQty) => {
      try { offline.debitGrants(g, [{ variantId: 12, baseQty }]); return true; }
      catch { return false; }
    };
    return [attempt([], 1), attempt([{ ...grant, expiresAt: "invalid" }], 1),
      attempt([{ ...grant, expiresAt: "2001-01-01" }], 1), attempt([{ ...grant, policy: "blocked" }], 1),
      attempt([{ ...grant, policy: "open" }], 4), attempt([grant], NaN), attempt([grant], 0), attempt([grant], 0.5)];
  });
  assert.deepEqual(invalid, [false, false, false, false, false, false, false, true]);
  console.log("PASS missing, invalid, expired, blocked, open overage, invalid quantities and fractional stock");
  const paging = await page.evaluate(async () => {
    window.calls = [];
    window.grants = Array.from({ length: 4001 }, (_, i) => ({ ...window.grants[0], variantId: i + 1, expiresAt:new Date(Date.now()+600000).toISOString() }));
    const ids = window.grants.map(g => g.variantId);
    await offline.prepareOffline(ids);
    window.fail = true;
    window.grants = [];
    const interrupted = await offline.prepareOffline(ids).then(() => false, e => e.message === "interrupted");
    const count = (await offline.getGrants()).length;
    offline.bindOutboxScope(3, 6);
    const other = (await offline.getGrants()).length;
    offline.bindOutboxScope(2, 6);
    return [window.calls, interrupted, count, other];
  });
  assert.deepEqual(paging, [[2000, 2000, 1, 2000, 2000], true, 4001, 0]);
  console.log("PASS 4001 grants in three requests, interrupted refresh preserved snapshot, branch isolated");
  const large = await page.evaluate(async () => {
    window.calls = [];
    window.fail = false;
    window.large = true;
    window.grants = [{ variantId: 12, policy: "allocated", allocatedQty: 3, consumedQty: 0, remainingQty: 3,
      expiresAt: new Date(Date.now() + 600000).toISOString() }];
    const started = performance.now();
    const count = (await offline.prepareOffline(Array.from({ length: 187501 }, (_, i) => i + 1))).length;
    const ready = performance.now();
    const g = window.grants[0];
    const attempts = [];
    for (const bad of [[g, g], [{ ...g, variantId: 99 }], [{ ...g, remainingQty: 99 }], [{ ...g, expiresAt: "bad" }]]) {
      window.badResponse = bad;
      attempts.push(await offline.prepareOffline([12]).then(() => false, () => true));
    }
    window.badResponse = null;
    const sale = performance.now();
    await offline.reserveOfflineSale({
      destination: location.origin + "/api",
      scope: offline.registerScope("outbox"), clientSaleId: "large", kind: "sale", status: "pending", recordedAt: new Date().toISOString(),
    }, [12, 268, 187501].map(variantId => ({ variantId, baseQty: 2 })));
    const committed = performance.now();
    const balances = [];
    for (const id of [12, 268, 187501, 524]) balances.push((await offline.getGrants(id))[0]?.remainingQty);
    return { count, calls: window.calls.length - attempts.length, attempts, balances,
      refreshMs: Math.round(ready-started), debitMs: Math.round(committed-sale) };
  });
  assert.equal(large.count, 187501);
  assert.equal(large.calls, 94);
  assert.deepEqual(large.attempts, [true, true, true, true]);
  assert.deepEqual(large.balances, [1, 1, 1, 3]);
  console.log("PASS large download, invalid response rejection and atomic multi-bucket debit", JSON.stringify(large));
  await page.close();
  await context.setOffline(true);
  const reopened = await restored.evaluate(async () => {
    offline.bindOutboxScope(2, 6);
    const rows = await offline.listOutbox();
    const grant = (await offline.getGrants(187501))[0];
    await offline.clearGrants();
    const emptied = (await offline.getGrants()).length;
    offline.bindOutboxScope(3, 8);
    return [navigator.onLine, rows[0]?.clientSaleId, grant.remainingQty, emptied, (await offline.listOutbox()).length];
  });
  assert.deepEqual(reopened, [false, "large", 1, 0, 0]);
  console.log("PASS closed selling tab, offline recovery on original register, grant clearing and device handover");
  await context.setOffline(false);
  const recovered = await restored.evaluate(async () => {
    const key = crypto.randomUUID();
    // Seed the historical unscoped format directly. Current writes require a register.
    await offline.idbPut(offline.STORE_OUTBOX, { clientSaleId: key, status: "pending", recordedAt: new Date().toISOString(),
      payload: { idempotencyKey: key, businessId: 7, terminalId: 8, locationId: 3 }, summary: { total: 120 } });
    const attempt = amount => offline.recoverLegacySale(key, amount).then(() => true, () => false);
    const hidden = [(await offline.listOutbox()).length, !!await offline.getOutboxEntry(key), await offline.legacyPendingCount()];
    offline.bindSessionScope(5, 8);
    const foreign = await attempt(120);
    offline.bindSessionScope(5, 7);
    const wrong = await attempt(119);
    const found = await attempt(120);
    return [...hidden, foreign, wrong, found, await attempt(120), (await offline.getOutboxEntry(key)).status,
      await offline.legacyPendingCount()];
  });
  assert.deepEqual(recovered, [0, false, 1, false, false, true, false, "failed", 0]);
  console.log("PASS legacy quarantine, amount and merchant checks, receipt match, manual retry required");
} finally {
  await browser.close();
}
