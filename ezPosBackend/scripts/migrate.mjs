import "dotenv/config";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { readMigrationFiles } from "drizzle-orm/migrator";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required to apply migrations.");

const migrations = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL("../drizzle/", import.meta.url)),
});
const client = new pg.Client({ connectionString });
await client.connect();
try {
  const lock = await client.query("SELECT pg_try_advisory_lock(483135, 1) AS acquired");
  if (!lock.rows[0]?.acquired) throw new Error("Another ezPos migration is running.");
  await client.query("SET lock_timeout = '5s'");
  await client.query(`
    CREATE SCHEMA IF NOT EXISTS drizzle;
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id serial PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )
  `);
  const { rows } = await client.query("SELECT created_at FROM drizzle.__drizzle_migrations");
  const applied = new Set(rows.map(({ created_at }) => Number(created_at)));

  // Some merged migrations have timestamps earlier than preceding journal entries.
  for (const migration of migrations.filter(({ folderMillis }) => !applied.has(folderMillis))) {
    // PostgreSQL requires an enum addition to commit before later migrations use it.
    // Commit the SQL and Drizzle's journal entry together so failed files can be retried.
    await client.query("BEGIN");
    try {
      for (const statement of migration.sql) await client.query(statement);
      await client.query(
        "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)",
        [migration.hash, migration.folderMillis],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`Migration at journal timestamp ${migration.folderMillis} failed.`, { cause: error });
    }
  }
  console.info("Database migrations are up to date.");
} finally {
  await client.end();
}
