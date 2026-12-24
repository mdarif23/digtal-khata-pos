import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { sourceBuild } from "./setup.mjs";

test("source setup installs and compiles from the workspace above apps/api", () => {
  const root = path.join(tmpdir(), "local server checkout");
  const plan = sourceBuild(path.join(root, "apps", "api"), false);
  assert.deepEqual(plan.npmArgs, ["--prefix", root, "ci", "--include=dev"]);
  assert.equal(plan.compiler, path.join(root, "node_modules", "typescript", "bin", "tsc"));
});

test("installed roles skip source tools and cannot install into an ancestor", () => {
  const installed = path.join(tmpdir(), "service", "ezPosBackend");
  assert.equal(sourceBuild(installed, true), null);
  assert.throws(() => sourceBuild(installed, false), /prebuilt installer/);
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "ezpos setup test-"));
  const local = path.join(root, "ezPosLocalServer");
  const backend = path.join(root, "ezPosBackend");
  const file = path.join(backend, ".env");
  const data = path.join(root, "data");
  mkdirSync(local);
  mkdirSync(backend);
  for (const name of ["setup.mjs", "common.mjs", "pair.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), path.join(local, name));
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async (script, args = [], extra = {}) => {
    const env = { ...process.env, NODE_ENV: "test", EZPOS_LOCAL_DATA_DIR: data,
      EZPOS_PG_ADMIN_URL: "", EZPOS_LOCAL_DATABASE_URL: "", EZPOS_ALLOW_NEW_LAN_PAIRING: "",
      EZPOS_PAIR_SECRET: "ezpos_tb_testOnly", ...extra };
    const result = await promisify(execFile)(process.execPath, [path.join(local, script), ...args], { env })
      .catch(error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
    assert.doesNotMatch(result.stderr + result.stdout, /ezpos_tb_|private-test|protected-key/);
    return result.code ?? 0;
  };
  return { file, data, run };
}

test("incomplete prebuilt release fails before provisioning", async t => {
  const { file, data, run } = fixture(t);
  assert.equal(await run("setup.mjs", [], { EZPOS_PREBUILT: "true",
    EZPOS_LOCAL_DATABASE_URL: "postgres://test:private-test@127.0.0.1:1/test" }), 1);
  assert.equal(existsSync(data), false);
  assert.equal(existsSync(file), false);
});

test("setup leaves existing keys and data directories untouched", async t => {
  const { file, data, run } = fixture(t);
  const old = "BACKUP_ENCRYPTION_KEY=protected-key\r\n";
  writeFileSync(file, old);
  assert.equal(await run("setup.mjs"), 1);
  assert.equal(readFileSync(file, "utf8"), old);
  assert.equal(existsSync(data), false);
  const other = fixture(t);
  mkdirSync(other.data);
  assert.equal(await other.run("setup.mjs"), 1);
  assert.equal(existsSync(other.file), false);
});

test("setup refuses insecure production origins before provisioning and redacts arguments", async t => {
  const { file, data, run } = fixture(t);
  assert.equal(await run("setup.mjs", ["--cloud", "http://127.0.0.1:1", "--pg-url",
    "postgresql://local:private-test@127.0.0.1:1/postgres"], { NODE_ENV: "production" }), 1);
  assert.ok(!existsSync(file) && !existsSync(data));
});

test("service pairing loads the external profile and never writes into the payload",async t=>{
  const {file,run}=fixture(t);
  const profile=path.join(path.dirname(path.dirname(file)),"protected profile");
  mkdirSync(profile);
  const original="EZPOS_RUNTIME=store\nEZPOS_DATABASE_FINGERPRINT=protected-key\n";
  writeFileSync(path.join(profile,".env"),original);
  const folder=path.join(path.dirname(file),"dist","src","store");
  mkdirSync(folder,{recursive:true});
  writeFileSync(path.join(folder,"enroll.js"),"if(process.env.DOTENV_CONFIG_PATH!==require('node:path').join(process.env.EZPOS_STORE_PROFILE_DIR,'.env'))process.exit(1)");
  assert.equal(await run("pair.mjs",[],{EZPOS_STORE_PROFILE_DIR:profile}),0);
  assert.equal(readFileSync(path.join(profile,".env"),"utf8"),original);
  assert.equal(existsSync(file),false);
  assert.equal(await run("setup.mjs",[],{EZPOS_STORE_PROFILE_DIR:profile}),1);
  assert.equal(await run("pair.mjs",[],{EZPOS_STORE_PROFILE_DIR:"relative"}),1);
});
test("managed pairing delegates to the compiled store CLI and preserves the pinned configuration", async t => {
  const { file, run } = fixture(t);
  const original = "EZPOS_RUNTIME=store\nEZPOS_DATABASE_FINGERPRINT=protected-key\n";
  writeFileSync(file, original);
  const folder = path.join(path.dirname(file),"dist","src","store");
  mkdirSync(folder, { recursive:true });
  writeFileSync(path.join(folder,"enroll.js"), "process.exit(process.argv.length === 2 ? 0 : 1)");
  assert.equal(await run("pair.mjs"), 0);
  assert.equal(readFileSync(file, "utf8"), original);
  writeFileSync(path.join(folder,"enroll.js"), "process.exit(1)");
  assert.equal(await run("pair.mjs"), 1);
  assert.equal(readFileSync(file, "utf8"), original);
});

test("pairing checks identity before replacing credentials and rejects redirects", async t => {
  const { file, run } = fixture(t);
  let mode = "denied";
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.url, "/api/sync/bootstrap/v2");
    if (mode === "denied") return res.writeHead(403).end();
    if (mode === "redirect") return res.writeHead(307, { Location: "/redirected" }).end();
    res.end(JSON.stringify({ data: {
      terminal: { id: mode === "wrong" ? 8 : 7, locationId: 3 }, business: { id: 2 },
      locations: [{ id: 3, businessId: 2 }], users: [{ id: 1 }],
    } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const base = "BACKUP_ENCRYPTION_KEY=protected-key\r\nEZPOS_SYNC_CLOUD_URL=" + origin;
  const args = ["--terminal-id", "7", "--business-id", "2", "--location-id", "3"];
  writeFileSync(file, base);
  assert.equal(await run("pair.mjs", args), 1);
  assert.equal(calls, 0);
  const old = base + "\r\nEZPOS_SYNC_TERMINAL_ID=6\r\nEZPOS_SYNC_TERMINAL_SECRET=ezpos_tb_old";
  writeFileSync(file, old);
  for (mode of ["denied", "redirect", "wrong"]) {
    assert.equal(await run("pair.mjs", args), 1);
    assert.equal(readFileSync(file, "utf8"), old);
  }
  mode = "valid";
  assert.equal(await run("pair.mjs", args, { NODE_ENV: "production" }), 1);
  assert.equal(calls, 3);
  assert.equal(await run("pair.mjs", [...args.slice(0, -1), "4"]), 1);
  assert.equal(readFileSync(file, "utf8"), old);
  assert.equal(await run("pair.mjs", args), 0);
  const next = readFileSync(file, "utf8");
  assert.match(next, /EZPOS_SYNC_TERMINAL_ID=7\n/);
  assert.match(next, /EZPOS_SYNC_TERMINAL_SECRET=ezpos_tb_testOnly\n/);
  assert.match(next, /BACKUP_ENCRYPTION_KEY=protected-key\n/);
  assert.doesNotMatch(next, /ezpos_tb_old/);
});
