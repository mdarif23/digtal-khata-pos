import { VerificationWindow } from "./verificationWindow.js";
import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { pool } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { expectedOrigin, unseal, type StoreIdentity } from "./machine.js";

let owner: PoolClient | null = null;
let identity: StoreIdentity | null = null;
const verification = new VerificationWindow();
let recovery = true;
export const storeIdentity = () => identity;
export const storeReady = () => !!owner && !!identity && !recovery && !env.syncPaused &&
  verification.active();

export async function inspectRuntime(client: PoolClient) {
  const { rows: [row] } = await client.query(`SELECT *,
    (SELECT count(DISTINCT created_at)=13 FROM drizzle.__drizzle_migrations
      WHERE created_at IN (1797120032000,1797120033000,1797120034000,1797120035000,1797120036000,1797120037000,1797120038000,1797120039000,1797120040000,1797120041000,1797120042000,1797120043000,1797120044000)) AS migrated,
    (SELECT count(*) FROM businesses)::int AS businesses,
    EXISTS(SELECT FROM sync_state WHERE stream='agent') AS prior_store
    FROM store_runtime WHERE singleton`);
  if (!row?.migrated || (row.profile && row.profile !== env.runtime) ||
      (env.databaseFingerprint && row.fingerprint !== env.databaseFingerprint)) throw new Error("Database profile or schema mismatch.");
  if (env.runtime === "cloud" && (row.prior_store || row.credential)) throw new Error("Store database cannot run as cloud.");
  if (env.runtime === "store" && (!env.databaseFingerprint || row.businesses > 1 ||
      (row.businesses && !row.business_id && !row.prior_store))) throw new Error("Store database requires verification.");
  return row;
}

export async function startRuntime() {
  const client = await pool.connect();
  let retained = false;
  try {
    const row = await inspectRuntime(client);
    if (!env.syncEnabled) {
      if (!row.profile) await client.query("UPDATE store_runtime SET profile='cloud' WHERE singleton AND profile IS NULL");
      return;
    }
    const lock = await client.query("SELECT pg_try_advisory_lock(242, 1) AS acquired");
    if (!lock.rows[0].acquired) throw new Error("This database already has a running store server.");
    owner = client;
    retained = true;
    client.once("error", () => {
      if (owner !== client) return;
      // A session-level lock is gone with its connection. Keep recovery
      // mode active, and return the dead slot so shutdown can finish.
      owner = null;
      identity = null;
      recovery = true;
      client.release(true);
    });
    if (!row.credential) return;
    const value = unseal(row.credential);
    if (value.fingerprint !== row.fingerprint || value.origin !== expectedOrigin() || row.origin !== value.origin ||
        value.terminalId !== row.agent_id || value.machineId !== row.machine_id || value.generation !== row.generation ||
        value.businessId !== row.business_id || value.locationId !== row.location_id || !value.secret ||
        Date.parse(value.expiresAt) !== row.valid_until.getTime()) throw new Error("Local store identity mismatch.");
    const local = await client.query(`SELECT 1 FROM businesses b JOIN locations l ON l.business_id=b.id
      WHERE b.id=$1 AND l.id=$2`, [value.businessId, value.locationId]);
    if (row.businesses && !local.rowCount) throw new Error("Local store branch mismatch.");
    identity = value;
    verification.reset(row.verified_at?.getTime() ?? 0, Date.parse(value.expiresAt));
    recovery = row.recovery;
  } finally {
    if (!retained) client.release();
  }
}

export async function stopRuntime() {
  const client = owner;
  owner = null;
  identity = null;
  recovery = true;
  if (client) client.release(true);
}

export async function setRecovery(block: boolean) {
  if (!identity || !owner) return;
  if (block) recovery = true;
  const { rowCount } = await owner.query(`UPDATE store_runtime SET recovery=$1,
    verified_at=CASE WHEN $1 THEN verified_at ELSE now() END
    WHERE singleton AND generation=$2 AND agent_id=$3`, [block, identity.generation, identity.terminalId]);
  if (!rowCount) { recovery = true; return; }
  if (!block && owner) { verification.reset(Date.now(), Date.parse(identity.expiresAt)); recovery = false; }
}

