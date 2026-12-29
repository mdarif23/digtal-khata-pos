import assert from "node:assert/strict";
import { customerId, customerSettings } from "../src/platform/customer.ts";

export function manifest(pilot, code, env, rehearsal) {
  assert.equal(pilot.expo.android.package, "com.ezpos.mobile.pilot");
  assert.match(code, /^[1-9]\d{0,9}$/);
  assert.ok(Number(code) <= 2100000000, "Android version code too high");
  const result = structuredClone(pilot);
  const { expo } = result;
  expo.name = rehearsal ? "ezPos Preview" : "ezPos";
  expo.slug = "ezpos";
  expo.extra = { customer: customerSettings(env.API_ORIGIN, env.APP_URL, rehearsal) };
  expo.icon = "./assets/ezpos.png";
  expo.updates = { enabled: false };
  expo.android.package = customerId;
  expo.android.versionCode = Number(code);
  expo.android.allowBackup = false;
  expo.android.adaptiveIcon = {
    foregroundImage: "./assets/ezpos-foreground.png",
    monochromeImage: "./assets/ezpos-foreground.png",
    backgroundColor: "#16663d",
  };
  return result;
}

export function unsignedGradle(source) {
  assert.ok(source.includes(`applicationId '${customerId}'`));
  const output = source
    .replace(/^    signingConfigs \{\r?\n[\s\S]*?^    \}\r?\n/m, "")
    .replace(/^( +)signingConfig signingConfigs\.debug(?=\r?$)/gm, "$1signingConfig null");
  assert.equal(output.match(/^ +signingConfig null\r?$/gm)?.length, 2, "Unexpected Expo signing template");
  assert.doesNotMatch(output.replaceAll("signingConfig null", ""), /signingConfig|\.keystore|\.jks|storePassword|keyAlias/i);
  return output;
}

export function networkPolicy(source) {
  assert.match(source, /android:allowBackup="false"/);
  assert.doesNotMatch(source, /android:(?:networkSecurityConfig|usesCleartextTraffic|debuggable)=/);
  assert.match(source, /<application /);
  return source.replace("<application ", '<application android:usesCleartextTraffic="false" ');
}
