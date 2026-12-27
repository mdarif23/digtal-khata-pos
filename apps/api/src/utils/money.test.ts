import assert from "node:assert/strict";
import { test } from "node:test";
import { businessLocalToUtcWall } from "./money.js";

test("local day ends retain millisecond precision without crossing midnight", () => {
  assert.equal(businessLocalToUtcWall("2026-12-24", "23:59:59.999", "Asia/Dhaka"), "2026-12-24 17:59:59.999");
  assert.equal(businessLocalToUtcWall("2026-12-25", "00:00:00", "Asia/Dhaka"), "2026-12-24 18:00:00");
  assert.equal(businessLocalToUtcWall("2026-12-24", "23:59:59.999", "UTC"), "2026-12-24 23:59:59.999");
});

test("Sydney midnight uses the offset at the actual boundary on DST transition days", () => {
  assert.equal(businessLocalToUtcWall("2026-04-05", "00:00:00", "Australia/Sydney"), "2026-04-04 13:00:00");
  assert.equal(businessLocalToUtcWall("2026-10-04", "00:00:00", "Australia/Sydney"), "2026-10-03 14:00:00");
});
