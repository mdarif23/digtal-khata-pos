# Investigating an API stall

## What the browser test reproduced

When a register closed while its realtime ticket was still loading, the late response could open an event stream after cleanup. A second visit overwrote the reference to that stream. The development React remount sequence made the race repeatable.

In Chromium on local HTTP/1.1, six register visits left six open streams. A separate sign-in tab in the same browser context timed out before its profile preflight reached the API. An independent HTTP client still received a successful health response. With the fix, eight visits each returned to zero streams, peak usage was one, and the other tab completed its preflight and profile read. This reproduces the reported symptoms. There was no trace from the original incident to establish whether it had any other contributors.

Each visit now owns its ticket request, event source and retry timer. Closing the register cancels all three. A network interruption while the register is open still obtains a fresh one-time ticket.

## If the UI hangs again

1. Record the time, browser, API origin and open register or display tabs. In the browser Network panel inspect the request timing and count open event streams. Avoid sharing unredacted HAR files, cookies, receipt URLs or stream tickets.
2. From a separate client check the same API origin. For local cloud development use `curl.exe --max-time 4 http://localhost:3000/livez` and `curl.exe --max-time 4 http://localhost:3000/healthz`. The first checks the HTTP process. The second shares one outstanding database check across callers and returns 503 after a two-second deadline. Store mode retains its separate runtime readiness checks.
3. Match the response's `X-Request-Id` with the API process logs. Request diagnostics cover pending requests, slow responses, disconnects and server errors. Fast successful requests are counted in aggregate. The absence of an individual log entry alone cannot establish that the request never reached the server.
4. For a sale or payment with an uncertain outcome, check the receipt, ledger or pending checkout before trying again. A client disconnect does not cancel a running transaction.

| Observation | What to inspect |
| --- | --- |
| Browser shows queueing or stalled before sending, separate client succeeds | Check idle register tabs and open event streams. Confirm the preflight reached the server using the Network panel and API or proxy counts. |
| Liveness succeeds, readiness fails | Look for pool waiters, acquisition failures and database lock waits. |
| Both checks are slow | Look for stretched runtime intervals, event loop delay, CPU or memory pressure, and network or proxy delays. |
| Scheduled work is delayed | Compare the oldest running and queued job ages for deadlines, sync and maintenance. Check provider responses and database pressure. |

## Diagnostic events

The listening API writes structured diagnostics to stderr. Capture this stream in the normal process logs. Times are UTC. No extra public diagnostics endpoint is required.

- `api_request_pending`, `api_request_finished` and `api_request_aborted` include a server-generated request ID, method, route template or allowlisted path, elapsed time and pool state. These diagnostics omit request bodies, headers, path parameters and query strings. Open event streams are excluded from slow-response warnings.
- `api_runtime` reports interval counts for completed requests, preflights, aborts, server errors and slow responses. Active requests include open streams. It also includes memory, event loop delay and utilization, pool occupancy and job queues. Individual request logs are limited to ten per second per process. The suppressed count appears in the next snapshot.
- `db_acquire_slow`, `db_acquire_failed`, `db_client_error` and `db_query_unavailable` are rate-limited per event type. Check whether busy connections are near the maximum and whether waiting callers accumulate.

For an aggregate view from PostgreSQL, run the following read-only query with a monitoring account.

```sql
SELECT state, wait_event_type, wait_event, count(*) AS sessions,
       count(*) FILTER (WHERE cardinality(pg_blocking_pids(pid)) > 0) AS blocked
FROM pg_stat_activity
WHERE datname = current_database() AND application_name = 'ezpos-api'
GROUP BY state, wait_event_type, wait_event;
```

## Defaults and verification

See [the API environment example](../apps/api/.env.example). Each API process defaults to ten database connections, a five-second acquisition deadline, a 30-second lock wait and 120-second limits for statements and idle transactions. Store mode needs a separate slot for the runtime lock. Review long reports against these limits before rollout. Setting an individual PostgreSQL statement, lock or idle transaction limit to zero inherits the server setting. The slow request threshold defaults to five seconds and the runtime interval to one minute.

Run the browser regression from `apps/web-pos` with `node --test e2e/realtime-stability.mjs`. It needs Playwright Chromium and uses three isolated loopback origins. It bundles the real POS realtime client with a simulated ticket and profile service.

For API integration tests use an isolated local, migrated `ezpos_test` database with test credentials. The tests create synthetic records and deliberately occupy the test process's pool. From `apps/api` with `DATABASE_URL` pointing to that database, set `NODE_ENV=test` and `INTEGRATION_TESTS=1` and run

```sh
node --import tsx --test --test-concurrency=1 --test-force-exit src/services/apiDiagnostics.test.ts src/config/db.test.ts src/test/apiStability.integration.test.ts
```

The default is four rounds of 20 simultaneous requests. Set `API_STABILITY_ROUNDS` to a number from 1 to 30 for a longer run. The suite checks CORS, profile and dashboard reads, closing a real stream, liveness during pool exhaustion, bounded errors and recovery. The measured latencies apply to the synthetic local fixture only.
