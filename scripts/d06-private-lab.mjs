// Offline private handoff rehearsal. No HTTP, publishing, installer or device API.
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBytes } from "./d04-transfer.mjs";

const lab = fileURLToPath(new URL("../../lab/", import.meta.url));
const folderHelper = fileURLToPath(new URL("./d06-private-folder.ps1", import.meta.url));
const lifetime = 60 * 60 * 1000;
const namePattern = /^D06-private-[a-zA-Z0-9]{6}$/;
async function exactContents(dir, expected) {
  const actual = await readdir(dir);
  return actual.length === expected.length && expected.every(name => actual.includes(name));
}
// Freeze the two forward D04 fixtures independently of the sender's filenames.
// Never promote an older installer or the forward-versioned rollback as D05.
const profiles = new Map([
  ["windows", {
    platform: "windows-x64", id: "com.ezpos.pilot.d01", version: "0.9.1-d01.4",
    signing: "unsigned", oneCPU: "experimental", bytes: 121925609,
    sha256: "F001D77D0CB89A3F1A6C3E4D1CD7CFE2144ED7E99747F8BC238B5EC1B4F18B8A",
  }],
  ["android", {
    platform: "android-arm64", id: "com.ezpos.mobile.pilot.d01", version: "0.10.0", versionCode: 2,
    signing: "disposable-lab", bytes: 33961613,
    sha256: "5AF01E6DB1C57DDD077BD111E0325D10D1A2A94E48D7CFEA8819454DE11E6A45",
  }],
]);

function fixture(target) {
  if (!profiles.has(target)) throw Error("Unknown lab target");
  return profiles.get(target);
}

export function receiptBody(run, target, issued) {
  return JSON.stringify({
    schema: 1, run, target, issued, expires: issued + lifetime,
    purpose: "D04 fixture inspection only", distribution: "hold", install: false,
    releaseQualified: false, artifact: fixture(target),
  });
}

async function checkFolder(dir, protect = false) {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || !namePattern.test(basename(dir))) throw Error("Invalid lab folder");
  if (process.platform === "win32") {
    execFileSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-File", folderHelper, protect ? "protect" : "verify", basename(dir)],
      { windowsHide: true });
  } else if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) {
    throw Error("Expected a private directory");
  }
}

async function readSmall(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw Error("Unsafe handoff metadata");
  return readFile(file, "utf8");
}

async function issue(target, source) {
  const pinned = fixture(target);
  await checkBytes(source, pinned);
  const dir = await mkdtemp(join(lab, "D06-private-"));
  await checkFolder(dir, true);
  const run = basename(dir);
  const inbox = join(dir, "inbox");
  await mkdir(inbox, { mode: 0o700 });
  const part = join(inbox, "artifact.part");
  await copyFile(source, part, constants.COPYFILE_EXCL);
  await checkBytes(part, pinned);
  await rename(part, join(inbox, "artifact.bin"));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const body = receiptBody(run, target, Date.now());
  const signature = sign(null, Buffer.from(body), privateKey).toString("hex");
  await writeFile(join(inbox, "ticket.json"), JSON.stringify({ body, signature }), { flag: "wx" });
  // Issuer state stays outside the inbox. Publish the trust anchor last.
  await writeFile(join(dir, "issuer.pem"), publicKey.export({ format: "pem", type: "spki" }), { flag: "wx" });
  return run;
}

export function authenticate({ run, target, key, ticket, now }) {
  const { body, signature } = JSON.parse(ticket);
  if (!namePattern.test(run) || createPublicKey(key).asymmetricKeyType !== "ed25519" ||
      typeof body !== "string" || typeof signature !== "string" ||
      !/^[0-9a-f]{128}$/.test(signature) || ticket !== JSON.stringify({ body, signature }) ||
      !verify(null, Buffer.from(body), key, Buffer.from(signature, "hex"))) throw Error("Untrusted ticket");
  const { issued } = JSON.parse(body);
  if (!Number.isSafeInteger(issued) || issued < 1 || !Number.isSafeInteger(now) ||
      now < issued || now >= issued + lifetime) throw Error("Ticket outside review window");
  if (body !== receiptBody(run, target, issued)) throw Error("Wrong run, target or release policy");
  return JSON.parse(body);
}

export async function verifyInbox(inbox, context) {
  if (!(await lstat(inbox)).isDirectory() ||
      !await exactContents(inbox, ["artifact.bin", "ticket.json"])) {
    throw Error("Incomplete or unexpected inbox");
  }
  const ticket = await readSmall(join(inbox, "ticket.json"));
  const read = () => authenticate({ ...context, ticket, now: context.reviewedAt ?? Date.now() });
  const { artifact } = read();
  const file = join(inbox, "artifact.bin");
  if ((await lstat(file)).nlink !== 1) throw Error("Linked artifact");
  await checkBytes(file, artifact);
  return read();
}

// Review and cancellation compete for the same exclusive file. Even an
// interrupted decision remains closed, requiring a fresh issuance.
export async function decide(dir, decision, record) {
  if (!["reviewed", "revoked"].includes(decision)) throw Error("Unsupported decision");
  const at = Date.now();
  if (decision === "reviewed" && !(record?.issued <= at && at < record.expires))
    throw Error("Review window closed");
  await writeFile(join(dir, "decision.json"), JSON.stringify({ decision, at, record }),
    { flag: "wx", flush: true });
}

async function main([action, ...args]) {
  const cancel = action === "revoke";
  if (args.length !== (cancel ? 1 : 2) || !["issue", "review", "revoke", "audit"].includes(action))
    throw Error("Expected issue <target> <file>, review/audit <target> <run> or revoke <run>");
  const [target, input] = cancel ? [undefined, args[0]] : args;
  if (!cancel) fixture(target);
  if (action !== "issue" && !namePattern.test(input)) throw Error("Expected a D06 run name");
  const parent = await lstat(lab).catch(() => null);
  if (!parent?.isDirectory()) throw Error("Expected an existing private lab root");
  const run = action === "issue" ? await issue(target, input) : input;
  const dir = join(lab, run);
  await checkFolder(dir);
  const audit = action === "audit";
  if (!await exactContents(dir, audit ? ["inbox", "issuer.pem", "decision.json"] : ["inbox", "issuer.pem"]))
    throw Error("Run incomplete, closed or unexpected");
  if (action === "revoke") {
    await decide(dir, "revoked");
    console.log(JSON.stringify({ run, decision: "revoked", distribution: "hold" }));
    return;
  }
  const key = await readSmall(join(dir, "issuer.pem"));
  const previous = audit && JSON.parse(await readSmall(join(dir, "decision.json")));
  if (audit && (previous.decision !== "reviewed" || !Number.isSafeInteger(previous.at) || previous.at > Date.now()))
    throw Error("Missing valid review");
  const record = await verifyInbox(join(dir, "inbox"), { run, target, key, reviewedAt: previous?.at });
  if (audit && JSON.stringify(previous.record) !== JSON.stringify(record)) throw Error("Review mismatch");
  if (action === "review") await decide(dir, "reviewed", record);
  console.log(JSON.stringify({ ...record, decision: action === "issue" ? "pending" : "reviewed",
    ...(audit && { audited: true, reviewedAt: previous.at }) }));
}

if (import.meta.main) await main(process.argv.slice(2));
