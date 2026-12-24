import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "./reconcile-phase13.mjs";

const run = "lab-20261216-1000";
function example(edit = () => {}, { windowsTests = 11, pilotTests = 2 } = {}) {
  const records = [];
  for (const group of ["windows", "phone", "lan", "mixed"]) {
    const mixed = group === "mixed";
    for (let close = 1; close <= 3; close++) {
      const drawers = group === "lan" ? 2 * close : close;
      const sales = mixed ? (close === 3 ? 4 : 3) : drawers;
      const due = mixed ? 100 : 0;
      const refunds = mixed && close > 1 ? 100 : 0;
      const gross = sales * 100;
      const paid = gross - due;
      const start = { windows: 10, phone: 3, lan: 13, mixed: 3 }[group];
      const recovered = { windows: close < 3, phone: close === 1, lan: true, mixed: close === 2 }[group];
      records.push({
        run,
        group,
        close,
        drawers,
        sales,
        gross,
        paid,
        refunds,
        cash: paid - refunds,
        due,
        confirmed: +mixed,
        released: +mixed,
        reserved: 0,
        ...(group === "lan" ? { shopBudget: 13 - drawers } : {}),
        sold: sales,
        returned: refunds / 100,
        stock: start - sales + refunds / 100,
        pending: 0,
        oldestMs: null,
        recoveryMs: recovered ? 50 : null,
      });
    }
  }
  edit(records);
  return (name) => {
    const windows = name === "close133windows.log";
    const groups = windows ? ["windows"] : name === "close133lan.log" ? ["lan"] : ["phone", "mixed"];
    const tests = groups.length === 2 ? pilotTests : 4;
    const summary = windows
      ? [...Array.from({ length: windowsTests }, (_, i) => "ok " + (i + 1) + " case"), windowsTests + " passed (1m)"]
      : ["ℹ tests " + tests, "ℹ pass " + tests, "ℹ fail 0", "ℹ cancelled 0", "ℹ skipped 0", "ℹ todo 0"];
    return [
      "PRIVATE_LOG_LINE",
      ...records
        .filter((r) => groups.includes(r.group))
        .map((r) => "RECONCILED_CLOSE " + JSON.stringify(r)),
      ...summary,
    ].join("\r\n");
  };
}

test("prints only daily changes, closing balances and redacted evidence", () => {
  const result = report(run, example());
  assert.doesNotMatch(result, /PRIVATE_LOG_LINE/);
  assert.match(result, /Web and storefront \| 2 \| 1 \| 0 \| 0 \| 0 \| 100 \| -100 \| 100 \| 0 /);
  assert.match(result, /LAN pair \| 3 \| 0 \| 0 \| 2 \| 0 \| 0 \| 7 \| 7 /);
  assert.throws(
    () =>
      report(
        run,
        example((r) => r[7].shopBudget--),
      ),
    /shopBudget/,
  );
  assert.equal(result.match(/\b[a-f0-9]{64}\b/g)?.length, 3);
});

test("requires the full current suites and keeps historical checks separate", () => {
  const current = { current: true };
  const read = example(undefined, { windowsTests: 13, pilotTests: 3 });
  const result = report(run, read, current);
  assert.match(result, /close133windows\.log \| 13 \|/);
  assert.match(result, /close133pilot\.log \| 3 \|/);
  assert.throws(() => report(run, read), /Incomplete Windows/);
  assert.throws(() => report(run, example(), current), /Incomplete Windows/);
  assert.throws(() => report(run, example(undefined, { windowsTests: 13 }), current), /Invalid test summary/);
  assert.throws(() => report(run, name => read(name).replace("ℹ skipped 0", "ℹ skipped 1"), current));
});

test("refuses missing, repeated, reordered or stale closes", () => {
  for (const edit of [
    (r) => r.splice(2, 1),
    (r) => r.push(r[1]),
    (r) => r.splice(1, 1, r[0]),
    (r) => r.reverse(),
    (r) => (r[8].run = "lab-19990101-1200"),
  ])
    assert.throws(() => report(run, example(edit)));
});

test("refuses an early difference even if the final numbers match", () => {
  for (const key of [
    "drawers",
    "sales",
    "gross",
    "paid",
    "refunds",
    "cash",
    "due",
    "confirmed",
    "released",
    "reserved",
    "sold",
    "returned",
    "stock",
    "pending",
    "oldestMs",
  ]) {
    assert.throws(
      () =>
        report(
          run,
          example((rows) => rows[10][key]++),
        ),
      new RegExp("mismatch in " + key),
    );
  }
});

test("requires each recovery and rejects unrelated fields", () => {
  for (const duration of [null, 0, -1, "1", 1.5])
    assert.throws(
      () =>
        report(
          run,
          example((r) => (r[3].recoveryMs = duration)),
        ),
      /recovery/,
    );
  assert.throws(
    () =>
      report(
        run,
        example((r) => (r[0].token = "PRIVATE")),
      ),
    /unexpected fields/,
  );
});

test("refuses truncated, malformed, failed or skipped runs", () => {
  const read = example();
  for (const [before, after] of [
    ["11 passed", "10 passed"],
    ["ℹ fail 0", "ℹ fail 1"],
    ["ℹ skipped 0", "ℹ skipped 1"],
    ["RECONCILED_CLOSE {", "RECONCILED_CLOSE invalid{"],
  ]) {
    assert.throws(() => report(run, (name) => read(name).replace(before, after)));
  }
});
