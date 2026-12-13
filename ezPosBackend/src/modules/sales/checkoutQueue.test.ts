import assert from "node:assert/strict";
import { it } from "node:test";
import { readBulkList, runCheckout } from "./checkoutQueue.js";

it("serializes overlapping carts in arrival order and releases successors after rollback", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = runCheckout(1, [1, 2, 1], async () => {
    order.push("first");
    await gate;
    throw new Error("rollback");
  });
  const second = runCheckout(1, [2, 1], async () => order.push("second"));
  const third = runCheckout(1, [1], async () => order.push("third"));
  await runCheckout(2, [1], async () => order.push("other merchant"));
  await runCheckout(1, [3], async () => order.push("other item"));
  assert.deepEqual(order, ["first", "other merchant", "other item"]);
  release();
  await assert.rejects(first, /rollback/);
  await Promise.all([second, third]);
  assert.deepEqual(order.slice(-2), ["second", "third"]);
});

it("lets a sale finish ahead of waiting bulk reads and releases failed readers", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sale = runCheckout(1, [22], async () => { await gate; order.push("sold"); });
  const read = readBulkList(1, async () => { order.push("first read"); throw new Error("cancelled"); });
  const next = readBulkList(1, async () => order.push("next read"));
  await readBulkList(2, async () => order.push("independent"));
  assert.deepEqual(order, ["independent"]);
  release();
  await assert.rejects(read, /cancelled/);
  await Promise.all([sale, next]);
  assert.deepEqual(order, ["independent", "sold", "first read", "next read"]);
});
