import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { verifyHandover } from "./verify-phase13-handover.mjs";

const evidence = JSON.parse(
  readFileSync(new URL("../docs/multi-terminal/phase-13-4-evidence.json", import.meta.url), "utf8"),
);
function sample(edit = () => {}) {
  const browser = Array.from(
    { length: 10 },
    (_, i) =>
      "ok " +
      (i + 1) +
      " e2e/" +
      (i < 8 ? "pos-checkout" : "queue-recovery") +
      ".spec.ts:1:1 › case " +
      i +
      " (1s)",
  );
  const closes = ["rollback", "upgrade", "restored"].map(
    (step, i) =>
      "PILOT_CLOSE " +
      JSON.stringify({ step, closes: i + 1, cash: (i + 1) * 100, remaining: 9 - i, pending: 0 }),
  );
  const logs = {
    windows: [
      ...browser,
      ...closes,
      "WINDOWS_UPGRADE " + JSON.stringify(evidence.windows),
      "ok 11 e2e/windows-upgrade.spec.ts:1:1 › upgrade (1s)",
      "11 passed (1m)",
    ],
    off: [...browser, "10 passed (1m)"],
    groups: [
      "PRIVATE_VALUE",
      "LAB_HANDOVER " + JSON.stringify(evidence.support),
      "ℹ tests 1",
      "ℹ pass 1",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
    ],
    units: ["Test Files  132 passed (132)", "Tests  672 passed (672)"],
  };
  edit(logs);
  return verifyHandover((name) => logs[name.slice("handover134".length, -4)].join("\r\n"));
}

test("the record stays lab-only, retains the reader and omits private log text", () => {
  const result = sample();
  assert.equal(result.production, "hold");
  assert.equal(result.legacyReader, "retain");
  assert.equal(Object.keys(result.digests).length, 4);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_VALUE/);
});
test("a changed archive, failed rollback or missing close blocks validation", () => {
  for (const change of [
    (l) => (l.windows[13] = l.windows[13].replace(evidence.windows.candidate, evidence.windows.previous)),
    (l) => (l.windows[10] = l.windows[10].replace('"pending":0', '"pending":1')),
    (l) => l.windows.splice(11, 1),
  ])
    assert.throws(() => sample(change), /Windows/);
});
test("a skipped cohort, duplicate payment, leaked approval or missing audit action blocks validation", () => {
  for (const change of [
    (l) => (l.groups[5] = "ℹ skipped 1"),
    (l) => (l.groups[1] = l.groups[1].replace('"paid":300', '"paid":400')),
    (l) => (l.groups[1] = l.groups[1].replace('"active":0', '"active":1')),
    (l) => (l.groups[1] = l.groups[1].replace("recovery.verify", "recovery.escalate")),
    (l) => l.groups.push(l.groups[1]),
  ])
    assert.throws(() => sample(change), /Hold/);
});
test("web checks must cover the same cases and pass in both modes", () => {
  for (const change of [
    (l) => (l.off[0] = l.off[0].replace("case 0", "unrelated case")),
    (l) => l.off.push("1 flaky"),
    (l) => l.units.pop(),
  ])
    assert.throws(() => sample(change), /Hold/);
});
