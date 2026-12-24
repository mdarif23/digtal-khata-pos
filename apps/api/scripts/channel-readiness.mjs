// Read-only rollout inventory. Run in the intended environment with a
// read-only account. Output contains counts, no merchant data or secrets.
import "dotenv/config";
import pg from "pg";
import { channelHealth } from "./channel-health.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const journal = JSON.parse(
  fs.readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
).entries;
const files = readMigrationFiles({ migrationsFolder });
const flags = [];
const env = process.env;
const report = {
  timestamp: new Date().toISOString(),
  mode: env.NODE_ENV === "production" ? "live" : "sandbox",
  flags,
};
const flag = (problem, active) => {
  if (active) flags.push(problem);
};
const connection = env.DATABASE_URL;
if (!connection) throw Error("Configure the target database.");
const client = new pg.Client({
  connectionString: connection,
  connectionTimeoutMillis: 5000,
  options: "-c default_transaction_read_only=on",
});
try {
  await client.connect();
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query("SET LOCAL statement_timeout='10s'");
  if ((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only !== "on")
    throw Error("Read-only check failed.");
  const applied = await client.query("SELECT hash,created_at FROM drizzle.__drizzle_migrations");
  const byDate = new Map(applied.rows.map((r) => [Number(r.created_at), r.hash]));
  report.pending = journal.filter((e) => !byDate.has(e.when)).map((e) => e.tag);
  report.changedChannelMigrations = journal
    .filter(
      (e) =>
        e.idx >= 226 &&
        e.idx <= 235 &&
        byDate.has(e.when) &&
        files.find((f) => f.folderMillis === e.when)?.hash !== byDate.get(e.when),
    )
    .map((e) => e.tag);
  flag("Review pending migrations", report.pending.length);
  flag(
    "Compare channel migration contents with the applied revision",
    report.changedChannelMigrations.length,
  );
  // A migration entry alone does not prove a restored schema is usable.
  // Check the catalog independently so a gap here doesn't hide channel health.
  const indexes = {
    products_name_search_idx: "products",
    variants_sku_search_idx: "product_variants",
    variants_barcode_search_idx: "product_variants",
    products_business_page_idx: "products",
    sale_payments_receipt_idx: "sale_payments",
    sales_invoice_search_idx: "sales",
    purchases_number_search_idx: "purchases",
  };
  const { rows: [schema] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='pg_trgm') AS trigram,
      ARRAY(SELECT key FROM jsonb_each_text($1::jsonb) spec
        WHERE NOT EXISTS (SELECT 1 FROM pg_index idx
          WHERE idx.indexrelid = to_regclass(spec.key)
          AND idx.indrelid = to_regclass(spec.value)
          AND idx.indisvalid AND idx.indisready)
        ORDER BY key) AS missing_or_invalid_indexes,
      (SELECT pg_get_expr(d.adbin, d.adrelid)
       FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
       WHERE d.adrelid=to_regclass('sale_payments') AND a.attname='payment_date') AS payment_default`,
    [indexes],
  );
  report.schema = {
    trigram: schema.trigram,
    missingOrInvalidIndexes: schema.missing_or_invalid_indexes,
    utcPaymentDefault: /^\(?now\(\) AT TIME ZONE 'UTC'(?:::text)?\)?$/i.test(schema.payment_default ?? ""),
  };
  flag("Review catalog search extension (0226)", !report.schema.trigram);
  flag("Review catalog, receipt and search indexes (0226–0228)", report.schema.missingOrInvalidIndexes.length);
  flag("Review UTC payment date default (0229)", !report.schema.utcPaymentDefault);
  flag("Configure the integration encryption key", !env.INTEGRATION_ENCRYPTION_KEY?.trim());
  let https = false;
  try {
    const url = new URL(env.BACKEND_URL);
    https =
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.origin === env.BACKEND_URL?.trim();
  } catch {}
  flag("Set the public HTTPS backend origin and test callback delivery", !https);
  flag("Enable background workers", env.JOBS_ENABLED?.trim() === "false");
  flag("Replace simulated gateway for provider testing", env.PAYMENT_PROVIDER !== "sslcommerz");
  if (!journal.some((e) => e.idx >= 230 && e.idx <= 235 && !byDate.has(e.when))) {
    const checks = await channelHealth(client, report.mode);
    report.checks = checks;
    flag("No connected shop to evaluate", !checks.connected);
    for (const [k, v] of Object.entries(checks)) if (k !== "connected") flag(k, v);
  }
  await client.query("ROLLBACK");
  report.result = flags.length ? "review_required" : "local_checks_passed";
  if (flags.length) process.exitCode = 2;
} catch (error) {
  report.result = "check_failed";
  report.code = /^[A-Z0-9]{5}$/.test(error.code ?? "") ? error.code : "UNAVAILABLE";
  process.exitCode = 1;
} finally {
  await client.end();
  console.log(JSON.stringify(report, null, 2));
}
