const { build, version } = require("../package.json");

// Only the signed, general-purpose installer owns the commercial profile.
// The unsigned preview is deliberately disconnected and uses separate paths.
function approved(origin) {
  if (!origin || origin.length > 256 ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(origin) ||
    new URL(origin).origin !== origin || new URL(origin).port === "0" ||
    /\.(?:example|invalid|test|local|internal|home|arpa|onion|lan|localhost)$/.test(new URL(origin).hostname) ||
    /^(?:[\w-]+\.)*example\.(?:com|net|org)$/.test(new URL(origin).hostname)) {
    throw Error("Set API_ORIGIN and APP_URL to approved HTTPS origins without a path.");
  }
  return origin;
}
function customerConfig(env, preview = false) {
  const origin = preview ? "https://api.ezpos.invalid" : approved(env.API_ORIGIN);
  const site = preview ? "https://ezpos.invalid" : approved(env.APP_URL);
  if (!preview && env.SITE_ORIGIN && env.SITE_ORIGIN !== site)
    throw Error("APP_URL and SITE_ORIGIN must match.");
  if (!preview && env.VITE_API_URL !== undefined && env.VITE_API_URL !== origin + "/api")
    throw Error("VITE_API_URL must match API_ORIGIN plus /api.");
  if (!preview && (!env.EZPOS_WINDOWS_PUBLISHER?.trim() ||
    !/^[0-9a-fA-F]{40}$/.test(env.EZPOS_WINDOWS_CERT_SHA1 ?? "")))
    throw Error("Set the approved Windows publisher and certificate thumbprint before signing.");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Use a stable three-part installer version.");
  const appId = preview ? "com.ezpos.desktop.preview" : "com.ezpos.desktop";
  const name = preview ? "ezpos-windows-preview" : "ezpos-windows";
  const productName = preview ? "ezPos Preview" : "ezPos";
  const icon = "resources/ezpos.ico";
  return {
    ...build, appId, productName,
    files: ["build/main.cjs", "build/preload.cjs", "build/shell/**/*", "build/ui/**/*",
      "!build/ui/sw.js", "package.json"],
    extraMetadata: { name, productName, version, ezposAppId: appId, ezposApiOrigin: origin,
      ezposSiteOrigin: site, description: "ezPos Windows register" },
    win: {
      target: "nsis", icon, signAndEditExecutable: true, signExecutable: !preview,
      verifyUpdateCodeSignature: true,
      ...(!preview && { signtoolOptions: { publisherName: env.EZPOS_WINDOWS_PUBLISHER,
        certificateSha1: env.EZPOS_WINDOWS_CERT_SHA1, signingHashAlgorithms: ["sha256"] } }),
    },
    forceCodeSigning: !preview,
    nsis: { ...build.nsis, installerIcon: icon, uninstallerIcon: icon, installerHeaderIcon: icon,
      include: "scripts/customer-install.nsh" },
    protocols: [],
    directories: { output: preview ? "dist-customer-preview" : "dist-customer" },
    artifactName: preview ? "ezPos-Preview-" + version + "-x64.exe" : "ezPos-" + version + "-x64.exe",
    publish: null,
  };
}

module.exports = { customerConfig };