export async function contactCloud(path: string, body: unknown) {
  const id = identity;
  if (!id || !storeReady()) throw new Error("Store verification required.");
  const res = await fetch(id.origin + "/api/sync/" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + id.secret,
      "X-Terminal-Id": String(id.terminalId), "X-Store-Generation": String(id.generation) },
    body: JSON.stringify(body),
  });
  if (res.status === 401 || res.status === 426) await setRecovery(true);
  if (!res.ok) throw new Error("Cloud approval required.");
  return (await res.json() as { data: { userId: number; email?: string } }).data;
}

// Explicit HTTP surface. Unmounted routers also stay inaccessible if a path
// is added to the application later.
const read = /^\/api\/(auth\/(me|device\/(status|report|sessions|register))|accessible-locations|locations|businesses|users|roles|permissions|products?|variants|categories|brands|units|tax-rates|customers|pos-settings|sales|sold_products|registers|sessions|cash-registers|terminals|hardware\/commands|offline\/session|sync\/(status|operations|review|fleet|recovery)|bridge\/terminal|held-sales|realtime|speed-keys|devices|document-settings|barcodes)(\/|$)/;
const write = /^\/api\/(auth\/(login|refresh|logout|device\/(login|refresh|logout|revoke))|sync\/(support|review|cases|signoff|recovery)|sales(\/(quote|cash-return|cash-void|store-team|store-work|cash-release|cash-retry))?|variants\/batch-snapshots|customers|offline\/(sync|allocations)|terminals(\/\d+)?(\/pairing-code|\/rotate-secret)?|devices\/(issue|preview|station|staff|revoke)|hardware\/commands(\/approve|\/observe)?|bridge\/(pair|preview|commands\/claim|commands\/\d+\/ack)|held-sales(\/\d+)?|realtime\/ticket|registers\/\d+\/open|sessions\/\d+\/(close|cash-movement))\/?$/;

export const storeBoundary: RequestHandler = (req, res, next) => {
  if (!env.syncEnabled) return next();
  res.set("X-Ezpos-Runtime", "store");
  if (req.path === "/downloads/ezpos-bridge-win64.zip" && req.method === "GET" && storeReady()) return next();
  if (req.path === "/healthz") return res.status(storeReady() ? 200 : 503).json({
    profile: "store", status: storeReady() ? "ready" : "recovery",
  });
  if (!storeReady()) return res.status(503).json({ code: "STORE_RECOVERY",
    message: "Store verification required. Preserve queued receipts. Contact the store manager." });
  const id = identity!;
  if ((req.get("X-Business-Id") && Number(req.get("X-Business-Id")) !== id.businessId) ||
      (req.get("X-Location-Id") && Number(req.get("X-Location-Id")) !== id.locationId)) {
    return res.status(403).json({ message: "This server belongs to another branch." });
  }
  const operationPath = req.path.replace(/\/$/, "");
  if (operationPath.endsWith("/cash-movement") && (!["cash_in","cash_out"].includes(req.body?.type) || !req.body?.operationId))
    return res.status(409).json({message:"Use connected cloud checkout for this movement."});
  if (operationPath === "/api/offline/sync" && (!Array.isArray(req.body?.ops) ||
      req.body.ops.some((op: { type?: string }) => !["customer.create","sale.create"].includes(op?.type ?? "")))) {
    return res.status(409).json({ message: "This offline operation needs online review. Keep the queue." });
  }
  if (req.method === "GET" ? read.test(req.path) :
      (req.method === "POST" && write.test(req.path)) ||
      (["PATCH", "DELETE"].includes(req.method) && /^\/api\/terminals\/\d+$/.test(req.path))) return next();
  res.status(404).json({ message: "This operation is unavailable on a store server." });
};
