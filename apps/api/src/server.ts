// Imported for its startup-validation side effects: fails fast with a clear
// message when required configuration (e.g. AUTH_JWT_SECRET) is missing.
import "./config/env.js";
import { once } from "node:events";
import { env } from "./config/env.js";
import { storeEndpoint } from "./store/endpoint.js";
import { startRuntime, stopRuntime } from "./store/runtime.js";
import { buildApp } from "./app.js";
import { databasePoolStats, pool } from "./db/schema/index.js";
import { createApiDiagnostics } from "./services/apiDiagnostics.js";
import { stopEventStreams, eventStreamCount } from "./services/eventStreams.js";
import { ensureRbacSeed } from "./rbac/seed.js";
import { schedulerStats, startScheduler, stopScheduler } from "./jobs/scheduler.js";
import { bootstrapPlatformAdmin } from "./services/platformAdminBootstrap.js";
import {
  isSyncEnabled,
  startSyncAgent,
  stopSyncAgent,
} from "./sync/sync.agent.js";

try {
  await startRuntime();
} catch {
  if (!env.syncEnabled) throw new Error("Database profile or schema mismatch. Check migrations and runtime configuration.");
  console.error("Store identity unavailable. Recovery mode preserves existing receipts.");
}
const diagnostics = createApiDiagnostics({
  pool: databasePoolStats, streams: eventStreamCount, scheduler: schedulerStats,
  slowMs: env.slowRequestMs, intervalMs: env.diagnosticsIntervalMs,
});
const app = buildApp(diagnostics);

// Configurable for local development so the website (3001), POS frontend,
// and a second backend instance can run alongside the default port.
const PORT = Number(process.env.PORT) || 3000;

// Number of trusted reverse-proxy hops in front of this server. Requests'
// client IPs (used by the rate limiter) are derived from X-Forwarded-For
// only up to this hop count — set to 1 behind nginx/a load balancer, leave
// unset when the server is exposed directly.
const TRUST_PROXY = Number(process.env.TRUST_PROXY);
if (Number.isInteger(TRUST_PROXY) && TRUST_PROXY > 0) {
  app.set("trust proxy", TRUST_PROXY);
}

const localOrigin = env.syncEnabled ? process.env.EZPOS_STORE_ORIGIN : undefined;
const port = localOrigin ? Number(new URL(localOrigin).port || 443) : PORT;
// Paired drills stop and restart synthetic HTTP servers. Keep their test
// accounts and mock payments off the LAN, including during restart.
const testHost = process.env.INTEGRATION_TESTS === "1" ? "127.0.0.1" : undefined;
const server = localOrigin
  ? storeEndpoint(app, localOrigin).listen(port, "0.0.0.0")
  : app.listen({ port, ...(testHost && { host: testHost }) });

// Express 5 also invokes the listen callback on failure. Only the process
// that bound the port may run startup writes, scheduled jobs or sync.
try {
  await once(server, "listening");
} catch (error) {
  await stopRuntime();
  await pool.end();
  throw error;
}
console.log(`server is running on PORT ${port}`);
const stopDiagnostics = diagnostics.start();

if (!env.syncEnabled) {
  ensureRbacSeed().catch((err) => {
    console.error("RBAC permission seed failed:", err);
  });
  bootstrapPlatformAdmin().catch((err) => {
    console.error("Platform-admin bootstrap failed:", err);
  });
  startScheduler();
}

if (isSyncEnabled()) {
  console.log("LAN sync agent enabled — syncing with the cloud backend.");
  startSyncAgent();
}

// Graceful shutdown: stop accepting connections, let in-flight requests (and
// their database transactions) finish, then close the connection pool.
let draining = false;
async function shutdown(signal: string) {
  if (draining) return;
  draining = true;
  console.log(`${signal} received — shutting down gracefully.`);
  stopDiagnostics();
  stopScheduler();
  stopSyncAgent();
  stopEventStreams();
  server.close(async () => {
    try {
      await stopRuntime();
      await pool.end();
      process.exit(0);
    } catch (err) {
      console.error("Error while closing the database pool:", err);
      process.exit(1);
    }
  });
  // Failsafe: do not hang forever if a connection refuses to drain.
  setTimeout(() => {
    console.error("Timed out waiting for connections to drain — forcing exit.");
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
if(process.env.EZPOS_SERVICE_HOST==="1"){
  let stopping=false;
  const stop=()=>{
    if(stopping)return;
    stopping=true;
    process.stdin.pause();
    void shutdown("service");
  };
  process.stdin.once("end",stop);
  process.stdin.once("data",stop);
}
