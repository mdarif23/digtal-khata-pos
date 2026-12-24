import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Android checkout keeps camera scanning without overlay, audio or shared files", () => {
  const { expo } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));
  assert.equal(expo.android.allowBackup, false);
  const blocked = new Set(expo.android.blockedPermissions);
  for (const permission of ["RECORD_AUDIO", "READ_EXTERNAL_STORAGE", "WRITE_EXTERNAL_STORAGE", "SYSTEM_ALERT_WINDOW"]) {
    assert.ok(blocked.has("android.permission." + permission), permission);
  }
  assert.ok(!blocked.has("android.permission.CAMERA"));
  const camera = expo.plugins.find(entry => Array.isArray(entry) && entry[0] === "expo-camera");
  assert.equal(camera[1].recordAudioAndroid, false);
});
