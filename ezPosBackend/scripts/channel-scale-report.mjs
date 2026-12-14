// Only accept complete Node spec-reporter runs. Never export raw fixture logs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const input = readFileSync(process.argv[2], "utf8");
assert.match(input, /SCALE_SEEDED 100000\b/);
assert.match(input, /pass 1\b/);
assert.match(input, /fail 0\b/);
assert.match(input, /skipped 0\b/);
const batches = input
  .split(/\r?\n/)
  .filter((line) => line.startsWith("SCALE_RESULT "))
  .map((line) => JSON.parse(line.slice("SCALE_RESULT ".length)));
assert.equal(batches.length, 20);
for (const [index, batch] of batches.entries()) {
  assert.equal(batch.round, index + 1);
  assert.equal(batch.requests, 5000);
  for (const key of ["ms", "rssMiB", "p95", "p99"])
    assert.ok(Number.isFinite(batch[key]) && batch[key] > 0);
  assert.ok(batch.p99 >= batch.p95);
}
const ms = batches.reduce((sum, batch) => sum + batch.ms, 0);
const range = (key) => [
  Math.min(...batches.map((b) => b[key])),
  Math.max(...batches.map((b) => b[key])),
];
console.log(
  JSON.stringify(
    {
      environment:
        "Local PostgreSQL and Express, synthetic catalog, loopback HTTP. Elevated per-key ceiling for the test process. No external services.",
      products: 100000,
      variants: 100000,
      stockRows: 100000,
      clients: 24,
      requests: 100000,
      mix: { categories: 40000, brands: 30000, inventory: 20000, productDetail: 10000 },
      activeMs: ms,
      requestsPerSecond: Math.round(100000000 / ms),
      batchP95RangeMs: range("p95"),
      batchP99RangeMs: range("p99"),
      rssRangeMiB: range("rssMiB"),
      batches,
    },
    null,
    2,
  ),
);
