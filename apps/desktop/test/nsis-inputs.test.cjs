const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("NSIS preflight checks nested dependencies and the actual build path", (t) => {
  const root = mkdtempSync(join(tmpdir(), "nsis-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "scripts", "check-nsis.mjs");
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(__dirname, "..", "scripts", "check-nsis.mjs"), script);
  const lockPath = join(root, "package-lock.json");
  const lock = require("../package-lock.json");
  writeFileSync(lockPath, JSON.stringify(lock));
  function install(folder, name, version) {
    const path = join(folder, "node_modules", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "index.js"), "");
    writeFileSync(join(path, "package.json"), JSON.stringify({ name, version }));
    return path;
  }
  function run(cwd = root) {
    return spawnSync(process.execPath, [script], {
      cwd, encoding: "utf8", windowsHide: true, timeout: 10000,
      env: { ...process.env, NODE_PATH: "" },
    });
  }
  install(root, "app-builder-lib", "26.18.0");
  const asar = install(root, "@electron/asar", "4.3.4");
  install(asar, "glob", "14.0.6");
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  const unexpected = { peerDependencies: { "unreviewed-peer": "1.0.0" } };
  writeFileSync(lockPath, JSON.stringify({
    packages: { ...lock.packages, "node_modules/extra": unexpected },
  }));
  assert.match(run().stderr, /Review desktop peers/);
  writeFileSync(lockPath, JSON.stringify(lock));
  const braces = join(root, "build{one,two}");
  mkdirSync(braces);
  assert.match(run(braces).stderr, /brace-free/);
  const extra = install(root, "@fixture/extra", "1.0.0");
  install(extra, "glob", "14.0.5");
  assert.match(run().stderr, /Unsafe Glob 14\.0\.5/);
  install(extra, "glob", "7.2.3");
  assert.match(run().stderr, /Unsafe Glob 7\.2\.3/);
  install(root, "electron-builder-squirrel-windows", "26.18.0");
  assert.match(run().stderr, /Squirrel is installed/);
});
