import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/schema/index.js";
import { generateTerminalSecret, hashTerminalSecret } from "../middleware/terminalAuth.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../utils/handleError.js";
import { env } from "../config/env.js";
import { storeIdentity } from "./runtime.js";

export type Kind = "server" | "rotate" | "replace" | "staff" | "station";
type Scope = { businessId: number; locationId: number };
type Ticket = Scope & { kind: Kind; issuedBy: number; targetId: number | null;
  generation: number; budgetPercent: number; business: string; location: string; expiresAt: Date };

export async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

async function lockBranch(c: PoolClient, scope: Scope) {
  const check = await c.query(`SELECT 1 FROM locations WHERE business_id=$1 AND id=$2
    AND status='active' FOR UPDATE`, [scope.businessId, scope.locationId]);
  if (!check.rowCount) throw new ForbiddenError("Active location required.");
}

export async function event(c: PoolClient, scope: Scope, actor: number, action: string,
  target: number | null, generation: number) {
  await c.query(`INSERT INTO store_events(business_id,location_id,actor_id,action,target_id,generation)
    VALUES($1,$2,$3,$4,$5,$6)`, [scope.businessId, scope.locationId, actor, action, target, generation]);
}

export async function activeServer(c: PoolClient, scope: Scope) {
  const { rows: [row] } = await c.query(`SELECT id, status, machine_id, server_generation, credential_expires_at
    FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND is_sync_agent FOR UPDATE`,
    [scope.businessId, scope.locationId]);
  return row as { id: number; status: string; server_generation: number | null;
    machine_id: string | null; credential_expires_at: Date | null } | undefined;
}

export async function eligible(c: PoolClient, scope: Scope, user: number, manage: boolean, drawer = false) {
  const { rows: [row] } = await c.query(`SELECT u.id,u.email FROM users u
    JOIN business_memberships m ON m.user_id=u.id AND m.business_id=$1 AND m.status='active'
    JOIN roles r ON r.id=m.role_id AND r.business_id=m.business_id
    JOIN businesses b ON b.id=m.business_id AND b.status='active'
    JOIN locations l ON l.business_id=b.id AND l.id=$2 AND l.status='active'
    WHERE u.id=$3 AND u.is_active AND (r.slug='owner' OR (
      EXISTS (SELECT FROM user_location_assignments WHERE business_id=$1 AND location_id=$2 AND user_id=u.id)
      AND EXISTS (SELECT FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
        JOIN roles assigned ON assigned.id=rp.role_id AND assigned.business_id=$1
        WHERE p.key=$4 AND (rp.role_id=m.role_id OR rp.role_id IN
          (SELECT role_id FROM user_roles WHERE user_id=u.id AND business_id=$1)))
    ))`, [scope.businessId, scope.locationId, user, drawer ? "cash_drawer.open_without_sale" : manage ? "pos_terminal.manage" : "pos.view"]);
  if (!row) throw new ForbiddenError("Access is unavailable for this store.");
  return row as { id: number; email: string };
}

export async function issue(scope: Scope, actor: number, input: {
  kind: Kind; email?: string | undefined; terminalId?: number | undefined;
  confirmed?: boolean | undefined; budgetPercent?: number | undefined;
}) {
  if (input.kind !== "station" && (env.syncEnabled || !env.enrollmentEnabled)) {
    throw new ForbiddenError("Cloud store enrollment is paused.");
  }
  return transaction(async c => {
    await lockBranch(c, scope);
    const current = await activeServer(c, scope);
    const generation = input.kind === "station" ? storeIdentity()?.generation ?? 0 : current?.server_generation ?? 0;
    let target: number | null = current?.id ?? null;
    if (input.kind === "station") {
      const { rows: [counter] } = await c.query(`SELECT id,station_hash,station_expires_at FROM pos_terminals
        WHERE business_id=$1 AND location_id=$2 AND id=$3 AND NOT is_sync_agent AND status='active' FOR UPDATE`,
        [scope.businessId, scope.locationId, input.terminalId]);
      if (!counter) throw new ForbiddenError("Choose an active counter in this branch.");
      if (counter.station_hash || counter.station_expires_at) {
        if (!input.confirmed) throw new ConflictError("Review pending receipts and confirm station replacement.");
        await checkReplacement(c, counter.id);
      }
      target = counter.id;
    } else if (input.kind === "staff") {
      if (!current?.server_generation || current.status !== "active") throw new ConflictError("Enroll the server first.");
      const { rows: [user] } = await c.query("SELECT id FROM users WHERE lower(email)=lower($1)", [input.email]);
      if (!user) throw new ForbiddenError("Choose eligible staff in this branch.");
      target = (await eligible(c, scope, user.id, false)).id;
      if (target !== actor) {
        const elevated = await eligible(c, scope, target, true).catch(error => {
          if (error instanceof ForbiddenError) return null;
          throw error;
        });
        if (elevated) throw new ForbiddenError("Managers must issue their own store sign-in code.");
      }
    } else if (input.kind === "server") {
      if (current) throw new ConflictError("A store server already owns this branch.");
      if (!input.budgetPercent) throw new BadRequestError("Choose a stock budget between 1 and 100 percent.");
    } else {
      if (current && !current.server_generation) throw new ConflictError("Legacy servers require a reviewed stock migration.");
      if (!current || !input.confirmed) throw new ConflictError("Confirm isolation and reconciliation of the old server.");
      if (input.kind === "replace" && current.status !== "inactive") throw new ConflictError("Revoke the old server first.");
      if (input.kind === "rotate" && current.status !== "active") throw new ConflictError("Use replacement for a revoked server.");
    }
    const code = randomBytes(10).toString("hex").toUpperCase();
    await c.query(`UPDATE store_tickets SET used_at=now() WHERE business_id=$1 AND location_id=$2
      AND kind=$3 AND target_id IS NOT DISTINCT FROM $4::integer AND used_at IS NULL`,
      [scope.businessId, scope.locationId, input.kind, target]);
    const { rows: [row] } = await c.query(`INSERT INTO store_tickets
      (digest,kind,business_id,location_id,issued_by,target_id,generation,budget_percent,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '10 minutes') RETURNING expires_at`,
      [hashTerminalSecret(code), input.kind, scope.businessId, scope.locationId, actor,
       target, generation, input.budgetPercent ?? 0]);
    await event(c, scope, actor, "issue." + input.kind, target, generation);
    return { code, expiresAt: row.expires_at, kind: input.kind, ...scope };
  });
}

