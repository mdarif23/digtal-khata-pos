// D06.3 local transport. No HTTP control plane, browser routes or external hosts.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, get } from "node:http";
import { once } from "node:events";
import { link, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { checkBytes } from "./d04-transfer.mjs";

const host = "127.0.0.1";
const block = 1024 * 1024;
const secret = () => randomBytes(32).toString("hex");
const digest = value => createHash("sha256").update(value).digest();
const tag = pin => '"' + pin.sha256 + '"';

// The caller supplies a reviewed pin and a private append-only audit sink.
// Take one verified snapshot so the original path is never consulted by HTTP.
export async function serve({ source, pin, audit, clock = Date.now }) {
  const { platform, bytes, sha256 } = pin;
  if (!["windows", "android"].includes(platform) || !Number.isSafeInteger(bytes) ||
      bytes < 1 || bytes > 128 * 1024 * 1024 || !/^[A-F0-9]{64}$/.test(sha256))
    throw Error("Invalid candidate");
  if (typeof audit !== "function") throw Error("Missing audit");
  const stat = await lstat(source);
  if (!stat.isFile() || stat.size !== bytes) throw Error("Unexpected input");
  const input = await open(source, "r");
  let data;
  try {
    data = await input.readFile();
  } finally {
    await input.close();
  }
  if (digest(data).toString("hex").toUpperCase() !== sha256 || data.length !== bytes)
    throw Error("Candidate mismatch");

  const grants = new Map();
  let failed = false;
  let sequence = 0;
  const record = (event, grant, fields = {}) => {
    if (failed) throw Error("Access closed");
    try {
      audit({ sequence: ++sequence, at: clock(), platform, event, grant: grant?.id,
        tester: grant?.tester, ...fields });
    } catch {
      failed = true;
      for (const item of grants.values()) item.active?.destroy();
      throw Error("Audit unavailable");
    }
  };
  function closeGrant(grant, reason) {
    if (grant.state !== "open") return false;
    grant.state = reason;
    clearTimeout(grant.timer);
    grant.active?.destroy();
    record(reason, grant);
    return true;
  }
  function current(grant) {
    const now = clock();
    if (!Number.isSafeInteger(now) || now < grant.issued || now >= grant.expires)
      closeGrant(grant, "expired");
    return grant.state === "open";
  }
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Connection", "close");
      const grant = grants.get(req.url);
      const deny = status => {
        record("denied", grant, { status });
        res.writeHead(status, { "Content-Length": 0 }).end();
      };
      const headers = req.headersDistinct;
      if (req.method !== "GET" || req.socket.remoteAddress !== host ||
          headers.host?.length !== 1 || req.headers.host !== host + ":" + port ||
          headers.origin || headers["transfer-encoding"] || headers["content-length"] ||
          headers["sec-fetch-site"] || !grant) return deny(404);
      if (headers.authorization?.length !== 1 ||
          !timingSafeEqual(digest(req.headers.authorization), grant.auth)) return deny(401);
      if (!current(grant)) return deny(410);
      if (grant.active) return deny(409);
      if (req.headers["if-match"] !== tag(pin)) return deny(412);
      const range = /^bytes=(0|[1-9]\d{0,8})-(0|[1-9]\d{0,8})$/.exec(req.headers.range ?? "");
      if (!range) return deny(416);
      const start = Number(range[1]), end = Number(range[2]);
      if (start > end || end >= bytes || end - start >= block || start > grant.through)
        return deny(416);
      record("authorized", grant, { start, end });
      if (!current(grant)) return deny(410);
      grant.active = res;
      res.on("close", () => {
        grant.active = undefined;
        if (failed) return;
        try {
          record(res.writableFinished ? "sent" : "interrupted", grant, { start, end });
        } catch { server.close(); }
      });
      grant.through = Math.max(grant.through, end + 1);
      res.writeHead(206, { "Content-Type": "application/octet-stream", "ETag": tag(pin),
        "Content-Range": "bytes " + start + "-" + end + "/" + bytes,
        "Content-Length": end - start + 1 });
      res.end(data.subarray(start, end + 1));
    } catch {
      res.destroy();
      server.close();
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.setTimeout(10000, socket => socket.destroy());
  server.listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  return {
    issue(tester, ttl = 300000) {
      const issued = clock();
      if (!server.listening || !["tester-a", "tester-b"].includes(tester) ||
          !Number.isSafeInteger(issued) || !Number.isInteger(ttl) || ttl < 1 || ttl > 300000)
        throw Error("Invalid lab grant");
      const path = "/d063/" + platform + "/" + secret();
      const authorization = "Bearer " + secret();
      const grant = { id: grants.size + 1, tester, auth: digest(authorization),
        issued, expires: issued + ttl, state: "open", through: 0 };
      record("issued", grant, { expires: grant.expires, sha256 });
      grants.set(path, grant);
      grant.timer = setTimeout(() => {
        try { closeGrant(grant, "expired"); } catch { server.close(); }
      }, ttl).unref();
      return Object.freeze({ port, path, authorization });
    },
    revoke(path) {
      const grant = grants.get(path);
      return !!grant && current(grant) && closeGrant(grant, "revoked");
    },
    complete(path) {
      const grant = grants.get(path);
      if (!grant || grant.through !== bytes || !current(grant) || grant.active ||
          !closeGrant(grant, "verified")) throw Error("Grant cannot complete");
    },
    async stop() {
      for (const grant of grants.values()) clearTimeout(grant.timer);
      const done = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await done;
      grants.clear();
    },
  };
}

// No redirects, proxy, arbitrary host, server-provided filenames or executable extensions.
export async function readBlock(access, pin, start) {
  const end = Math.min(start + block, pin.bytes) - 1;
  const req = get({ host, port: access.port, path: access.path, agent: false,
    headers: { Authorization: access.authorization, "If-Match": tag(pin),
      Range: "bytes=" + start + "-" + end } });
  req.setTimeout(10000, () => req.destroy(Error("Transfer timeout")));
  const [res] = await once(req, "response");
  if (res.statusCode !== 206) {
    res.destroy();
    throw Error("Transfer denied " + res.statusCode);
  }
  if (res.headers.etag !== tag(pin) || res.headers["content-length"] !== String(end - start + 1) ||
      res.headers["content-range"] !== "bytes " + start + "-" + end + "/" + pin.bytes ||
      res.headers["content-encoding"]) {
    res.destroy();
    throw Error("Unexpected range response");
  }
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  if (!res.complete || data.length !== end - start + 1) throw Error("Incomplete range");
  return data;
}

// Restart the receiver with the same still-live grant. Never trust a partial
// file for publication. The independent digest covers every byte after resume.
export async function receive(dir, access, pin, { pauseAfterBlock = false } = {}) {
  const part = join(dir, "artifact.part");
  const stat = await lstat(part).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > pin.bytes))
    throw Error("Invalid partial");
  let offset = stat?.size ?? 0;
  const file = await open(part, stat ? "r+" : "wx", 0o600);
  try {
    while (offset < pin.bytes) {
      const bytes = await readBlock(access, pin, offset);
      const written = await file.write(bytes, 0, bytes.length, offset);
      if (written.bytesWritten !== bytes.length) throw Error("Short write");
      offset += bytes.length;
      await file.sync();
      if (pauseAfterBlock && offset < pin.bytes) return { paused: offset };
    }
  } finally {
    await file.close();
  }
  await checkBytes(part, pin);
  return { verified: offset };
}

export async function finalize(dir, pin, complete) {
  const part = join(dir, "artifact.part");
  if ((await lstat(part)).nlink !== 1) throw Error("Linked partial");
  await checkBytes(part, pin);
  complete();
  // Atomic no-clobber publication within the protected lab directory only.
  await link(part, join(dir, "artifact.bin"));
  await unlink(part);
}
