import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { authenticate, decide, receiptBody, verifyInbox } from "./d06-private-lab.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ format: "pem", type: "spki" });
const run = "D06-private-Xy01Za";
const now = Date.now();
const context = { run, target: "android", key, now };
const signed = body => JSON.stringify({ body, signature: sign(null, Buffer.from(body), privateKey).toString("hex") });
const body = receiptBody(run, context.target, now);
const ticket = signed(body);

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "d06-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("target, expiry and release hold are enforced independently of the test signer", () => {
  const record = authenticate({ ...context, ticket });
  assert.equal(record.distribution, "hold");
  assert.equal(record.releaseQualified, false);
  assert.equal(record.install, false);
  assert.equal(record.artifact.versionCode, 2);
  const windows = authenticate({ ...context, target: "windows", ticket: signed(receiptBody(run, "windows", now)) });
  assert.equal(windows.artifact.oneCPU, "experimental");
  assert.equal(windows.artifact.signing, "unsigned");
  for (const delta of [{ target: "windows" }, { run: "D06-private-abc123" },
    { now: now - 1 }, { now: record.expires }, { now: NaN }])
    assert.throws(() => authenticate({ ...context, ticket, ...delta }));
  for (const delta of [{ install: true }, { distribution: "public" }, { releaseQualified: true },
    { url: "https://example.invalid" }, { artifact: { ...record.artifact, versionCode: 3 } }])
    assert.throws(() => authenticate({ ...context, ticket: signed(JSON.stringify({ ...record, ...delta })) }));
});

test("tampering, added keys and untrusted signatures are rejected", () => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" });
  assert.throws(() => authenticate({ ...context, ticket, key: other }), /Untrusted/);
  assert.throws(() => authenticate({ ...context, ticket: ticket.replace("hold", "live") }), /Untrusted/);
  assert.throws(() => authenticate({ ...context, ticket: JSON.stringify({ ...JSON.parse(ticket), key: other }) }));
});

test("partial, truncated and mixed-content handoffs cannot be reviewed", async t => {
  const inbox = await temporary(t);
  await writeFile(join(inbox, "ticket.json"), ticket);
  await assert.rejects(verifyInbox(inbox, context), /Incomplete/);
  await writeFile(join(inbox, "artifact.bin"), "truncated");
  await assert.rejects(verifyInbox(inbox, context), /size/);
  await mkdir(join(inbox, "extras"));
  await assert.rejects(verifyInbox(inbox, context), /unexpected/);
});

test("a revoke and concurrent reviews have exactly one durable winner", async t => {
  const dir = await temporary(t);
  const record = authenticate({ ...context, ticket });
  const attempts = await Promise.allSettled([decide(dir, "reviewed", record), decide(dir, "revoked"),
    decide(dir, "reviewed", record)]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const path = join(dir, "decision.json");
  const before = await readFile(path, "utf8");
  assert.ok(["reviewed", "revoked"].includes(JSON.parse(before).decision));
  await assert.rejects(decide(dir, "reviewed", record), { code: "EEXIST" });
  assert.equal(await readFile(path, "utf8"), before);
});

test("incomplete decision is never overwritten and an expired review cannot be recorded", async t => {
  const dir = await temporary(t);
  const path = join(dir, "decision.json");
  await assert.rejects(decide(dir, "reviewed", { issued: 1, expires: 2 }), /closed/);
  await writeFile(path, "{");
  await assert.rejects(decide(dir, "revoked"), { code: "EEXIST" });
  assert.equal(await readFile(path, "utf8"), "{");
});

test("CLI rejects arbitrary folders, unknown commands and unpinned package inputs", () => {
  const file = fileURLToPath(new URL("./d06-private-lab.mjs", import.meta.url));
  for (const args of [["review","windows","../outside"], ["revoke","D06-private-ABC123/.."],
    ["install","android",run], ["issue","public",file], ["issue","windows",file]]) {
    const result = spawnSync(process.execPath, [file, ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected|Unknown lab target|Unexpected file/);
  }
});
