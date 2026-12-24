import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { seal } from "./release.mjs";
import { backendDir, resolveBackend, verifyMigrations } from "./common.mjs";
import { hoistedRuntime, verifyStageLocation } from "./windows/runtime.mjs";

async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "store roles "));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("source and installed roles locate only their own backend and profile from another directory", async t => {
  const root = await temporaryRoot(t);
  const cwd = join(root, "elsewhere");
  await mkdir(cwd);
  assert.throws(() => resolveBackend(join(cwd, "local-server")), /Unknown local server/);
  for (const [role, ...parts] of [
    ["source", "infrastructure", "local-server"],
    ["server", "ezPosLocalServer"],
    ["combined", "ezPosLocalServer"],
  ]) {
    const local = join(root, role, ...parts);
    const backend = role === "source" ? join(root, role, "apps", "api") : join(root, role, "ezPosBackend");
    await mkdir(local, { recursive: true });
    await mkdir(backend, { recursive: true });
    await writeFile(join(backend, "package.json"), JSON.stringify({ name: role }));
    await copyFile(new URL("common.mjs", import.meta.url), join(local, "common.mjs"));
    await writeFile(join(local, "probe.mjs"), [
      'import {backendDir, backendRequire, envPath} from "./common.mjs";',
      'console.log(JSON.stringify([backendDir, backendRequire("./package.json").name, envPath]));',
    ].join("\n"));
    const profile = join(root, role, "external profile");
    for (const dir of ["", profile]) {
      const result = execFileSync(process.execPath, [join(local, "probe.mjs")], {
        cwd, windowsHide: true, encoding: "utf8", env: { ...process.env, EZPOS_STORE_PROFILE_DIR: dir },
      });
      assert.deepEqual(JSON.parse(result), [backend, role, join(dir || backend, ".env")]);
    }
  }
});

test("the release schema follows the actual ordered journal and excludes extra SQL", async t => {
  const root = await temporaryRoot(t);
  const dir = join(root, "drizzle");
  const journal = join(backendDir, "drizzle", "meta", "_journal.json");
  const { entries } = JSON.parse(await readFile(journal, "utf8"));
  assert.equal(verifyMigrations(backendDir), entries.at(-1).idx);
  await mkdir(join(dir, "meta"), { recursive: true });
  await copyFile(journal, join(dir, "meta", "_journal.json"));
  for (const { tag } of entries) await writeFile(join(dir, tag + ".sql"), "SELECT 1;");
  assert.equal(verifyMigrations(root), entries.at(-1).idx);
  await writeFile(join(dir, "extra-pilot.sql"), "SELECT 1;");
  assert.throws(() => verifyMigrations(root), /Unjournaled migration/);
});

test("standalone staging includes only reachable hoists and rejects incomplete or changed installs", () => {
  const installed = {
    "apps/api": { dependencies: { express: "1", "@ezpos/contracts": "1" } },
    "apps/api/node_modules/express": { dependencies: { debug: "1", local: "1" } },
    "apps/api/node_modules/express/node_modules/local": {},
    "node_modules/local": {},
    "node_modules/debug": { version: "1", dependencies: { ms: "1" } },
    "node_modules/ms": { optionalDependencies: { absent: "1" } },
    "node_modules/@ezpos/contracts": { link: true, resolved: "packages/contracts" },
    "packages/contracts": { dependencies: { zod: "1" } },
    "node_modules/zod": {},
    "node_modules/typescript": {},
  };
  const locked = structuredClone(installed);
  assert.deepEqual(hoistedRuntime(installed, locked, "apps/api"), [
    "node_modules/debug", "node_modules/ms", "node_modules/zod",
  ]);
  installed["node_modules/@ezpos/contracts"].resolved = "outside";
  assert.throws(() => hoistedRuntime(installed, locked, "apps/api"), /workspace link/);
  installed["node_modules/@ezpos/contracts"].resolved = "packages/contracts";
  installed["node_modules/debug"].version = "2";
  assert.throws(() => hoistedRuntime(installed, locked, "apps/api"), /locked production/);
  delete installed["node_modules/debug"];
  assert.throws(() => hoistedRuntime(installed, locked, "apps/api"), /Missing runtime dependency debug/);
});


test("staging cannot resolve dependencies through an ancestor of the new role", async t => {
  const root = await temporaryRoot(t);
  const parent = join(root, "build", "isolated");
  await mkdir(parent, { recursive: true });
  await mkdir(join(root, "node_modules"));
  assert.throws(() => verifyStageLocation(join(parent, "roles")), /ancestor node_modules/);
});

test("staging rejects development packages in both copied trees", () => {
  const base = {
    api: { dependencies: { runtime: "1" } },
    "node_modules/runtime": {},
    "node_modules/unrelated": { dev: true },
  };
  assert.deepEqual(hoistedRuntime(base, base, "api"), ["node_modules/runtime"]);
  for (const path of [
    "api/node_modules/test-runner",
    "api/node_modules/local/node_modules/test-runner",
    "node_modules/runtime",
    "node_modules/runtime/node_modules/test-runner",
  ]) {
    const installed = { ...base, [path]: { dev: true } };
    assert.throws(() => hoistedRuntime(installed, installed, "api"), /Development dependency/);
  }
});

test("release inventory rejects registry credentials, private keys and SQLite data", async t => {
  const role = await temporaryRoot(t);
  for (const name of [
    ".npmrc", "lab.p12", "store.sqlite", "store.sqlite-wal", "store.sqlite-shm",
    "cache.db", "cache.db-wal", "cache.db-shm", "receipt.sqlite3-journal",
  ]) {
    const file = join(role, name);
    await writeFile(file, "fixture");
    await assert.rejects(seal(role, "counter", 1), /private or non-release file/);
    await rm(file);
  }
});

test("server and combined releases require the profile helper and compiled contracts", async t => {
  const root = await temporaryRoot(t);
  const app = join(root, "ezPosBackend");
  const { entries } = JSON.parse(await readFile(join(backendDir, "drizzle/meta/_journal.json"), "utf8"));
  async function add(path) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
  for (const name of [
    "node.exe", "ezpos-service.exe", "ezPosBackend/dist/src/server.js",
    "ezPosBackend/dist/src/store/enroll.js", "ezPosBackend/scripts/migrate.mjs",
    "ezPosBackend/node_modules/pg/package.json", "ezPosBackend/drizzle/meta/_journal.json",
    "ezPosLocalServer/setup.mjs", "pos/dist/index.html", "pos/dist/sw.js", "pos/dist/offline-shell.json",
    "bridge/bridge.mjs", "bridge/node_modules/koffi/package.json",
  ]) await add(name);
  for (const { tag } of entries) await writeFile(join(app, "drizzle", tag + ".sql"), "SELECT 1;");
  for (const missing of [
    "ezPosLocalServer/common.mjs",
    "ezPosBackend/node_modules/@ezpos/contracts/package.json",
    "ezPosBackend/node_modules/@ezpos/contracts/dist/index.js",
  ]) {
    for (const role of ["server", "combined"])
      await assert.rejects(seal(root, role, 1), { message: "Missing " + missing });
    await add(missing);
  }
});
