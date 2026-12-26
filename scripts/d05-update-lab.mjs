// Offline D04 fixtures only. The session key signs metadata, never an EXE or APK.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lstat, mkdtemp, writeFile } from "node:fs/promises";
import identity from "./d01-identity.json" with { type: "json" };
import { checkBytes } from "./d04-transfer.mjs";
import { monitor, updateCheck } from "./d05-update-check.mjs";
import { revisionStore, stageFixture } from "./d05-update-recovery.mjs";

const [desktop, android, mode, ...extra] = process.argv.slice(2);
if (!desktop || !android || extra.length || (mode !== undefined && mode !== "--native"))
  throw Error("Expected D04 desktop and Android run directories and optional --native");
const windows = { platform: "windows-x64", id: identity.lab.desktopId };
const mobile = { platform: "android-arm64", id: identity.lab.androidId, version: "0.10.0" };
const win = (n, bytes, sha256) => ({
  file: join(desktop, "dist-d04-" + n, "ezPos-D04-lab-" + n + "-x64.exe"),
  build: { ...windows, version: "0.9.1-d01." + n }, bytes, sha256,
});
const apk = (versionCode, bytes, sha256) => ({
  file: join(android, "v" + versionCode + ".apk"),
  build: { ...mobile, versionCode }, bytes, sha256,
});
const w3 = win(3, 121925634, "47F7DCE4CF08522A9D46738058BA3BE45CE7BC80B4F2006F7750A42984008BFA");
const w4 = win(4, 121925609, "F001D77D0CB89A3F1A6C3E4D1CD7CFE2144ED7E99747F8BC238B5EC1B4F18B8A");
const a1 = apk(1, 34063219, "578FCF11B014CB638C1F29D965489E10F76E681F871B6970FE5669A05A799C63");
const a2 = apk(2, 33961613, "5AF01E6DB1C57DDD077BD111E0325D10D1A2A94E48D7CFEA8819454DE11E6A45");
const a3 = apk(3, 34079603, "EA80D35C0061D1A1DF11184E7FA3A8F5A03C4E6BD1CE923281445C8BE7C337EB");
for (const input of [w3, w4, a1, a2, a3]) await checkBytes(input.file, input);

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const idle = {
  shiftOpen: false, checkoutActive: false, draft: false, blockers: { payments: 0, offline: 0 },
  recovery: { sale: false, foreignSale: false, register: false, trade: false, stock: false,
    office: false, reserved: 0, offline: 0 },
  activity: { cash: false, trade: false, register: false, counter: false, stock: false, office: false },
  slots: [],
};

async function rehearse(from, { build, file, bytes, sha256 }, cpus, directory) {
  const issued = Date.now();
  const expires = issued + 86400000;
  const body = JSON.stringify({ schema: 1, channel: "lab", distribution: "hold", ...build,
    revision: 1, issued, expires, bytes, sha256 });
  const envelope = { body, signature: sign(null, Buffer.from(body), privateKey) };
  let attempt = 0;
  const config = {
    installed: { ...from.build, cpus }, publicKey, file,
    readState: () => attempt < 4 ? { ...idle, blockers: { payments: 1, offline: 0 } } : idle,
  };
  const revisions = directory && revisionStore(directory);
  const stop = new AbortController();
  const events = [];
  try {
    await monitor({
      check: updateCheck({ ...config, revisions }), intervalMs: 100,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
      readOffer() {
        if (++attempt === 1) throw Error("Lab feed offline");
        return envelope;
      },
      notify(result) {
        events.push(result.status);
        console.log(JSON.stringify({ ...result, platform: build.platform, cpus, attempt }));
        if (result.status === "experimental" || result.status === "available-for-review") stop.abort();
      },
    });
  } finally { revisions?.close(); }
  assert.deepEqual(events, cpus === 1 ? ["unavailable", "experimental"] :
    ["unavailable", "deferred", "available-for-review"]);
  if (directory) {
    const reopened = revisionStore(directory);
    try {
      const result = await updateCheck({ ...config, revisions: reopened })(envelope);
      assert.equal(result.status, "available-for-review");
      return { platform: result.platform, id: build.id, current: result.current, target: result.target,
        issued, expires, distribution: result.distribution };
    } finally { reopened.close(); }
  }
}

await rehearse(w3, w4, 1);
await rehearse(a1, a2);
if (mode === "--native") {
  const root = fileURLToPath(new URL("../../lab/", import.meta.url));
  assert.ok((await lstat(root)).isDirectory());
  const dir = await mkdtemp(join(root, "D05-notices-"));
  const notices = [
    await rehearse(w3, { ...w4, file: await stageFixture(dir, w4) }, 2, dir),
    await rehearse(a2, { ...a3, file: await stageFixture(dir, a3) }, undefined, dir),
  ];
  // Only the two sanitized decisions enter a disposable native build.
  const source = 'import type { LabNotice } from "./updateNotice.js";\n' +
    "export const labCatalog: readonly LabNotice[] = " + JSON.stringify(notices, null, 2) + ";\n";
  await writeFile(join(dir, "labCatalog.ts"), source, { flag: "wx" });
  console.log(dir);
} else {
  await rehearse(w3, w4, 2);
  await rehearse(a2, a3);
}
