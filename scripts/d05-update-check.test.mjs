import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import identity from "./d01-identity.json" with { type: "json" };
import { monitor, updateCheck } from "./d05-update-check.mjs";
import { revisionStore, stageFixture } from "./d05-update-recovery.mjs";

// Use this test file as inert bytes, without needing a private build on CI.
const file = fileURLToPath(import.meta.url);
const bytes = readFileSync(file);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const win = { platform: "windows-x64", id: identity.lab.desktopId, version: "0.9.1-d01.9" };
const android = { platform: "android-arm64", id: identity.lab.androidId, version: "0.10.0", versionCode: 2 };
const available = "available-for-review";
const idle = {
  shiftOpen: false, checkoutActive: false, draft: false, blockers: { offline: 0, payments: 0 },
  recovery: { sale: false, foreignSale: false, register: false, office: false, stock: false,
    trade: false, offline: 0, reserved: 0 },
  activity: { cash: false, trade: false, register: false, office: false, stock: false, counter: false },
  slots: [{ state: "confirmed" }],
};

function signed(changes = {}) {
  const body = JSON.stringify({ schema: 1, channel: "lab", distribution: "hold",
    ...win, version: "0.9.1-d01.10", versionCode: undefined,
    revision: 2, issued: 100, expires: 200, bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex").toUpperCase(), ...changes });
  return { body, signature: sign(null, Buffer.from(body), privateKey) };
}
const mobile = signed({ ...android, versionCode: 3 });
const create = (options = {}) => updateCheck({ file, installed: { ...win, cpus: 2 }, publicKey,
  now: () => 150, readState: () => idle, ...options });

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "d05-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("restart retains platform-specific revisions and blocks signed replays and conflicts", async t => {
  const dir = directory(t);
  const first = revisionStore(dir);
  try {
    await create({ revisions: first })(signed());
    await create({ installed: android, revisions: first })(mobile);
  } finally { first.close(); }
  const revisions = revisionStore(dir);
  try {
    for (const fields of [{ revision: 1 }, { expires: 210 }, { revision: 3, ...win },
      { revision: 3, sha256: "D".repeat(64) }])
      await assert.rejects(create({ revisions })(signed(fields)), /stored revision/);
    assert.equal((await create({ installed: android, revisions })(mobile)).status, available);
    assert.equal((await create({ revisions })(signed())).status, available);
    const replaced = create({ revisions, readState: async () => {
      await create({ revisions })(signed({ revision: 3, version: "0.9.1-d01.11" }));
      return idle;
    } });
    await assert.rejects(replaced(signed()), /stored revision/);
  } finally { revisions.close(); }
});

test("interrupted staging and corrupt candidates cannot authorize review, clean retry preserves evidence", async t => {
  const dir = directory(t);
  const offer = signed();
  const fixture = { file, ...JSON.parse(offer.body) };
  const attempt = join(dir, "stage-broken");
  mkdirSync(attempt);
  const partial = join(attempt, "candidate.part");
  writeFileSync(partial, bytes.subarray(0, 42));
  await assert.rejects(create({ file: partial })(offer), /size/);
  const damaged = await stageFixture(dir, fixture);
  writeFileSync(damaged, Buffer.alloc(bytes.length));
  await assert.rejects(create({ file: damaged })(offer), /SHA-256/);
  const retry = await stageFixture(dir, fixture);
  assert.equal((await create({ file: retry })(offer)).status, available);
  assert.deepEqual(readFileSync(partial), bytes.subarray(0, 42));
  assert.deepEqual(readFileSync(damaged), Buffer.alloc(bytes.length));
  assert.deepEqual(readFileSync(file), bytes);
});

test("Windows compares numeric build identifiers and excludes one CPU and unknown CPU counts", async () => {
  assert.equal((await create()(signed())).status, available);
  for (const cpus of [1, 0, undefined, "2"]) {
    const check = create({ installed: { ...win, cpus }, file: null });
    assert.equal((await check(signed())).status, cpus === 1 ? "experimental" : "unknown-cpu");
  }
  assert.equal((await create()(signed(win))).status, "current");
  for (const suffix of ["8", "09", "-1", "1.1", "9007199254740992"]) {
    await assert.rejects(create()(signed({ version: "0.9.1-d01." + suffix })));
  }
});

