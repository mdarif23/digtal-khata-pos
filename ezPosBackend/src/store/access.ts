import type { PoolClient } from "pg";
import type { RequestHandler } from "express";
import { pool } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { contactCloud, storeIdentity } from "./runtime.js";

const storePermissions = [
  "pos.view", "pos.create_sale", "cash_register.view", "cash_register.open", "cash_movement.create", "cash_register.close",
  "cash_drawer.open", "sales.view", "reports.sales.view", "products.view", "inventory.view", "taxes.view",
  "expenses.view", "purchases.view", "customers.view", "customers.create", "receipt_settings.view", "pos_terminal.view",
  // These two require a live online manager check at dispatch.
  "pos_terminal.manage", "cash_drawer.open_without_sale",
];

export function scopedPermissions(permissions: string[]) {
  if (!env.syncEnabled) return permissions;
  return storePermissions.filter(p => permissions.includes("*") || permissions.includes(p));
}

export async function localAccess(userId: number) {
  if (!env.syncEnabled) return null;
  const { rows: [access] } = await pool.query<{ version: string; password_hash: string; expires_at: Date }>(
    "SELECT version,password_hash,expires_at FROM store_access WHERE user_id=$1 AND expires_at>now()", [userId]);
  return access ?? null;
}

// Use the same digest when enrolling and replacing grants. Row timestamps
// and response order must not cause spurious logouts.
export async function digestGrants(c: PoolClient, businessId: number) {
  const { rows } = await c.query<{ user_id: number; digest: string }>(`
    SELECT m.user_id, encode(sha256(convert_to(jsonb_build_array(u.email,m.role_id,m.status,
      (SELECT jsonb_agg(a.location_id ORDER BY a.location_id) FROM user_location_assignments a
        WHERE a.business_id=m.business_id AND a.user_id=m.user_id),
      (SELECT jsonb_agg(jsonb_build_array(r.id,r.slug,rp.permission_id,p.key) ORDER BY r.id,rp.permission_id)
       FROM roles r LEFT JOIN role_permissions rp ON rp.role_id=r.id LEFT JOIN permissions p ON p.id=rp.permission_id
       WHERE r.business_id=m.business_id AND (r.id=m.role_id OR r.id IN
         (SELECT role_id FROM user_roles WHERE business_id=m.business_id AND user_id=m.user_id))))
      ::text,'UTF8')),'hex') AS digest
    FROM business_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.business_id=$1 AND m.status='active' AND u.is_active`, [businessId]);
  return new Map(rows.map(r => [r.user_id, r.digest]));
}

export async function invalidateChangedAccess(c: PoolClient, businessId: number) {
  const valid = await digestGrants(c, businessId);
  const { rows } = await c.query("SELECT user_id,grant_digest FROM store_access FOR UPDATE");
  const changed = rows.filter(r => valid.get(r.user_id) !== r.grant_digest).map(r => r.user_id);
  if (!changed.length) return;
  await c.query("DELETE FROM store_access WHERE user_id=ANY($1::int[])", [changed]);
  await c.query("UPDATE refresh_tokens SET revoked_at=now() WHERE user_id=ANY($1::int[]) AND revoked_at IS NULL", [changed]);
}

export const onlineManager: RequestHandler = async (req, res, next) => {
  if (!env.syncEnabled) return next();
  const userId = req.user?.id;
  try {
    const data = await contactCloud("manager", { userId, drawer: req.path.startsWith("/api/hardware/commands") });
    if (userId && data.userId === userId && storeIdentity()?.businessId === req.membership?.businessId) return next();
  } catch { /* no elevated operations without a live approval */ }
  res.status(403).json({ message: "Reconnect for live store manager approval." });
};
