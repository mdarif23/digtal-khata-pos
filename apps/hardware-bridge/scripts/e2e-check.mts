#!/usr/bin/env node
/**
 * END-TO-END chain check (Phase 5): real ezPos backend + real bridge
 * client + real command loop + a mock printer (TCP server that accepts
 * the drawer-kick bytes).
 *
 * Chain under test:
 *   POS request → backend authz → hardware_commands row → bridge claim
 *   → raw TCP kick → ack completed → POS status poll → audit rows
 *
 * Requires Node 22+ and DATABASE_URL for a disposable migrated PostgreSQL
 * database at 127.0.0.1:<port>/ezpos_test without query parameters.
 * Recovery drills also require INTEGRATION_TESTS=1.
 * Run from apps/hardware-bridge/:  npm run e2e
 */
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const recovery = process.env.EZPOS_BRIDGE_RECOVERY_DRILL === "1";
const database = new URL(process.env.DATABASE_URL ?? "about:blank");
if (
  !["postgres:", "postgresql:"].includes(database.protocol) ||
  database.hostname !== "127.0.0.1" ||
  !database.port ||
  database.pathname !== "/ezpos_test" ||
  database.search || database.hash
) {
  throw new Error("Set DATABASE_URL to a disposable PostgreSQL database at 127.0.0.1:<port>/ezpos_test.");
}
if (recovery) assert.equal(process.env.INTEGRATION_TESTS, "1");
const BACKEND_ROOT = new URL("../../api/", import.meta.url);
// `pg` belongs to the backend package — resolve it from there.
const backendRequire = createRequire(new URL("package.json", BACKEND_ROOT));

// Isolate bridge state so the developer's real pairing is untouched.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ezpos-e2e-"));
process.env.EZPOS_BRIDGE_DATA_DIR = sandbox;
// Backend env for its own config (CI-style values; the e2e backend only
// mints short-lived access tokens for this run).
process.env.AUTH_RATE_LIMIT_MAX = "10000";
process.env.AUTH_JWT_SECRET ??= "e2e-only-secret-not-used-in-production-0123456789";

const { buildApp } = await import(`${BACKEND_ROOT}src/app.js`);
const { ensureRbacSeed } = await import(`${BACKEND_ROOT}src/rbac/seed.js`);
const { pairTerminal, previewPairing } = await import("../src/services/bridgeClient.js");
const { saveConfig, saveCredentials, loadConfig } = await import("../src/config/config.js");
const { runOnce } = await import("../src/services/commandLoop.js");

const stamp = Date.now();
const receivedChunks: Buffer[] = [];
let printerSockets = 0;

// --- mock printer: accepts bytes, holds the socket briefly, closes ---
const printer = net.createServer((socket) => {
  printerSockets += 1;
  socket.on("data", (chunk) => receivedChunks.push(Buffer.from(chunk)));
  socket.on("error", () => undefined);
});
await new Promise<void>((resolve) => printer.listen(0, "127.0.0.1", resolve));
const printerPort = (printer.address() as { port: number }).port;

// --- real backend ---
await ensureRbacSeed();
const app = buildApp();
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve, reject) =>
  server.once("error", reject).once("listening", resolve),
);
const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const json = async (res: Response) => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const req = async (
  method: string,
  apiPath: string,
  headers: Record<string, string>,
  body?: unknown,
) => {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await json(res) };
};

const H = { "Content-Type": "application/json" };
let fail = 0;
const step = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) fail += 1;
};

