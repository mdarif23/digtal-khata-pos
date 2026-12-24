import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { chromium } from "../../web-pos/node_modules/playwright/index.mjs";
if (
  process.env.EZPOS_PLAYWRIGHT_WEBSITE !== "1" ||
  process.env.NEXT_PUBLIC_API_BASE_URL !== "http://127.0.0.1:3298"
)
  throw new Error(
    "Use the isolated test build and API settings in DELIVERY.md",
  );
const cli = process.argv[2];
if (!cli)
  throw new Error("Supply an absolute path to lighthouse/cli/index.js.");
mkdirSync("coverage", { recursive: true });
const api = createServer((req, res) => {
  res.writeHead(
    req.method === "OPTIONS" || req.url === "/api/subscription-plans"
      ? 200
      : 401,
    {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "http://127.0.0.1:3297",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type,authorization",
    },
  );
  res.end(
    JSON.stringify(
      req.url === "/api/subscription-plans"
        ? [
            {
              id: 1,
              name: "Example",
              slug: "trial",
              interval: "monthly",
              price: 0,
              currency: "BDT",
              signupTrialDays: 14,
            },
            {
              id: 2,
              name: "Example retail",
              slug: "sample",
              interval: "monthly",
              price: 500,
              currency: "BDT",
            },
          ]
        : {},
    ),
  );
});
await new Promise((r) => api.listen(3298, "127.0.0.1", r));
const app = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "-p", "3297", "-H", "127.0.0.1"],
  {
    windowsHide: true,
    stdio: "inherit",
    env: { ...process.env, API_BASE_URL: "http://127.0.0.1:3298" },
  },
);
try {
  await new Promise((r) => setTimeout(r, 1800));
  const result = spawn(
    process.execPath,
    [
      cli,
      "http://127.0.0.1:3297/",
      "--quiet",
      "--no-enable-error-reporting",
      "--output=json",
      "--output-path=coverage/lab.json",
      "--chrome-flags=--headless --disable-gpu --no-first-run",
    ],
    {
      windowsHide: true,
      stdio: "inherit",
      env: { ...process.env, CHROME_PATH: chromium.executablePath() },
    },
  );
  const status = await new Promise((r) => result.once("exit", r));
  if (status !== 0) throw new Error("Lighthouse failed");
  const report = JSON.parse(readFileSync("coverage/lab.json", "utf8"));
  for (const [k, v] of Object.entries(report.categories))
    console.log(
      k,
      v.score,
      v.auditRefs
        .filter((a) => a.weight && report.audits[a.id].score === 0)
        .map((a) => a.id),
    );
  for (const k of [
    "largest-contentful-paint",
    "cumulative-layout-shift",
    "total-blocking-time",
  ])
    console.log(k, report.audits[k].displayValue);
} finally {
  app.kill();
  api.close();
}
