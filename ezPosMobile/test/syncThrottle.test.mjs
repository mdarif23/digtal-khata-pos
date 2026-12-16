import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RateLimited, syncThrottle } from "../src/platform/syncThrottle.ts";
import { reconcile } from "../src/platform/allowances.ts";
import { open, grant, receipt } from "./allowance-fixture.mjs";

test("429 uses seconds or server-relative HTTP dates, bounded to one day", () => {
  const delay = (value) =>
    new RateLimited(value, "Wed, 16 Dec 2026 12:00:00 GMT", 0).delay;
  assert.equal(delay(" 23 "), 23000);
  assert.equal(delay("Wed, 16 Dec 2026 12:00:35 GMT"), 35000);
  assert.equal(delay("999999"), 86400000);
  for (const value of [null, "0", "-5", "bad", "Tue, 15 Dec 2026 12:00:00 GMT"])
    assert.equal(delay(value), 60000);
});

test("a 429 survives SQLite reopen and delays only the original register", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "register-throttle-"));
  const path = join(dir, "cash.db");
  let local = open(path);
  t.after(() => {
    local.db.close();
    rmSync(dir, { recursive: true });
  });
  let time = 1100;
  const clock = () => time;
  let ledger = local.ledger();
  grant(ledger);
  ledger.sell("slot", 6000, clock);
  const calls = [];
  const sync = () => reconcile(ledger, async () => assert.fail(),
    async (path, body) => {
      calls.push(path);
      assert.equal(body.key, "slot");
      if (calls.length === 1 || calls.length === 3) throw new RateLimited("23", null);
      if (path === "upload") return receipt;
      return { key: "slot", saleId: 1, state: "confirmed" };
    }, () => false);
  await assert.rejects(syncThrottle(local.sqlite, "a", clock)(sync), RateLimited);
  local.db.close();
  local = open(path);
  ledger = local.ledger();
  const attempt = syncThrottle(local.sqlite, "a", clock);
  await syncThrottle(local.sqlite, "b", clock)(async () => {});
  time += 15000;
  await assert.rejects(attempt(sync), /paused/);
  assert.equal(ledger.list()[0].state, "pending");
  time += 8000;
  await assert.rejects(attempt(sync), RateLimited);
  assert.equal(ledger.list()[0].state, "ack");
  time += 22999;
  await assert.rejects(attempt(sync), /paused/);
  time++;
  await attempt(sync);
  assert.deepEqual(calls, ["upload", "upload", "resolve", "resolve"]);
  assert.equal(ledger.list()[0].state, "confirmed");
});
