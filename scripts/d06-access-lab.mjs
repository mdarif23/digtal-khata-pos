// D06.3 operator rehearsal. This CLI never prints links or credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { checkBytes } from "./d04-transfer.mjs";
import { serve, receive, readBlock, finalize } from "./d06-access.mjs";

const self = fileURLToPath(import.meta.url);
const lab = fileURLToPath(new URL("../../lab/", import.meta.url));
const acl = fileURLToPath(new URL("./d06-private-folder.ps1", import.meta.url));
// Independent of the D06.1 archive and of anything received from the HTTP endpoint.
const candidates = new Map([
  ["windows", { platform: "windows", id: "com.ezpos.pilot.d01", version: "0.9.1-d01.5",
    signing: "unsigned", oneCPU: "experimental", bytes: 121927398,
    sha256: "6127CD6A65A8CD21A230797A5CE7326D4315EAB6CB9AF11F2EC594B7BC70E248" }],
  ["android", { platform: "android", id: "com.ezpos.mobile.pilot.d01", versionCode: 4,
    signing: "disposable-lab", bytes: 33965709,
    sha256: "CBA9B1E78129F14E1F4A9250ACF9CAC9C86BA0DE1FDCAC9EEE57F31A61677E0C" }],
]);

async function privateFolder(dir, fresh) {
  const stat = await lstat(dir);
  if (!stat.isDirectory()) throw Error("Expected a lab directory");
  if (process.platform === "win32") {
    execFileSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-File", acl, fresh ? "protect" : "verify", basename(dir)],
      { windowsHide: true });
  } else if ((stat.mode & 0o077) || stat.uid !== process.getuid()) {
    throw Error("Private lab directory required");
  }
}

async function verify(dir, pin) {
  await privateFolder(dir, false);
  assert.deepEqual((await readdir(dir)).sort(), ["access.jsonl", "artifact.bin"]);
  for (const name of ["access.jsonl", "artifact.bin"]) {
    const stat = await lstat(join(dir, name));
    if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid lab entry");
  }
  await checkBytes(join(dir, "artifact.bin"), pin);
}

// Reconcile the scripted drill without restarting the listener or issuing access.
// An audit is local evidence, not a signed attestation by a remote recipient.
export async function reconcile(dir, pin) {
  const file = join(dir, "access.jsonl");
  if ((await lstat(file)).size > 128 * 1024) throw Error("Unexpected audit size");
  const text = await readFile(file, "utf8");
  if (!text.endsWith("\n") || /Bearer |\/d063\//i.test(text)) throw Error("Unsafe audit");
  const rows = text.slice(0, -1).split("\n").map(line => JSON.parse(line));
  const run = basename(dir);
  let offset = 0, blocks = 0, paused = false, verified = false;
  const issued = new Map();
  for (const [index, row] of rows.entries()) {
    if (row.sequence !== index + 1 || row.run !== run || row.platform !== pin.platform ||
        !Number.isSafeInteger(row.at) || row.at < (rows[index - 1]?.at ?? 1))
      throw Error("Inconsistent audit history");
    if (row.grant !== undefined && row.tester !== (row.grant === 1 ? "tester-a" : "tester-b"))
      throw Error("Unexpected tester");
    if (row.event === "issued") {
      if (issued.has(row.grant) || row.sha256 !== pin.sha256 ||
          !Number.isSafeInteger(row.expires) || row.expires > row.at + 300000)
        throw Error("Unexpected grant");
      issued.set(row.grant, row);
    }
    if (row.event === "verified") {
      if (offset !== pin.bytes || row.at >= issued.get(1)?.expires) throw Error("Invalid completion");
      verified = true;
    }
    if (row.event === "paused") {
      if (paused || blocks !== 1 || row.bytes !== offset) throw Error("Invalid checkpoint");
      paused = true;
    }
    if (row.event !== "sent") continue;
    const grant = issued.get(row.grant);
    const request = rows[index - 1];
    if (!grant || grant.tester !== row.tester || request.event !== "authorized" ||
        request.grant !== row.grant || request.start !== row.start || request.end !== row.end ||
        !Number.isSafeInteger(row.end) || row.end < row.start || row.end >= pin.bytes ||
        row.end - row.start >= 1024 * 1024 || request.at >= grant.expires)
      throw Error("Unmatched transfer");
    if (row.grant === 1) {
      if (verified || row.start !== offset) throw Error("Missing or repeated bytes");
      offset = row.end + 1;
      blocks++;
    }
  }
  const decisions = rows.filter(row => row.grant !== 1 ||
    !["authorized", "sent"].includes(row.event)).map(row =>
      [row.event, row.grant, row.status].filter(value => value !== undefined).join("-"));
  assert.deepEqual(decisions, ["issued-1", "issued-2", "denied-1-401", "authorized-2",
    "sent-2", "revoked-2", "denied-2-410", "issued-3", "expired-3", "denied-3-410",
    "paused", "verified-1", "denied-1-410", "independent-verification"]);
  if (!paused || offset !== pin.bytes || rows.at(-1).sha256 !== pin.sha256 ||
      rows.length !== decisions.length + 2 * blocks) throw Error("Incomplete history");
  return { blocks, events: rows.length };
}

// Terminate the first receiver normally after its checkpoint. A second
// worker gets the same live grant but no offset or hash state from the first.
function receiver(dir, access, pin, pauseAfterBlock) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(self, { workerData: { dir, access, pin, pauseAfterBlock } });
    let result;
    worker.once("message", message => { result = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code || !result) reject(Error("Incomplete transfer"));
      else resolve(result);
    });
  });
}

