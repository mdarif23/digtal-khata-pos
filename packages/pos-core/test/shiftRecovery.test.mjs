import test from "node:test";
import assert from "node:assert/strict";
import { countCash, registerJournal, stockAge } from "../dist/index.js";

const sheet = [{ value: 10, count: 2 }, { value: 0.1, count: 3 }, { value: 0.05, count: 1 }];
const pending = { key: "test-close", action: "close", shiftId: 9, amount: 20.35 };
const close = { ...pending, denominations: sheet, notes: "Private count" };
const posted = { ...pending, expected: 20.4, difference: -0.05 };

test("denomination counts use whole poisha and reject ambiguous sheets", () => {
  assert.equal(countCash(sheet), 20.35);
  assert.equal(countCash([{ value: 1, count: 0 }]), 0);
  assert.equal(countCash([{ value: 99999999.99, count: 1 }]), 99999999.99);
  for (const sample of [
    null, [], [null], [sheet[0], sheet[0]], [{ value: 0.015, count: 2 }],
    [{ value: 10, count: 0.5 }], [{ value: "10", count: 1 }],
    [{ value: 0, count: 1 }], [{ value: -2, count: 1 }], [{ value: 1, count: -1 }],
    [{ value: 1000, count: 100000 }], [{ value: Infinity, count: 0 }],
    Array.from({ length: 31 }, (_, i) => ({ value: i + 1, count: 0 })),
  ]) assert.equal(countCash(sample), undefined);
});

test("invalid counts and blank variance notes never create a pending key", () => {
  const journal = registerJournal(() => ({}), assert.fail);
  for (const cmd of [
    { ...close, amount: 20.34 }, { ...close, notes: "  " },
    { ...close, notes: "n".repeat(501) }, { ...close, denominations: [] },
    { ...close, action: "open", drawer: 2, amount: 0 },
  ]) assert.throws(() => journal.start(cmd), /original register/);
});

test("lost closing reply survives failed receipt storage and only resolves against the original amount", () => {
  let saved = "{}";
  let full = false;
  const reopen = () => registerJournal(() => JSON.parse(saved), state => {
    if (full) throw Error("disk full");
    saved = JSON.stringify(state);
  });
  reopen().start(close);
  assert.deepEqual(JSON.parse(saved), { pending });
  full = true;
  assert.throws(() => reopen().resolve(posted, false), /disk full/);
  full = false;
  assert.throws(() => reopen().start(close));
  for (const bad of [
    { ...posted, difference: 0.05 }, { ...posted, shiftId: 10 },
    { ...posted, amount: 20.4 }, { ...posted, key: "foreign" },
    { action: "cancelled", key: posted.key, shiftId: null, expected: 20.4 },
  ]) {
    assert.throws(() => reopen().resolve(bad, true));
    assert.deepEqual(reopen().read(), { pending });
  }
  reopen().resolve({ ...close, ...posted }, true);
  assert.deepEqual(reopen().read(), { last: posted });
});

test("damaged in-flight history cannot be overwritten by a new operation", () => {
  for (const bad of [null, [], false, { pending: false }, { pending: { ...pending, key: "" } },
    { pending: { ...pending, shiftId: null } }, { pending: { ...pending, amount: "20.35" } }]) {
    const journal = registerJournal(() => bad, assert.fail);
    assert.throws(journal.read, /original register/);
    assert.throws(() => journal.start(close), /original register/);
  }
});

test("stock age uses the last successful read and treats clock rollback as unknown", () => {
  const now = 1_000_000;
  for (const time of [null, undefined, NaN, 0, -1, now + 1])
    assert.equal(stockAge(time, now), "unknown");
  assert.equal(stockAge(now - 299_999, now), "fresh");
  assert.equal(stockAge(now - 300_000, now), "stale");
});
