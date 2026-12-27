// Emit a guest-only test script. Compare extracted files with the corresponding
// build inventory first. Never run the resulting PowerShell on the host.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { checkBytes } from "./d04-transfer.mjs";

const [baseline, candidate, oldFolder, newFolder, candidatePin, ...extra] = process.argv.slice(2);
assert(!extra.length && /^[0-9A-F]{64}$/.test(candidatePin),
  "Expected Windows installers 4 and 5, extracted folders 4 and 5, and reviewed SHA-256 for build 5");
const previousPin = "F001D77D0CB89A3F1A6C3E4D1CD7CFE2144ED7E99747F8BC238B5EC1B4F18B8A";
await checkBytes(baseline, { bytes: 121925609, sha256: previousPin });
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
assert.equal(hash(candidate), candidatePin);
assert.notEqual(candidatePin, previousPin);
const asar = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("@electron/asar");
const folders = [oldFolder, newFolder];
const archives = folders.map(folder => join(folder,"resources","app.asar"));
for (const [i, archive] of archives.entries()) {
  const app = JSON.parse(asar.extractFile(archive,"package.json"));
  assert.equal(app.version, "0.9.1-d01." + (i+4));
  assert.equal(app.productName, "ezPos D01 Lab");
  assert.equal(app.name, "ezpos-desktop-d01-lab");
  assert.equal(app.ezposAppId, "com.ezpos.pilot.d01");
  assert.equal(asar.extractFile(archive, "build/main.cjs").includes("Lab update deferred"), i === 1);
}
const pins = [
  previousPin, candidatePin,
  ...folders.map(folder => hash(join(folder, "ezPos D01 Lab.exe"))),
  ...archives.map(hash),
];
let index = 0;
const template = readFileSync(new URL("./d04-windows-guest.ps1", import.meta.url), "utf8");
const guest = template.replace(/^        [34] = '[A-F0-9]{64}'/gm, () =>
  "        " + (4 + index % 2) + " = '" + pins[index++] + "'")
  .replace("foreach ($i in 3,4)", "foreach ($i in 4,5)")
  .replaceAll("Invoke-InstallStage 4", "Invoke-InstallStage 5")
  .replaceAll("Invoke-InstallStage 3", "Invoke-InstallStage 4")
  .replace("D04 COMPLETE", "D06 COMPLETE");
assert.equal(index, pins.length);
assert.deepEqual([...guest.matchAll(/Invoke-InstallStage (\d) (\w+)/g)].map(m => m.slice(1)),
  [["4","fresh"],["5","upgrade"],["4","rollback"],["5","reinstall"]]);
process.stdout.write(guest);
