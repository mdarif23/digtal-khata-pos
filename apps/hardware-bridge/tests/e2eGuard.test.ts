import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("normal bridge E2E refuses a non-test database before starting the backend", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/e2e-check.mts"], {
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://127.0.0.1:1/wrong_database",
      EZPOS_BRIDGE_RECOVERY_DRILL: "0",
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Set DATABASE_URL to a disposable PostgreSQL database/);
});
