import { deepEqual, match } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDocs } from "./check-docs.mjs";

function fixture(t, text, paths = []) {
  const root = mkdtempSync(join(tmpdir(), "ezpos-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "README.md"), "# Home");
  writeFileSync(join(root, "docs", "Guide.md"), "# Setup\n" + text);
  writeFileSync(join(root, "docs", "Other guide.md"), "# Test & run\n# Test & run\n");
  return checkDocs(root, ["docs/Guide.md"], paths);
}

test("checks relative links, Markdown fragments, references, images and spaces", t => {
  deepEqual(fixture(t, [
    "[home](../README.md#home) [section](#setup)",
    "[test](Other%20guide.md#test--run-1)",
    "[guide]: <Other guide.md>",
    "![media](../README.md?raw=1)",
  ].join("\n"), ["README.md"]), []);
});

test("ignores external links, code spans and fenced examples", t => {
  deepEqual(fixture(t, [
    "[site](https://example.org) [email](mailto:name@example.org)",
    "\x60[example](missing.md)\x60",
    "~~~md", "[example](missing.md)", "~~~",
    "\x60\x60\x60", "[example](missing.md)", "\x60\x60\x60",
  ].join("\n")), []);
});

test("reports wrong case, missing files, reference definitions and stale headings", t => {
  const errors = fixture(t, "[file](guide.md)\n![image](bad.png)\n[ref]: missing.md\n[section](#absent)", ["readme.md"]);
  deepEqual(errors.length, 5);
  match(errors[0], /entry point/);
  match(errors[1], /Guide.md:2 guide.md.*case/);
  match(errors[2], /bad.png/);
  match(errors[3], /missing.md/);
  match(errors[4], /missing heading/);
});

test("rejects malformed, machine-local and escaping targets", t => {
  const errors = fixture(t, "[a](..%2F../secret) [b](C:/private) [c](/root.md) [d](%XX)");
  deepEqual(errors.length, 4);
  for (const error of errors.slice(0, 3)) match(error, /invalid path/);
  match(errors[3], /URI malformed/);
});
