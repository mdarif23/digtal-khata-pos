const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { customerConfig } = require("./customer-config.cjs");

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--preview"))
  throw Error("Only --preview is supported. Publishing is disabled.");
const preview = args[0] === "--preview";
const config = customerConfig(process.env, preview);
// Support offline packaging with the same pinned runtime as npm ci.
const zipName = "electron-v" + require("../package.json").devDependencies.electron + "-win32-x64.zip";
const archive = join(process.env.EZPOS_ELECTRON_CACHE || join(process.env.LOCALAPPDATA, "electron", "Cache"), zipName);
const expected = require("../node_modules/electron/checksums.json")[zipName];
if (!expected || createHash("sha256").update(readFileSync(archive)).digest("hex") !== expected)
  throw Error("Verify the cached Windows Electron archive against the pinned package.");
config.electronDist = archive;
const env = { ...process.env, EZPOS_PACKAGING_EDITION: "customer",
  VITE_API_URL: "/api", VITE_WEBSITE_URL: config.extraMetadata.ezposSiteOrigin,
  CSC_IDENTITY_AUTO_DISCOVERY: "false" };
// This path only uses explicit Windows certificate selection for signed builds.
for (const name of Object.keys(env)) if (/^(WIN_)?CSC_(LINK|KEY_PASSWORD)$/i.test(name)) delete env[name];
const run = (...args) => execFileSync(process.execPath, args, { stdio: "inherit", env });
run("scripts/check-nsis.mjs");
run(process.env.npm_execpath, "run", "build");
const file = "build/customer-builder.json";
writeFileSync(file, JSON.stringify(config));
run(require.resolve("electron-builder/out/cli/cli.js"), "--config", file, "--win", "nsis", "--x64", "--publish", "never");

const exe = join(config.directories.output, config.artifactName);
if (!preview) {
  // Match both the final installer and its installed executable to the
  // approved Windows signer. Never offer an unsigned or wrong-signer build.
  for (const path of [exe, join(config.directories.output, "win-unpacked", config.productName + ".exe")]) {
    execFileSync(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = "Stop"
        $signature = Get-AuthenticodeSignature -LiteralPath $env:EZPOS_VERIFY_FILE
        if ($signature.Status -ne "Valid" -or $signature.SignerCertificate.Thumbprint -ne $env:EZPOS_WINDOWS_CERT_SHA1 -or
            $signature.SignerCertificate.GetNameInfo("SimpleName", $false) -cne $env:EZPOS_WINDOWS_PUBLISHER -or
            $null -eq $signature.TimeStamperCertificate) { throw "The signed Windows release failed verification." }`],
      { stdio: "inherit", env: { ...env, EZPOS_VERIFY_FILE: path } });
  }
}
const digest = createHash("sha256").update(readFileSync(exe)).digest("hex");
if (!preview) writeFileSync(exe + ".release.json", JSON.stringify({
  apiOrigin: config.extraMetadata.ezposApiOrigin, siteOrigin: config.extraMetadata.ezposSiteOrigin,
  version: config.extraMetadata.version, appId: config.appId, sha256: digest,
}));
writeFileSync(exe + ".sha256", digest + "  " + config.artifactName + "\n");
console.log(preview ? "Disconnected preview only" : "Signed local installer only", exe, digest);
