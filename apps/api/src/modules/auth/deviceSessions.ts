import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { env } from "../../config/env.js";
import { pool } from "../../db/schema/index.js";
import { readBusinessActor } from "../../middleware/business.js";
import { hasPermission } from "../../middleware/permissions.js";
import { localAccess } from "../../store/access.js";
import { activateStation, eligible, transaction } from "../../store/enrollment.js";
import { storeIdentity } from "../../store/runtime.js";
import { ConflictError, ForbiddenError, UnauthorizedError } from "../../utils/handleError.js";
import { generateOpaqueToken, hashToken } from "../../utils/tokens.js";
import { authenticateUser } from "./auth.service.js";
import { loginSchema } from "./auth.validation.js";

const id = z.number().int().positive().max(2147483647);
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const binding = z.object({
  installationId: z.string().uuid(), platform: z.enum(["windows", "android", "ios"]),
  businessId: id, locationId: id, terminalId: id.nullable(),
});
const device = binding.extend({ installationKey: secret });
export const signInInput = device.extend({
  ...loginSchema.shape, code: z.string().trim().regex(/^[a-f0-9]{20}$/i).optional(),
}).strict();
export const refreshInput = device.extend({ refreshToken: secret }).strict();

const sessionScope = binding.extend({
  destination: z.string(), userId: id, station: z.string().nullable(), storeVersion: z.string().nullable(),
});
type Scope = z.infer<typeof sessionScope>;
type Device = z.infer<typeof device>;
const jwtKey = new TextEncoder().encode(env.jwtSecret);
const invalid = () => new UnauthorizedError("Sign in again on this installation.");

function destination() {
  const store = storeIdentity();
  return hashToken(JSON.stringify([env.runtime, store?.origin ?? env.backendUrl,
    store?.terminalId, store?.generation]));
}

// A new pairing nonce invalidates old sessions even if the same machine is paired again.
async function stationFor(d: Device, code?: string) {
  if (d.terminalId === null) {
    if (code) throw new ForbiddenError("A reporting device cannot claim a counter.");
    return null;
  }
  const terminalId = d.terminalId;
  const prefix = "installed:" + d.installationId + ":";
  const proof = prefix + hashToken(d.installationKey) + ":";
  if (code) {
    return transaction(async c => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [prefix]);
      const other = await c.query(`SELECT id FROM pos_terminals WHERE station_hash LIKE $1
        AND station_expires_at>now() AND id<>$2`, [prefix + "%", terminalId]);
      if (other.rowCount) throw new ConflictError("Reconcile and revoke the old counter before moving this installation.");
      const digest = proof + randomUUID();
      await activateStation(c, { businessId: d.businessId, locationId: d.locationId, terminalId, code }, digest);
      return digest;
    });
  }
  const { rows: [row] } = await pool.query(`SELECT station_hash FROM pos_terminals
    WHERE id=$1 AND business_id=$2 AND location_id=$3 AND status='active' AND NOT is_sync_agent
    AND station_expires_at>now()`, [terminalId, d.businessId, d.locationId]);
  if (!row?.station_hash?.startsWith(proof)) throw invalid();
  return row.station_hash as string;
}

// Domain separation keeps a device credential unusable at the browser cookie endpoint.
function digest(d: Device, station: string | null, refreshToken: string) {
  return "installed:" + hashToken(JSON.stringify([destination(), d.installationId, d.platform,
    d.businessId, d.locationId, d.terminalId, station, d.installationKey, refreshToken]));
}

