import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import express, { type Response } from "express";
import { createApiDiagnostics, noteApiFailure, readinessProbe } from "./apiDiagnostics.js";
import { eventStreamCount, stopEventStreams, trackEventStream, writeEvent } from "./eventStreams.js";

test("diagnostics correlate pending and aborted reads without exposing headers, tokens or path parameters", async t => {
  const logs: string[] = [];
  const diagnostics = createApiDiagnostics({
    pool: () => ({ max: 6, busy: 6, idle: 0, waiting: 1, total: 6 }),
    log: line => logs.push(line), slowMs: 15, intervalMs: 50,
  });
  const app = express();
  app.use(diagnostics.middleware);
  const reached = Promise.withResolvers<string>();
  app.get("/receipts/:token", (_, res) => reached.resolve(res.get("X-Request-Id")!));
  app.get("/boom", (_, res) => {
    noteApiFailure(res, new Error("private-query"), true);
    res.status(503).end();
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = diagnostics.start();
  t.after(() => { stop(); server.closeAllConnections(); server.close(); });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const controller = new AbortController();
  const pending = fetch(origin + "/receipts/private-path?ticket=private-ticket", {
    signal: controller.signal, headers: { Authorization: "Bearer private-header", "X-Request-Id": "private-id" },
  }).catch(e => e.name);
  const id = await reached.promise;
  assert.match(id, /^[a-f0-9-]{36}$/);
  await delay(75);
  controller.abort();
  assert.equal(await pending, "AbortError");
  await fetch(origin + "/boom");
  await delay(40);
  const entries = logs.map(line => JSON.parse(line));
  assert.deepEqual(entries.filter(e => e.requestId === id).map(e => e.event),
    ["api_request_pending", "api_request_aborted"]);
  assert.ok(entries.some(e => e.event === "api_runtime" && e.rssMiB > 0 && e.eventLoopMaxMs >= 0));
  assert.ok(entries.some(e => e.status === 503 && e.route === "/boom" && e.failure === "database_unavailable"));
  assert.ok(entries.some(e => e.route === "/receipts/:token" && e.pool.waiting === 1));
  assert.ok(!logs.join("").includes("private-"));
});

test("readiness coalesces concurrent probes, fails promptly and recovers after a stalled check", async () => {
  let calls = 0;
  const stalled = Promise.withResolvers<void>();
  const ready = readinessProbe(async () => { if (++calls === 1) await stalled.promise; }, 10);
  const results = await Promise.all([ready(), ready(), ready(), delay(30)]);
  assert.deepEqual(results.slice(0, 3), [false, false, false]);
  assert.equal(await ready(), false);
  assert.equal(calls, 1);
  stalled.resolve();
  await delay(0);
  assert.equal(await ready(), true);
  assert.equal(calls, 2);
});

test("event streams prune slow or already disconnected clients", () => {
  let cleanups = 0;
  const res = Object.assign(new EventEmitter(), {
    writableLength: 262144, destroyed: false,
    destroy(this: EventEmitter & { destroyed: boolean }) { this.destroyed = true; this.emit("close"); },
    write() { assert.fail("no further buffering"); },
  }) as unknown as Response;
  trackEventStream(res, () => cleanups++);
  assert.equal(eventStreamCount(), 1);
  assert.equal(writeEvent(res, "data: event\n\n"), false);
  assert.equal(eventStreamCount(), 0);
  trackEventStream(res, () => cleanups++);
  assert.equal(eventStreamCount(), 0);
  assert.equal(cleanups, 2);
});

test("shutdown ends existing streams and those still authenticating", () => {
  let closed = 0;
  const attach = () => {
    const res = Object.assign(new EventEmitter(), {
      end(this: EventEmitter) { this.emit("close"); },
    }) as unknown as Response;
    trackEventStream(res, () => closed++);
  };
  attach();
  stopEventStreams();
  attach();
  assert.equal(closed, 2);
  assert.equal(eventStreamCount(), 0);
});
