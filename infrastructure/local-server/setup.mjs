#!/usr/bin/env node
// First install only. Never rotate existing keys or change an existing role.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backendDir, cloudOrigin, envPath, option, verifyMigrations } from "./common.mjs";

const dataDir = process.env.EZPOS_LOCAL_DATA_DIR || (process.env.EZPOS_STORE_PROFILE_DIR ? path.join(process.env.EZPOS_STORE_PROFILE_DIR,"data") : path.join(homedir(), ".ezpos-local"));
const key = size => randomBytes(size).toString("base64url");
let step = "checking for an existing installation";

function run(program, args, env, input) {
  const result = spawnSync(program, args, {
    shell: false, cwd: backendDir, windowsHide: true, encoding: "utf8",
    stdio: "pipe", env, input, maxBuffer: 8 * 1024 * 1024,
  });
  // Never echo command lines, database messages or connection strings.
  if (result.status !== 0) throw new Error("Setup command failed.");
  return result.stdout.trim();
}

function databaseOptions(url) {
  if (!["postgresql:", "postgres:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !/^\/[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(url.pathname) ||
      !url.username || url.search || url.hash) throw new Error("Invalid database URL.");
  return {
    ...process.env, PGHOST: url.hostname.replace(/[\[\]]/g, ""), PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1),
  };
}

function sql(url, statement) {
  return run(process.env.EZPOS_PSQL_PATH || (process.platform==="win32"?"psql.exe":"psql"), ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"], databaseOptions(url), statement + "\n");
}

export function sourceBuild(backend, packaged) {
  if (packaged) return null;
  const root = path.resolve(backend, "../..");
  if (path.join(root, "apps", "api") !== backend)
    throw Error("Use the prebuilt installer for the installed service.");
  return {
    npmArgs: ["--prefix", root, "ci", "--include=dev"],
    compiler: path.join(root, "node_modules", "typescript", "bin", "tsc"),
  };
}

function install() {
  if (existsSync(envPath) || existsSync(dataDir)) {
    console.error("Existing installation detected. Setup stopped. Preserve the data directory and .env.");
    process.exitCode = 1;
    return;
  }
  step = "checking the service package";
  const packaged=process.env.EZPOS_PREBUILT==="true";
  if(packaged && !["dist/src/server.js","dist/src/store/enroll.js","scripts/migrate.mjs","node_modules/pg/package.json"].every(entry=>existsSync(path.join(backendDir,entry))))
    throw new Error("Incomplete service package.");
  step = "validating the local database and HTTPS cloud origin";
  const admin = option("--pg-url", process.env.EZPOS_PG_ADMIN_URL);
  const existing = option("--database-url", process.env.EZPOS_LOCAL_DATABASE_URL);
  if (Boolean(admin) === Boolean(existing)) throw new Error("Choose a database mode.");
  const cloud = cloudOrigin(option("--cloud", "https://api.ezpos.com"));
  const name = option("--db", "ezpos_local");
  const user = option("--db-user", "ezpos_local");
  if (![name, user].every(x => /^[a-z_][a-z0-9_]{0,62}$/.test(x))) throw new Error("Invalid database name.");
  const url = new URL(admin || existing);
  databaseOptions(url);
  step = "checking the source workspace";
  const build = sourceBuild(backendDir, packaged);
  step = "checking all journaled migrations";
  const schema = verifyMigrations(backendDir);
  if (admin) {
    step = "checking for an existing database or role";
    if (sql(url, `SELECT EXISTS(SELECT FROM pg_roles WHERE rolname='${user}')
      OR EXISTS(SELECT FROM pg_database WHERE datname='${name}');`) !== "f") throw new Error("Already exists.");
  } else {
    step = "confirming the dedicated database is empty";
    if (["/postgres", "/template0", "/template1"].includes(url.pathname) ||
        sql(url, "SELECT EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema');") !== "f") {
      throw new Error("Existing objects found.");
    }
  }

  if(process.argv.includes("--check")){
    console.log("Installation checks passed. No database, profile or service was created.");
    console.log("Database mode · "+(admin?"new dedicated database":"existing empty database"));
    console.log("Package · "+(packaged?"prebuilt":"source build")+" · schema "+String(schema).padStart(4,"0"));
    console.log("Next, repeat without --check, then pair the store before opening counters.");
    return;
  }
  step = "reserving a new installation directory";
  mkdirSync(dataDir, { mode: 0o700 });
  if (admin) {
    step = "creating a dedicated role and database";
    const password = key(24);
    sql(url, `CREATE ROLE "${user}" LOGIN PASSWORD '${password}';`);
    sql(url, `CREATE DATABASE "${name}" OWNER "${user}";`);
    url.username = user;
    url.password = password;
    url.pathname = "/" + name;
  }
  step = "writing a new configuration";
  const lines = [
    "# ezPos LAN server. Preserve these keys separately from database backups.",
    "NODE_ENV=production",
    "PAYMENT_PROVIDER=sslcommerz",
    "STOREFRONT_RENDERER_TOKEN=" + key(48),
    "EMAIL_PROVIDER=none",
    "JOBS_ENABLED=false",
    "AUTH_JWT_SECRET=" + key(48),
    "INTEGRATION_ENCRYPTION_KEY=" + key(32),
    "BACKUP_ENCRYPTION_KEY=" + key(32),
    "BACKUP_ENCRYPTION_KEY_VERSION=1",
    "DATABASE_URL=" + url.href,
    "PORT=3000",
    "EZPOS_RUNTIME=store",
    "EZPOS_SYNC_ENABLED=true",
    "EZPOS_SYNC_PAUSED=true",
    "EZPOS_SYNC_CLOUD_URL=" + cloud,
    "EZPOS_SYNC_INTERVAL_SECONDS=60",
    "",
  ];
  writeFileSync(envPath, lines.join("\n"), { flag: "wx", mode: 0o600 });
  const child = { ...process.env };
  delete child.EZPOS_PG_ADMIN_URL;
  delete child.EZPOS_LOCAL_DATABASE_URL;
  delete child.EZPOS_PAIR_SECRET;
  step = "installing backend dependencies";
  if (build) {
    const npm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const args = build.npmArgs;
    if (process.platform === "win32") run(process.execPath, [npm, ...args], child);
    else run("npm", args, child);
  }
  step = "applying journaled migrations";
  run(process.execPath, ["scripts/migrate.mjs"], { ...child, DATABASE_URL: url.href });
  const fingerprint = sql(url, "UPDATE store_runtime SET profile='store' WHERE singleton AND profile IS NULL RETURNING fingerprint;");
  if (!/^[0-9a-f-]{36}$/.test(fingerprint)) throw new Error("Store profile not initialized.");
  writeFileSync(envPath, "EZPOS_DATABASE_FINGERPRINT=" + fingerprint + "\n", { flag: "a", mode: 0o600 });
  step = "building the backend";
  if (build) run(process.execPath, ["--max-old-space-size=5120", build.compiler], child);
  console.log("Setup complete. Sync remains paused. Protect .env and review DEPLOYMENT.md before starting.");
  const directory = build ? "apps/api" : "ezPosBackend";
  if (option("--service") === "nssm") console.log("NSSM application arguments should point to dist/src/server.js in " + directory + ".");
  if (option("--service") === "task") console.log("Use Task Scheduler with the " + directory + " working directory and npm start.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    install();
  } catch {
    console.error("Setup stopped while " + step + ". Preserve any files created and contact support before retrying.");
    process.exitCode = 1;
  }
}
