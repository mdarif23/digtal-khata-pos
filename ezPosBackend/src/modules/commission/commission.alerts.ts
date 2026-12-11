import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businesses, type CommissionAlertSettings } from "../../db/schema/businesses.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { notifications } from "../../db/schema/notifications.js";
import { users } from "../../db/schema/users.js";
import { roles } from "../../db/schema/roles.js";
import { recordAuditInTx } from "../../services/audit.js";
import { todayForBusiness } from "../../services/ledger.js";
import { notifyInTx } from "../../services/notifications.js";
import { getTargetAchievements } from "./commission.service.js";

export const alertSettingsSchema = z.object({
  employees: z.boolean(), owners: z.boolean(), targetPercent: z.number().int().min(1).max(99),
  pendingCount: z.number().int().min(1).max(10_000), expirationDays: z.number().int().min(1).max(90),
  cooldownHours: z.number().int().min(1).max(720),
});
const defaults: CommissionAlertSettings = {
  employees: false, owners: false, targetPercent: 80, pendingCount: 5, expirationDays: 7, cooldownHours: 24,
};

export async function readCommissionAlertSettings(businessId: number) {
  const [row] = await db.select({ settings: businesses.commissionAlertSettings }).from(businesses).where(eq(businesses.id, businessId));
  return row?.settings ?? defaults;
}

export function saveCommissionAlertSettings(businessId: number, actorUserId: number, settings: CommissionAlertSettings) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select({ settings: businesses.commissionAlertSettings }).from(businesses).where(eq(businesses.id, businessId)).for("update");
    await tx.update(businesses).set({ commissionAlertSettings: settings }).where(eq(businesses.id, businessId));
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.alert_settings_changed", entityType: "business",
      entityId: businessId, beforeState: before?.settings ?? defaults, afterState: settings });
    return settings;
  });
}

export async function evaluateCommissionAlerts(businessId: number) {
  const settings = await readCommissionAlertSettings(businessId);
  if (!settings.employees && !settings.owners) return { created: 0 };
  const today = await todayForBusiness(db, businessId);
  const targets = settings.employees ? await getTargetAchievements(businessId, null, undefined, false, { from: today, to: today }) : [];
  const candidates = targets.filter((target) => target.achievementPercent !== null && target.achievementPercent >= settings.targetPercent);
  const audience = await db.select({ userId: users.id, role: roles.slug }).from(businessMemberships)
    .innerJoin(users, eq(users.id, businessMemberships.userId)).innerJoin(roles, eq(roles.id, businessMemberships.roleId))
    .where(and(eq(businessMemberships.businessId, businessId), eq(businessMemberships.status, "active"), eq(users.isActive, true),
      sql`((${settings.owners} AND ${roles.slug}='owner') OR ${inArray(users.id, candidates.map((target) => target.userId))})`));
  return db.transaction(async (tx) => {
    const [current] = await tx.select({ settings: businesses.commissionAlertSettings }).from(businesses)
      .where(and(eq(businesses.id, businessId), sql`${businesses.commissionAlertSettings}=${JSON.stringify(settings)}::jsonb`)).for("update");
    if (!current) return { created: 0 };
    const notify = async (userId: number, key: string, title: string, body: string, once = false) => {
      const event = `commission-alert:${key}:${userId}`;
      const [recent] = await tx.select({ id: notifications.id }).from(notifications).where(and(
        eq(notifications.businessId, businessId), eq(notifications.recipientUserId, userId),
        sql`${notifications.payload}->>'event'=${event}`,
        once ? undefined : sql`${notifications.createdAt} > now() - ${settings.cooldownHours}::int * interval '1 hour'`,
      )).limit(1);
      if (recent) return 0;
      return await notifyInTx(tx, { businessId, recipientUserId: userId, title, body, kind: "system", payload: { event },
        ...(once ? { dedupeKey: event, dedupeWindow: "exact" } : {}) }, false) ? 1 : 0;
    };
    let created = 0;
    const active = new Set(audience.map((member) => member.userId));
    for (const target of candidates) {
      if (!active.has(target.userId)) continue;
      const achieved = target.achievementPercent! >= 100;
      created += await notify(target.userId, `target:${target.id}:${achieved ? "achieved" : "near"}`,
        achieved ? "Sales target achieved" : "Sales target milestone", "Open My commission to review your targets.", achieved);
    }
    if (settings.owners) {
      const { rows: [summary] } = await tx.execute<{ pending: number; expiring: boolean }>(sql`
        SELECT (SELECT count(*)::int FROM commission_entries WHERE business_id=${businessId} AND status='pending') AS pending,
          EXISTS (SELECT 1 FROM (
            SELECT DISTINCT ON (coalesce(family_id,id)) is_active,policy FROM commission_rules
            WHERE business_id=${businessId} AND review_state='published' AND (effective_on IS NULL OR effective_on<=${today}::date)
            ORDER BY coalesce(family_id,id), effective_on DESC NULLS LAST,id DESC
          ) current WHERE is_active AND (policy->>'endsOn')::date BETWEEN ${today}::date AND ${today}::date+${settings.expirationDays}::int) AS expiring`);
      for (const owner of audience.filter((member) => member.role === "owner")) {
        if (summary && summary.pending >= settings.pendingCount) created += await notify(owner.userId, "approval", "Commission awaiting approval", "Open Commissions to review the queue.");
        if (summary?.expiring) created += await notify(owner.userId, "expiry", "Commission rule nearing expiry", "Open Commissions to review effective dates.");
      }
    }
    return { created };
  });
}

export async function runCommissionAlertSweep() {
  const enabled = await db.select({ id: businesses.id }).from(businesses).where(and(
    eq(businesses.status, "active"), isNotNull(businesses.commissionAlertSettings),
    sql`((${businesses.commissionAlertSettings}->>'employees')::boolean OR (${businesses.commissionAlertSettings}->>'owners')::boolean)`,
  )).orderBy(businesses.id);
  for (const { id } of enabled) {
    try {
      await evaluateCommissionAlerts(id);
    } catch (error) {
      console.error("Commission alert sweep failed for business", id, error);
    }
  }
}
