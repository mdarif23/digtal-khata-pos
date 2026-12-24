// Summarize only a completed, passing run. Read the log as UTF-8.
import fs from "node:fs";
import assert from "node:assert/strict";
const [input, count, parallelism] = process.argv.slice(2);
const log = fs.readFileSync(input, "utf8");
assert.match(log, /pass 1\b/);
assert.match(log, /fail 0\b/);
const rows = log
  .split(/\r?\n/)
  .filter((line) => line.startsWith("CHANNEL_LOAD_RESULT "))
  .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
assert.ok(rows.length > 0);
assert.equal(rows.length, Number(count));
for (const [n, row] of rows.entries()) {
  assert.equal(row.round, n + 1);
  assert.equal(row.parallelism, Number(parallelism));
  assert.equal(row.requests, 520);
  assert.equal(row.accepted, 80);
  assert.equal(row.expectedStockConflicts, 20);
  assert.equal(row.timings.replay.count, 80);
  assert.equal(row.duplicateSales, 0);
  assert.ok(row.rssMiB > 0 && row.elapsedMs > 0);
}
const total = (k) => rows.reduce((s, x) => s + x[k], 0);
const rss = rows.map((r) => r.rssMiB);
const p95RangeMs = Object.fromEntries(
  Object.keys(rows[0].timings).map((k) => {
    const a = rows.map((x) => x.timings[k].p95);
    return [k, [Math.min(...a), Math.max(...a)]];
  }),
);
const report = {
  environment:
    "Synthetic Express and PostgreSQL on loopback. Serial request groups with concurrent clients. Fixture setup excluded. No gateway or WooCommerce traffic from the measured clients.",
  rounds: rows.length,
  clients: Number(parallelism),
  requests: total("requests"),
  activeMs: total("elapsedMs"),
  accepted: total("accepted"),
  stockConflicts: total("expectedStockConflicts"),
  successfulRetries: rows.reduce((n, x) => n + x.timings.replay.count, 0),
  duplicateSales: total("duplicateSales"),
  p95RangeMs,
  processRssMiB: { first: rss[0], last: rss.at(-1), maximum: Math.max(...rss) },
  results: rows,
};
console.log(JSON.stringify(report, null, 2));
