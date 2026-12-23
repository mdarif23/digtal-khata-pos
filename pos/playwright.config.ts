import { defineConfig } from "@playwright/test";

const apiOrigin = process.env.E2E_API_ORIGIN ?? "http://localhost:3000";
const websiteOrigin = process.env.E2E_WEBSITE_ORIGIN ?? "http://localhost:3001";
const posOrigin = process.env.E2E_POS_ORIGIN ?? "http://localhost:5173";
const apiPort = new URL(apiOrigin).port;
const websitePort = new URL(websiteOrigin).port;
const posPort = new URL(posOrigin).port;
const testDatabaseUrl = process.env.E2E_DATABASE_URL ?? "postgresql://postgres@localhost:5433/ezpos_test";
if (new URL(testDatabaseUrl).pathname !== "/ezpos_test") throw new Error("Playwright requires an ezpos_test database URL.");
for (const origin of [apiOrigin, websiteOrigin, posOrigin]) {
  const parsed = new URL(origin);
  if (parsed.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || !parsed.port || parsed.origin !== origin) {
    throw new Error("Playwright service origins must be explicit loopback HTTP origins with ports.");
  }
}

/**
 * E2E for the POS SPA and the SaaS customer journeys. Playwright manages ALL
 * THREE dev servers:
 *  - backend (ezPosBackend) on :3000, pointed at a disposable `ezpos_test`
 *    database (default: a throwaway Postgres on :5433 — never the dev DB);
 *  - frontend (vite) on :5173 talking to that backend;
 *  - website (next) on :3001 — the SaaS customer journeys (sign-up, portal,
 *    admin) run against it.
 * Sessions are seeded by API (register → login → refresh cookie), because
 * the SPA keeps its access token in memory only.
 *
 * Set E2E_POS_ONLY=1 for suites that need just POS and its backend.
 * Set E2E_API_BUILT=1 after building the backend to test the compiled server.
 * Set E2E_POS_BUILT=1 to build and serve the POS with the test API origin.
 * Existing servers are never reused. Set the three E2E origin variables to
 * use isolated ports if a development server is already running.
 */
export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 45_000,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: posOrigin,
    trace: "retain-on-failure",
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
  },
  webServer: [
    ...(process.env.E2E_MEDIA_SHOP ? [{
      command: "npm run start -- --hostname localhost",
      cwd: "../ezPosStorefront",
      port: 3002,
      env: {...process.env,BACKEND_URL:apiOrigin},
      reuseExistingServer:false
    }]:[]),
    {
      command: process.env.E2E_POS_BUILT === "1"
        ? `npm run build && npm exec -- vite preview --strictPort --port ${posPort}`
        : `npm run dev -- --strictPort --port ${posPort}`,
      url: posOrigin,
      cwd: ".",
      env: {
        ...process.env,
        VITE_API_URL: `${apiOrigin}/api`,
        VITE_WEBSITE_URL: websiteOrigin,
      },
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      // The tsx watcher can stall the Windows test server on the first PDF
      // request. Playwright manages the server lifecycle for each run.
      command: process.env.E2E_API_BUILT === "1" ? "npm run start" : "node --import tsx src/server.ts",
      url: `${apiOrigin}/healthz`,
      cwd: "../ezPosBackend",
      env: {
        ...process.env,
        DATABASE_URL: testDatabaseUrl,
        BACKEND_URL: apiOrigin,
        AUTH_RATE_LIMIT_MAX: "10000",
        // All isolated browser contexts share one loopback IP. Keep an explicit
        // lower ceiling available for rate-limit tests.
        REFRESH_RATE_LIMIT_MAX: process.env.REFRESH_RATE_LIMIT_MAX ?? "10000",
        PORT: apiPort,
        CORS_ORIGINS: `${posOrigin},${websiteOrigin}`,
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    ...(process.env.E2E_POS_ONLY === "1" ? [] : [{
      command: `node node_modules/next/dist/bin/next dev --port ${websitePort}`,
      url: websiteOrigin,
      cwd: "../ezPosWebsite",
      env: {
        ...process.env,
        NEXT_PUBLIC_API_BASE_URL: apiOrigin,
        API_BASE_URL: apiOrigin,
        EZPOS_PLAYWRIGHT_WEBSITE: "1",
      },
      reuseExistingServer: false,
      timeout: 90_000,
    }]),
  ],
});
