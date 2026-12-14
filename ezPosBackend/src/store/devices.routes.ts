import express, { type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { requireAuth } from "../middleware/auth.js";
import { requireBusinessContext, getBusinessId, requireFullAccess } from "../middleware/business.js";
import { requireLocationAccess, getLocationId } from "../middleware/location.js";
import { requirePermission } from "../middleware/permissions.js";
import { authRateLimit, bridgePollRateLimit } from "../middleware/rateLimit.js";
import { requireSyncAgentAuth, getSyncAgent } from "../middleware/syncAuth.js";
import { generateTerminalSecret, hashTerminalSecret } from "../middleware/terminalAuth.js";
import { hashPassword } from "../utils/password.js";
import { ForbiddenError, ConflictError } from "../utils/handleError.js";
import { sendSafeError } from "../utils/safeError.js";
import { activeServer, activateServer, checkTarget, eligible, event, issue, ticket, transaction } from "./enrollment.js";
import { digestGrants, onlineManager } from "./access.js";
import { contactCloud, storeIdentity } from "./runtime.js";

const router = express.Router();
const id = z.number().int().positive();
const code = z.string().trim().regex(/^[a-fA-F0-9]{20}$/);
const target = z.object({ code, businessId: id, locationId: id });
const manage = [requireAuth, requireBusinessContext(), requireLocationAccess(),
  requireFullAccess, requirePermission("pos_terminal.manage"), onlineManager] as const;
const scope = (req: Request) => ({ businessId: getBusinessId(req), locationId: getLocationId(req) });

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try { res.json({ data: await fn(req, res) }); }
    catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: "Check the code, role and store details." });
      return sendSafeError(res, error, "Unable to verify this device. Check the assignment and try again.");
    }
  };
}

router.get("/api/devices", ...manage, handle(async req => {
  const current = await transaction(c => activeServer(c, scope(req)));
  return { ...scope(req), profile: env.runtime, enrollmentEnabled: env.enrollmentEnabled,
    server: current ? { id: current.id, generation: current.server_generation,
      status: current.status, expiresAt: current.credential_expires_at } : null };
}));

router.post("/api/devices/issue", ...manage, handle(async req => {
  const input = z.object({ kind: z.enum(["server","rotate","replace","staff","station"]),
    terminalId: id.optional(), email: z.string().trim().email().optional(), confirmed: z.boolean().optional(),
    budgetPercent: z.number().int().min(1).max(100).optional() }).parse(req.body);
  return issue(scope(req), req.user!.id, input);
}));

router.post("/api/devices/preview", authRateLimit, handle(async req => {
  const t = await transaction(c => ticket(c, code.parse(req.body?.code), false));
  return { business: t.business, businessId: t.businessId, location: t.location, locationId: t.locationId,
    kind: t.kind, targetId: t.targetId, expiresAt: t.expiresAt, budgetPercent: t.budgetPercent };
}));

router.post("/api/devices/server", authRateLimit, handle(async req =>
  activateServer(target.extend({ machineId: z.string().uuid(), kind: z.enum(["server","replace","rotate"]) }).parse(req.body))));

router.post("/api/devices/revoke", ...manage, handle(async req => {
  const input = z.object({ kind: z.enum(["server","station","bridge"]), terminalId: id }).parse(req.body);
  const branch = scope(req);
  if (env.syncEnabled && input.kind === "server") throw new ForbiddenError("Revoke the server on the cloud.");
  return transaction(async c => {
    const set = input.kind === "server" ? "status='inactive',secret_hash=NULL" :
      input.kind === "station" ? "station_hash=NULL,station_expires_at=now()" :
      "bridge_id=NULL,secret_hash=NULL,credential_expires_at=NULL,paired_at=NULL";
    const result = await c.query(`UPDATE pos_terminals SET ${set}, updated_at=now()
      WHERE business_id=$1 AND location_id=$2 AND id=$3 AND is_sync_agent=$4 RETURNING server_generation`,
      [branch.businessId, branch.locationId, input.terminalId, input.kind === "server"]);
    if (!result.rowCount) throw new ForbiddenError("Device is unavailable.");
    await c.query(`UPDATE store_tickets SET used_at=now() WHERE business_id=$1 AND location_id=$2
      AND used_at IS NULL AND (($4='station' AND kind='station' AND target_id=$3)
        OR ($4='server' AND kind IN ('staff','rotate','replace')))`,
      [branch.businessId, branch.locationId, input.terminalId, input.kind]);
    if (input.kind === "bridge") await c.query("UPDATE terminal_pairing_codes SET used_at=now() WHERE terminal_id=$1 AND used_at IS NULL", [input.terminalId]);
    await event(c, branch, req.user!.id, "revoke." + input.kind, input.terminalId, result.rows[0].server_generation ?? 0);
    return { revoked: true };
  });
}));

