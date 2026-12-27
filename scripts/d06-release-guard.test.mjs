import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, link } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { blocked, checkIndex, checkPublic, checkPublicFile, contexts, restricted } from "./d06-release-guard.mjs";
import desktop from "../apps/desktop/package.json" with { type: "json" };
import lab from "./d01-windows.cjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const JSZip = createRequire(new URL("../apps/api/package.json", import.meta.url))("jszip");
const fixtureHeader = Buffer.from(["-----BEGIN", "ENCRYPTED PRIVATE", "KEY-----"].join(" "));

test("staged private key markers and forced additions are blocked without echoing secrets", async t => {
  const dir = await mkdtemp(join(tmpdir(), "d065-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "--quiet");
  await writeFile(join(dir, "sample.txt"), fixtureHeader);
  await writeFile(join(dir, "installer.EXE"), "fixture");
  git("add", "-f", "--", "sample.txt", "installer.EXE");
  await writeFile(join(dir, "sample.txt"), "clean working copy");
  assert.throws(() => checkIndex(dir), { message: "Restricted Git inputs: 1 names, 1 private key markers" });
});

test("the desktop pilot and derived lab build remain per-user and cannot auto-publish", () => {
  assert.match(desktop.scripts.installer, /--publish never$/);
  assert.equal(lab.publish, null);
  for (const build of [desktop.build, lab]) {
    assert.equal(build.win.target, "nsis");
    for (const flag of ["perMachine", "allowElevation", "packElevateHelper",
      "deleteAppDataOnUninstall", "runAfterFinish"]) {
      assert.equal(build.nsis[flag], false, flag);
    }
  }
});

test("Git and every build context exclude mixed-case credentials and installer files", async () => {
  const names = blocked.flatMap(rule => {
    const name = rule.replace("*", "release");
    return [name, name.toUpperCase()];
  });
  const paths = names.map(name => "apps/website/public/nested/" + name);
  const output = execFileSync("git", ["-c", "core.ignorecase=false", "check-ignore", "--no-index", "--stdin"],
    { cwd: root, input: paths.join("\n") + "\n", encoding: "utf8" });
  assert.deepEqual(output.trim().split(/\r?\n/), paths);
  for (const name of names) assert.ok(restricted("release/" + name), name);
  for (const ctx of contexts) {
    const rules = (await readFile(join(root, ctx, ".dockerignore"), "utf8")).split(/\r?\n/).map(s => s.trim());
    const lastAllow = rules.findLastIndex(rule => rule.startsWith("!"));
    for (const rule of blocked) {
      const pattern = "**/" + rule.replace(/[a-z]/g, c => "[" + c + c.toUpperCase() + "]");
      assert.ok(rules.lastIndexOf(pattern) > lastAllow, ctx + " missing " + pattern);
    }
  }
});

test("a public directory scan catches ignored files, private key markers and linked files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "d065-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, "apps/web-pos/public");
  await mkdir(folder, { recursive: true });
  const file = join(folder, "icon.svg");
  await writeFile(file, "<svg/>");
  assert.equal(await checkPublic(dir), 1);
  await writeFile(file, fixtureHeader);
  await assert.rejects(checkPublic(dir), /executable or key/);
  await writeFile(file, "MZ");
  await assert.rejects(checkPublic(dir), /executable or key/);
  await writeFile(file, "<svg/>");
  const hidden = join(folder, "release.PfX");
  await writeFile(hidden, "fixture");
  await assert.rejects(checkPublic(dir), /Restricted/);
  await link(file, join(folder, "also.svg"));
  await rm(hidden);
  await assert.rejects(checkPublic(dir), /Unreviewed/);
});

test("public archives cannot smuggle signing keys, app packages or additional ZIPs", async () => {
  const path = "apps/website/public/php-storefront.zip";
  for (const [name, content] of [
    ["dist/app.Apk", "fixture"], ["signing.properties", "fixture"], [".env", "fixture"],
    ["README.md", fixtureHeader], ["app.zip", "fixture"], ["image", Buffer.from([80,75,3,4])],
  ]) {
    const zip = new JSZip();
    zip.file(name, content);
    await assert.rejects(checkPublicFile(path, await zip.generateAsync({ type: "nodebuffer" })));
  }
  await assert.rejects(checkPublicFile("apps/website/public/current.zip", Buffer.from("x")));
  await checkPublicFile(path, await readFile(join(root, path)));
});
