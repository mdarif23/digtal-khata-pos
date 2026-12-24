import assert from "node:assert/strict";
import { test } from "node:test";
import { forecastSlot, scheduledAttempt, stockoutFingerprint, supplierDelayFingerprint } from "./forecastJobs.rules.js";
import { shouldNotify } from "../inventoryHealth/inventoryHealth.monitorRules.js";

test("forecast refresh and summary windows use the branch business timezone and Monday boundary", () => {
  const now = new Date("2026-12-06T18:02:00Z");
  assert.deepEqual(forecastSlot(now, "Asia/Dhaka"), { day: "2026-12-07", week: "2026-12-07", key: "2026-12-07T00" });
  assert.deepEqual(forecastSlot(now, "America/New_York"), { day: "2026-12-06", week: "2026-11-30", key: "2026-12-06T12" });
});

test("unfinished or failed runs retry with backoff and a successful slot stays complete", () => {
  const at = "2026-12-07T00:00:00Z";
  const slot = "2026-12-07T06";
  const previous = { status: "failed" as const, at, slot, attempt: 1 };
  assert.equal(scheduledAttempt(slot, previous, new Date("2026-12-07T00:14:59Z")), null);
  assert.equal(scheduledAttempt(slot, previous, new Date("2026-12-07T00:15:00Z")), 2);
  assert.equal(scheduledAttempt(slot, { ...previous, attempt: 2, status: "started" }, new Date("2026-12-07T00:30:00Z")), 3);
  assert.equal(scheduledAttempt(slot, { ...previous, attempt: 3 }, new Date("2026-12-07T04:00:00Z")), null);
  assert.equal(scheduledAttempt(slot, { ...previous, status: "completed" }, new Date("2026-12-07T04:00:00Z")), null);
  assert.equal(scheduledAttempt("2026-12-07T12", previous, new Date("2026-12-07T07:00:00Z")), 1);
});

test("alert fingerprints suppress unchanged conditions across days and cool down escalation", () => {
  const sentAt = "2026-12-07T00:00:00Z";
  const previous = { sentAt, lastFingerprint: stockoutFingerprint(5) };
  assert.equal(shouldNotify(stockoutFingerprint(4), previous, new Date("2026-12-10T00:00:00Z"), 24), false);
  assert.equal(shouldNotify(stockoutFingerprint(0), previous, new Date("2026-12-07T23:00:00Z"), 24), false);
  assert.equal(shouldNotify(stockoutFingerprint(0), previous, new Date("2026-12-08T00:00:00Z"), 24), true);
  assert.equal(supplierDelayFingerprint(3, "2026-12-06"), supplierDelayFingerprint(5, "2026-12-06"));
  assert.notEqual(supplierDelayFingerprint(3, "2026-12-06"), supplierDelayFingerprint(7, "2026-12-06"));
});
