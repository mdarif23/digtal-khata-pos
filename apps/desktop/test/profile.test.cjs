const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { waitForWindowsProfile } = require("../src/main/profile.ts");

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-profile-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "Local State");
  return { dir, file };
}

test("initial pairing waits for Windows profile persistence and never edits Chromium state", async t => {
  const { dir, file } = profile(t);
  const state = JSON.stringify({ os_crypt: { encrypted_key: "synthetic wrapped value" } });
  writeFileSync(file, "{");
  const ready = waitForWindowsProfile(dir, 2000);
  const timer = setTimeout(() => writeFileSync(file, state), 25);
  t.after(() => clearTimeout(timer));
  await ready;
  assert.equal(readFileSync(file, "utf8"), state);
});

test("missing, partial or empty Windows key data cannot authorize pairing", async t => {
  const { dir, file } = profile(t);
  for (const input of [null, "{", "{}", '{"os_crypt":{"encrypted_key":" "}}', '{"os_crypt":{"encrypted_key":3}}']) {
    if (input !== null) writeFileSync(file, input);
    await assert.rejects(waitForWindowsProfile(dir, 0), /not ready/);
  }
});

test("closing during first setup cancels the pending key check and permits a clean restart", async t => {
  const { dir, file } = profile(t);
  const startup = new AbortController();
  const waiting = waitForWindowsProfile(dir, 20000, startup.signal);
  setTimeout(() => startup.abort(), 30);
  await assert.rejects(waiting, { name: "AbortError" });
  writeFileSync(file, JSON.stringify({ os_crypt: { encrypted_key: "wrapped" } }));
  await assert.rejects(waitForWindowsProfile(dir, 0, startup.signal), { name: "AbortError" });
  await waitForWindowsProfile(dir, 0);
});
