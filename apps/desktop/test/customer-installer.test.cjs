const { test } = require("node:test");
const assert = require("node:assert/strict");
const { customerConfig } = require("../scripts/customer-config.cjs");
const pilot = require("../package.json");

const env = {
  APP_URL: "https://retail.invalidated",
  API_ORIGIN: "https://api.retail.invalidated",
  VITE_API_URL: "https://api.retail.invalidated/api",
  EZPOS_WINDOWS_PUBLISHER: "Example Publisher",
  EZPOS_WINDOWS_CERT_SHA1: "0".repeat(40),
};

test("customer installer uses one HTTPS service for every store and requires a signer", () => {
  const config = customerConfig(env);
  assert.equal(config.extraMetadata.ezposApiOrigin, env.API_ORIGIN);
  assert.equal(config.extraMetadata.ezposSiteOrigin, env.APP_URL);
  assert.throws(() => customerConfig({...env, APP_URL:"http://localhost:3001"}));
  assert.throws(() => customerConfig({...env, SITE_ORIGIN:"https://another.invalidated"}));
  assert.equal(config.appId, "com.ezpos.desktop");
  assert.equal(config.extraMetadata.ezposAppId, config.appId);
  assert.notEqual(config.extraMetadata.name, pilot.name);
  assert.notEqual(config.productName, pilot.productName);
  assert.equal(config.artifactName, "ezPos-" + pilot.version + "-x64.exe");
  assert.equal(config.win.signExecutable, true);
  assert.equal(config.win.verifyUpdateCodeSignature, true);
  assert.equal(config.forceCodeSigning, true);
  assert.deepEqual(config.win.signtoolOptions.signingHashAlgorithms, ["sha256"]);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
  assert.equal(config.nsis.runAfterFinish, false);
  assert.equal(config.nsis.include, "scripts/customer-install.nsh");
  assert.deepEqual(config.protocols, []);
  assert.equal(config.publish, null);
  assert.throws(() => customerConfig({ ...env, EZPOS_WINDOWS_CERT_SHA1: "" }), /thumbprint/);
  assert.throws(() => customerConfig({ ...env, EZPOS_WINDOWS_PUBLISHER: "" }), /publisher/);
  assert.throws(() => customerConfig({ ...env, VITE_API_URL: "/api" }), /VITE_API_URL/);
});

test("customer installer rejects personal, example, malformed and insecure service addresses", () => {
  for (const API_ORIGIN of [undefined, "", "http://api.shop.com", "https://127.0.0.1", "https://192.168.0.1:58610",
    "https://[::1]", "https://localhost", "https://yourshop.local", "https://api.ezpos.invalid",
    "https://api.example.com", "https://portal.shop.com/api", "https://api.shop.com?shop=1",
    "https://user@api.shop.com", "https://api.shop.com/#x", "https://api.shop.com:0"]) {
    assert.throws(() => customerConfig({ ...env, API_ORIGIN, VITE_API_URL: undefined }));
  }
});

test("preview cannot inherit customer addresses, signing or production profile", () => {
  const preview = customerConfig(env, true);
  const signed = customerConfig(env);
  assert.equal(preview.extraMetadata.ezposApiOrigin, "https://api.ezpos.invalid");
  assert.equal(preview.win.signExecutable, false);
  assert.equal(preview.win.signtoolOptions, undefined);
  assert.equal(preview.publish, null);
  for (const field of ["appId", "artifactName", "productName"])
    assert.notEqual(preview[field], signed[field]);
  assert.notEqual(preview.extraMetadata.name, signed.extraMetadata.name);
});
