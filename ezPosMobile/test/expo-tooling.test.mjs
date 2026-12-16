import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Expo 55 declares Zod 3. Exercise the actual CLI consumers whenever the
// override or CLI changes, without starting Metro or a dev tools server.
const expo = createRequire(import.meta.resolve("expo"));
const cli = createRequire(expo.resolve("@expo/cli"));
const { PluginSchema, DevToolsPluginOutputSchema } = cli(
  "../src/start/server/DevToolsPlugin.schema.js",
);
const { createMCPDevToolsExtensionSchema } = cli(
  "../src/start/server/createMCPDevToolsExtensionSchema.js",
);

test("Expo CLI validates command arguments with the patched Zod", () => {
  const plugin = PluginSchema.parse({
    packageName: "lab",
    packageRoot: ".",
    cliExtensions: {
      description: "Lab probe",
      entryPoint: "index.js",
      commands: [
        {
          name: "inspect",
          title: "Inspect",
          environments: ["cli", "mcp"],
          parameters: [
            { name: "count", type: "number" },
            { name: "verbose", type: "confirm" },
            { name: "label", type: "text" },
          ],
        },
      ],
    },
  });
  const args = createMCPDevToolsExtensionSchema(plugin);
  const valid = { command: "inspect", count: 1, verbose: true, label: "lab" };
  assert.deepEqual(args.parse(valid), valid);
  for (const changes of [{ count: "1" }, { command: "other" }, { extra: 1 }]) {
    assert.equal(args.safeParse({ ...valid, ...changes }).success, false);
  }
  plugin.cliExtensions.commands = [];
  assert.equal(PluginSchema.safeParse(plugin).success, false);
  const output = [{ type: "text", text: "ok", level: "info" }];
  assert.deepEqual(DevToolsPluginOutputSchema.parse(output), output);
  assert.equal(DevToolsPluginOutputSchema.safeParse([{}]).success, false);
});

test("native codegen and coverage still discover the intended files", async (t) => {
  const project = createRequire(import.meta.url);
  const native = createRequire(project.resolve("react-native"));
  const { combineSchemasInFileList } = native(
    "@react-native/codegen/lib/cli/combine/combine-js-to-schema.js",
  );
  const cwd = mkdtempSync(join(tmpdir(), "ezpos tooling "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const spec = `
    import type {TurboModule} from 'react-native';
    import {TurboModuleRegistry} from 'react-native';
    export interface Spec extends TurboModule { ping(): string; }
    export default TurboModuleRegistry.getEnforcing<Spec>('LabProbe');
  `;
  writeFileSync(join(cwd, "NativeLabProbe.ts"), spec);
  writeFileSync(join(cwd, "NativeOther.ios.ts"), spec);
  const schema = combineSchemasInFileList([cwd], "android");
  assert.deepEqual(Object.keys(schema.modules), ["NativeLabProbe"]);

  const babel = createRequire(native.resolve("babel-jest"));
  const coverage = createRequire(babel.resolve("babel-plugin-istanbul"));
  const TestExclude = coverage("test-exclude");
  const filter = new TestExclude({ cwd, extension: [".ts"], exclude: ["**/*.ios.ts"] });
  assert.deepEqual(await filter.glob(), ["NativeLabProbe.ts"]);
});

test("React Native can load its Edge fallback without launching a browser", () => {
  const middleware = createRequire(cli.resolve("@react-native/dev-middleware"));
  assert.equal(typeof middleware("chromium-edge-launcher").Launcher.getFirstInstallation, "function");
});
