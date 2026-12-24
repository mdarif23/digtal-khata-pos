import {test} from "node:test";
import assert from "node:assert/strict";
import {classifyPrinter,printerAdvice} from "../src/diagnostics/printerHealth.js";
test("identifies queue faults and never claims paper delivery from a status flag",()=>{
  assert.equal(classifyPrinter("Error, PaperOut"),"paper_out");
  assert.equal(classifyPrinter("PaperJam, UserIntervention"),"jammed");
  assert.equal(classifyPrinter("Paused"),"offline");
  assert.equal(classifyPrinter("DoorOpen"),"attention");
  assert.equal(classifyPrinter("Normal"),"listed");
  assert.match(printerAdvice(classifyPrinter("Unknown")),/verification/);
});