export async function ticket(c: PoolClient, code: string, claim: boolean): Promise<Ticket> {
  const digest = hashTerminalSecret(code.trim().toUpperCase());
  const { rows: [row] } = await c.query<Ticket>(`SELECT t.business_id AS "businessId", t.location_id AS "locationId",
    t.kind, t.issued_by AS "issuedBy", t.target_id AS "targetId", t.generation,
    t.budget_percent AS "budgetPercent", t.expires_at AS "expiresAt", b.name AS business,l.name AS location
    FROM store_tickets t JOIN businesses b ON b.id=t.business_id JOIN locations l ON l.id=t.location_id
    WHERE digest=$1 AND used_at IS NULL AND expires_at>clock_timestamp() AND l.status='active'`, [digest]);
  if (!row) throw new ConflictError("Invalid, used or expired code. Request a new one.");
  if (claim) {
    await lockBranch(c, row);
    const updated = await c.query(`UPDATE store_tickets SET used_at=now()
      WHERE digest=$1 AND used_at IS NULL AND expires_at>clock_timestamp()`, [digest]);
    if (!updated.rowCount) throw new ConflictError("The code has expired or was already used.");
    await eligible(c, row, row.issuedBy, true);
  }
  return row;
}

async function checkReplacement(c: PoolClient, id: number) {
  const pending = await c.query(`SELECT 1 WHERE
    EXISTS (SELECT FROM register_sessions WHERE terminal_id=$1 AND status='open')
    OR EXISTS (SELECT FROM offline_allocations WHERE terminal_id=$1 AND status='active' AND allocated_qty>consumed_qty)
    OR EXISTS (SELECT FROM sync_conflicts WHERE terminal_id=$1 AND status IN ('open','awaiting_fee_settlement'))`, [id]);
  if (pending.rowCount) throw new ConflictError("Close this register and reconcile offline stock and conflicts before replacement.");
}

export async function activateStation(c: PoolClient, scope: Scope & {terminalId: number; code: string},
  digest: string) {
  const t = await ticket(c, scope.code, true);
  checkTarget(t, scope);
  if (t.kind !== "station" || t.targetId !== scope.terminalId || t.generation !== (storeIdentity()?.generation ?? 0)) {
    throw new ForbiddenError("Wrong station assignment.");
  }
  const { rows: [station] } = await c.query(`SELECT station_hash,station_expires_at FROM pos_terminals
    WHERE id=$1 AND business_id=$2 AND location_id=$3 AND status='active' AND NOT is_sync_agent FOR UPDATE`,
    [scope.terminalId, scope.businessId, scope.locationId]);
  if (!station) throw new ConflictError("This terminal has changed.");
  if (station.station_hash || station.station_expires_at) await checkReplacement(c, scope.terminalId);
  const { rows: [updated] } = await c.query(`UPDATE pos_terminals SET station_hash=$1,
    station_expires_at=now()+interval '90 days' WHERE id=$2 RETURNING id,name,station_expires_at`, [digest,t.targetId]);
  await event(c, t, t.issuedBy, "activate.station", t.targetId, t.generation);
  return { terminalId: updated.id, name: updated.name, expiresAt: updated.station_expires_at as Date };
}

export function checkTarget(t: Scope, scope: Scope) {
  if (t.businessId !== scope.businessId || t.locationId !== scope.locationId) {
    throw new ForbiddenError("The selected branch does not match the code.");
  }
}

