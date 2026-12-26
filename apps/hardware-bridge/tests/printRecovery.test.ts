import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { printAdapter } from "../src/adapters/printAdapter.js";
import { SpoolerAdapter, spoolDocument } from "../src/adapters/spoolerAdapter.js";
import { parseConfig } from "../src/config/config.js";
import { classifyPrinter, type QueueState } from "../src/diagnostics/printerHealth.js";
import { executeCommand, routeHealth, runOnce } from "../src/services/commandLoop.js";
import { executionLog } from "../src/services/execution.js";
import { DrawerKickError, type AckStatus, type BridgeCommand } from "../src/types.js";

const config = parseConfig({
  backendUrl: "https://simulated.invalid", receiptQueue: "Receipt", labelQueue: "Label", printers: [],
});
const credentials = {
  terminalId: 2, terminalName: "simulated", locationId: 3, secret: "fake", pairedAt: "2026-01-01T00:00:00Z",
};
const queues = { print_receipt: "Receipt", print_label: "Label" };
const enumerate = () => ["Label", "Receipt (Copy 1)", "Receipt", "Label (Copy 1)"];
const ready = async () => new Map<string, QueueState>([["Receipt", "listed"], ["Label", "listed"]]);
const deadline = () => Date.now() + 60000;

const drawer = { name: "drawer", kind: "spooler", printerName: "Receipt" } as const;
test("drawer checks the exact queue and fresh health before sending a single simulated pulse", async () => {
  const writes: { name: string; bytes: number[] }[] = [];
  const adapter = (list: typeof enumerate, health: typeof ready) => new SpoolerAdapter(drawer, {
    enumerate: list, health,
    spool(name, _title, bytes) { writes.push({ name, bytes: Array.from(bytes) }); return true; },
  });
  const unsent = (e: unknown) => e instanceof DrawerKickError && !e.bytesSent;
  for (const state of ["offline", "attention", "paper_out", "jammed", "unknown", "missing", "unavailable"] as const) {
    const blocked = adapter(enumerate, async () => (await ready()).set("Receipt", state));
    await assert.rejects(blocked.kick(deadline()), unsent);
  }
  for (const list of [() => ["Label"], () => ["Receipt", "Receipt"], () => ["Receipt", "receipt"],
    () => { throw Error("enumeration unavailable"); }]) {
    await assert.rejects(adapter(list, ready).kick(deadline()), unsent);
  }
  await assert.rejects(adapter(enumerate, async () => new Map()).kick(deadline()), unsent);
  await assert.rejects(adapter(enumerate, async () => { throw Error("probe failed"); }).kick(deadline()), unsent);
  await assert.rejects(adapter(enumerate, ready).kick(0), unsent);
  assert.deepEqual(writes, []);
  assert.equal((await adapter(enumerate, ready).kick(deadline())).sent, true);
  assert.deepEqual(writes, [{ name: "Receipt", bytes: [27, 112, 0, 25, 250] }]);
});

test("a drawer deadline that lapses during the health check prevents the simulated write", async t => {
  const until = deadline();
  let writes = 0;
  const adapter = new SpoolerAdapter(drawer, {
    enumerate, spool() { writes++; return true; },
    async health() { t.mock.method(Date, "now", () => until); return ready(); },
  });
  await assert.rejects(adapter.kick(until), e => e instanceof DrawerKickError && !e.bytesSent && !e.queue);
  assert.equal(writes, 0);
});

