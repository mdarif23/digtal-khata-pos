import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildApp } from "../app.js";
import { databasePoolStats, pool } from "../db/schema/index.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createApiDiagnostics } from "../services/apiDiagnostics.js";
import { drainEventStreams, eventStreamCount } from "../services/eventStreams.js";
import { connectTestDb } from "./helpers/db.js";
import { authHeaders, createOwnerCtx } from "./helpers/fixtures.js";

test("concurrent dashboards, auth, CORS, SSE cleanup and recovery from a saturated pool", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
  timeout: 60_000,
}, async t => {
  const guard = await connectTestDb();
  await guard.end();
  await ensureRbacSeed();
  const logs: string[] = [];
  const diagnostics = createApiDiagnostics({ pool: databasePoolStats, streams: eventStreamCount,
    log: line => logs.push(line), slowMs: 50, intervalMs: 200 });
  const server = buildApp(diagnostics).listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = diagnostics.start();
  t.after(async () => {
    stop();
    drainEventStreams();
    server.closeAllConnections();
    server.close();
    await pool.end();
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const ctx = await createOwnerCtx(base, "API stability fixture");
  const headers = authHeaders(ctx);
  const check = async (path: string, expected: number, options: RequestInit = { headers }) => {
    const start = performance.now();
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(12_000) });
    await response.arrayBuffer();
    assert.equal(response.status, expected, path + " returned " + response.status);
    assert.match(response.headers.get("x-request-id") ?? "", /^[a-f0-9-]{36}$/);
    return performance.now() - start;
  };
  const preflight = () => check("/api/auth/me", 204, { method: "OPTIONS", headers: {
    Origin: "http://localhost:5173", "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "authorization",
  } });
  const durations: number[] = [];
  const requested = Number(process.env.API_STABILITY_ROUNDS);
  const rounds = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 30) : 4;
  for (let round = 0; round < rounds; round++) {
    durations.push(...await Promise.all(Array.from({ length: 20 }, (_, index) =>
      index % 4 === 0 ? check("/api/dashboard_summary?period=today", 200) :
      index % 4 === 1 ? preflight() : check("/api/auth/me", 200))));
  }
  durations.sort((a, b) => a - b);
  assert.equal(durations.length, rounds * 20);
  t.diagnostic(JSON.stringify({ requests: durations.length, p95Ms: Math.round(durations[Math.ceil(durations.length * 0.95) - 1]!),
    maxMs: Math.round(durations.at(-1)!), pool: databasePoolStats() }));
  const ticket = await fetch(base + "/api/realtime/ticket", { method: "POST", headers, body: "{}" });
  assert.equal(ticket.status, 200);
  const { data } = await ticket.json() as { data: { ticket: string } };
  const stream = await fetch(base + "/api/realtime/stream?ticket=" + data.ticket);
  assert.equal(stream.status, 200);
  assert.equal(eventStreamCount(), 1);
  await delay(80);
  drainEventStreams();
  await stream.text();
  await delay(10);
  assert.equal(eventStreamCount(), 0);

  // Occupy only the test process's own slots. Do not lock data or alter
  // shared PostgreSQL settings. Both browser preflight and liveness must
  // still complete while readiness and auth fail with a bounded 503.
  const slots = databasePoolStats().max;
  assert.ok(slots >= 1 && slots <= 20);
  const clients = await Promise.all(Array.from({ length: slots }, () => pool.connect()));
  try {
    const waiting = Promise.all([check("/api/auth/me", 503), check("/healthz", 503)]);
    await Promise.all([preflight(), check("/livez", 200)]);
    const [authMs, healthMs] = await waiting;
    t.diagnostic(JSON.stringify({ saturatedAuthMs: Math.round(authMs), saturatedReadinessMs: Math.round(healthMs) }));
    assert.ok(healthMs < 3500);
  } finally {
    clients.forEach(client => client.release());
  }
  await Promise.all([check("/api/auth/me", 200), check("/healthz", 200)]);
  assert.equal(databasePoolStats().waiting, 0);
  assert.equal(databasePoolStats().busy, 0);
  assert.ok(logs.some(line => line.includes("api_runtime")));
  assert.ok(logs.some(line => line.includes("api_request_pending")));
  assert.ok(logs.some(line => line.includes('"status":503')));
  assert.ok(!logs.some(line => line.includes("/api/realtime/stream") || line.includes(ctx.token) ||
    line.includes(ctx.email) || line.includes(data.ticket)));
});
