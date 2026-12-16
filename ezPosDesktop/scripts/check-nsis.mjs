// Use npm ci in the desktop project with its NSIS-only .npmrc.
// Check what is actually installed, including nested copies, without globbing.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
// Desktop npm ci disables automatic peer installation. Refuse any new
// mandatory peers until we have explicitly reviewed their compatibility.
const lock = require("../package-lock.json").packages;
const peers = [];
for (const [location, pkg] of Object.entries(lock)) {
  for (const [name, version] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!pkg.peerDependenciesMeta?.[name]?.optional)
      peers.push([location, name, version]);
  }
}
const builderVersion = lock["node_modules/app-builder-lib"].version;
assert.deepEqual(peers.sort(), [
  ["node_modules/app-builder-lib", "dmg-builder", builderVersion],
  ["node_modules/app-builder-lib", "electron-builder-squirrel-windows", builderVersion],
], "Review desktop peers before building NSIS");
assert.equal(lock["node_modules/dmg-builder"].version, builderVersion);
assert(!Object.keys(lock).some(p => p.endsWith("/electron-builder-squirrel-windows")),
  "Squirrel must stay out of the desktop lockfile");
for (const path of [desktop, process.cwd(), tmpdir()]) {
  for (const name of [path, realpathSync(path)])
    assert.doesNotMatch(name, /[{}]/, "Use brace-free NSIS project and temporary directories");
}

const builder = createRequire(require.resolve("app-builder-lib"));
assert.throws(() => builder.resolve("electron-builder-squirrel-windows"),
  { code: "MODULE_NOT_FOUND" }, "Squirrel is installed. Use a clean NSIS-only desktop tree.");
const asar = createRequire(builder.resolve("@electron/asar"));
const resolved = realpathSync(asar.resolve("glob"));
const seen = new Set();
const versions = [];
let checkedAsar = false;

function inspect(dir) {
  if (!existsSync(dir)) return;
  const path = realpathSync(dir);
  if (seen.has(path)) return;
  seen.add(path);
  for (const name of readdirSync(path)) {
    if (name.startsWith(".")) continue;
    const folder = join(path, name);
    if (name.startsWith("@")) {
      inspect(folder);
      continue;
    }
    const manifest = join(folder, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    if (pkg.name === "glob") {
      const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version);
      assert(match, "Unexpected Glob version");
      const [, major, minor, patch] = match.map(Number);
      assert(major > 14 || (major === 14 && (minor > 0 || patch >= 6)),
        `Unsafe Glob ${pkg.version} in NSIS dependencies`);
      versions.push(pkg.version);
      if (resolved.startsWith(realpathSync(folder) + sep))
        checkedAsar = true;
    }
    inspect(join(folder, "node_modules"));
  }
}
inspect(join(desktop, "node_modules"));
assert(checkedAsar, "ASAR must resolve a checked local Glob package");
console.log("NSIS inputs verified", { glob: versions });
