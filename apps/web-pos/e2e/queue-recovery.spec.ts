import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import ts from "typescript";

// Exercise the actual IndexedDB adapter in a fresh browser context. No API,
// service worker or live checkout can consume the pending entry during the test.
test("phone queue survives page restart and four independent counter changes", async ({ page }) => {
  const source = readFileSync("src/features/pos/offline/db.ts", "utf8");
  const body = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  await page.route("**/probe/db.js", route => route.fulfill({ contentType: "text/javascript", body }));
  await page.route("**/probe/phone", route => route.fulfill({ contentType: "text/html", body: "<main>Offline till</main>" }));
  await page.goto("/probe/phone");
  const entry = await page.evaluate(async () => {
    const path = "/probe/db.js";
    const db: typeof import("../src/features/pos/offline/db") = await import(path);
    db.bindSessionScope(1, 2);
    db.bindOutboxScope(3, 4);
    const key = crypto.randomUUID();
    const sale = {
      scope: db.registerScope("outbox"), destination: location.origin + "/api",
      clientSaleId: key, status: "pending" as const, offlineOrigin: true,
      payload: { idempotencyKey: key, items: [{ variantId: 1, quantity: 2 }], payments: [{ method: "cash", amount: 24 }] },
      invoiceNumber: null, recordedAt: new Date().toISOString(), syncedAt: null, attempts: 0,
      lastError: null, summary: { total: 24, itemCount: 2, customerName: null },
    };
    await db.putOutboxEntry(sale);
    return sale;
  });
  await page.reload();
  const result = await page.evaluate(async original => {
    const key = original.clientSaleId;
    const path = "/probe/db.js";
    const db: typeof import("../src/features/pos/offline/db") = await import(path);
    const leaks = [];
    const overwritten = [];
    db.bindSessionScope(1, 2);
    db.bindOutboxScope(3, 4);
    const delayed = db.putOutboxEntry({ ...original, attempts: 2 });
    db.bindSessionScope(9, 2);
    try {
      await delayed;
      overwritten.push("delayed");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("register")) throw error;
    }
    for (const [user, business, location, terminal] of [
      [9,2,3,4], [1,9,3,4], [1,2,9,4], [1,2,3,9],
    ] as const) {
      db.bindSessionScope(user, business);
      db.bindOutboxScope(location, terminal);
      if ((await db.listOutbox()).length || await db.getOutboxEntry(key)) leaks.push([user,business,location,terminal]);
      // A delayed update from the prior cashier and a colliding key from the
      // new cashier must both leave the original operation untouched.
      for (const scope of [original.scope, db.registerScope("outbox")]) {
        try {
          await db.putOutboxEntry({ ...original, scope, status: "failed" });
          overwritten.push(scope);
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("register")) throw error;
        }
      }
    }
    db.bindSessionScope(1, 2);
    db.bindOutboxScope(3, 4);
    const sale = await db.getOutboxEntry(key);
    await db.putOutboxEntry({ ...original, attempts: 1 });
    return { leaks, overwritten, sale, attempts: (await db.getOutboxEntry(key))?.attempts };
  }, entry);
  expect(result).toEqual({ leaks: [], overwritten: [], sale: entry, attempts: 1 });
});

test("the IndexedDB sender lease excludes a second tab when Web Locks are unavailable", async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  for (const file of ["db", "sender"]) {
    const source = readFileSync("src/features/pos/offline/" + file + ".ts", "utf8");
    const body = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    await context.route("**/probe/" + file + ".js", route => route.fulfill({ contentType: "text/javascript", body }));
  }
  await context.route("**/probe/register", route => route.fulfill({ contentType: "text/html", body: "<main>Register</main>" }));
  const other = await context.newPage();
  await Promise.all([page.goto("/probe/register"), other.goto("/probe/register")]);
  const first = page.evaluate(async () => {
    const path = "/probe/sender.js";
    const { withSender } = await import(path);
    return withSender("test-register", () => new Promise(resolve => {
      Object.assign(window, { finish: () => resolve("sent") });
      document.title = "Sending";
    }));
  });
  await expect(page).toHaveTitle("Sending");
  const claim = () => other.evaluate(async () => {
    const path = "/probe/sender.js";
    const { withSender } = await import(path);
    return withSender("test-register", async () => "sent");
  });
  expect(await claim()).toBeUndefined();
  await page.evaluate(() => (window as unknown as { finish(): void }).finish());
  expect(await first).toBe("sent");
  expect(await claim()).toBe("sent");
});