export async function activateServer(input: Scope & { code: string; machineId: string; kind: Kind }) {
  if (!env.enrollmentEnabled || env.syncEnabled) throw new ForbiddenError("Store enrollment is paused.");
  return transaction(async c => {
    const t = await ticket(c, input.code, true);
    checkTarget(t, input);
    if (t.kind !== input.kind || !["server","rotate","replace"].includes(t.kind)) throw new ForbiddenError("Select the correct device role.");
    const current = await activeServer(c, t);
    if ((current?.id ?? null) !== t.targetId || (current?.server_generation ?? 0) !== t.generation ||
        (t.kind === "server" && current) ||
        (t.kind === "rotate" && (current?.status !== "active" || current.machine_id !== input.machineId)) ||
        (t.kind === "replace" && current?.status !== "inactive")) throw new ConflictError("The store assignment changed.");
    if((await c.query(`SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
      WHERE w.business_id=$1 AND w.location_id=$2 AND d.id IS NULL`,[t.businessId,t.locationId])).rowCount)
      throw new ConflictError("Reconcile open store work before replacing this server.");
    const unresolved=await c.query(`SELECT FROM cash_authority g WHERE g.business_id=$1 AND g.location_id=$2
      AND (g.valid_until>now() OR EXISTS(SELECT FROM cash_holds h LEFT JOIN cash_outcomes o USING(origin)
        WHERE h.grant_id=g.id AND o.origin IS NULL))`,[t.businessId,t.locationId]);
    if(unresolved.rowCount) throw new ConflictError("Reconcile cash returns and let the store allowance expire first.");
    const duplicate = await c.query("SELECT id FROM pos_terminals WHERE machine_id=$1 AND is_sync_agent AND id<>$2",
      [input.machineId, current?.id ?? 0]);
    if (duplicate.rowCount) throw new ConflictError("This machine is already registered.");
    const generation = t.generation + 1;
    const secret = generateTerminalSecret();
    const args = [t.businessId, t.locationId, generation, input.machineId, hashTerminalSecret(secret)];
    const { rows: [agent] } = await c.query(current ?
      `UPDATE pos_terminals SET server_generation=$3,machine_id=$4,secret_hash=$5,status='active',
         credential_expires_at=now()+interval '90 days',paired_at=now()
       WHERE business_id=$1 AND location_id=$2 AND is_sync_agent RETURNING id,credential_expires_at` :
      `INSERT INTO pos_terminals(business_id,location_id,server_generation,machine_id,secret_hash,
         name,status,is_sync_agent,paired_at,credential_expires_at)
       VALUES($1,$2,$3,$4,$5,'Store server ' || left(($4::uuid)::text,8),'active',true,now(),now()+interval '90 days')
       RETURNING id,credential_expires_at`, args);
    if (!current) {
      // Batch selection requires exclusive stock. Serial stock stays cloud-only.
      await c.query(`SELECT id FROM inventory_stock WHERE business_id=$1 AND location_id=$2 ORDER BY id FOR UPDATE`,
        [t.businessId, t.locationId]);
      await c.query(`WITH grants AS (
        INSERT INTO store_budget(business_id,location_id,variant_id,generation,remaining)
        SELECT s.business_id,s.location_id,s.variant_id,$3,
          trunc((greatest(0,s.quantity-coalesce(s.reserved_quantity,0)-pos_card_held_quantity(s.id)-
            stock_transfer_held_quantity(s.id)-browser_held_quantity(s.id))::numeric*$4::numeric/100),
            CASE WHEN v.sold_by_weight THEN 3 ELSE 0 END)
        FROM inventory_stock s JOIN product_variants v ON v.id=s.variant_id AND v.business_id=s.business_id
        JOIN products p ON p.id=v.product_id AND p.business_id=s.business_id
        WHERE s.business_id=$1 AND s.location_id=$2 AND (p.tracking_type='none'
          OR (p.tracking_type='batch' AND $4::numeric=100 AND coalesce(s.reserved_quantity,0)=0
          AND pos_card_held_quantity(s.id)+stock_transfer_held_quantity(s.id)+browser_held_quantity(s.id)=0))
        RETURNING variant_id,remaining
      ) UPDATE inventory_stock s SET reserved_quantity=coalesce(s.reserved_quantity,0)+g.remaining
        FROM grants g WHERE s.variant_id=g.variant_id AND s.business_id=$1 AND s.location_id=$2 AND g.remaining>0`,
        [t.businessId, t.locationId, generation, t.budgetPercent]);
    } else {
      await c.query("UPDATE store_budget SET generation=$3 WHERE business_id=$1 AND location_id=$2",
        [t.businessId, t.locationId, generation]);
    }
    await event(c, t, t.issuedBy, "activate." + t.kind, agent.id, generation);
    return { businessId: t.businessId, locationId: t.locationId, terminalId: agent.id, generation,
      machineId: input.machineId, secret, expiresAt: agent.credential_expires_at };
  });
}
