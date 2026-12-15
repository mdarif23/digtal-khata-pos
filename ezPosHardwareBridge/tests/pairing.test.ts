import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("CLI verifies terminal identity before replacing working credentials and retains printer settings", async t => {
  const folder = mkdtempSync(path.join(tmpdir(), "ezpos-pair-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let match = false;
  const server = createServer((req, res) => {
    const data = req.url === "/api/bridge/preview"
      ? {businessId: 7, business: "Test", locationId: 1, location: "Main", terminalId: 4}
      : req.url === "/api/bridge/pair"
      ? { terminalId: 4, terminalName: "Front", locationId: 1, secret: "ezpos_tb_test_new" }
      : { terminalId: match ? 4 : 5, name: "Front", locationId: 1 };
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const backendUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const config = path.join(folder, "config.json");
  const creds = path.join(folder, "credentials.json");
  const printers = [{ name: "Counter", kind: "rawTcp", host: "127.0.0.1" }];
  const before = JSON.stringify({ backendUrl, printers });
  const old = JSON.stringify({ terminalId: 4, terminalName: "Front", locationId: 1, secret: "ezpos_tb_test_old" });
  writeFileSync(config, before);
  writeFileSync(creds, old);
  const run = (branch = "7/1") => promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/index.ts", "pair", "ABCD2345", "--backend", backendUrl,
  ], { env: { ...process.env, NODE_ENV: "test", EZPOS_CONFIRM_BRANCH: branch, EZPOS_BRIDGE_DATA_DIR: folder } });
  await assert.rejects(run("7/2"), /confirmation cancelled/);
  assert.equal(readFileSync(creds, "utf8"), old);
  await assert.rejects(run(), /verification failed/);
  assert.equal(readFileSync(creds, "utf8"), old);
  assert.equal(readFileSync(config, "utf8"), before);
  match = true;
  const { stdout } = await run();
  assert.doesNotMatch(stdout, /ezpos_tb_/);
  if (process.platform === "win32") {
    assert.doesNotMatch(readFileSync(creds, "utf8"), /ezpos_tb_/);
    assert.ok(JSON.parse(readFileSync(creds, "utf8")).protected);
  } else assert.equal(JSON.parse(readFileSync(creds, "utf8")).secret, "ezpos_tb_test_new");
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).printers, printers);
});
