import assert from "node:assert/strict";
import { test } from "node:test";
import { browser, checkout, compareBaseline, nodeSuite, verify } from "./verify-phase12.mjs";

const event = (name, record) => name + " " + JSON.stringify(record);
const ready = "STANDBY_READY { commitWaitObserved: true, mode: 'remote_apply' }";
// Exercise comparison across a WAL boundary, where string sorting fails.
const commit = "10/20";
const initial = {
  lastCommit: commit,
  flushed: commit,
  replayed: "F/FFFFFFF0",
  received: "F/FFFFFFF0",
  standby: true,
  covered: false,
};
const held = [
  ready,
  event("STANDBY_WAL", initial),
  event("CHECKOUT_HELD", {
    status: null,
    missingCommit: true,
    readOnly: true,
    shop: 2,
    cloud: 1,
    pending: 1,
    unresolved: 1,
  }),
];
const final = { ...initial, replayed: commit, received: null, covered: true };
const result = { shopMs: 1800000, cloudMs: 3600000, retries: 2, confirmed: 3, units: 3 };
const salvage = [
  ...held,
  event("CHECKOUT_LOG_STAGED", { sourceStopped: true, segments: 1 }),
  event("STANDBY_WAL", final),
  event("CHECKOUT_REPLAY", { status: null, earlyPromotionBlocked: true, covered: true }),
  event("STANDBY_EVIDENCE", {
    wal: commit,
    covered: true,
    shop: 3,
    cloud: 1,
    pending: 2,
    immediateStop: true,
  }),
  event("CHECKOUT_REOPEN", result),
];

test("an unresolved checkout must stay held without a recovery time", () => {
  assert.deepEqual(checkout(held, "hold"), { outcome: "held", unresolved: 1 });
  assert.throws(() => checkout([...held, salvage.at(-1)], "hold"), /sequence/);
  assert.throws(() => checkout(held.slice(0, 2), "hold"), /sequence/);
});

test("salvage requires a stopped source and the original commit in order", () => {
  assert.equal(checkout(salvage, "salvage").outcome, "reopened");
  assert.throws(
    () =>
      checkout(
        salvage.with(3, event("CHECKOUT_LOG_STAGED", { sourceStopped: false, segments: 1 })),
        "salvage",
      ),
    /sourceStopped/,
  );
  assert.throws(
    () => checkout(salvage.with(4, event("STANDBY_WAL", { ...final, lastCommit: "10/10" })), "salvage"),
    /lastCommit/,
  );
  assert.throws(
    () => checkout(salvage.with(4, event("STANDBY_WAL", { ...final, replayed: "F/FFFFFFFF" })), "salvage"),
    /short of commit/,
  );
  assert.throws(() => checkout(salvage.toReversed(), "salvage"), /sequence/);
});

test("the received case cannot substitute a salvaged or absent commit", () => {
  const rows = [
    ready,
    event("STANDBY_WAL", { ...initial, received: commit }),
    event("STANDBY_WAL", { ...final, received: commit }),
    ...salvage.slice(5),
  ];
  assert.equal(checkout(rows, "received").outcome, "reopened");
  assert.throws(() => checkout(rows.with(1, held[1]), "received"), /coverage/);
  assert.throws(() => checkout(salvage, "received"), /sequence/);
});

test("recovery limits are inclusive and require actual positive measurements", () => {
  for (const change of [
    { shopMs: 1800001 },
    { cloudMs: 3600001 },
    { shopMs: 0 },
    { cloudMs: "20" },
    { confirmed: 2 },
    { retries: 1 },
    { units: 4 },
  ]) {
    assert.throws(() =>
      checkout(salvage.with(-1, event("CHECKOUT_REOPEN", { ...result, ...change })), "salvage"),
    );
  }
});

test("skipped, concatenated and incomplete Node captures cannot pass", () => {
  const rows = [
    "✔ one",
    "ℹ tests 1",
    "ℹ suites 0",
    "ℹ pass 1",
    "ℹ fail 0",
    "ℹ skipped 0",
    "ℹ cancelled 0",
    "ℹ todo 0",
    "ℹ duration_ms 1",
  ];
  assert.equal(nodeSuite(rows, 1), 1);
  for (const bad of [rows.with(5, "ℹ skipped 1"), rows.slice(1), rows.slice(0, -1), [...rows, ...rows]]) {
    assert.throws(() => nodeSuite(bad, 1));
  }
});

test("browser cases on a shared source line must have distinct titles", () => {
  const rows = [
    "ok 1 e2e/checkout.spec.ts:1:1 › reload (1.2s)",
    "ok 2 e2e/checkout.spec.ts:1:1 › network (250ms)",
    "2 passed (2s)",
  ];
  assert.equal(browser(rows, { checkout: 2 }).passed, 2);
  assert.throws(
    () => browser(rows.with(1, rows[1].replace("network", "reload")), { checkout: 2 }),
    /duplicate/,
  );
});

test("a missing directory never produces a partial report or discloses its path", () => {
  assert.throws(() => verify("missing-private-path"), { message: "close12hold.log missing or unreadable" });
});

test("a changed digest fails even with identical results", () => {
  const baseline = {
    scope: "Phase 12 isolated lab",
    files: { "a.log": { passed: 8, sha256: "a".repeat(64) } },
  };
  const report = structuredClone(baseline);
  compareBaseline(report, baseline);
  report.files["a.log"].sha256 = "b".repeat(64);
  assert.throws(() => compareBaseline(report, baseline), /a\.log differs/);
  assert.throws(() => compareBaseline({ ...report, files: {} }, baseline), /file list/);
});