test("Android accepts a forward rollback code with the same display version, never a downgrade", async () => {
  const check = create({ installed: android });
  assert.equal((await check(signed(android))).status, "current");
  await assert.rejects(create({ installed: android })(signed({ ...android, versionCode: 1 })), /Downgrade/);
  assert.deepEqual(await check(signed({ ...android, versionCode: 3, revision: 3 })),
    { platform: android.platform, current: 2, target: 3, status: available, distribution: "hold" });
  for (const versionCode of [undefined, "3", 2.5, 2147483648]) {
    await assert.rejects(create({ installed: android })(signed({ ...android, versionCode })));
  }
});

test("rejects untrusted keys, altered bytes, cross-platform metadata and public distribution", async () => {
  const offer = signed();
  await assert.rejects(create({ publicKey: generateKeyPairSync("ed25519").publicKey })(offer), /Untrusted/);
  await assert.rejects(create()({ ...offer, body: offer.body + " " }), /Untrusted/);
  await assert.rejects(create()(mobile), /platform/);
  for (const change of [{ channel: "release" }, { distribution: "public" }, { schema: 2 },
    { id: identity.desktopId }, { url: "https://example.invalid" }, { versionCode: 1 },
    { revision: 0 }, { issued: 151 }, { expires: 150 }, { expires: 90000000 }]) {
    await assert.rejects(create()(signed(change)));
  }
  await assert.rejects(create()(signed({ sha256: "A".repeat(64) })), /SHA-256 mismatch/);
  await assert.rejects(create()(signed({ bytes: bytes.length + 1 })), /size/);
});

test("only an identical retry or a newer revision can follow a valid offer", async () => {
  const check = create();
  const offer = signed();
  await check(offer);
  for (const change of [{ revision: 1 }, { issued: 99 }, { revision: 3, ...win },
    { revision: 3, sha256: "B".repeat(64) }]) {
    await assert.rejects(check(signed(change)), /conflicting/);
  }
  assert.equal((await check(offer)).status, available);
  assert.equal((await check(signed({ revision: 3, expires: 250 }))).status, available);
});

test("a check that expires or is superseded while reading register state cannot notify", async () => {
  let now = 150;
  const expires = create({ now: () => now, readState() { now = 200; return idle; } });
  await assert.rejects(expires(signed()), /stale/);
  const check = create();
  const old = check(signed());
  const newer = check(signed({ revision: 3, version: "0.9.1-d01.11" }));
  await assert.rejects(old, /Superseded/);
  assert.equal((await newer).target, 11);
});

test("Windows requires all recovery flags and zero offline work including other cashiers", async () => {
  for (const key of Object.keys(idle.recovery)) {
    const recovery = { ...idle.recovery, [key]: typeof idle.recovery[key] === "boolean" ? true : 1 };
    const check = create({ readState: () => ({ ...idle, recovery }) });
    assert.equal((await check(signed())).status, "deferred", key);
    delete recovery[key];
    assert.equal((await check(signed())).status, "deferred", key);
  }
});

test("Android blocks unresolved allowances, counter activity and missing state", async () => {
  for (const delta of [{ slots: undefined }, { slots: [{ state: "ready" }] }, { slots: [{ state: "sent" }] },
    { activity: {} }, ...Object.keys(idle.activity).map(key => ({ activity: { ...idle.activity, [key]: true } }))]) {
    const check = create({ installed: android, readState: () => ({ ...idle, ...delta }) });
    assert.equal((await check(mobile)).status, "deferred");
  }
});

test("both platforms wait for checkout, draft, shift and payment recovery to clear", async () => {
  for (const [installed, offer] of [[{ ...win, cpus: 4 }, signed()], [android, mobile]]) {
    let state;
    const check = create({ installed, readState: () => state });
    for (state of [undefined, {}, { ...idle, draft: true }, { ...idle, shiftOpen: true },
      { ...idle, checkoutActive: true }, { ...idle, blockers: { payments: 1, offline: 0 } },
      { ...idle, blockers: { payments: 0, offline: 1 } }, { ...idle, blockers: {} }]) {
      assert.equal((await check(offer)).status, "deferred");
    }
    state = idle;
    assert.equal((await check(offer)).status, available);
  }
});

test("startup and periodic checks recover after loss, clear stale results and suppress duplicates", async () => {
  const stop = new AbortController();
  const events = [];
  let reads = 0;
  await monitor({
    check: create(), intervalMs: 2, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
    readOffer() {
      if (++reads === 3) throw Error("offline");
      return signed();
    },
    notify(result) {
      events.push(result.status);
      if (reads === 4) stop.abort();
    },
  });
  assert.equal(reads, 4);
  assert.deepEqual(events, [available, "unavailable", available]);
});
