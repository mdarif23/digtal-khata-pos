import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const db = new URL(process.env.E2E_DATABASE_URL ?? "about:blank");
if (
  !["postgresql:", "postgres:"].includes(db.protocol) ||
  db.hostname !== "127.0.0.1" ||
  !db.port ||
  db.pathname !== "/ezpos_test" ||
  db.search ||
  db.hash
) {
  throw new Error(
    "Set E2E_DATABASE_URL to a disposable 127.0.0.1 PostgreSQL port and ezpos_test database.",
  );
}
const sustained = process.env.E2E_CORE_POS_SUSTAINED === "1";
const isolated = process.env.E2E_ISOLATED_PORTS === "1";
const api = sustained ? "http://localhost:3014" : isolated ? "http://localhost:3015" : "http://localhost:3000";
const website = isolated ? "http://localhost:3016" : "http://localhost:3001";
// Keep the test bundle, service worker and IndexedDB off the live register origin.
const posPort = isolated ? 5185 : 5173;
const pos = "http://localhost:" + posPort;
process.env.E2E_POS_ORIGIN = pos;
process.env.E2E_API_ORIGIN = api;
const shop = (process.env.MERCHANT_FIXTURE ??= "paper-" + randomUUID().slice(0, 12));
if (!/^paper-[a-f0-9-]{12}$/.test(shop)) throw new Error("Invalid local merchant fixture");
const token = randomUUID();
const next = {
  NODE_ENV: "production",
  EZPOS_QUALIFICATION_BUILD: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  BACKEND_URL: api,
};
const start = "node node_modules/next/dist/bin/next start --hostname localhost --port ";
const servers: NonNullable<PlaywrightTestConfig["webServer"]> = [
    {
      command: "node --import tsx scripts/merchant-test-server.mjs",
      cwd: "../ezPosBackend",
      url: api + "/healthz",
      reuseExistingServer: false,
      env: {
        NODE_ENV: "test",
        E2E_ISOLATED_PORTS: isolated ? "1" : "0",
        E2E_SUSTAINED_SERVER: sustained ? "1" : "0",
        ACCESS_TOKEN_TTL_MINUTES: sustained ? "45" : "15",
        DATABASE_URL: db.href,
        AUTH_JWT_SECRET: randomUUID(),
        STOREFRONT_RENDERER_TOKEN: token,
        AUTH_RATE_LIMIT_MAX: "10000",
        CORS_ORIGINS: pos + "," + website,
        EMAIL_PROVIDER: "console",
        PAYMENT_PROVIDER: "mock",
        JOBS_ENABLED: "false",
        EZPOS_SYNC_ENABLED: "false",
        STORAGE_PROVIDER: "local",
        MEDIA_ROOT: join(tmpdir(), shop),
        INTEGRATION_TESTS: "1",
      },
    },
    {
      command: start + (isolated ? 3016 : 3001),
      cwd: "../ezPosWebsite",
      port: (isolated ? 3016 : 3001),
      env: { ...next, API_BASE_URL: api },
      reuseExistingServer: false,
    },
    {
      command: start + (isolated ? 3017 : 3002),
      cwd: "../ezPosStorefront",
      port: (isolated ? 3017 : 3002),
      env: { ...next, STOREFRONT_DEV_SUBDOMAIN: shop, STOREFRONT_RENDERER_TOKEN: token },
      reuseExistingServer: false,
    },
    {
      command:
        "node node_modules/vite/bin/vite.js preview --outDir node_modules/.cache/" + (isolated ? "merchant-isolated" : "merchant-pos") + " --host localhost --port " + posPort + " --strictPort",
      cwd: ".",
      port: posPort,
      env: { VITE_API_URL: api + "/api", VITE_WEBSITE_URL: website },
      reuseExistingServer: false,
    },
  ];
export default defineConfig({
  testDir: "./e2e",
  testMatch:
    process.env.E2E_CORE_POS_LOAD === "1"
      ? ["core-pos-concurrency.spec.ts", "core-pos-load.spec.ts"]
      : "hosted-merchant.qualification.ts",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 120000,
  expect: { timeout: 12000 },
  use: { baseURL: pos, actionTimeout: 12000 },
  webServer: process.env.E2E_MULTI_API === "1" ? [
    servers[0]!,
    { ...servers[0]!, url: "http://localhost:3018/healthz", env: { ...servers[0]!.env, E2E_SECOND_API: "1" } },
  ] : sustained ? servers.slice(0, 1) : process.env.E2E_CORE_POS_LOAD === "1" ? [servers[0]!, servers[3]!] : servers,
});