test("drawer, receipt and label report only safe queue faults and never replay after recovery", async t => {
  const previous = process.env.EZPOS_BRIDGE_DATA_DIR;
  const profile = mkdtempSync(join(tmpdir(), "ezpos-sim-fault-"));
  process.env.EZPOS_BRIDGE_DATA_DIR = profile;
  t.after(() => {
    if (previous === undefined) delete process.env.EZPOS_BRIDGE_DATA_DIR;
    else process.env.EZPOS_BRIDGE_DATA_DIR = previous;
    assert.equal(dirname(resolve(profile)), resolve(tmpdir()));
    rmSync(profile, { recursive: true });
  });

  const replies: { status: AckStatus; detail?: { queue?: string } }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const id = Number(url.split("/").at(-2));
    const reply = JSON.parse(String(options.body));
    replies.push(reply);
    return Response.json({ success: true, data: { id, status: reply.status, terminalId: credentials.terminalId } });
  });

  let writes = 0;
  let id = 0;
  for (const type of ["drawer_open", "print_receipt", "print_label"] as const) {
    const target = type === "print_label" ? "Label" : "Receipt";
    for (const fault of ["paper_out", "jammed", "offline", "attention", "unknown", "missing", "unavailable",
      "private-driver-data"] as const) {
      replies.length = 0;
      const command: BridgeCommand = {
        type, id: ++id, terminalId: credentials.terminalId, status: "received", reason: null,
        expiresAt: new Date(deadline()).toISOString(), saleId: type === "print_receipt" ? id : null,
        ...(type !== "drawer_open" && { print: {
          bitmap: Buffer.alloc(type === "print_receipt" ? 72 : 49 * 296).toString("base64"), copies: 1,
        } }),
      };
      let recovered = false;
      let attempts = 0;
      const io = {
        enumerate() {
          attempts++;
          return !recovered && fault === "missing" ? enumerate().filter(name => name !== target) : enumerate();
        },
        async health() {
          if (recovered) return ready();
          if (fault === "unavailable") throw Error("private-driver-data");
          return (await ready()).set(target, fault as QueueState);
        },
        spool() { writes++; return true; },
      };
      const submit = () => executeCommand({ ...config, printers: [drawer] }, credentials, command, {},
        printer => new SpoolerAdapter(printer, io),
        (cfg, job) => printAdapter(cfg, job, io.enumerate, io.spool, io.health));
      await submit();
      assert.deepEqual(replies.map(r => r.status), ["validated", "executing", "failed"]);
      assert.equal(replies.at(-1)?.detail?.queue, fault === "private-driver-data" ? "unknown" : fault);
      assert.doesNotMatch(JSON.stringify(replies), /private-driver-data|Receipt|Label/);
      recovered = true;
      await submit();
      assert.equal(attempts, 1);
      assert.equal(writes, 0);
      assert.equal(replies.filter(r => r.status === "failed").length, 1);
    }
  }
});

test("queue polling reports readiness only after a positive health result", async () => {
  for (const result of ["listed", "unknown", "unavailable"] as const) {
    const name = "Simulated " + result;
    const probe = () => routeHealth({ ...config, printers: [{ ...drawer, printerName: name }] },
      () => [name], async () => {
        if (result === "unavailable") throw Error("timed out");
        return new Map<string, QueueState>(result === "listed" ? [[name, "listed"]] : []);
      });
    assert.equal(probe().queue, "unknown");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(probe().queue, result);
  }
});

test("a disconnect before opening a queue is retryable, while a write interruption remains uncertain", () => {
  const calls: string[] = [];
  let offline = true;
  const submit = () => spoolDocument("simulated", "job", Buffer.from([1]), deadline(), () => ({
    openPrinter() {
      calls.push("open");
      if (offline) throw Error("disconnected");
      return 1;
    },
    writeRawJob() { calls.push("write"); throw Error("interrupted"); },
    closePrinter() { calls.push("close"); },
  }));
  assert.throws(submit, e => e instanceof DrawerKickError && !e.bytesSent);
  offline = false;
  assert.throws(submit, /interrupted/);
  assert.deepEqual(calls, ["open", "open", "write", "close"]);
});

