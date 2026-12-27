import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyQueue } from "../src/diagnostics/printerHealth.js";

const queue = { Name: "Simulated receipt printer", State: "Normal", Port: "USB002" };

test("a stale Normal queue cannot establish USB readiness without the bound device", () => {
  for (const Port of ["USB002", "usb001", "UsB12"]) {
    const row = { ...queue, Port };
    assert.equal(classifyQueue({ ...row, Usb: "absent" }), "offline");
    assert.equal(classifyQueue({ ...row, Usb: "unknown" }), "unknown");
    assert.equal(classifyQueue(row), "unknown");
    assert.equal(classifyQueue({ ...row, Usb: "present" }), "listed");
  }
});

test("USB presence or an inconclusive device check preserves reported printer faults", () => {
  for (const [State, expected] of [
    ["PaperJam, UserIntervention", "jammed"],
    ["Error, PaperOut", "paper_out"],
    ["Offline", "offline"],
  ] as const) {
    const row = { ...queue, State };
    assert.equal(classifyQueue({ ...row, Usb: "present" }), expected);
    assert.equal(classifyQueue({ ...row, Usb: "unknown" }), expected);
    assert.equal(classifyQueue(row), expected);
  }
  assert.equal(classifyQueue({ ...queue, Usb: "present", State: "Unknown" }), "unknown");
});

test("non-USB ports rely on their own reported status", () => {
  for (const Port of ["IP_192.0.2.1", "LPT1:", "USB", "USB002-backup", "WSD-USB001"]) {
    assert.equal(classifyQueue({ ...queue, Port }), "listed");
    assert.equal(classifyQueue({ ...queue, Port, Usb: "absent" }), "listed");
    assert.equal(classifyQueue({ ...queue, Port, State: "PaperOut" }), "paper_out");
  }
});
