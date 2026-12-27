import {executionLog} from "../src/services/execution.js";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
process.env.EZPOS_BRIDGE_DATA_DIR=mkdtempSync(join(tmpdir(),"bridge-tests-"));
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import * as http from "node:http";
import * as net from "node:net";
import { executeCommand, runOnce, runLoop, routeHealth } from "../src/services/commandLoop.js";
import { AuthError } from "../src/services/bridgeClient.js";
import { RawTcpAdapter } from "../src/adapters/rawTcpAdapter.js";
import type {
  BridgeConfig,
  DrawerAdapter,
  DrawerKickResult,
  PrinterConfig,
  TerminalCredentials,
} from "../src/types.js";
import { DrawerKickError } from "../src/types.js";

/**
 * Command-loop integration tests against a mock ezPos backend that mimics
 * the bridge endpoints (claim / ack). Hardware adapters are replaced with
 * scripted mocks — physical hardware is verified separately on a real
 * machine (see README). The one REAL-hardware-behavior test uses an
 * actual refused TCP connection to prove the failed-vs-unknown split.
 */

interface MockState {
  pending: { id: number; type: string }[];
  acks: { commandId: number; status: string; detail?: Record<string, unknown> }[];
  nextId: number;
  authMode: "ok" | "reject";
  failAck?: string;
}

function startMockBackend(): Promise<{ url: string; state: MockState; close: () => Promise<void> }> {
  const state: MockState = { pending: [], acks: [], nextId: 100, authMode: "ok" };
  const server = http.createServer((request, response) => {
    const auth = request.headers.authorization ?? "";
    if (state.authMode !== "ok" || auth !== "Bearer test-secret") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, message: "Bad terminal credentials." }));
      return;
    }
    const body: unknown[] = [];
    request.on("data", (chunk) => body.push(chunk));
    request.on("end", () => {
      const payload =
        body.length > 0 ? (JSON.parse(body.join("") as string) as Record<string, unknown>) : {};
      if (request.url === "/api/bridge/commands/claim" && request.method === "POST") {
        const delivered = state.pending;
        state.pending = [];
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            success: true,
            data: delivered.map((command) => ({
              ...command,
              status: "received",expiresAt:new Date(Date.now()+15000).toISOString(),
              terminalId: 1,
              saleId: null,
              reason: null,
            })),
          }),
        );
        return;
      }
      const ackMatch = request.url?.match(/^\/api\/bridge\/commands\/(\d+)\/ack$/);
      if (ackMatch && request.method === "POST") {
        const status = String(payload.status);
        state.acks.push({
          commandId: Number(ackMatch[1]),
          status,
          detail: payload.detail as Record<string, unknown> | undefined,
        });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ success: true, data: {
          id: Number(ackMatch[1]), status, terminalId: state.failAck === status ? 99 : 1,
        } }));
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, message: "not found" }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        state,
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

const credentials: TerminalCredentials = {
  terminalId: 1,
  secret: "test-secret",
  terminalName: "Mock Terminal",
  locationId: 1,
  pairedAt: new Date().toISOString(),
};

/** Scripted adapter for behavior tests. */
function makeAdapter(script: () => Promise<DrawerKickResult>): (printer: PrinterConfig) => DrawerAdapter {
  return () => ({
    printer: { name: "scripted", kind: "rawTcp", host: "scripted" },
    kick: script,
    dispose: () => undefined,
  });
}

