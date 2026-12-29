import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { inventoryRefresh } from "../src/platform/inventoryRefresh.ts";

const view = { text: "SKU-000004", barcode: false, pages: 1 };
const item = { id: 4, sku: view.text, quantity: 6 };
const idle = () => true;

function clock(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  return async (ms = 15000) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

test("Inventory picks up a Windows sale without another Search or a draft change", async t => {
  const tick = clock(t);
  const calls = [];
  let visible = [item];
  const draft = { product: visible[0], counted: "6" };
  const refresh = inventoryRefresh(async (...request) => {
    calls.push(request);
    return { items: [{ ...item, quantity: 5 }], more: false };
  });
  const stop = refresh.watch(view, idle, result => { visible = result.items; }, assert.fail);
  await tick(14999);
  assert.equal(visible[0].quantity, 6);
  await tick(1);
  assert.equal(visible[0].quantity, 5);
  assert.equal(draft.product.quantity, 6);
  stop();
  await tick();
  assert.deepEqual(calls, [[view.text, false, 0]]);
});

test("backgrounding, busy requests and leaving Inventory discard stale replies", async t => {
  const tick = clock(t);
  let active = false;
  const requests = [];
  const refresh = inventoryRefresh(() => new Promise(resolve => requests.push(resolve)));
  const events = [];
  const stop = refresh.watch(view, () => active, row => events.push(row), e => events.push(e));
  await tick();
  assert.equal(requests.length, 0);
  active = true;
  await tick();
  await tick();
  assert.equal(requests.length, 1);
  active = false;
  requests[0]({ items: [item], more: false });
  await setImmediate();
  active = true;
  await tick();
  stop();
  requests[1]({ items: [item], more: false });
  await setImmediate();
  assert.deepEqual(events, []);
});

test("an edited count or a new search cancels an old read before the next page", async t => {
  const tick = clock(t);
  const calls = [];
  const events = [];
  let finish;
  const refresh = inventoryRefresh(async (...args) => {
    calls.push(args);
    if (args[0] === view.text) return new Promise(resolve => { finish = resolve; });
    return { items: [item], more: false };
  });
  const stop = refresh.watch({ ...view, pages: 2 }, idle, r => events.push(r), assert.fail);
  await tick();
  stop();
  const done = refresh.watch({ text: "071662000240", barcode: true, pages: 1 },
    idle, r => events.push(r), assert.fail);
  finish({ items: [{ id: 1 }], more: true });
  await setImmediate();
  await tick();
  done();
  assert.deepEqual(calls, [[view.text, false, 0], ["071662000240", true, 0]]);
  assert.deepEqual(events, [{ items: [item], more: false }]);
});

test("incomplete pages preserve existing stock and recover after Retry-After", async t => {
  const tick = clock(t);
  let now = 0;
  const cursors = [];
  const events = [];
  const refresh = inventoryRefresh(async (_text, _barcode, after) => {
    cursors.push(after);
    if (!after) return { items: [item], more: true };
    if (!now) throw new Error("Busy");
    return { items: [{ id: 7 }], more: true };
  }, () => now);
  const stop = refresh.watch({ ...view, pages: 2 }, idle, r => events.push(r), e => {
    events.push(e.message);
    refresh.defer(60000);
  });
  await tick();
  assert.deepEqual(events, ["Busy"]);
  now = 45000;
  await tick(45000);
  assert.deepEqual(cursors, [0, 4]);
  now = 60000;
  await tick();
  stop();
  assert.deepEqual(cursors, [0, 4, 0, 4]);
  assert.deepEqual(events[1], { items: [item, { id: 7 }], more: true });
});
