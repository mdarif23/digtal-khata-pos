// Offline only. The trusted pins live here, never in a received package.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import identity from "./d01-identity.json" with { type: "json" };

const lab = fileURLToPath(new URL("../../lab/", import.meta.url));
const inputs = [
  {
    source: "windows/run01/package/ezPos-D02-lab-x64.exe",
    platform: "windows-x64", id: identity.lab.desktopId, version: identity.lab.desktopVersion,
    bytes: 121930520, sha256: "42DA0CE4B4D0ED352ECD22EC25E89E5E3F7850B8A0087A62E694DDB2BB3D011E",
  },
  {
    source: "android/run01/ezPos-D02-lab-arm64.apk",
    platform: "android-arm64", id: identity.lab.androidId, version: "0.10.0", versionCode: identity.lab.androidVersionCode,
    bytes: 33961613, sha256: "1078F1A0BE3E4EF339DF2E743A991C7747C363EBFAA71CD2AFCD14916D02F8C6",
  },
];
const artifacts = inputs.map(({ source, ...fields }) => ({ file: basename(source), ...fields }));
const manifest = JSON.stringify({ schema: 1, channel: "lab", distribution: "hold", artifacts }, null, 2) + "\n";

async function regular(path, bytes) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== bytes) throw new Error("Unexpected file or size: " + basename(path));
}

export async function checkBytes(path, expected) {
  await regular(path, expected.bytes);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex").toUpperCase() !== expected.sha256) throw new Error("SHA-256 mismatch: " + basename(path));
}

export async function verifyBundle(dir) {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a real directory");
  const names = await readdir(dir);
  const expected = ["manifest.json", ...artifacts.map(a => a.file)];
  if (names.length !== expected.length || expected.some(name => !names.includes(name))) {
    throw new Error("Incomplete or unexpected bundle contents");
  }
  const record = join(dir, "manifest.json");
  await regular(record, Buffer.byteLength(manifest));
  if (await readFile(record, "utf8") !== manifest) throw new Error("Manifest mismatch");
  for (const a of artifacts) await checkBytes(join(dir, a.file), a);
}

async function main(args) {
  if (args.length === 2 && args[0] === "verify" && /^D04-copy-[a-zA-Z0-9]{6}$/.test(args[1])) {
    if (!(await lstat(lab)).isDirectory()) throw new Error("Expected a sibling lab directory");
    await verifyBundle(join(lab, args[1]));
    console.log("Verified both lab copies. Distribution remains on hold.");
    return;
  }
  if (args.length !== 2 || args[0] !== "copy" || !/^D02-\d{8}-\d{4}$/.test(args[1])) {
    throw new Error("Expected copy D02-YYYYMMDD-HHMM or verify D04-copy-XXXXXX");
  }
  if (!(await lstat(lab)).isDirectory()) throw new Error("Expected a sibling lab directory");
  const sources = inputs.map(a => join(lab, args[1], a.source));
  for (const [i, path] of sources.entries()) await checkBytes(path, artifacts[i]);
  const dir = await mkdtemp(join(lab, "D04-copy-"));
  console.log("Private rehearsal folder:", dir);
  for (const [i, path] of sources.entries()) {
    const dest = join(dir, artifacts[i].file);
    await copyFile(path, dest + ".part", constants.COPYFILE_EXCL);
    await checkBytes(dest + ".part", artifacts[i]);
    await rename(dest + ".part", dest);
  }
  // A partial run has no complete manifest. Rehearse again in a fresh directory.
  await writeFile(join(dir, "manifest.json"), manifest, { flag: "wx" });
  await verifyBundle(dir);
  console.log("Verified both lab copies. Distribution remains on hold.");
}

if (import.meta.main) await main(process.argv.slice(2));
