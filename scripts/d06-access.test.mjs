import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { access, link, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { finalize, readBlock, receive, serve } from "./d06-access.mjs";
import { reconcile } from "./d06-access-lab.mjs";

const size = 1024 * 1024;
const data = Buffer.alloc(size + 111, 53);
const sha256 = createHash("sha256").update(data).digest("hex").toUpperCase();
const pin = { bytes: data.length, platform: "windows", sha256 };
const script = fileURLToPath(new URL("./d06-access-lab.mjs", import.meta.url));

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "d063-"));
  const source = join(dir, "fixture");
  const part = join(dir, "artifact.part");
  const file = join(dir, "artifact.bin");
  const events = [];
  await writeFile(source, data);
  const server = await serve({ source, pin, audit: e => events.push(e), ...options });
  t.after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const grant = server.issue("tester-a");
  return { dir, part, file, source, events, server, grant };
}

test("only exact reviewed inputs and run basenames enter the CLI", async t => {
  const { source } = await setup(t);
  for (const args of [["verify", "windows", "../other"], ["rehearse", "linux", source],
    ["rehearse", "windows", source], ["rehearse", "android", source]]) {
    assert.throws(() => execFileSync(process.execPath, [script, ...args], { stdio: "pipe" }));
  }
  await assert.rejects(serve({ pin: { ...pin, sha256: "0".repeat(64) }, source, audit() {} }), /mismatch/);
});

test("loopback requires the exact URL, tester secret, host, method, range and ETag", async t => {
  const { server, grant, events } = await setup(t);
  const other = server.issue("tester-b");
  assert.throws(() => server.issue("visitor"));
  assert.throws(() => server.issue("tester-a", 300001));
  for (const [delta, status] of [
    [{ path: grant.path + "?token=123" }, 404],
    [{ path: grant.path.replace("windows", "android") }, 404],
    [{ authorization: "" }, 401],
    [{ authorization: other.authorization }, 401],
  ]) await assert.rejects(readBlock({ ...grant, ...delta }, pin, 0), new RegExp(String(status)));
  await assert.rejects(readBlock(grant, { ...pin, sha256: "F".repeat(64) }, 0), /412/);
  await assert.rejects(readBlock(grant, pin, 3), /416/);
  const [head] = await once(get({ method: "HEAD", host: "127.0.0.1", port: grant.port,
    path: grant.path, headers: { Authorization: grant.authorization } }), "response");
  assert.equal(head.statusCode, 404);
  head.resume();
  for (const [headers, status] of [
    [{ Host: "example.invalid" }, 404], [{ Origin: "https://example.invalid" }, 404],
    [{ Range: "bytes=0-1048576" }, 416], [{ Range: "bytes=0-1,2-3" }, 416],
    [{ Range: "bytes=-2" }, 416], [{ Range: "bytes=4-2" }, 416],
  ]) {
    const [res] = await once(get({ host: "127.0.0.1", port: grant.port, path: grant.path,
      headers: { Authorization: grant.authorization, "If-Match": '"' + sha256 + '"', ...headers } }), "response");
    assert.equal(res.statusCode, status);
    assert.equal(res.headers["cache-control"], "private, no-store");
    assert.equal(res.headers["content-length"], "0");
    res.resume();
  }
  const log = JSON.stringify(events);
  for (const token of [grant.path, grant.authorization, other.authorization]) assert.ok(!log.includes(token));
  assert.ok(!events.some(e => e.event === "authorized"));
});

