import test from "node:test";
import assert from "node:assert/strict";
import { labelRaster } from "../modules/hardware/androidRaster.js";

test("Android uses the web POS Code 128 reference vector with both quiet zones intact", async () => {
  // Same physical scanner fixture as the web POS labelBitmap test.
  const modules = "1101001110011000101110100011000101011001110010001011000100010111101100011101011";
  const pixels = Buffer.from(await labelRaster("H09 চা <Tea> & milk", "50381234", 100), "base64");
  assert.equal(pixels.length, 49 * 296);
  const expected = "0".repeat(77) + modules.replace(/./g, "$&$&$&") + "0".repeat(78);
  for (const y of [84, 148, 193]) {
    const row = pixels.subarray(49 * y, 49 * (y + 1));
    assert.equal(Array.from(row, byte => byte.toString(2).padStart(8, "0")).join(""), expected);
  }
  assert.ok(pixels.subarray(0, 49 * 80).some(Boolean));
  assert.ok(pixels.subarray(49 * 201).some(Boolean));
});

test("oversized and control codes never print as a truncated or modified label", async () => {
  for (const code of ["", "1234\n", " ABC", "\x1bp", "A".repeat(30)]) {
    await assert.rejects(labelRaster("Tea", code, 100), /barcode/i);
  }
  await assert.rejects(labelRaster("A".repeat(250), "50381234", 100), /too large/i);
});
