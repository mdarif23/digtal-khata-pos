// D05 notification-only lab. No network transport, installer or journal writes.
import { verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import identity from "./d01-identity.json" with { type: "json" };
import { checkBytes } from "./d04-transfer.mjs";

const positive = value => Number.isSafeInteger(value) && value > 0;
const maxLifetime = 24 * 60 * 60 * 1000;

function buildNumber({ platform, id, version, versionCode }) {
  if (platform === "windows-x64" && id === identity.lab.desktopId && versionCode === undefined) {
    const match = typeof version === "string" && /^0\.9\.1-d01\.([1-9]\d*)$/.exec(version);
    if (match && positive(Number(match[1]))) return Number(match[1]);
  }
  if (platform === "android-arm64" && id === identity.lab.androidId &&
      version === "0.10.0" && positive(versionCode) && versionCode <= 2100000000) {
    return versionCode;
  }
  throw Error("Unsupported lab identity or version");
}

function readOffer(key, { body, signature }, now) {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519" ||
      typeof body !== "string" || Buffer.byteLength(body) > 4096 ||
      !Buffer.isBuffer(signature) || signature.length !== 64 ||
      !verify(null, Buffer.from(body), key, signature)) throw Error("Untrusted offer");
  const offer = JSON.parse(body);
  const { schema, channel, distribution, platform, id, version, versionCode,
    revision, issued, expires, bytes, sha256 } = offer;
  // One exact signed format. No paths, URLs, keys or commands supplied by the feed.
  if (body !== JSON.stringify({ schema, channel, distribution, platform, id, version, versionCode,
        revision, issued, expires, bytes, sha256 }) ||
      schema !== 1 || channel !== "lab" || distribution !== "hold" ||
      !positive(revision) || !positive(issued) || !positive(expires) ||
      !positive(now) || issued > now || now >= expires || expires - issued > maxLifetime ||
      !positive(bytes) || typeof sha256 !== "string" || !/^[0-9A-F]{64}$/.test(sha256)) {
    throw Error("Invalid or stale lab offer");
  }
  return offer;
}

function allClear(activity, fields) {
  return activity && Object.keys(activity).length === fields.length &&
    fields.every(name => Object.hasOwn(activity, name) && activity[name] === false);
}

// Projected flags only. Never pass a customer's transaction or access a live database.
function idle(platform, state) {
  if (state?.shiftOpen !== false || state.checkoutActive !== false || state.draft !== false ||
      state.blockers?.payments !== 0 || state.blockers?.offline !== 0) return false;
  if (platform === "windows-x64") {
    if (state.recovery?.reserved !== 0 || state.recovery.offline !== 0) return false;
    const { reserved, offline, ...flags } = state.recovery;
    return allClear(flags, ["sale", "foreignSale", "register", "trade", "stock", "office"]);
  }
  return allClear(state.activity, ["cash", "trade", "register", "counter", "stock", "office"]) &&
    Array.isArray(state.slots) && state.slots.every(slot => slot?.state === "confirmed");
}

// One session per installation. The trusted key and local file come from the harness.
export function updateCheck({ installed, publicKey, file, readState, revisions, now = Date.now }) {
  const current = buildNumber(installed);
  const { platform, cpus } = installed;
  let latest;
  return async ({ body, signature }) => {
    const offer = readOffer(publicKey, { body, signature }, now());
    const target = buildNumber(offer);
    if (offer.platform !== platform) throw Error("Wrong platform");
    if (latest && (offer.revision < latest.revision || target < latest.target ||
        (offer.revision === latest.revision && body !== latest.body) ||
        (target === latest.target && (offer.sha256 !== latest.sha256 || offer.bytes !== latest.bytes)))) {
      throw Error("Replayed or conflicting lab offer");
    }
    if (target < current) throw Error("Downgrade blocked");
    const observed = { revision: offer.revision, body, target, sha256: offer.sha256, bytes: offer.bytes };
    revisions?.accept(platform, observed);
    latest = observed;
    const result = status => ({ platform, current, target, status, distribution: "hold" });
    if (target === current) return result("current");
    if (platform === "windows-x64" && (!positive(cpus) || cpus < 2)) {
      return result(cpus === 1 ? "experimental" : "unknown-cpu");
    }
    await checkBytes(file, offer);
    const state = await readState();
    // Time and register state may have changed while hashing a large installer.
    if (latest.body !== body) throw Error("Superseded offer");
    revisions?.requireLatest(platform, body);
    readOffer(publicKey, { body, signature }, now());
    return result(idle(platform, state) ? "available-for-review" : "deferred");
  };
}

// Check immediately and then serially. Failed reads clear any previous notification.
export async function monitor({ check, readOffer, notify, intervalMs, signal }) {
  if (!positive(intervalMs) || intervalMs > 2147483647) throw Error("Invalid check interval");
  let last;
  while (!signal.aborted) {
    let result;
    try {
      result = await check(await readOffer());
    } catch {
      result = { status: "unavailable", distribution: "hold" };
    }
    if (signal.aborted) return;
    const key = JSON.stringify(result);
    if (key !== last) await notify(result);
    last = key;
    if (signal.aborted) return;
    try {
      await delay(intervalMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
