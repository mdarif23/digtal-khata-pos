import "dotenv/config";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgTransaction } from "drizzle-orm/pg-core";
import { Pool, type PoolConfig } from "pg";

function setting(source: NodeJS.ProcessEnv, name: string, fallback: number, allowZero = false) {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < (allowZero ? 0 : 1) || n > 2_147_483_647) {
    throw new Error(`Invalid ${name}. Expected a ${allowZero ? "nonnegative" : "positive"} integer.`);
  }
  return n;
}

export function databasePoolOptions(source: NodeJS.ProcessEnv): PoolConfig {
  const max = setting(source, "DB_POOL_MAX", 10);
  // The store holds one session-level advisory lock for its lifetime.
  if (max < 2 && (source.EZPOS_RUNTIME === "store" || source.EZPOS_SYNC_ENABLED === "true")) {
    throw new Error("DB_POOL_MAX must allow a store lock and a separate request connection.");
  }
  return {
    connectionString: source.DATABASE_URL,
    application_name: "ezpos-api",
    max,
    keepAlive: true,
    connectionTimeoutMillis: setting(source, "DB_CONNECTION_TIMEOUT_MS", 5_000),
    // Server-side cancellation leaves PostgreSQL in control of rollback.
    // A JS Promise.race or pg query_timeout could abandon a live write.
    statement_timeout: setting(source, "DB_STATEMENT_TIMEOUT_MS", 120_000, true),
    lock_timeout: setting(source, "DB_LOCK_TIMEOUT_MS", 30_000, true),
    idle_in_transaction_session_timeout: setting(source, "DB_IDLE_TRANSACTION_TIMEOUT_MS", 120_000, true),
    // Reports compare UTC wall-clock strings through ::timestamp.
    options: "-c timezone=UTC",
  };
}

export function databasePoolStats(target: Pool = pool) {
  const total = target.totalCount;
  const idle = target.idleCount;
  return { max: target.options.max, total, idle, waiting: target.waitingCount, busy: total - idle };
}

// Scope transport failures to this pool. A refused payment-provider
// connection must not be mislabeled as an outage of the database.
const connectionFailures = new WeakSet<object>();
export function isDatabaseUnavailable(error: unknown): boolean {
  for (let depth = 0; depth < 6 && error && typeof error === "object"; depth++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (connectionFailures.has(error) || code === "EZPOS_DB_ACQUIRE_TIMEOUT" ||
        (typeof code === "string" && /^(08[A-Z0-9]{3}|53300|55P03|57014|57P0[123]|25P03)$/.test(code))) return true;
    error = cause;
  }
  return false;
}

type CheckoutCallback = Parameters<Pool["connect"]>[0];

class ApiPool extends Pool {
  private readonly lastWarning = new Map<string, number>();

  constructor(config: PoolConfig) {
    super(config);
    // pg emits errors on the pool for idle clients but on the client for
    // checked-out transactions. An unhandled error would terminate Node.
    const disconnected = (error: Error) => {
      connectionFailures.add(error);
      this.warn("db_client_error", error);
    };
    this.on("error", disconnected);
    this.on("acquire", client => client.on("error", disconnected));
    this.on("release", (error, client) => {
      client.off("error", disconnected);
      if (isDatabaseUnavailable(error)) this.warn("db_query_unavailable", error);
    });
  }

  private warn(event: string, error?: Error, waitedMs?: number) {
    const now = Date.now();
    if (now - (this.lastWarning.get(event) ?? 0) < 1_000) return;
    this.lastWarning.set(event, now);
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    console.warn(JSON.stringify({
      time: new Date(now).toISOString(), event, pool: databasePoolStats(this),
      ...(code && /^[A-Z0-9_]{3,32}$/.test(code) && { code }), waitedMs,
    }));
  }

  // pool.query uses the callback path and Drizzle transactions use promises.
  // Delegate queueing and timeout removal entirely to pg-pool in both cases.
  override connect(): Promise<import("pg").PoolClient>;
  override connect(callback: CheckoutCallback): void;
  override connect(callback?: CheckoutCallback) {
    const started = performance.now();
    const observe = (error?: Error) => {
      const waitedMs = Math.round(performance.now() - started);
      if (error) {
        connectionFailures.add(error);
        if (/^(timeout exceeded when trying to connect|connection terminated due to connection timeout)$/i.test(error.message)) {
          Object.assign(error, { code: "EZPOS_DB_ACQUIRE_TIMEOUT" });
        }
        this.warn("db_acquire_failed", error, waitedMs);
      } else if (waitedMs >= 1_000) {
        this.warn("db_acquire_slow", undefined, waitedMs);
      }
    };
    if (callback) {
      return super.connect((error, client, release) => {
        observe(error);
        callback(error, client, release);
      });
    }
    return super.connect().then(client => {
      observe();
      return client;
    }, (error: Error) => {
      observe(error);
      throw error;
    });
  }
}

export function createDatabasePool(options: PoolConfig): Pool {
  return new ApiPool(options);
}

export const pool = createDatabasePool(databasePoolOptions(process.env));

export type DbTransaction = PgTransaction<
  NodePgQueryResultHKT,
  Record<string, never>,
  ExtractTablesWithRelations<Record<string, never>>
>;
