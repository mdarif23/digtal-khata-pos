import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateSupplierScore, DEFAULT_SCORE_SETTINGS } from "./supplierScorecard.service.js";

test("explains the weighted score with independent confidence and missing-dimension coverage", () => {
  const metric = (score: number | null, samples = 20) => ({ score, samples, minimum: 3, basis: "Fixture" });
  const dimensions = { pricing: metric(90), delivery: metric(80), quality: metric(95), fulfillment: metric(90), commercial: metric(70) };
  const result = calculateSupplierScore(DEFAULT_SCORE_SETTINGS, dimensions, 100);
  assert.equal(result.score, 86.5);
  assert.equal(result.confidence, "established");
  assert.deepEqual(result.dimensions.map((row) => row.contribution), [22.5, 20, 19, 18, 7]);
  const partial = calculateSupplierScore(DEFAULT_SCORE_SETTINGS, { ...dimensions, quality: metric(null, 0) }, 0);
  assert.equal(partial.coverage, 80);
  assert.equal(partial.score, 84.38);
  const insufficient = calculateSupplierScore(DEFAULT_SCORE_SETTINGS, {
    ...dimensions, quality: metric(null, 0), delivery: metric(0, 1), fulfillment: metric(null, 0),
  }, 0);
  assert.equal(insufficient.score, null);
  assert.equal(insufficient.confidence, "insufficient");
});
