// Inspect already-built lab files without installing or launching either app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, normalize, resolve } from "node:path";
import windows from "./d01-windows.cjs";
import identity from "./d01-identity.json" with { type: "json" };

const [folder, apkPath, bundlePath, installerPath, aapt = "aapt"] = process.argv.slice(2);
assert(folder && apkPath && bundlePath && installerPath, "Expected extracted Windows folder, APK, AAB, NSIS installer and optional path to aapt");
const asar = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("@electron/asar");
const JSZip = createRequire(new URL("../apps/api/package.json", import.meta.url))("jszip");
const archive = resolve(folder, "resources/app.asar");
const extract = file => asar.extractFile(archive, normalize(file)).toString("utf8");
const app = JSON.parse(extract("package.json"));
assert.equal(app.productName, windows.productName);
assert.equal(app.version, windows.extraMetadata.version);
assert.equal(app.ezposAppId, identity.lab.desktopId);
const shell = extract("build/shell/index.html");
assert(shell.includes("WINDOWS · D01 LAB") && shell.includes(identity.lab.name));
assert(shell.includes(Buffer.from(extract("build/ui/favicon.svg")).toString("base64")), "Missing POS setup mark");
assert.equal(extract("build/ui/config.js"), 'window.ezposConfig={apiUrl:"/api",checkoutMode:"shared"};');
const exe = readFileSync(join(folder, windows.productName + ".exe"));
const pe = exe.readUInt32LE(0x3c);
assert.equal(exe.readUInt32LE(pe), 0x4550, "Missing PE header");
assert.equal(exe.readUInt16LE(pe + 4), 0x8664, "Expected a Windows x64 app");
const ico = readFileSync(new URL("../apps/desktop/resources/ezpos.ico", import.meta.url));
const installer = readFileSync(installerPath);
assert.equal(ico.readUInt16LE(4), 9);
for (let i = 0; i < 9; i++) {
  const entry = 6 + i * 16;
  const start = ico.readUInt32LE(entry + 12);
  const png = ico.subarray(start, start + ico.readUInt32LE(entry + 8));
  assert(png.length > 0 && exe.includes(png) && installer.includes(png), "Missing icon size " + (ico[entry] || 256));
}

const digest = data => createHash("sha256").update(data).digest("hex");
const badging = execFileSync(aapt, ["dump", "badging", apkPath], { encoding: "utf8" });
assert(badging.includes(`package: name='${identity.lab.androidId}' versionCode='${identity.lab.androidVersionCode}'`));
assert(badging.includes(`application-label:'${identity.lab.name}'`));
assert(!badging.includes("application-debuggable"));
assert.doesNotMatch(badging, /android\.permission\.(?:RECORD_AUDIO|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|SYSTEM_ALERT_WINDOW)/);
const manifest = execFileSync(aapt, ["dump", "xmltree", apkPath, "AndroidManifest.xml"], { encoding: "utf8" });
assert.match(manifest, /android:allowBackup[^\r\n]*\)0x0\b/);
assert.doesNotMatch(manifest, /android:(?:usesCleartextTraffic|debuggable)[^\r\n]*\)0xffffffff/);
// Android resource shrinking can rename files in the APK. Compare bytes
// against the named resources in the bundle rather than assuming APK paths.
const images = new Set();
const artwork = [
  "drawable-mdpi-v4/assets_ezpos.png",
  ...["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"].flatMap(scale => [
    `drawable-${scale}-v4/splashscreen_logo.png`,
    ...["", "_round", "_foreground", "_monochrome"].map(suffix =>
      `mipmap-${scale}-v4/ic_launcher${suffix}.webp`),
  ]),
];
async function inspect(path, prefix) {
  const zip = await JSZip.loadAsync(readFileSync(path), { checkCRC32: true });
  const files = Object.keys(zip.files).sort();
  const libs = {};
  if (prefix === "") {
    for (const file of files.filter(f => /^res\/.+\.(png|webp)$/.test(f))) {
      images.add(digest(await zip.file(file).async("nodebuffer")));
    }
  } else {
    for (const name of artwork) {
      const entry = zip.file(prefix + "res/" + name);
      assert(entry && images.has(digest(await entry.async("nodebuffer"))), "Missing or mismatched " + name);
    }
  }
  for (const file of files) {
    assert.doesNotMatch(file, /(?:^|\/)(?:\.env[^/]*|[^/]+\.(?:keystore|jks|pem|p12|key|map))$/i);
    assert.doesNotMatch(file, /^META-INF\/[^/]+\.(?:RSA|DSA|EC|SF)$/i);
    if (!file.endsWith(".so")) continue;
    const relative = file.slice(prefix.length);
    assert(file.startsWith(prefix) && /^lib\/arm64-v8a\/[^/]+\.so$/.test(relative), file);
    const lib = await zip.file(file).async("nodebuffer");
    assert.equal(lib.readUInt32BE(0), 0x7f454c46, file);
    assert.equal(lib[4], 2, file);
    assert.equal(lib[5], 1, file);
    assert.equal(lib.readUInt16LE(18), 183, file);
    // APK ZIP alignment alone does not establish 16 KiB ELF page support.
    const start = Number(lib.readBigUInt64LE(32));
    const size = lib.readUInt16LE(54);
    const count = lib.readUInt16LE(56);
    let loads = 0;
    for (let i = 0; i < count; i++) {
      const header = start + i * size;
      if (lib.readUInt32LE(header) !== 1) continue; // PT_LOAD
      loads++;
      assert(lib.readBigUInt64LE(header + 48) >= 16384n, "Insufficient alignment in " + file);
    }
    assert(loads, "No loadable segments in " + file);
    libs[relative] = digest(lib);
  }
  for (const name of ["libappmodules.so", "libexpo-sqlite.so", "libhermesvm.so", "libreactnative.so"]) {
    assert(libs["lib/arm64-v8a/" + name], "Missing " + name);
  }
  const code = await zip.file(prefix + "assets/index.android.bundle").async("nodebuffer");
  assert(code.includes("D01 LAB"), "Missing Android lab header");
  assert(code.includes("https://d01.invalid"), "Missing isolated origin");
  assert(!code.includes("10.0.2.2:"), "Emulator endpoint in Android bundle");
  return { libs, hermes: digest(code) };
}
const apk = await inspect(apkPath, "");
const bundle = await inspect(bundlePath, "base/");
assert.deepEqual(bundle, apk, "APK and AAB payloads differ");
console.log("D01 lab payloads verified", { windows: app.version, androidArtwork: artwork.length, arm64Libraries: Object.keys(apk.libs).length, hermes: apk.hermes });
