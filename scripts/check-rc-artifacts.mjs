// Run against the extracted Windows app.asar and the matching Android
// release source map. Never use a build tool's ignore list as proof that
// a private file stayed out of a package.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { normalize, resolve } from "node:path";

const [archive, sourceMap] = process.argv.slice(2);
assert(archive && sourceMap, "Expected app.asar and index.android.bundle.map");
const desktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const asar = desktop("@electron/asar");
const file = resolve(archive);
const names = asar.listPackage(file).map((p) => p.replaceAll("\\", "/").slice(1));
const manifest = JSON.parse(asar.extractFile(file, normalize("build/ui/offline-shell.json")));
assert(Array.isArray(manifest) && manifest.length > 0);
assert.equal(new Set(manifest).size, manifest.length, "Duplicate offline assets");
for (const asset of manifest) {
  assert.match(asset, /^assets\/[\w.-]+\.(?:js|css|woff2?|ttf|png|svg|webp|jpg|gif|ico)$/i);
}

// Enumerate directories too, so unexpected files and extra subtrees fail
// even when the builder's exclusion patterns are ineffective.
const expected = [
  "package.json", "build", "build/main.cjs", "build/preload.cjs",
  "build/shell", "build/ui", "build/ui/icons", "build/ui/assets",
  ...["Bangla-LICENSE.txt", "bangla.woff2", "index.html", "setup.css", "setup.js"]
    .map((name) => "build/shell/" + name),
  ...["index.html", "config.js", "favicon.svg", "manifest.webmanifest",
    "icons/icon-192.png", "icons/icon-512.png", "offline-shell.json", ...manifest]
    .map((name) => "build/ui/" + name),
];
assert.deepEqual(names.sort(), expected.sort(), "Unexpected or missing desktop package entries");
for (const name of names) {
  const entry = asar.statFile(file, normalize(name), false);
  assert(!entry.link && !entry.unpacked, "Unexpected external archive entry " + name);
}
const { sources } = JSON.parse(readFileSync(sourceMap, "utf8"));
assert(Array.isArray(sources) && sources.length > 0, "Missing Android source list");
assert(sources.some((s) => /(?:^|[\\/])app[\\/]App\.tsx$/.test(s)), "Missing Android app entry");
for (const source of sources) {
  assert.doesNotMatch(source, /(?:^|[\\/])(?:glob|minimatch|esbuild|zod)(?:[\\/]|$)/i);
}
console.log("RC package checks passed", { assets: manifest.length, androidSources: sources.length });