try {
  // Business creation activates the trial. Seed it before any dependent requests.
  const pg = backendRequire("pg");
  const dbClient = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await dbClient.connect();
  try {
    await dbClient.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE SET limits = NULL, is_active = true`,
    );
  } finally {
    await dbClient.end();
  }

  // 1. Owner + business + location (backend registration → login → business).
  const email = `e2e-bridge-${stamp}@example.test`;
  const reg = await req("POST", "/api/auth/register", H, {
    fullName: "E2E Bridge Owner",
    email,
    password: "strong-password-123",
  });
  step("backend: register owner", reg.status === 201);
  const login = await req("POST", "/api/auth/login", H, {
    email,
    password: "strong-password-123",
  });
  const token = (login.body as { accessToken: string }).accessToken;
  const biz = await req("POST", "/api/businesses", { ...H, Authorization: `Bearer ${token}` }, {
    name: `E2E Bridge Biz ${stamp}`,
  });
  assert.equal(biz.status, 201, `Business creation failed (HTTP ${biz.status}): ${JSON.stringify(biz.body)}`);
  const businessId = (biz.body as { business: { id: number } }).business.id;
  const A = { ...H, Authorization: `Bearer ${token}`, "X-Business-Id": String(businessId) };
  const loc = await req("POST", "/api/locations", A, { name: "E2E Store" });
  assert.equal(loc.status, 201, `Location creation failed (HTTP ${loc.status}): ${JSON.stringify(loc.body)}`);
  const locationId = (loc.body as { data: { id: number } }).data.id;
  step("backend: business + location", biz.status === 201 && loc.status === 201);

  // 2. Pairing code (POS UI path) → bridge pair (real bridge client).
  const codeRes = await req("POST", "/api/terminals/pairing-code", A);
  const code = (codeRes.body as { data: { code: string } }).data.code;
  step("backend: pairing code minted", codeRes.status === 201 && /^[A-Z2-9]{8}$/.test(code));

  const destination = await previewPairing(baseUrl, code);
  step("bridge: verified business and branch before exchange", destination.businessId === businessId && destination.locationId === locationId);
  const pair = await pairTerminal(baseUrl, code, `E2E Terminal ${stamp}`, {
    os: "linux (e2e)",
    node: process.version,
  });
  step("bridge: paired, secret received once", /^ezpos_tb_[0-9a-f]{48}$/.test(pair.secret));
  saveCredentials({
    terminalId: pair.terminalId,
    secret: pair.secret,
    terminalName: pair.terminalName,
    locationId: pair.locationId,
    pairedAt: new Date().toISOString(),
  });
  saveConfig({
    backendUrl: baseUrl,
    pollIntervalMs: 1000,
    printers: [
      { name: "Mock printer", kind: "rawTcp", host: "127.0.0.1", port: printerPort, pin: 2, onMs: 50, offMs: 500 },
    ],
  });
  step("bridge: config + credentials stored", loadConfig().printers.length === 1);

  // 3. POS authors a drawer command (no-sale → open_without_sale).
  const commandRes = await req("POST", "/api/hardware/commands", A, {
    terminalId: pair.terminalId,
    type: "drawer_open",
    reason: "e2e chain check",
  });
  step("POS: drawer command authorized", commandRes.status === 201);
  const commandId = (commandRes.body as { data: { id: number } }).data.id;

  // 4. The bridge runs one claim/execute/ack cycle for real.
  const config = loadConfig();
  const handled = await runOnce(config, {
    terminalId: pair.terminalId,
    secret: pair.secret,
    terminalName: pair.terminalName,
    locationId: pair.locationId,
    pairedAt: new Date().toISOString(),
  }, {
    log: (message) => console.log(`  [bridge] ${message}`),
    onError: (message) => console.error(`  [bridge] ${message}`),
  });
  step("bridge: claimed and executed the command", handled === 1);

  // 5. The mock printer received the exact ESC p bytes.
  const bytes = Buffer.concat(receivedChunks);
  const expected = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
  step("printer: received ESC p pin2 50ms/500ms", bytes.equals(expected), bytes.toString("hex"));

  // 6. POS polls the command outcome.
  const status = await req("GET", `/api/hardware/commands/${commandId}`, A);
  const commandStatus = (status.body as { data: { status: string; result: Record<string, unknown> } }).data;
  step("POS: command completed", commandStatus.status === "completed", `detail: ${JSON.stringify(commandStatus.result)}`);

  // 7. Audit trail exists.
  const audit = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await audit.connect();
  const actions = await audit.query(
    `SELECT action FROM audit_log WHERE entity_type = 'hardware_command' AND entity_id = $1 ORDER BY id`,
    [commandId],
  );
  const terminalAudit = await audit.query(
    `SELECT action FROM audit_log WHERE entity_type = 'pos_terminal' AND entity_id = $1 ORDER BY id`,
    [pair.terminalId],
  );
  await audit.end();
  step(
    "audit: command created + settled",
    actions.rows.map((r:{action:string}) => r.action).join(",").includes("hardware.command_created") &&
      actions.rows.map((r:{action:string}) => r.action).join(",").includes("hardware.command_completed"),
    actions.rows.map((r:{action:string}) => r.action).join(", "),
  );
  step("audit: terminal paired", terminalAudit.rows.some((r:{action:string}) => r.action === "pos_terminal.paired"));

  if (recovery) {
    const cycle = async (mode: string, id: number, exit = 0) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            "scripts/recovery-worker.mts",
            baseUrl,
            String(printerPort),
            mode,
            String(id),
          ],
          {
            windowsHide: true,
            stdio: ["ignore", "ignore", "inherit"],
            timeout: 15000,
          },
        );
        child.once("error", reject);
        child.once("close", (code) =>
          code === exit ? resolve() : reject(Error("Bridge worker " + mode + " exited " + code)),
        );
      });
    const recheck: Array<() => Promise<void>> = [];
    for (const mode of ["before", "after", "interrupted", "refused", "reconnected"]) {
      if (mode === "reconnected") {
        const prior = printerSockets;
        await new Promise<void>((resolve, reject) => {
          printer.once("error", reject);
          printer.listen(printerPort, "127.0.0.1", () => {
            printer.removeListener("error", reject);
            resolve();
          });
        });
        // Reconnecting a printer cannot authorize another drawer action.
        for (const check of recheck) await check();
        assert.equal(printerSockets, prior);
      }
      const input = {
        terminalId: pair.terminalId,
        type: "drawer_open",
        reason: "recovery " + mode,
        requestId: randomUUID(),
      };
      const request = async () => {
        const result = await req("POST", "/api/hardware/commands", A, input);
        assert.ok([200, 201].includes(result.status), "Command HTTP " + result.status);
        return (result.body as { data: { id: number } }).data.id;
      };
      const id = await request();
      const state = async () =>
        ((await req("GET", "/api/hardware/commands/" + id, A)).body as { data: { status: string } })
          .data.status;
      const prior = printerSockets;
      if (mode === "refused") {
        await new Promise<void>((resolve) => printer.close(() => resolve()));
        await cycle(mode, id);
        assert.equal(await state(), "failed");
      } else if (mode === "reconnected") {
        await cycle(mode, id);
        assert.equal(await state(), "completed");
        for (const check of recheck) await check();
      } else if (mode === "interrupted") {
        await cycle(mode, id, 73);
        assert.equal(await state(), "executing");
        // Wait out the real command TTL. A fresh bridge must leave it for human review.
        const command = await req("GET", "/api/hardware/commands/" + id, A);
        const expires = Date.parse((command.body as { data: { expiresAt: string } }).data.expiresAt);
        const wait = expires - Date.now() + 250;
        assert.ok(Number.isFinite(wait) && wait < 61000);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, wait)));
        await cycle("uncertain", id);
        assert.equal(await state(), "unknown_outcome");
      } else {
        await cycle(mode, id, mode === "before" ? 71 : 72);
        assert.equal(await state(), mode === "before" ? "executing" : "completed");
        await cycle("recover", id);
        assert.equal(await state(), "completed");
      }
      if (mode === "refused" || mode === "interrupted") {
        const expectedStatus = mode === "refused" ? "failed" : "unknown_outcome";
        recheck.push(async () => {
          assert.equal(await request(), id);
          await cycle("idle", id);
          assert.equal(await state(), expectedStatus);
        });
      }
      assert.equal(await request(), id);
      await cycle("idle", id);
      assert.equal(printerSockets, prior + (mode === "refused" ? 0 : 1));
      assert.deepEqual(
        Buffer.concat(receivedChunks),
        Buffer.concat(Array(printerSockets).fill(expected)),
      );
      step("bridge recovery " + mode + ": original command retained and no repeat dispatch", true);
    }
  }

  // 8. Terminal secret auth: wrong secret rejected.
  const bad = await fetch(`${baseUrl}/api/bridge/terminal`, {
    headers: {
      Authorization: "Bearer ezpos_tb_ffffffffffffffffffffffffffffffffffffffffffffffff",
      "X-Terminal-Id": String(pair.terminalId),
    },
  });
  step("security: forged bridge secret rejected", bad.status === 401);
} finally {
  if (printer.listening) printer.close();
  server.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(fail === 0 ? "\nE2E chain: ALL GREEN" : `\nE2E chain: ${fail} FAILURE(S)`);
process.exit(fail === 0 ? 0 : 1);