describe("command loop", () => {
  let backend: Awaited<ReturnType<typeof startMockBackend>>;

  before(async () => {
    backend = await startMockBackend();
  });

  after(async () => {
    await backend.close();
  });

  function config(): BridgeConfig {
    return {
      backendUrl: backend.url,
      pollIntervalMs: 10,
      printers: [{ name: "scripted", kind: "rawTcp", host: "scripted" }],
    };
  }

  function issueCommand(type = "drawer_open"): number {
    const id = backend.state.nextId++;
    backend.state.pending.push({ id, type });
    return id;
  }

  function acksFor(commandId: number): string[] {
    return backend.state.acks
      .filter((ack) => ack.commandId === commandId)
      .map((ack) => ack.status);
  }

  it("runs the full lifecycle: claim → validated → executing → completed", async () => {
    const commandId = issueCommand();
    await runOnce(config(), credentials, {}, makeAdapter(async () => ({
      sent: true,
      detail: { adapter: "scripted", note: "kick delivered" },
    })));
    assert.deepEqual(acksFor(commandId), ["validated", "executing", "completed"]);
  });

  it("requires matching validation and execution acknowledgements before sending bytes", async () => {
    let kicks = 0;
    try {
      for (const status of ["validated", "executing", "completed"]) {
        backend.state.failAck = status;
        const id = issueCommand();
        await runOnce(config(), credentials, {}, makeAdapter(async () => {
          kicks++;
          return { sent: true, detail: {} };
        }));
        assert.equal(acksFor(id).at(-1), status);
        assert.equal(kicks, status === "completed" ? 1 : 0);
      }
    } finally {
      delete backend.state.failAck;
    }
  });

  it("does not claim success when the adapter cannot confirm transmission", async () => {
    const id = issueCommand();
    await runOnce(config(), credentials, {}, makeAdapter(async () => ({ sent: false, detail: {} })));
    assert.deepEqual(acksFor(id), ["validated", "executing", "unknown_outcome"]);
  });

  it("keeps a pre-crash execution marker and never dispatches its duplicate",async()=>{
    const id=issueCommand();
    const first=executionLog(config(),credentials);
    assert.equal(first.begin(id),true);
    let kicks=0;
    await runOnce(config(),credentials,{},makeAdapter(async()=>{kicks++;return {sent:true,detail:{}};}));
    assert.equal(kicks,0);
    assert.equal(executionLog(config(),credentials).begin(id),false);
    assert.ok(!acksFor(id).includes("completed"));
  });

  it("unacknowledged commands cannot starve later receipts and never kick twice",async()=>{
    const identity={...credentials,pairedAt:"2026-11-01T00:00:00.000Z"};
    const journal=executionLog(config(),identity);
    for(let id=901;id<=912;id++){
      assert.ok(journal.begin(id));
      journal.record(id,"completed");
    }
    assert.equal(journal.pending().length,10);
    assert.deepEqual(journal.pending().slice(0,2).map(r=>r.id),[911,912]);
    let kicks=0;
    for(let i=0;i<2;i++)await runOnce(config(),identity,{},makeAdapter(async()=>{kicks++;return {sent:true,detail:{}};}));
    assert.equal(kicks,0);
    assert.equal(journal.pending().length,0);
    assert.equal(journal.begin(912),false);
  });

  it("acks failed for unsupported command types without executing", async () => {
    const commandId = issueCommand("time_travel");
    await runOnce(config(), credentials, {}, makeAdapter(async () => {
      throw new Error("adapter must never run");
    }));
    assert.deepEqual(acksFor(commandId), ["failed"]);
  });

  it("acks failed when nothing left the machine (safe to retry)", async () => {
    const commandId = issueCommand();
    await runOnce(config(), credentials, {}, makeAdapter(async () => {
      throw new DrawerKickError("printer unreachable", false);
    }));
    assert.deepEqual(acksFor(commandId), ["validated", "executing", "failed"]);
  });

  it("acks unknown_outcome when bytes may have reached the printer", async () => {
    const commandId = issueCommand();
    await runOnce(config(), credentials, {}, makeAdapter(async () => {
      throw new DrawerKickError("socket died mid-write", true);
    }));
    assert.deepEqual(acksFor(commandId), ["validated", "executing", "unknown_outcome"]);
  });

  it("a refused raw TCP connection is failed (nothing sent), never unknown", async () => {
    const commandId = issueCommand();
    // Port 1 on loopback is refused — a real pre-send failure through the
    // actual rawTcp adapter (no mocks).
    await runOnce(config(), credentials, {}, () =>
      new RawTcpAdapter({ name: "refused", kind: "rawTcp", host: "127.0.0.1", port: 1 }, { connectMs: 500, ioMs: 500 }),
    );
    assert.deepEqual(acksFor(commandId), ["validated", "executing", "failed"]);
  });

  it("claiming returns each command exactly once", async () => {
    const commandId = issueCommand();
    await runOnce(config(), credentials, {}, makeAdapter(async () => ({ sent: true, detail: {} })));
    const second = await runOnce(config(), credentials, {}, makeAdapter(async () => ({ sent: true, detail: {} })));
    assert.equal(second, 0);
    assert.ok(backend.state.acks.some((ack) => ack.commandId === commandId));
  });

  it("converts backend 401s into AuthError so the loop can stop", async () => {
    backend.state.authMode = "reject";
    try {
      await assert.rejects(
        () => runOnce(config(), credentials),
        (error: unknown) => error instanceof AuthError,
      );
    } finally {
      backend.state.authMode = "ok";
    }
  });

  it("runLoop stops cleanly on the stop predicate", async () => {
    let cycles = 0;
    await runLoop(config(), credentials, {
      maxBackoffMs: 20,
      sleep: async () => {
        cycles += 1;
      },
      shouldStop: () => cycles >= 1,
    });
    assert.ok(cycles >= 1);
  });

  it("backs off on repeated failures and resets the delay after a successful poll", async () => {
    let poll = 0;
    const delays: number[] = [];
    await runLoop(config(), credentials, {
      io: {
        health: () => {
          if (++poll !== 4) throw Error("Simulated poll failure");
          return { version: "test", route: "spooler", queue: "listed" };
        },
        drawer: () => assert.fail("Unexpected drawer request"),
        document: () => assert.fail("Unexpected print request"),
      },
      maxBackoffMs: 30,
      sleep: async ms => { delays.push(ms); },
      shouldStop: () => poll >= 5,
    });
    assert.deepEqual(delays, [10, 20, 30, 10, 10]);
  });

  it("recovers an unconfirmed drawer result on the next poll without repeating any output", async () => {
    const drawer = issueCommand();
    const receipt = issueCommand("print_receipt");
    const writes: string[] = [];
    const send = (type: string) => makeAdapter(async () => {
      writes.push(type);
      return { sent: true, detail: {} };
    });
    let polls = 0;
    backend.state.failAck = "completed";
    try {
      await runLoop(config(), credentials, {
        io: {
          health: () => ({ version: "test", route: "spooler", queue: "listed" }),
          drawer: send("drawer"),
          document: (_, command) => send(command.type)(config().printers[0]!),
        },
        sleep: async () => {
          polls++;
          delete backend.state.failAck;
        },
        shouldStop: () => polls >= 3,
      });
    } finally {
      delete backend.state.failAck;
    }
    assert.deepEqual(writes, ["drawer", "print_receipt"]);
    for (const id of [drawer, receipt]) {
      assert.deepEqual(acksFor(id), ["validated", "executing", "completed", "completed"]);
      assert.equal(backend.state.acks.find(ack => ack.commandId === id && ack.detail?.recovered)?.status, "completed");
    }
  });

  it("reports queue visibility without sending a signal or a printer name",()=>{
    const probe=(name:string)=>routeHealth({...config(),printers:[{name:"primary",kind:"spooler",printerName:name}]},()=>["দোকান"]);
    assert.deepEqual(probe("দোকান"),{route:"spooler",version:"0.1.0",queue:"unknown"});
    assert.equal(probe("renamed").queue,"missing");
    assert.equal(routeHealth({...config(),printers:[]}).route,"unassigned");
    assert.equal(routeHealth(config()).queue,"unknown");
  });

  it("sends exactly once per ID in 100 duplicate deliveries and refuses stale or ambiguous routes",async()=>{
    let writes=0;
    const adapter=makeAdapter(async()=>{ writes++;return {sent:true,detail:{}}; });
    const valid={terminalId:1,type:"drawer_open",status:"received",saleId:null,reason:null,expiresAt:new Date(Date.now()+60000).toISOString()};
    for(let i=0;i<100;i++){
      const request={...valid,id:1000+i};
      await executeCommand(config(),credentials,request,{},adapter);
      await executeCommand(config(),credentials,request,{},adapter);
    }
    await executeCommand(config(),credentials,{...valid,id:1300,expiresAt:new Date(0).toISOString()},{},adapter);
    await executeCommand({...config(),printers:[...config().printers,...config().printers]},credentials,{...valid,id:1301},{},adapter);
    assert.equal(writes,100);
  });

  it("executeCommand surfaces the honest no-open-sensor caveat in the detail", async () => {
    const commandId = issueCommand();
    await executeCommand(
      config(),
      credentials,
      { id: commandId, terminalId: 1, type: "drawer_open", status: "received", expiresAt:new Date(Date.now()+15000).toISOString(), saleId: null, reason: null },
      {},
      makeAdapter(async () => ({
        sent: true,
        detail: { adapter: "scripted", note: "no open-sensor feedback" },
      })),
    );
    const ack = backend.state.acks.find((entry) => entry.commandId === commandId && entry.status === "completed");
    assert.ok(ack);
    assert.equal(ack.detail?.note, "no open-sensor feedback");
  });
});
