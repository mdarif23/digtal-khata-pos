import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import config from "./d01-windows.cjs";
import identity from "./d01-identity.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

test("private key files and native packages stay outside the Git and container inputs", () => {
  const examples = ["key.pfx", "key.p12", "key.jks", "app.keystore", "private.pem", "private.key",
    "app.apk", "app.aab", "app.apk.idsig", "ezPos-D02-lab-x64.exe", "ezPos-D02-lab-x64.exe.blockmap"];
  const paths = examples.map(name => "apps/web-pos/public/" + name);
  paths.push("apps/desktop/dist-d02/package.exe", "apps/mobile/release/metadata.json");
  const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
    cwd: root, input: paths.join("\n") + "\n", encoding: "utf8",
  });
  assert.deepEqual(ignored.trim().split(/\r?\n/), paths);
  const rules = read(".dockerignore").split(/\r?\n/).map(rule => rule.trim());
  const lastAllow = rules.findLastIndex(rule => rule.startsWith("!"));
  for (const file of examples) {
    const pattern = file.startsWith("ezPos-") ? file.replace("02", "0*").replace("x64", "*")
      : "*" + file.slice(file.lastIndexOf("."));
    assert(rules.lastIndexOf("**/" + pattern) > lastAllow, "Missing final exclusion for " + file);
  }
});

test("lab packaging keeps the pilot and commercial identities separate", () => {
  const pilot = JSON.parse(read("apps/desktop/package.json"));
  const android = JSON.parse(read("apps/mobile/app.json")).expo;
  const lab = JSON.parse(execFileSync(process.execPath, ["scripts/d01-android.mjs", "config"], {
    cwd: root, encoding: "utf8",
  })).expo;
  const ids = [pilot.build.appId, android.android.package, config.appId, lab.android.package,
    identity.desktopId, identity.androidId];
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(config.appId, "com.ezpos.pilot.d01");
  assert.equal(lab.android.package, "com.ezpos.mobile.pilot.d01");
  assert.equal(config.extraMetadata.ezposAppId, config.appId);
  assert.equal(config.extraMetadata.productName, lab.name);
  assert.notEqual(config.productName, pilot.productName);
  assert.equal(lab.android.allowBackup, false);
  assert.equal(config.publish, null);
  assert.deepEqual(config.protocols, []);
  assert.equal(config.nsis.runAfterFinish, false);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
});
