// Local and CI check. No signing provider, server, device or network access.
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const JSZip = createRequire(new URL("../apps/api/package.json", import.meta.url))("jszip");
const starters = new Set(["apps/website/public/nextjs-storefront.zip", "apps/website/public/php-storefront.zip"]);
export const contexts = [".", "apps/api", "apps/web-pos", "apps/website", "apps/storefront"];
export const blocked = [
  "*.pfx", "*.p12", "*.pkcs12", "*.jks", "*.jceks", "*.bks", "*.keystore",
  "*.key", "*.pem", "*.p8", "*.pk8", "*.ppk", "key.properties",
  "keystore.properties", "signing.properties", "*.apk", "*.aab", "*.apks",
  "*.idsig", "*.exe", "*.msi", "*.msix", "*.msixbundle", "*.appx", "*.blockmap",
];
const header = "-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----";
const secret = new RegExp(header);
const publicEnv = /^\.env(?:\.|$)/i;

export function restricted(path) {
  const name = path.split(/[/\\]/).at(-1).toLowerCase().replace(/[. ]+$/, "");
  return blocked.some(rule => rule.startsWith("*") ? name.endsWith(rule.slice(1)) : name === rule);
}

function git(cwd, args, ok = [0]) {
  const result = spawnSync("git", args, { cwd, windowsHide: true, encoding: "utf8", maxBuffer: 32 << 20 });
  if (!ok.includes(result.status)) throw Error("Unable to check repository inputs");
  return result.stdout.split("\0").filter(Boolean);
}

export function checkIndex(cwd = root) {
  const files = git(cwd, ["ls-files", "--cached", "-z"]);
  const packages = files.filter(restricted);
  // Report counts only. Never echo a match or the content of a key.
  const headers = git(cwd, ["grep", "--cached", "-l", "-z", "-E", "-e", header, "--", "."], [0, 1]);
  if (headers.length || packages.length)
    throw Error("Restricted Git inputs: " + packages.length + " names, " + headers.length + " private key markers");
  return files.length;
}

function checkContent(bytes) {
  if ((bytes.length >= 2 && bytes.readUInt16BE(0) === 0x4d5a) || secret.test(bytes.toString("latin1")))
    throw Error("Unexpected executable or key in public input");
}

export async function checkPublicFile(path, bytes) {
  const name = path.split(/[/\\]/).at(-1);
  if (restricted(path) || publicEnv.test(name)) throw Error("Restricted public file");
  checkContent(bytes);
  if (!starters.has(path)) {
    if (/\.(zip|7z|rar|tgz|tar|gz)$/i.test(name) || bytes.subarray(0, 4).equals(Buffer.from([80,75,3,4])))
      throw Error("Unreviewed public archive");
    return;
  }
  // channel-starters.mjs --check separately verifies the exact generated files.
  const archive = await JSZip.loadAsync(bytes);
  for (const entry of Object.values(archive.files)) {
    if (entry.dir) continue;
    const leaf = entry.name.split("/").at(-1);
    if (entry.unsafeOriginalName !== entry.name || entry.name.includes("\\") ||
        (publicEnv.test(leaf) && leaf !== ".env.example")) throw Error("Unexpected starter path");
    // Deliberately use a non-allowlisted path for nested archives.
    if (leaf === ".env.example") checkContent(await entry.async("nodebuffer"));
    else await checkPublicFile("starter/" + leaf, await entry.async("nodebuffer"));
  }
}

export async function checkPublic(base = root) {
  let count = 0;
  async function walk(path, optional = false) {
    const file = join(base, path);
    const info = await lstat(file).catch(error => {
      if (!optional || error.code !== "ENOENT") throw error;
    });
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of await readdir(file)) await walk(path + "/" + name);
    } else {
      if (!info.isFile() || info.nlink !== 1)
        throw Error("Unreviewed public input");
      if (restricted(path)) throw Error("Restricted public file");
      await checkPublicFile(path, await readFile(file));
      count++;
    }
  }
  for (const app of contexts.slice(1)) await walk(app + "/public", true);
  return count;
}

if (import.meta.main) {
  const trackedFiles = checkIndex();
  // First compare the two ZIPs to their explicit source manifests.
  execFileSync(process.execPath, ["apps/api/scripts/channel-starters.mjs", "--check"],
    { cwd: root, stdio: "pipe", windowsHide: true });
  const publicFiles = await checkPublic();
  console.log(JSON.stringify({ trackedFiles, publicFiles, signing: "hold", distribution: "hold" }));
}
