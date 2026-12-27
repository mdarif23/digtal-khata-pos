import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { queueCheck } from "@ezpos/windows-printer";
import { printAdapter } from "../src/adapters/printAdapter.js";
import { SpoolerAdapter } from "../src/adapters/spoolerAdapter.js";
import { parseConfig } from "../src/config/config.js";
import { classifyQueue, type QueueState } from "../src/diagnostics/printerHealth.js";
import { executeCommand, routeHealth } from "../src/services/commandLoop.js";
import { DrawerKickError, type ReceiptPaperSensor } from "../src/types.js";

const sensor = { queue: "Receipt", port: "USB002", usbModel: "VID_1234&PID_5678" };
test("shared Windows preflight is passive unless explicitly bound to a single exact queue", () => {
  for (const target of [undefined, "Labels", sensor.queue]) {
    const passive = queueCheck(target)!;
    assert.equal(passive.env.EZPOS_PAPER_PORT, "");
    assert.doesNotMatch(passive.script, /PaperSensor|WriteFile/);
  }
  for (const wrong of [undefined, "", "receipt", "Labels"]) assert.equal(queueCheck(wrong, sensor), null);
  assert.equal(queueCheck(sensor.queue, {...sensor, port:"USB002;"}), null);
  assert.equal(queueCheck(sensor.queue, {...sensor, usbModel:"USB"}), null);
  const check = queueCheck(sensor.queue, sensor)!;
  const row = {Name:sensor.queue, Port:sensor.port, Usb:"present", State:"Normal", Roll:18};
  assert.equal(check.read(JSON.stringify([row])).get(sensor.queue), "listed");
  assert.equal(check.read(JSON.stringify([{...row, Roll:126}])).get(sensor.queue), "paper_out");
  for (const raw of ["", "{}", "[]", JSON.stringify([row,row]), JSON.stringify([{...row,Name:"Labels"}])]) {
    assert.equal(check.read(raw).size, 0);
  }
  assert.equal(check.read(JSON.stringify([{...row,State:"Busy"}])).get(sensor.queue), "unknown");
});
const drawer = { name: "cash", kind: "spooler", printerName: sensor.queue } as const;
const config = parseConfig({
  backendUrl: "https://example.invalid", printers: [drawer], receiptQueue: sensor.queue,
  receiptPaperSensor: sensor, labelQueue: "Labels",
});
const enumerate = () => ["Receipt", "Labels", "Other"];
const deadline = () => Date.now() + 60000;

test("the optional receipt sensor requires a complete, exact local binding", () => {
  assert.deepEqual(config.receiptPaperSensor, sensor);
  assert.throws(() => parseConfig({ ...config, receiptQueue: undefined }));
  assert.doesNotThrow(() => parseConfig({ ...config,
    receiptPaperSensor: { ...sensor, usbModel: "vid_a012&pid_4b56&MI_03" } }));
  for (const invalid of [
    { queue: "receipt" }, { queue: "Labels" }, { port: "USB" }, { port: "LPT1" },
    { port: "USB002\\other" }, { usbModel: "VID_1234" }, { usbModel: "VID_1234&PID_5678&MI_Z1" },
    { usbModel: sensor.usbModel + "\\serial" }, { command: "arbitrary" },
  ]) {
    assert.throws(() => parseConfig({ ...config, receiptPaperSensor: { ...sensor, ...invalid } }));
  }
});

test("bound sensor accepts only recognized roll readings for the exact healthy USB queue", () => {
  const row = { Name: sensor.queue, State: "Normal", Port: sensor.port, Usb: "present", Roll: 0x12 } as const;
  for (const Roll of [0x12, 0x1e]) assert.equal(classifyQueue({ ...row, Roll }, sensor), "listed");
  for (const Roll of [0x72, 0x7e]) assert.equal(classifyQueue({ ...row, Roll }, sensor), "paper_out");
  for (const Roll of [undefined, null, 0, 0x32, 0x52, 0xff]) {
    assert.equal(classifyQueue({ ...row, Roll }, sensor), "unknown");
  }
  for (const mismatch of [{ Name: "Other" }, { Port: "USB003" }, { Port: "LPT1" }, { Usb: "unknown" }] as const) {
    assert.equal(classifyQueue({ ...row, ...mismatch }, sensor), "unknown");
  }
  assert.equal(classifyQueue({ ...row, Usb: "absent" }, sensor), "offline");
  assert.equal(classifyQueue({ ...row, State: "PaperJam" }, sensor), "jammed");
  assert.equal(classifyQueue({ ...row, State: "PaperOut" }, sensor), "paper_out");
});