router.post("/api/devices/station", authRateLimit, requireAuth, requireBusinessContext(), requireLocationAccess(),
  handle(async (req, res) => {
    const selected = target.extend({ terminalId: id }).parse(req.body);
    const credential = generateTerminalSecret();
    const data = await transaction(async c => {
      const t = await ticket(c, selected.code, true);
      checkTarget(t, selected);
      checkTarget(t, scope(req));
      if (t.kind !== "station" || t.targetId !== selected.terminalId || t.generation !== (storeIdentity()?.generation ?? 0)) {
        throw new ForbiddenError("Wrong station assignment.");
      }
      const { rows: [station] } = await c.query(`UPDATE pos_terminals SET station_hash=$1,
        station_expires_at=now()+interval '90 days' WHERE id=$2 AND business_id=$3 AND location_id=$4
        AND status='active' AND NOT is_sync_agent RETURNING id,name,station_expires_at`,
        [hashTerminalSecret(credential), t.targetId, t.businessId, t.locationId]);
      if (!station) throw new ConflictError("This terminal has changed.");
      await event(c, t, t.issuedBy, "activate.station", t.targetId, t.generation);
      return { terminalId: station.id, name: station.name, expiresAt: station.station_expires_at };
    });
    res.cookie("ezpos_station_" + data.terminalId, credential, { httpOnly: true, secure: env.isProduction,
      sameSite: "strict", path: "/api", expires: data.expiresAt });
    return data;
  }));

router.post("/api/sync/manager", bridgePollRateLimit, requireSyncAgentAuth(), handle(async req => {
  const agent = getSyncAgent(req);
  if (!agent.generation) throw new ForbiddenError("Re-enroll the store server.");
  const userId = id.parse(req.body?.userId);
  const user = await transaction(async c => {
    const manager = await eligible(c, agent, userId, true);
    if (req.body?.drawer === true) await eligible(c, agent, userId, true, true);
    return manager;
  });
  return { userId: user.id };
}));

router.post("/api/sync/staff", authRateLimit, requireSyncAgentAuth(), handle(async req => {
  const agent = getSyncAgent(req);
  return transaction(async c => {
    const t = await ticket(c, code.parse(req.body?.code), true);
    checkTarget(t, agent);
    if (t.kind !== "staff" || !t.targetId || t.generation !== agent.generation) throw new ForbiddenError("Staff approval required.");
    const user = await eligible(c, t, t.targetId, false);
    if (user.email.toLowerCase() !== String(req.body.email).toLowerCase()) throw new ForbiddenError("Staff assignment mismatch.");
    await event(c, t, t.issuedBy, "approve.staff", t.targetId, t.generation);
    return { userId: user.id, email: user.email };
  });
}));

router.post("/api/devices/staff", authRateLimit, handle(async req => {
  const store = storeIdentity();
  if (!store) throw new ForbiddenError("Set up access on the store server.");
  const input = z.object({ code, email: z.string().trim().email(), password: z.string().min(12).max(128) }).parse(req.body);
  const approval = await contactCloud("staff", { code: input.code, email: input.email })
    .catch(() => { throw new ForbiddenError("Check the store code, email and cloud connection."); });
  const hash = await hashPassword(input.password);
  return transaction(async c => {
    await c.query("SELECT pg_advisory_xact_lock(242,2)");
    const user = await eligible(c, store, approval.userId, false);
    const digest = (await digestGrants(c, store.businessId)).get(user.id);
    if (!digest || approval.email !== user.email) throw new ConflictError("Wait for staff synchronization and request a new code.");
    const { rows: [access] } = await c.query(`INSERT INTO store_access(user_id,password_hash,grant_digest,expires_at)
      VALUES($1,$2,$3,now()+interval '24 hours') ON CONFLICT(user_id) DO UPDATE SET
      password_hash=excluded.password_hash,version=gen_random_uuid(),grant_digest=excluded.grant_digest,
      expires_at=excluded.expires_at RETURNING expires_at`, [user.id, hash, digest]);
    await c.query("UPDATE refresh_tokens SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [user.id]);
    await event(c, store, user.id, "activate.staff", user.id, store.generation);
    return { expiresAt: access.expires_at };
  });
}));

export default router;
