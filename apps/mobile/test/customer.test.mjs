import assert from "node:assert/strict";
import { test } from "node:test";
import pilot from "../app.json" with { type: "json" };
import { customerConfig, customerSettings } from "../src/platform/customer.ts";
import { manifest, networkPolicy, unsignedGradle } from "../scripts/customer-manifest.mjs";
import { rememberedTill } from "../src/platform/rememberTill.ts";
import { cashScope } from "../src/platform/cash.ts";

// Synthetic inputs. Tests do not resolve either hostname.
const env = {
  API_ORIGIN: "https://API.merchant-shop.org/",
  APP_URL: "https://merchant-shop.org",
  EXPO_PUBLIC_EZPOS_ORIGIN: "http://127.0.0.1:3000",
};

test("one Android build uses the web deployment origins and leaves the pilot untouched", () => {
  const { expo } = manifest(pilot, "41", env, false);
  assert.equal(customerConfig(pilot.expo), null);
  assert.equal(pilot.expo.android.package, "com.ezpos.mobile.pilot");
  assert.equal(expo.android.package, "com.ezpos.mobile");
  assert.equal(expo.android.versionCode, 41);
  assert.equal(expo.android.allowBackup, false);
  assert.equal(expo.updates.enabled, false);
  assert.deepEqual(customerConfig(expo), {
    api: "https://api.merchant-shop.org", site: env.APP_URL, rehearsal: false,
  });
  assert.throws(() => customerConfig({ android: expo.android }));
  for (const code of ["", "0", "01", "1.1", "2100000001"]) {
    assert.throws(() => manifest(pilot, code, env, false));
  }
});

test("customer origins reject deployment mistakes, local networks and credential redirection", () => {
  for (const input of [
    undefined, "", "http://merchant-shop.org", "https://example.com", "https://api.ezpos.invalid",
    "https://localhost:3000", "https://127.0.0.1:58609", "https://192.168.0.100",
    "https://test.local", "https://shop.test", "https://internal", "https://127.0.0.1.nip.local",
    "https://user@merchant-shop.org", "https://merchant-shop.org/api", "https://merchant-shop.org#secret",
    "https://merchant-shop.org?abc", "https://api..merchant-shop.org", "https://api.merchant-shop.org:65536",
  ]) {
    assert.throws(() => customerSettings(input, env.APP_URL, false), /API_ORIGIN/);
    assert.throws(() => customerSettings(env.API_ORIGIN, input, false), /APP_URL/);
  }
  assert.deepEqual(customerConfig(manifest(pilot, "1", env, true).expo), {
    api: "https://api.ezpos.invalid", site: "https://ezpos.invalid", rehearsal: true,
  });
});

test("two shops on the same server cannot share the same local checkout or till shortcut", () => {
  const { api } = customerConfig(manifest(pilot, "41", env, false).expo);
  const a = { businessId: 1, userId: 2, terminalId: 3, locationId: 4, checkout: true,
    platform: "android", destination: "central", installationId: "fixture" };
  const b = { ...a, businessId: 5 };
  const saved = JSON.stringify({ ...a, origin: api });
  assert.equal(rememberedTill(saved, api, a), 3);
  assert.equal(rememberedTill(saved, api, b), null);
  assert.notEqual(cashScope(api, a), cashScope(api, b));
});

test("build refuses lab trust overrides and unexpected signing configuration", () => {
  const app = '<application android:allowBackup="false">';
  assert.match(networkPolicy(app), /usesCleartextTraffic="false"/);
  for (const attribute of ['networkSecurityConfig="@xml/lab"', 'debuggable="true"', 'usesCleartextTraffic="true"']) {
    assert.throws(() => networkPolicy(app.replace(">", " android:" + attribute + ">")));
  }
  const template = [
    "    applicationId 'com.ezpos.mobile'",
    "    signingConfigs {", "        debug { storeFile file('debug.keystore') }", "    }",
    "            signingConfig signingConfigs.debug", "            signingConfig signingConfigs.debug",
  ].join("\n");
  assert.doesNotMatch(unsignedGradle(template), /keystore|signingConfigs/);
  assert.throws(() => unsignedGradle(template.replace("signingConfigs.debug", "signingConfigs.release")));
  assert.throws(() => unsignedGradle(template.replace("ezpos.mobile", "ezpos.mobile.pilot")));
});