async function rights(scope: Scope, pairing = false) {
  const { businessId, locationId, userId, terminalId } = scope;
  const store = storeIdentity();
  if (scope.destination !== destination() || (env.syncEnabled &&
    (!store || store.businessId !== businessId || store.locationId !== locationId))) throw invalid();
  const grant = await localAccess(userId);
  if (env.syncEnabled && (!grant || grant.version !== scope.storeVersion)) throw invalid();
  const actor = await readBusinessActor(businessId, userId);
  if (actor?.status !== "active") throw new ForbiddenError("Business access required.");
  const { membership, subscriptionAccess: plan } = actor;
  const reports = terminalId === null;
  const can = (permission: string) => hasPermission(membership.permissions, permission);
  const android = reports && scope.platform === "android" && env.androidReads;
  const phoneTill = !reports && scope.platform === "android";
  if (phoneTill && !(env.androidCheckout && env.androidReads))
    throw new ForbiddenError("Android checkout is paused.");
  const readerPermissions = [
    ...(membership.roleSlug === "owner" ? ["reports.sales.view", "reports.profit.view", "reports.financial.view"] : []),
    "products.view", "inventory.view", "orders.view",
  ].filter(can);
  if (android && !readerPermissions.includes("orders.view") && !readerPermissions.includes("reports.sales.view") &&
      !(can("products.view") && can("inventory.view"))) throw new ForbiddenError("Mobile read access required.");
  if (reports && !android && (membership.roleSlug !== "owner" || !can("reports.sales.view"))) {
    throw new ForbiddenError("Owner reporting access required.");
  }
  if (pairing && plan.accessMode !== "full") throw new ForbiddenError("Renew before pairing this till.");
  const row = await transaction(async c => {
    if (android) {
      // Inventory and online-order staff do not need permission to operate a till.
      const active = await c.query(`SELECT 1 FROM locations l JOIN users u ON u.id=$3 AND u.is_active
        WHERE l.business_id=$1 AND l.id=$2 AND l.status='active' AND ($4 OR EXISTS (
          SELECT FROM user_location_assignments WHERE business_id=$1 AND location_id=$2 AND user_id=$3
        ))`, [businessId,locationId,userId,membership.roleSlug === "owner"]);
      if (!active.rowCount) throw new ForbiddenError("Assigned branch required.");
    } else await eligible(c, scope, userId, false);
    const { rows: [branch] } = await c.query(`SELECT b.mode,
        (date_trunc('day',now() AT TIME ZONE b.timezone)+interval '1 day') AT TIME ZONE b.timezone AS midnight,
        t.station_expires_at
      FROM businesses b LEFT JOIN pos_terminals t ON t.business_id=b.id AND t.location_id=$2
        AND t.id=$3 AND t.status='active' AND NOT t.is_sync_agent AND t.station_hash=$4 AND t.station_expires_at>now()
      WHERE b.id=$1`, [businessId,locationId,terminalId,scope.station]);
    return branch;
  });
  if (!reports && (row.mode === "online_only" || !can("pos.view"))) {
    throw new ForbiddenError("Physical checkout access required.");
  }
  if (!reports && !pairing && !row.station_expires_at) throw invalid();
  const issuedAt = Date.now();
  const expiresAt = Math.min(issuedAt + 4 * 3600000, row.midnight.getTime(),
    row.station_expires_at?.getTime() ?? Infinity, grant?.expires_at.getTime() ?? Infinity,
    (plan.graceEndsAt ?? plan.currentPeriodEnd)?.getTime() ?? issuedAt);
  return {
    ...binding.parse(scope), userId, destination: scope.destination, issuedAt, expiresAt,
    accessMode: plan.accessMode, subscription: plan.status,
    permissions: phoneTill ? [...readerPermissions, ...["pos.view","pos.create_sale","cash_register.view",
      ...(env.androidHardware ? ["cash_drawer.open","products.print_labels"] : []),
      "cash_register.open","cash_register.close","customers.view","pos.apply_discount","pricing.price_override"].filter(can)] : android ? readerPermissions : reports ? ["reports.sales.view"] : ["pos.view", "products.view", "inventory.view", "pos.create_sale", "cash_register.view", "cash_register.open"].filter(can),
    // Native checkout requires stock, value budgets and a verified shift in a later phase.
    canSell: false as const,
  };
}

async function issue(d: Device, scope: Scope, previous?: string) {
  const snapshot = await rights(scope);
  const refreshToken = generateOpaqueToken();
  const tokenHash = digest(d, scope.station, refreshToken);
  // Rotate the same row atomically. Two concurrent refreshes cannot both win or
  // resurrect a session revoked while permissions were being checked.
  const { rows: [session] } = previous
    ? await pool.query(`UPDATE refresh_tokens SET token_hash=$1,last_used_at=now()
        WHERE token_hash=$2 AND user_id=$3 AND revoked_at IS NULL AND expires_at>now() RETURNING id,expires_at`,
      [tokenHash, previous, scope.userId])
    : await pool.query(`INSERT INTO refresh_tokens(user_id,token_hash,expires_at,store_version,user_agent)
        VALUES($1,$2,now()+interval '30 days',$3,$4) RETURNING id,expires_at`,
      [scope.userId, tokenHash, scope.storeVersion, "ezPos " + d.platform + " " + d.installationId]);
  if (!session) throw invalid();
  snapshot.expiresAt = Math.min(snapshot.expiresAt, session.expires_at.getTime());
  const accessToken = await new SignJWT({ typ: "installed-access", scope, tokenHash })
    .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(jwtKey);
  return { sessionId: session.id, accessToken, refreshToken, snapshot };
}

export async function signIn(d: z.infer<typeof signInInput>) {
  if (!env.nativeEnrollmentEnabled) throw new ForbiddenError("Installed app sign-in is paused.");
  const { user, storeVersion } = await authenticateUser(d);
  const scope: Scope = { ...binding.parse(d), userId: user.id, destination: destination(),
    station: null, storeVersion: storeVersion ?? null };
  if (d.code) await rights(scope, true);
  scope.station = await stationFor(d, d.code);
  return issue(d, scope);
}

export async function refresh(d: z.infer<typeof refreshInput>) {
  const station = await stationFor(d);
  const previous = digest(d, station, d.refreshToken);
  const { rows: [row] } = await pool.query(`SELECT user_id,store_version FROM refresh_tokens
    WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()`, [previous]);
  if (!row) throw invalid();
  return issue(d, { ...binding.parse(d), userId: row.user_id, storeVersion: row.store_version,
    destination: destination(), station }, previous);
}

export async function verifyDevice(header?: string) {
  if (!header?.startsWith("Bearer ")) throw invalid();
  const { payload } = await jwtVerify(header.slice(7), jwtKey, { algorithms: ["HS256"] })
    .catch(() => { throw invalid(); });
  if (payload.typ !== "installed-access" || typeof payload.tokenHash !== "string") throw invalid();
  const scope = sessionScope.parse(payload.scope);
  const active = await pool.query(`SELECT expires_at FROM refresh_tokens WHERE user_id=$1 AND token_hash=$2
    AND revoked_at IS NULL AND expires_at>now()`, [scope.userId, payload.tokenHash]);
  if (!active.rowCount) throw invalid();
  const snapshot = await rights(scope);
  snapshot.expiresAt = Math.min(snapshot.expiresAt, active.rows[0].expires_at.getTime());
  return snapshot;
}

export async function logout(d: z.infer<typeof refreshInput>) {
  const station = await stationFor(d);
  await pool.query("UPDATE refresh_tokens SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL",
    [digest(d, station, d.refreshToken)]);
  return { signedOut: true };
}
