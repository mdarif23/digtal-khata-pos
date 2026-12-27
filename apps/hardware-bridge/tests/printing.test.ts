import { test } from "node:test";
import assert from "node:assert/strict";
import type { BridgeCommand } from "../src/types.js";
import { parseConfig } from "../src/config/config.js";
import { encodePrint, printAdapter } from "../src/adapters/printAdapter.js";

const config = parseConfig({ backendUrl: "https://lab.example", receiptQueue: "Receipt", labelQueue: "Label" });
const label: BridgeCommand = {
  id: 1, terminalId: 2, status: "received", saleId: null, reason: null,
  type: "print_label", expiresAt: new Date(Date.now()+60000).toISOString(),
  print: { bitmap: Buffer.alloc(49*296).toString("base64"), copies: 1 },
};
const slip = { ...label, type: "print_receipt", saleId: 7,
  print: { bitmap: Buffer.alloc(72 * 256).toString("base64"), copies: 1 } };
test("print commands route by role, regardless of the order of Windows queues", async () => {
  const targets: string[] = [];
  for (const command of [slip, label]) {
    const adapter = printAdapter(config, command, () => ["Label (Copy 1)", "Label", "Receipt"],
      name => { targets.push(name); return true; },
      async () => new Map([["Label", "listed"], ["Receipt", "listed"]]));
    assert.ok(adapter);
    assert.equal((await adapter.kick(Date.now()+10000)).sent, true);
  }
  assert.deepEqual(targets, ["Receipt", "Label"]);
});
test("an unavailable queue cannot fall through to the default or similar queue", async () => {
  const adapter = printAdapter(config, label, () => ["Label (Copy 1)", "Receipt"],
    () => assert.fail(), async () => new Map());
  assert.ok(adapter);
  await assert.rejects(adapter.kick(Date.now()+10000));
  assert.throws(() => parseConfig({ ...config, receiptQueue: "label" }));
  assert.throws(() => parseConfig({ ...config, printers: [{ name: "cash", kind: "spooler", printerName: "Label" }] }));
});
test("fixed raster geometry with TSPL inversion, receipt cut and no drawer instruction", () => {
  const sticker = encodePrint(label);
  const prefix = Buffer.from("SIZE 50 mm,38 mm\r\nCLS\r\nBITMAP 0,0,49,296,0,");
  assert.ok(sticker.subarray(0, prefix.length).equals(prefix));
  assert.equal(sticker[prefix.length], 255);
  assert.ok(sticker.toString("latin1").endsWith("\r\nPRINT 1,1\r\n"));
  const paper = encodePrint(slip);
  assert.deepEqual([...paper.subarray(0,10)], [27,64,29,118,48,0,72,0,0,1]);
  assert.deepEqual([...paper.subarray(-3)], [29,86,0]);
  assert.equal(paper.includes(Buffer.from([27,112])), false);
  assert.throws(() => encodePrint({...label, print: {...label.print!, copies: 51}}));
  assert.throws(() => encodePrint({...slip, print: {...slip.print, bitmap: "QQ=="}}));
  assert.throws(() => encodePrint({...slip, saleId: null}));
});