async function rehearse(source, pin) {
  await checkBytes(source, pin);
  const dir = await mkdtemp(join(lab, "D06-private-"));
  const run = basename(dir);
  await privateFolder(dir, true);
  const fd = openSync(join(dir, "access.jsonl"), "ax", 0o600);
  let server;
  try {
    let sequence = 0;
    const audit = event => {
      const entry = { run, platform: pin.platform, at: Date.now(), ...event, sequence: ++sequence };
      writeFileSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    };
    server = await serve({ source, pin, audit });
    const first = server.issue("tester-a");
    const second = server.issue("tester-b");
    await assert.rejects(readBlock({ ...first, authorization: second.authorization }, pin, 0), /denied 401/);
    const initial = await readBlock(second, pin, 0);
    assert.equal(server.revoke(second.path), true);
    await assert.rejects(readBlock(second, pin, initial.length), /denied 410/);
    const short = server.issue("tester-b", 50);
    await new Promise(resolve => setTimeout(resolve, 75));
    await assert.rejects(readBlock(short, pin, 0), /denied 410/);

    const { paused } = await receiver(dir, first, pin, true);
    assert.equal(paused, initial.length);
    audit({ event: "paused", bytes: paused });
    const { verified } = await receiver(dir, first, pin, false);
    assert.equal(verified, pin.bytes);
    await finalize(dir, pin, () => server.complete(first.path));
    await assert.rejects(readBlock(first, pin, 0), /denied 410/);
    await server.stop();
    server = undefined;
    // Verify in a clean process with no grant, token, socket or issuer state.
    const result = JSON.parse(execFileSync(process.execPath, [self, "verify", pin.platform, run],
      { encoding: "utf8", windowsHide: true }));
    assert.equal(result.verified, true);
    audit({ event: "independent-verification", sha256: pin.sha256 });
    return { ...result, paused, resumed: verified - paused, revoked: true, expired: true, replayDenied: true };
  } finally {
    try { await server?.stop(); } finally { closeSync(fd); }
  }
}

async function main([action, target, input, ...extra]) {
  if (!["rehearse", "verify", "audit"].includes(action) || !candidates.has(target) || !input || extra.length)
    throw Error("Expected rehearse <windows|android> <candidate> or verify/audit <windows|android> <run>");
  if (!(await lstat(lab)).isDirectory()) throw Error("Expected a sibling lab");
  const pin = candidates.get(target);
  if (action === "rehearse") return rehearse(input, pin);
  if (!/^D06-private-[a-zA-Z0-9]{6}$/.test(input)) throw Error("Invalid run name");
  const dir = join(lab, input);
  await verify(dir, pin);
  const audit = action === "audit" ? await reconcile(dir, pin) : undefined;
  return { run: input, ...pin, verified: true, audit, install: false, distribution: "hold" };
}

if (!isMainThread && workerData?.pauseAfterBlock !== undefined && import.meta.main) {
  const { dir, access, pin, pauseAfterBlock } = workerData;
  parentPort.postMessage(await receive(dir, access, pin, { pauseAfterBlock }));
} else if (import.meta.main) {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
}
