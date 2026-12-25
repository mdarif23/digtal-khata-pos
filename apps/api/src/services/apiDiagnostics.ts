import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Request, RequestHandler, Response } from "express";

type PoolStats = { max: number; total: number; idle: number; busy: number; waiting: number };
const failures = new WeakMap<Response, string>();

// Only attach a fixed category. Never serialize a thrown value, which may
// contain SQL parameters, credentials or a third-party provider response.
export function noteApiFailure(res: Response, err: unknown, databaseUnavailable = false) {
  failures.set(res, databaseUnavailable ? "database_unavailable" :
    err instanceof TypeError ? "type_error" : err instanceof RangeError ? "range_error" :
    err instanceof SyntaxError ? "syntax_error" : "unexpected");
}
type Options = {
  pool: () => PoolStats;
  scheduler?: () => unknown;
  streams?: () => number;
  slowMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
};

// Only route templates and a small allowlist for requests that terminate
// before routing. In particular never record ticket URLs or receipt tokens.
const known = new Set(["/api/auth/me", "/api/auth/refresh", "/api/dashboard_summary",
  "/api/saas/overview", "/api/realtime/stream", "/api/cfd/stream", "/healthz", "/livez"]);
function routeName(req: Request) {
  const path = req.originalUrl.split("?", 1)[0];
  if (path && known.has(path)) return path;
  const template: unknown = req.route?.path;
  return typeof template === "string" ? template : "unmatched";
}

export function createApiDiagnostics(options: Options) {
  const slowMs = options.slowMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 60_000;
  const log = options.log ?? ((line: string) => console.warn(line));
  let active = 0, peak = 0, completed = 0, failed = 0, aborted = 0, slow = 0, preflights = 0;
  let emitted = 0, dropped = 0, windowStart = performance.now();
  const gauges = () => ({ active, streams: options.streams?.() ?? 0, pool: options.pool() });
  function emit(event: string, fields: Record<string, unknown>) {
    const now = performance.now();
    if (now - windowStart >= 1_000) {
      windowStart = now;
      emitted = 0;
    }
    // Do not let a dependency outage generate unbounded stderr writes.
    if (event !== "api_runtime" && ++emitted > 10) {
      dropped++;
      return;
    }
    log(JSON.stringify({ time: new Date().toISOString(), event, pid: process.pid, ...fields }));
  }
  const middleware: RequestHandler = (req, res, next) => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    const start = performance.now();
    const method = req.method;
    if (method === "OPTIONS") preflights++;
    peak = Math.max(++active, peak);
    const elapsed = () => Math.round(performance.now() - start);
    const stream = () => String(res.getHeader("Content-Type")).startsWith("text/event-stream");
    const details = () => ({ requestId, method, route: routeName(req), elapsedMs: elapsed(), ...gauges() });
    let warned = false;
    const timer = setTimeout(() => {
      if (stream()) return;
      warned = true;
      emit("api_request_pending", { ...details(), headersSent: res.headersSent });
    }, slowMs).unref();
    // close fires for both completion and disconnection. Never cancel a
    // financial transaction because a browser stopped waiting for it.
    res.once("close", () => {
      clearTimeout(timer);
      active--;
      if (stream()) return;
      const disconnected = !res.writableFinished;
      const error = res.statusCode >= 500;
      const late = warned || elapsed() >= slowMs;
      if (disconnected) aborted++;
      else completed++;
      if (error) failed++;
      if (late) slow++;
      if (disconnected || error || late) {
        emit(disconnected ? "api_request_aborted" : "api_request_finished", {
          ...details(), status: res.headersSent ? res.statusCode : null, slow: late,
          failure: failures.get(res),
        });
      }
    });
    next();
  };

  // Started once by the listening server, never by an imported app or test.
  function start() {
    const delay = monitorEventLoopDelay({ resolution: 20 });
    delay.enable();
    let previous = performance.eventLoopUtilization();
    let since = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const usage = performance.eventLoopUtilization(previous);
      previous = performance.eventLoopUtilization();
      const memory = process.memoryUsage();
      emit("api_runtime", {
        ...gauges(), intervalMs: Math.round(now - since), peak, completed, failed, aborted,
        slow, preflights, suppressed: dropped,
        eventLoopMaxMs: Math.round(delay.max / 1e6),
        eventLoopP99Ms: Math.round(delay.percentile(99) / 1e6),
        eventLoopBusyPct: Math.round(usage.utilization * 100),
        rssMiB: Math.round(memory.rss / 1048576), heapUsedMiB: Math.round(memory.heapUsed / 1048576),
        externalMiB: Math.round(memory.external / 1048576), jobs: options.scheduler?.(),
      });
      since = now;
      peak = active;
      completed = failed = aborted = slow = preflights = dropped = 0;
      delay.reset();
    }, intervalMs).unref();
    return () => { clearInterval(timer); delay.disable(); };
  }
  return { middleware, start };
}

// A flood of probes during an outage must not occupy all pool slots.
// Keep the single in-flight read until it actually settles, even if the
// response deadline expires. A later probe can then try the database again.
export function readinessProbe(read: () => Promise<unknown>, timeoutMs = 2_000) {
  let pending: Promise<boolean> | undefined;
  return () => {
    if (pending) return pending;
    pending = new Promise<boolean>(resolve => {
      const timeout = setTimeout(() => resolve(false), timeoutMs).unref();
      void Promise.resolve().then(read).then(() => resolve(true), () => resolve(false)).finally(() => {
        clearTimeout(timeout);
        pending = undefined;
      });
    });
    return pending;
  };
}