for (const type of ["print_receipt", "print_label"] as const) {
  const queue = queues[type];
  const command = (id: number): BridgeCommand => ({
    type, id, terminalId: credentials.terminalId, status: "received", reason: null,
    expiresAt: new Date(deadline()).toISOString(), saleId: type === "print_receipt" ? id : null,
    print: { bitmap: Buffer.alloc(type === "print_receipt" ? 72 * 256 : 49 * 296, id).toString("base64"), copies: 1 },
  });

  test(`${type} blocks faults before dispatch and resumes only on the assigned healthy queue`, async () => {
    const writes: string[] = [];
    const spool = (name: string) => { writes.push(name); return true; };
    const blocked = async (list: typeof enumerate, health: typeof ready) => {
      const adapter = printAdapter(config, command(1), list, spool, health)!;
      await assert.rejects(adapter.kick(deadline()), e => e instanceof DrawerKickError && !e.bytesSent);
    };
    for (const state of ["Offline", "PaperOut", "PaperJam", "Unknown", "DoorOpen", "", "Normal, Unknown"]) {
      await blocked(enumerate, async () => (await ready()).set(queue, classifyPrinter(state)));
    }
    await blocked(() => enumerate().filter(name => name !== queue), ready);
    await blocked(() => [...enumerate(), queue], ready);
    await blocked(() => { throw Error("spooler unavailable"); }, ready);
    await blocked(enumerate, async () => { throw Error("status timed out"); });
    await blocked(enumerate, async () => new Map());
    await assert.rejects(printAdapter(config, command(1), enumerate, spool, ready)!.kick(0),
      e => e instanceof DrawerKickError && !e.bytesSent);
    assert.deepEqual(writes, []);
    const other = type === "print_receipt" ? queues.print_label : queues.print_receipt;
    const restored = async () => (await ready()).set(other, "offline").set(queue, classifyPrinter("Normal"));
    assert.ok((await printAdapter(config, command(2), enumerate, spool, restored)!.kick(deadline())).sent);
    assert.deepEqual(writes, [queue]);
  });

  test(`${type} simulates 100 successes and 4 faults and reconciles lost replies without replay`, async t => {
    const previous = process.env.EZPOS_BRIDGE_DATA_DIR;
    const profile = mkdtempSync(join(tmpdir(), "ezpos-sim-print-"));
    process.env.EZPOS_BRIDGE_DATA_DIR = profile;
    t.after(() => {
      if (previous === undefined) delete process.env.EZPOS_BRIDGE_DATA_DIR;
      else process.env.EZPOS_BRIDGE_DATA_DIR = previous;
      assert.equal(dirname(resolve(profile)), resolve(tmpdir()));
      rmSync(profile, { recursive: true });
    });

    const replies: { id: number; status: AckStatus; detail?: { recovered?: boolean; note?: string } }[] = [];
    let disconnected = true;
    t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
      if (url.endsWith("/claim")) return Response.json({ success: true, data: [] });
      const id = Number(url.split("/").at(-2));
      const { status, detail } = JSON.parse(String(options.body));
      replies.push({ id, status, detail });
      if (disconnected && !["validated", "executing"].includes(status)) throw Error("lost reply");
      return Response.json({ success: true, data: { id, status, terminalId: credentials.terminalId } });
    });
    const writes: string[] = [];
    const noDrawer = () => assert.fail("unexpected drawer command");
    const submit = (id: number) => executeCommand(config, credentials, command(id), {}, noDrawer,
      (cfg, job) => printAdapter(cfg, job, enumerate, (target, title) => {
        writes.push(target + " " + title);
        if (id === 1) throw new DrawerKickError("refused before write", false);
        if (id === 2) throw new DrawerKickError("partial write", true);
        if (id === 3) throw Error("disconnect during write");
        return id !== 4;
      }, ready));

    const outcomes: AckStatus[] = ["failed", "unknown_outcome", "unknown_outcome", "unknown_outcome", "completed"];
    for (let id = 1; id <= outcomes.length; id++) await submit(id);
    const pending = outcomes.map((status, i) => ({ id: i + 1, status }));
    const log = executionLog(config, credentials);
    assert.deepEqual(log.pending(), pending);
    assert.doesNotMatch(replies.find(r => r.id === 4 && r.status === "unknown_outcome")?.detail?.note ?? "", /accepted/i);
    // Empty claims and no drawer assignment keep the recovery poll entirely local.
    await runOnce(config, credentials, {}, noDrawer);
    assert.deepEqual(log.pending(), pending);
    disconnected = false;
    replies.length = 0;
    await runOnce(config, credentials, {}, noDrawer);
    assert.deepEqual(replies, pending.map(result => ({ ...result, detail: { recovered: true } })));
    assert.deepEqual(log.pending(), []);
    for (let id = 1; id <= 104; id++) {
      await submit(id);
      if (id > outcomes.length) assert.equal(replies.at(-1)?.status, "completed");
    }
    assert.deepEqual(writes, Array.from({ length: 104 }, (_, i) => queue + " ezPos " + type + " #" + (i + 1)));
    assert.deepEqual(log.pending(), []);
  });
}
