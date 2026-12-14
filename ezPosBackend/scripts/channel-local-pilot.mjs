// Local-only smoke and contention pilot. Writes synthetic data to an existing
// disposable, migrated ezpos_test database. No deployment or external account.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const base = fileURLToPath(new URL("..", import.meta.url));
const web = fileURLToPath(new URL("../../ezPosWebsite/", import.meta.url));
const config = process.env;
if (config.NODE_ENV !== "test" || config.INTEGRATION_TESTS !== "1" || !URL.canParse(config.DATABASE_URL))
  throw Error("Local pilot requires test mode, integration tests and an isolated database.");
const url = new URL(config.DATABASE_URL);
if (
  !["postgres:", "postgresql:"].includes(url.protocol) ||
  url.hostname !== "127.0.0.1" ||
  url.pathname !== "/ezpos_test" ||
  url.search ||
  url.hash
)
  throw Error("Use only the disposable loopback ezpos_test database without URL options.");
const rounds = Number(config.CHANNEL_LOAD_ROUNDS ?? 3);
const clients = Number(config.CHANNEL_LOAD_CONCURRENCY ?? 16);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 30);
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 64);

const temp = mkdtempSync(join(tmpdir(), "ezpos-pilot-"));
const path = join(temp, "load.log");
// Do not inherit application configuration, provider credentials or .env files.
const env = Object.fromEntries(
  Object.entries(config).filter(([name]) =>
    /^(path|systemroot|windir|comspec|pathext|tmp|temp|tmpdir|home|userprofile|localappdata|appdata|puppeteer_cache_dir)$/i.test(
      name,
    ),
  ),
);
Object.assign(env, {
  DATABASE_URL: url.href,
  NODE_ENV: "test",
  INTEGRATION_TESTS: "1",
  PAYMENT_PROVIDER: "mock",
  DOTENV_CONFIG_PATH: join(temp, "no.env"),
  BACKEND_URL: "http://127.0.0.1:3000",
  AUTH_JWT_SECRET: randomBytes(36).toString("hex"),
  INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  CHANNEL_LOAD_ROUNDS: String(rounds),
  CHANNEL_LOAD_CONCURRENCY: String(clients),
});
function run(name, args, cwd = base, extra = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 900000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw Error(
      name + " failed. Run the individual check in the isolated test environment for diagnostic output.",
    );
  }
  console.error("Passed · " + name);
  return result.stdout;
}
let written = false;
try {
  run("Starter downloads", ["scripts/channel-starters.mjs", "--check"]);
  run("API reference", ["scripts/storefront-reference.mjs"]);
  run("readiness regression", ["--test", "scripts/channel-health.test.mjs"]);
  run("developer explorer", ["developers.browser.cjs"], web);
  run("mobile dashboard", ["integrations.browser.cjs"], web);
  run("merchant browser journey", ["--import", "tsx", "scripts/channel-browser-check.mjs"]);
  const output = run(
    "checkout load",
    [
      "--import",
      "tsx",
      "--test",
      "--test-reporter=spec",
      "--test-force-exit",
      "--test-name-pattern",
      "commercial mixed load",
      "src/test/storefront.integration.test.ts",
    ],
    base,
    { CHANNEL_LOAD: "1" },
  );
  writeFileSync(path, output, { flag: "wx", mode: 0o600 });
  written = true;
  const report = run("stock and replay counts", [
    "scripts/channel-load-report.mjs",
    path,
    String(rounds),
    String(clients),
  ]);
  process.stdout.write(report);
} finally {
  if (written) unlinkSync(path);
  rmdirSync(temp);
}
