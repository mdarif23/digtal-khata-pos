import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, open, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkBytes, verifyBundle } from "./d04-transfer.mjs";
import windows from "./d01-windows.cjs";
import desktop from "../apps/desktop/package.json" with { type: "json" };

const script = fileURLToPath(new URL("./d04-transfer.mjs", import.meta.url));
const run = (...args) => execFileSync(process.execPath, [script, ...args], { stdio: "pipe" });

test("lab installers share a dedicated updater cache and preserve the lab profile", () => {
  const config = fileURLToPath(new URL("./d04-windows.cjs", import.meta.url));
  for (const build of ["3", "4"]) {
    const lab = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(require(process.argv[1]))", config], {
      env: { ...process.env, EZPOS_D04_BUILD: build }, encoding: "utf8",
    }));
    assert.equal(lab.extraMetadata.name, "ezpos-desktop-d01-lab");
    assert.equal(lab.extraMetadata.name, windows.extraMetadata.name);
    assert.notEqual(lab.extraMetadata.name, desktop.name.toLowerCase());
    assert.equal(lab.extraMetadata.version, "0.9.1-d01." + build);
    assert.equal(lab.appId, windows.appId);
    assert.equal(lab.productName, windows.productName);
    assert.equal(lab.publish, null);
  }
});

test("only allow lab commands and fixed sibling folder names", () => {
  for (const args of [["publish", "D02-20261226-1645"], ["copy", "../website/public"],
    ["verify", "D04-copy-../../web"], ["copy", "D02-20261226-1645", "--public"]]) {
    assert.throws(() => run(...args), /Expected copy/);
  }
});

test("reject truncation and same-length corruption", async t => {
  const dir = await mkdtemp(join(tmpdir(), "d04-"));
  const path = join(dir, "input");
  t.after(async () => {
    await unlink(path);
    await rmdir(dir);
  });
  const pin = { bytes: 3, sha256: createHash("sha256").update("abc").digest("hex").toUpperCase() };
  await writeFile(path, "abc");
  await checkBytes(path, pin);
  await writeFile(path, "ab");
  await assert.rejects(checkBytes(path, pin), /size/);
  await writeFile(path, "abd");
  await assert.rejects(checkBytes(path, pin), /SHA-256/);
});

const copy = process.env.EZPOS_D04_TEST_COPY;
test("rehearse interruption, unexpected extras, manifest edits and damaged APK", { skip: !copy }, async t => {
  run("verify", copy);
  const lab = fileURLToPath(new URL("../../lab/", import.meta.url));
  const source = join(lab, copy);
  const dir = await mkdtemp(join(lab, "D04-negative-"));
  const record = await readFile(join(source, "manifest.json"), "utf8");
  const { artifacts } = JSON.parse(record);
  for (const { file } of artifacts) {
    await copyFile(join(source, file), join(dir, file));
    t.after(() => unlink(join(dir, file)));
  }
  await assert.rejects(verifyBundle(dir), /Incomplete/);
  const manifest = join(dir, "manifest.json");
  await writeFile(manifest, record.replace('"hold"', '"live"'));
  t.after(() => unlink(manifest));
  await assert.rejects(verifyBundle(dir), /Manifest mismatch/);
  await writeFile(manifest, record);
  await verifyBundle(dir);
  const apk = await open(join(dir, artifacts[1].file), "r+");
  try {
    const byte = Buffer.alloc(1);
    await apk.read(byte, 0, 1, 0);
    byte[0] ^= 1;
    await apk.write(byte, 0, 1, 0);
  } finally {
    await apk.close();
  }
  await assert.rejects(verifyBundle(dir), /SHA-256/);
  await writeFile(join(dir, "unexpected.aab"), "fixture");
  t.after(async () => {
    await unlink(join(dir, "unexpected.aab"));
    await rmdir(dir);
  });
  await assert.rejects(verifyBundle(dir), /unexpected bundle/);
  run("verify", copy);
});
