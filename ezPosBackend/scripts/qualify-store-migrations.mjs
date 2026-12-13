// Local scratch cluster only. No operations on the source database.
import pg from "pg";
import assert from "node:assert/strict";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = new URL(process.env.DATABASE_URL);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.pathname, "/ezpos_test");
assert.equal(base.search, "");
assert.ok(Number(base.port) > 1024 && base.port !== "5432");
assert.equal(process.env.INTEGRATION_TESTS, "1");
const admin = new pg.Client({ connectionString: base.href });
await admin.connect();
const suffix = randomUUID().replaceAll("-", "");
const scratch = "ezpos_pre_" + suffix,
  restored = "ezpos_recovery_" + suffix;
const created = [];
const dir = mkdtempSync(join(tmpdir(), "ezpos-rehearsal-")),
  file = join(dir, "before.dump");
async function open(name) {
  await admin.query("CREATE DATABASE " + name + " TEMPLATE template0");
  created.push(name);
  const url = new URL(base);
  url.pathname = "/" + name;
  const c = new pg.Client({ connectionString: url.href });
  await c.connect();
  return c;
}
const start = Date.now();
const snap = async (c) =>
  (
    await c.query(
      "select count(*) sales,sum(final_total) gross,(select count(*) from products) products,(select count(*) from storefronts) stores from sales",
    )
  ).rows[0];
const run = (exe, args) =>
  execFileSync(exe, args, {
    env: {
      ...process.env,
      PGHOST: base.hostname,
      PGPORT: base.port,
      PGUSER: base.username,
      PGPASSWORD: decodeURIComponent(base.password),
      PGDATABASE: scratch,
    },
    stdio: "inherit",
  });
try {
  const c = await open(scratch);
  let before;
  try {
    const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
    assert.equal(migrations.length, 222);
    await c.query(
      "create schema drizzle;create table drizzle.__drizzle_migrations(id serial primary key, hash text not null,created_at bigint)",
    );
    for (const m of migrations.slice(0, 215)) {
      await c.query("begin");
      for (const stmt of m.sql) await c.query(stmt);
      await c.query("insert into drizzle.__drizzle_migrations(hash,created_at) values($1,$2)", [
        m.hash,
        m.folderMillis,
      ]);
      await c.query("commit");
    }
    await c.query(`insert into users(email,password_hash,full_name) values('fixture@example.test','disabled','Fixture');
 insert into businesses(name,slug,created_by_user_id) select 'Fixture','fixture',id from users where email='fixture@example.test';
 insert into storefronts(name,subdomain,theme_id,business_id) select 'Fixture','fixture','cornerstone-general',id from businesses where slug='fixture';
 insert into products(name,business_id) select 'Product',id from businesses where slug='fixture';
 insert into sales(business_id,channel,final_total) select id,'custom_storefront',123.45 from businesses where slug='fixture'`);
    before = await snap(c);
    assert.equal(before.gross, "123.45");
    console.log("QUALIFY pre-release through 0214", before);
    run("pg_dump", ["-Fc", "--no-owner", "--no-acl", "-f", file, scratch]);
  } finally {
    await c.end();
  }
  for (const db of [scratch, restored]) {
    const url = new URL(base);
    url.pathname = "/" + db;
    if (db === restored) {
      const recovered = await open(restored);
      try {
        const t = Date.now();
        run("pg_restore", ["-e", "--no-owner", "--no-acl", "-d", restored, file]);
        assert.deepEqual(await snap(recovered), before);
        assert.equal(
          (await recovered.query("select count(*) from drizzle.__drizzle_migrations")).rows[0].count,
          "215",
        );
        console.log(
          "PASS restored original journal and totals to separate database in ms",
          Date.now() - t,
        );
      } finally {
        await recovered.end();
      }
    }
    for (let i = 0; i < 2; i++)
      execFileSync(process.execPath, ["scripts/migrate.mjs"], {
        env: { ...process.env, DATABASE_URL: url.href },
        stdio: "inherit",
      });
    const upgraded = new pg.Client({ connectionString: url.href });
    await upgraded.connect();
    try {
      assert.deepEqual(await snap(upgraded), before);
      assert.equal(
        (await upgraded.query("select origin_storefront_id from sales")).rows[0].origin_storefront_id,
        null,
      );
      assert.equal(
        (await upgraded.query("select count(*) from drizzle.__drizzle_migrations")).rows[0].count,
        "222",
      );
      console.log("PASS upgrade through 0221, migration replay, totals and unknown attribution");
    } finally {
      await upgraded.end();
    }
  }
  console.log("QUALIFY rehearsal_ms=" + (Date.now() - start));
} finally {
  for (const name of created) await admin.query("DROP DATABASE " + name);
  await admin.end();
  try {
    unlinkSync(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  rmdirSync(dir);
}