test("only the opted-in receipt gets a sensor check, labels and polling remain passive", async () => {
  const calls: Array<[string | undefined, ReceiptPaperSensor | undefined]> = [];
  const writes: string[] = [];
  const health = async (queue?: string, binding?: ReceiptPaperSensor) => {
    calls.push([queue, binding]);
    const state = classifyQueue({ Name: queue!, Port: sensor.port, State: "Normal", Usb: "present", Roll: 126 }, binding);
    return new Map<string, QueueState>([[queue!, state]]);
  };
  const submit = (type: string, cfg = config) => printAdapter(cfg, {
    id: 1, terminalId: 2, type, status: "received", saleId: 1, reason: null,
    expiresAt: new Date(deadline()).toISOString(),
    print: { bitmap: Buffer.alloc(type === "print_receipt" ? 72 : 49 * 296).toString("base64"), copies: 1 },
  }, enumerate, queue => { writes.push(queue); return true; }, health)!.kick(deadline());
  await assert.rejects(submit("print_receipt"), e => e instanceof DrawerKickError && e.queue === "paper_out" && !e.bytesSent);
  await assert.rejects(submit("print_receipt", { ...config, receiptQueue: "Other" }),
    e => e instanceof DrawerKickError && !e.bytesSent);
  await submit("print_label");
  await submit("print_receipt", { ...config, receiptPaperSensor: undefined });
  routeHealth(config, enumerate, health);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["Receipt", sensor], ["Labels", undefined], ["Receipt", undefined], ["Receipt", undefined]]);
  assert.deepEqual(writes, ["Labels", "Receipt"]);
});

test("only the drawer sharing the receipt spooler receives the configured paper sensor", async t => {
  const previous = process.env.EZPOS_BRIDGE_DATA_DIR;
  const profile = mkdtempSync(join(tmpdir(), "ezpos-sim-sensor-"));
  process.env.EZPOS_BRIDGE_DATA_DIR = profile;
  t.after(() => {
    if (previous === undefined) delete process.env.EZPOS_BRIDGE_DATA_DIR;
    else process.env.EZPOS_BRIDGE_DATA_DIR = previous;
    assert.equal(dirname(resolve(profile)), resolve(tmpdir()));
    rmSync(profile, { recursive: true });
  });
  const credentials = { terminalId: 2, terminalName: "lab", secret: "fake", locationId: 3, pairedAt: "test" };
  const failures: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { status, detail } = JSON.parse(String(init.body));
    if (status === "failed") failures.push(detail.queue);
    const id = Number(url.split("/").at(-2));
    return Response.json({ success: true, data: { id, status, terminalId: credentials.terminalId } });
  });
  const bindings: (ReceiptPaperSensor | undefined)[] = [];
  const writes: string[] = [];
  const routes = [drawer, { ...drawer, printerName: "Other" },
    { name: "network", kind: "rawTcp" as const, host: "simulated.invalid" }];
  for (const [index, route] of routes.entries()) {
    await executeCommand({ ...config, printers: [route] }, credentials, {
      id: index + 1, terminalId: 2, type: "drawer_open", status: "received", saleId: null,
      reason: "lab", expiresAt: new Date(deadline()).toISOString(),
    }, {}, (printer, binding) => {
      bindings.push(binding);
      if (printer.kind === "rawTcp") return {
        printer, kick: async () => ({ sent: true, detail: {} }), dispose() {},
      };
      return new SpoolerAdapter(printer, {
        enumerate,
        health: async (queue?: string, probe?: ReceiptPaperSensor) =>
          new Map<string, QueueState>([[queue!, probe ? "paper_out" : "listed"]]),
        spool(queue) { writes.push(queue); return true; },
      }, binding);
    }, () => assert.fail("unexpected document"));
  }
  assert.deepEqual(bindings, [sensor, undefined, undefined]);
  assert.deepEqual(failures, ["paper_out"]);
  assert.deepEqual(writes, ["Other"]);
});
