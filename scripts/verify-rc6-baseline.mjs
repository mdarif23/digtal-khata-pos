// Read-only check. The expected manifest digest comes from outside the freeze.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const [directory, expected] = process.argv.slice(2);
assert(directory && /^[a-f0-9]{64}$/i.test(expected ?? ""),
  "Usage: node scripts/verify-rc6-baseline.mjs DIRECTORY TRUSTED_MANIFEST_SHA256");
const root = resolve(directory);
assert((await lstat(root)).isDirectory(), "Expected a local baseline directory");
const manifest = join(root, "manifest.json");
assert((await lstat(manifest)).isFile(), "Missing or linked manifest");
const bytes = await readFile(manifest);
assert.equal(createHash("sha256").update(bytes).digest("hex"),
  expected.toLowerCase(), "Manifest digest mismatch");
const record = JSON.parse(bytes);
assert.equal(record.baseline, "RC.6");
assert.equal(record.rollout, "HOLD");
assert.equal(record.hardware, "DEFERRED");
const pending = new Map(record.files.map(entry => [entry.path, entry]));
assert.equal(pending.size, record.files.length, "Repeated path");
const folders = new Set();
for (const name of pending.keys()) {
  for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
    folders.add(name.slice(0, i));
}

async function check(dir, prefix = "") {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name;
    const path = join(dir, entry.name);
    assert(!entry.isSymbolicLink(), "Unexpected link " + name);
    if (entry.isDirectory()) {
      assert(folders.has(name), "Unexpected directory " + name);
      await check(path, name + "/");
      continue;
    }
    assert(entry.isFile(), "Unexpected entry " + name);
    if (name === "manifest.json") continue;
    const file = pending.get(name);
    assert(file, "Unexpected file " + name);
    assert.equal((await lstat(path)).size, file.bytes, "Size mismatch " + name);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    assert.equal(hash.digest("hex"), file.sha256, "Content mismatch " + name);
    pending.delete(name);
  }
}

await check(root);
assert.equal(pending.size, 0, "Missing file " + pending.keys().next().value);
console.log("RC.6 verified", record.files.length, "files. Hardware deferred. Rollout on hold.");
