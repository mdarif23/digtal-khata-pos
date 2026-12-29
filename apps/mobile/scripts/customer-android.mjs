// Generate a fresh native tree away from the pilot. No signing, device or publish tasks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { manifest, networkPolicy, unsignedGradle } from "./customer-manifest.mjs";

const args = process.argv.slice(2);
const rehearsal = args[0] === "--rehearsal";
if (rehearsal) args.shift();
assert.equal(args.length, 2, "Expected [--rehearsal] <versionCode> <new scratch folder outside repository>");
const [code, scratch] = args;
const source = resolve(import.meta.dirname, "..");
const repo = resolve(source, "../..");
const config = manifest(JSON.parse(readFileSync(join(source, "app.json"), "utf8")), code, process.env, rehearsal);
const root = resolve(scratch);
const parent = relative(realpathSync(repo), realpathSync(dirname(root)));
assert.ok(parent.startsWith(".." + sep) || parent === ".." || resolve(parent) === parent,
  "Select a new scratch folder outside the repository");
mkdirSync(root);
const app = join(root, "apps/mobile");
const core = join(root, "packages/pos-core");
mkdirSync(app, { recursive: true });
for (const file of ["package.json", "dist"])
  cpSync(join(repo, "packages/pos-core", file), join(core, file), { recursive: true });
for (const file of ["app", "assets", "src", "index.ts", "metro.config.js", "package.json", "package-lock.json", "tsconfig.json"])
  cpSync(join(source, file), join(app, file), { recursive: true });
writeFileSync(join(app, "app.json"), JSON.stringify(config, null, 2) + "\n");
const env = { ...process.env, CI: "1", EXPO_NO_DOTENV: "1", EXPO_NO_TELEMETRY: "1", EXPO_OFFLINE: "1" };
for (const key of Object.keys(env)) if (/^EXPO_PUBLIC_/i.test(key)) delete env[key];
const run = (exe, ...argv) => execFileSync(exe, argv, { cwd: app, env, stdio: "inherit" });
run(process.execPath, process.env.npm_execpath, "ci", "--offline", "--no-audit", "--ignore-scripts", "--no-fund", "--include=dev");
env.NODE_ENV = "production";
// Omit Expo's bundled debug identity before the template reaches prebuild.
const template = join(root, "template");
mkdirSync(template);
run("tar", "-xzf", "node_modules/expo/template.tgz", "--exclude=*.keystore", "--exclude=*.jks", "-C", template);
run("tar", "-czf", "../../unsigned.tgz", "-C", template, "package");
run(process.execPath, "node_modules/expo/bin/cli", "prebuild", "--platform", "android",
  "--no-install", "--template", "../../unsigned.tgz");
for (const [file, patch] of [["build.gradle", unsignedGradle], ["src/main/AndroidManifest.xml", networkPolicy]]) {
  const path = join(app, "android/app", file);
  writeFileSync(path, patch(readFileSync(path, "utf8")));
}
cpSync(join(import.meta.dirname, "unsigned.gradle"), join(root, "unsigned.gradle"));
console.log("Prepared unsigned Android project at", join(app, "android"));