test("private history ties checkpoints, transfers and decisions to one run", async t => {
  let now = 100;
  const { dir, events, server, grant } = await setup(t, { clock: () => now });
  const second = server.issue("tester-b");
  await assert.rejects(readBlock({ ...grant, authorization: second.authorization }, pin, 0), /401/);
  await readBlock(second, pin, 0);
  server.revoke(second.path);
  await assert.rejects(readBlock(second, pin, size), /410/);
  const short = server.issue("tester-b", 3000);
  now += 3000;
  await assert.rejects(readBlock(short, pin, 0), /410/);
  await receive(dir, grant, pin, { pauseAfterBlock: true });
  events.push({ event: "paused", bytes: size });
  await receive(dir, grant, pin);
  await finalize(dir, pin, () => server.complete(grant.path));
  await assert.rejects(readBlock(grant, pin, 0), /410/);
  events.push({ event: "independent-verification", sha256 });
  const history = events.map((event, i) => ({ at: now, platform: pin.platform, run: basename(dir),
    ...event, sequence: i + 1 }));
  const check = async rows => {
    await writeFile(join(dir, "access.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return reconcile(dir, pin);
  };
  assert.deepEqual(await check(history), { blocks: 2, events: 18 });
  await assert.rejects(check(history.slice(0, -1)));
  await assert.rejects(check(history.filter(e => e.event !== "revoked")));
  await assert.rejects(check(history.map(e => e.start === size ? { ...e, start: size + 1 } : e)));
  await assert.rejects(check(history.map(e => ({ ...e, leaked: grant.authorization }))));
});

test("an existing verified copy cannot be overwritten", async t => {
  const { dir, server, grant, file } = await setup(t);
  await writeFile(file, "preserve");
  await receive(dir, grant, pin);
  await assert.rejects(finalize(dir, pin, () => server.complete(grant.path)), { code: "EEXIST" });
  assert.equal(await readFile(file, "utf8"), "preserve");
});

test("a new receiver resumes a durable partial, verifies all bytes and closes the grant", async t => {
  const { dir, source, grant, events, server, file } = await setup(t);
  await writeFile(source, "changed after verification");
  assert.deepEqual(await receive(dir, grant, pin, { pauseAfterBlock: true }), { paused: size });
  await assert.rejects(access(file));
  assert.throws(() => server.complete(grant.path));
  assert.deepEqual(await receive(dir, grant, pin), { verified: data.length });
  await finalize(dir, pin, () => server.complete(grant.path));
  assert.deepEqual(await readFile(file), data);
  assert.equal(server.revoke(grant.path), false);
  await assert.rejects(readBlock(grant, pin, 0), /410/);
  assert.deepEqual(events.filter(e => e.event === "sent").map(e => e.start), [0, size]);
  assert.equal(events.filter(e => e.event === "verified").length, 1);
});

test("clock rollback and expiry are terminal, including after transfer before acceptance", async t => {
  let now = 1000;
  const { dir, server, grant, file } = await setup(t, { clock: () => now });
  await receive(dir, grant, pin);
  now += 300000;
  await assert.rejects(finalize(dir, pin, () => server.complete(grant.path)), /cannot complete/);
  await assert.rejects(access(file));
  const other = server.issue("tester-b");
  now--;
  await assert.rejects(readBlock(other, pin, 0), /410/);
  await assert.rejects(readBlock(grant, pin, 0), /410/);
});

test("revocation stops recovery and blocks finalization", async t => {
  const { grant, server, dir, file } = await setup(t);
  await receive(dir, grant, pin, { pauseAfterBlock: true });
  assert.equal(server.revoke(grant.path), true);
  assert.equal(server.revoke(grant.path), false);
  await assert.rejects(receive(dir, grant, pin), /410/);
  await assert.rejects(access(file));
  assert.throws(() => server.complete(grant.path));
});

test("changed prefixes and linked partials cannot be accepted", async t => {
  const { grant, dir, part, file } = await setup(t);
  await receive(dir, grant, pin, { pauseAfterBlock: true });
  const fd = await open(part, "r+");
  try { await fd.write(Buffer.from("!"), 0, 1, 0); } finally { await fd.close(); }
  await assert.rejects(receive(dir, grant, pin), /SHA-256/);
  await link(part, join(dir, "second"));
  await assert.rejects(receive(dir, grant, pin), /Invalid partial/);
  await assert.rejects(access(file));
});

test("a failed audit write prevents data transfer and grant acceptance", async t => {
  const { grant, server } = await setup(t, {
    audit(event) { if (event.event === "authorized") throw Error("Disk full"); },
  });
  await assert.rejects(readBlock(grant, pin, 0));
  assert.throws(() => server.issue("tester-b"));
  assert.throws(() => server.complete(grant.path));
});

test("a broken HTTP response or false range never advances the durable offset", async t => {
  const { dir, grant, part, file } = await setup(t);
  await receive(dir, grant, pin, { pauseAfterBlock: true });
  let wrong = true;
  const fake = createServer((req, res) => {
    res.writeHead(206, { "Content-Length": 111, "ETag": '"' + sha256 + '"',
      "Content-Range": wrong ? "bytes 0-110/" + data.length : "bytes " + size + "-" + (data.length - 1) + "/" + data.length });
    res.write("x");
    setImmediate(() => res.destroy());
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  t.after(() => fake.close());
  const bad = { ...grant, port: fake.address().port, authorization: "fixture" };
  await assert.rejects(receive(dir, bad, pin), /Unexpected range/);
  wrong = false;
  await assert.rejects(receive(dir, bad, pin));
  assert.equal((await readFile(part)).length, size);
  await assert.rejects(access(file));
  assert.deepEqual(await receive(dir, grant, pin), { verified: data.length });
});
