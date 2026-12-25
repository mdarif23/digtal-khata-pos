import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response } from "express";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import {
  createDatabasePool, databasePoolOptions, databasePoolStats, isDatabaseUnavailable,
} from "./db.js";
import { sendSafeError } from "../utils/safeError.js";

test("checkout deadlines are bounded and custom server limits are configurable", () => {
  const options = databasePoolOptions({});
  assert.equal(options.max, 10);
  assert.equal(options.connectionTimeoutMillis, 5000);
  assert.equal(options.options, "-c timezone=UTC");
  assert.equal(options.query_timeout, undefined);
  assert.equal(databasePoolOptions({ DB_STATEMENT_TIMEOUT_MS: "0" }).statement_timeout, 0);
  assert.equal(databasePoolOptions({ DB_LOCK_TIMEOUT_MS: "100" }).lock_timeout, 100);
  for (const setting of ["0", "3s", "-1", "9999999999"]) {
    assert.throws(() => databasePoolOptions({ DB_CONNECTION_TIMEOUT_MS: setting }), /DB_CONNECTION_TIMEOUT_MS/);
  }
  assert.throws(() => databasePoolOptions({ EZPOS_RUNTIME: "store", DB_POOL_MAX: "1" }), /DB_POOL_MAX/);
});

test("classifies nested database failures and keeps SQL and credentials out of the response", () => {
  const unavailable = new Error("Secret query and parameter values", { cause: { code: "57014" } });
  assert.equal(isDatabaseUnavailable(unavailable), true);
  assert.equal(isDatabaseUnavailable({ cause: { code: "23505" } }), false);
  assert.equal(isDatabaseUnavailable({ code: "ECONNREFUSED" }), false);
  const circular = { cause: {} };
  circular.cause = circular;
  assert.equal(isDatabaseUnavailable(circular), false);
  const response = {
    status(status: number) { assert.equal(status, 503); return this; },
    json(body: { code: string }) {
      assert.equal(body.code, "DATABASE_UNAVAILABLE");
      assert.doesNotMatch(JSON.stringify(body), /Secret query/);
    },
  };
  sendSafeError(response as unknown as Response, unavailable, "Unexpected error");
});

test("pool error events are handled and omit raw error content", t => {
  const pool = createDatabasePool(databasePoolOptions({}));
  t.after(() => pool.end());
  const warn = t.mock.method(console, "warn", () => {});
  const error = new Error("postgresql://db-user:db-password@private.example/hidden-db");
  pool.emit("error", error);
  pool.emit("error", error);
  assert.equal(isDatabaseUnavailable(error), true);
  assert.equal(warn.mock.calls.length, 1);
  const entry = String(warn.mock.calls[0]?.arguments[0]);
  assert.doesNotMatch(entry, /postgresql|db-password|private.example|hidden-db/);
  assert.equal(JSON.parse(entry).event, "db_client_error");
});

test("expired waiters leave the queue and canceled work cannot poison the next checkout", {
  skip: process.env.INTEGRATION_TESTS !== "1",
  timeout: 10_000,
}, async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/ezpos_test");
  const pool = createDatabasePool(databasePoolOptions({
    DATABASE_URL: url.href, DB_POOL_MAX: "1", DB_CONNECTION_TIMEOUT_MS: "300",
    DB_STATEMENT_TIMEOUT_MS: "100", DB_LOCK_TIMEOUT_MS: "50",
  }));
  t.after(() => pool.end());
  const warn = t.mock.method(console, "warn", () => {});
  const client = await pool.connect();
  try {
    const { rows: [settings] } = await client.query(`SELECT current_database() AS name,
      current_setting('TimeZone') AS zone, current_setting('lock_timeout') AS timeout`);
    assert.equal(settings.name, "ezpos_test");
    assert.equal(settings.zone, "UTC");
    assert.equal(settings.timeout, "50ms");
    const pending = Promise.all([
      assert.rejects(pool.connect(), { code: "EZPOS_DB_ACQUIRE_TIMEOUT" }),
      assert.rejects(pool.query("SELECT 1"), isDatabaseUnavailable),
    ]);
    assert.deepEqual(databasePoolStats(pool), { max: 1, busy: 1, idle: 0, waiting: 2, total: 1 });
    await pending;
    assert.equal(databasePoolStats(pool).waiting, 0);
    assert.equal(JSON.parse(String(warn.mock.calls[0]?.arguments[0])).event, "db_acquire_failed");
  } finally {
    client.release();
  }
  const db = drizzle(pool);
  await assert.rejects(db.transaction(tx => tx.execute(sql`SELECT pg_sleep(0.5)`)), isDatabaseUnavailable);
  assert.equal(databasePoolStats(pool).idle, 1);
  assert.equal((await db.execute(sql`SELECT 1 AS healthy`)).rows[0]?.healthy, 1);
  assert.equal(databasePoolStats(pool).waiting, 0);
});
