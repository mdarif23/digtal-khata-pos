// Print lab-only inputs to stdout. Never write to the shipping app or a keystore.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import identity from "./d01-identity.json" with { type: "json" };
const { brandColor, lab } = identity;
const id = lab.androidId;
const [mode, file] = process.argv.slice(2);

if (mode === "config") {
  const app = JSON.parse(readFileSync(new URL("../apps/mobile/app.json", import.meta.url), "utf8"));
  assert.equal(app.expo.android.package, "com.ezpos.mobile.pilot");
  assert.equal(app.expo.android.allowBackup, false);
  app.expo.name = lab.name;
  app.expo.icon = "./assets/ezpos.png";
  app.expo.primaryColor = brandColor;
  app.expo.splash = {
    image: "./assets/ezpos-foreground.png", backgroundColor: brandColor, resizeMode: "contain",
  };
  Object.assign(app.expo.android, {
    package: id, versionCode: lab.androidVersionCode,
    adaptiveIcon: {
      backgroundColor: brandColor, foregroundImage: "./assets/ezpos-foreground.png",
      monochromeImage: "./assets/ezpos-foreground.png",
    },
  });
  console.log(JSON.stringify(app, null, 2));
} else if (mode === "unsigned" && file) {
  const gradle = readFileSync(file, "utf8");
  assert.ok(gradle.includes(`applicationId '${id}'`), "Expected the generated D01 application ID");
  // Expo generates a debug signing assignment inside the release variant.
  // Fail on template changes instead of guessing which variant to patch.
  const release = /^( +)release \{\r?\n([\s\S]*?)^\1\}/gm;
  const blocks = [...gradle.matchAll(release)];
  assert.equal(blocks.length, 1, "Expected one release variant");
  const block = blocks[0][0];
  assert.equal(block.match(/^\s*signingConfig\b/gm)?.length, 1);
  const updated = block.replace(/^( +)signingConfig signingConfigs\.debug(?=\r?$)/m, "$1signingConfig null");
  assert.notEqual(block, updated, "Unexpected release signing configuration");
  process.stdout.write(gradle.replace(block, () => updated));
} else {
  throw Error("Expected config or unsigned <generated app/build.gradle>");
}
