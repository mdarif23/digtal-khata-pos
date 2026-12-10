import { and, eq, gte, lte } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { cashRiskPolicies as policies } from "../../db/schema/cashRiskPolicies.js";
import { notifications } from "../../db/schema/notifications.js";
import { roles } from "../../db/schema/roles.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { NotFoundError } from "../../utils/handleError.js";
import { formatMinor, decimalToMinor } from "../../utils/money.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { assessCashRisk, type CashRiskPolicy } from "./finance.cashRisk.calculations.js";
import { generateCashForecastWithPosition } from "./finance.forecast.service.js";
import { lockFinancialRequest } from "./financialLossPolicy.js";

type Settings = Omit<CashRiskPolicy, "currency">;
type StoredPolicy = typeof policies.$inferSelect;
const hourMs = 3_600_000;
const defaults: Settings = {
  reserveMethod: "none", reserveAmount: null, reserveDays: null, horizon: "30", alertsEnabled: false, cooldownHours: 24,
};

function policySettings({ currency, reserveMethod, reserveAmount, reserveDays, horizon, alertsEnabled, cooldownHours }: CashRiskPolicy) {
  return { currency, reserveMethod, reserveAmount, reserveDays, horizon, alertsEnabled, cooldownHours };
}

async function readPolicy(businessId: number) {
  const [row] = await db.select().from(policies).where(eq(policies.businessId, businessId));
  return row && policySettings(row);
}

export async function getCashReservePolicy(businessId: number, currency: string) {
  return await readPolicy(businessId) ?? { currency, ...defaults };
}

async function readRisk(businessId: number, settings?: CashRiskPolicy) {
  const { forecast, position, calendarRows } = await generateCashForecastWithPosition(businessId, settings?.horizon ?? defaults.horizon);
  const policy = settings ?? { currency: forecast.currency, ...defaults };
  const risk = assessCashRisk(forecast, position.asOf === forecast.origin ? position.availableCash : null, policy);
  const negativeAccounts = position.accounts.filter((row) => row.flags.negativeBalance).map((row) => ({
    id: row.glAccountId, name: row.name, balance: row.recordedBalance, currency: row.currency,
  }));
  const titles = new Map(calendarRows.map((row) => [row.id, row.title]));
  const withTitle = (row: (typeof risk.obligations)[number]) => ({ ...row, title: titles.get(row.id) ?? row.reference });
  return { ...risk, policy, negativeAccounts, obligations: risk.obligations.map(withTitle), expectedReceipts: risk.expectedReceipts.map(withTitle) };
}

export async function getCashRisk(businessId: number) {
  return readRisk(businessId, await readPolicy(businessId));
}

export async function saveCashRiskPolicy(businessId: number, actorUserId: number, input: Settings) {
  return db.transaction(async (tx) => {
    await lockFinancialRequest(tx, businessId, "cash-risk", "policy");
    const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId));
    if (!business) throw new NotFoundError("Business not found.");
    const policy = { ...input, currency: business.currency,
      reserveAmount: input.reserveAmount === null ? null : formatMinor(decimalToMinor(input.reserveAmount)) };
    const updatedAt = new Date();
    const values = { ...policy, updatedAt, nextCheckAt: updatedAt };
    await tx.insert(policies).values({ businessId, ...values })
      .onConflictDoUpdate({ target: policies.businessId, set: values });
    await recordAuditInTx(tx, { businessId, actorUserId, action: "finance.cash_risk.policy_saved",
      entityType: "cash_risk_policy", entityId: businessId, metadata: policy });
    return policy;
  });
}

function riskAlerts(risk: Awaited<ReturnType<typeof readRisk>>) {
  const alerts: { riskKind: string; severity: "warning" | "critical"; title: string; body: string; date?: string; gap?: string }[] = [];
  const { shortage, reserve, currency } = risk;
  if (shortage.firstDate && shortage.maxFundingGap !== null) alerts.push({
    riskKind: "shortage", severity: "critical", title: "Projected cash shortage",
    date: shortage.firstDate, gap: shortage.maxFundingGap,
    body: `Cash first falls below zero on ${shortage.firstDate}. The largest projected gap is ${currency} ${shortage.maxFundingGap} on ${shortage.minimumDate}.`,
  });
  if (reserve.firstBreachDate && reserve.maxFundingGap !== null) alerts.push({
    riskKind: "reserve", severity: "warning", title: "Emergency reserve breach",
    date: reserve.firstBreachDate, gap: reserve.maxFundingGap,
    body: `Projected cash falls below the reserve on ${reserve.firstBreachDate}. The largest reserve gap is ${currency} ${reserve.maxFundingGap}.`,
  });
  if (risk.basis !== "lower_of_recorded_and_available" || (risk.policy.reserveMethod !== "none" && reserve.target === null)) alerts.push({
    riskKind: "data_quality", severity: "warning", title: "Cash risk needs review",
    body: "Review the ledger balances, availability or reserve currency to restore full cash risk checks.",
  });
  return alerts;
}

async function checkPolicy(observed: StoredPolicy) {
  const { businessId } = observed;
  const risk = await readRisk(businessId, policySettings(observed));
  const alerts = riskAlerts(risk);
  const recipients = await db.transaction(async (tx) => {
    await lockFinancialRequest(tx, businessId, "cash-risk", "policy");
    const now = new Date();
    const [current] = await tx.select().from(policies).where(and(eq(policies.businessId, businessId),
      eq(policies.alertsEnabled, true), lte(policies.nextCheckAt, now)));
    if (!current || current.updatedAt.getTime() !== observed.updatedAt.getTime()
      || JSON.stringify(policySettings(current)) !== JSON.stringify(policySettings(observed))) return [];
    await tx.update(policies).set({ nextCheckAt: new Date(now.getTime() + hourMs) }).where(eq(policies.businessId, businessId));
    if (!alerts.length) return [];
    const owners = await tx.select({ userId: businessMemberships.userId }).from(businessMemberships)
      .innerJoin(roles, and(eq(roles.id, businessMemberships.roleId), eq(roles.slug, "owner")))
      .innerJoin(users, and(eq(users.id, businessMemberships.userId), eq(users.isActive, true)))
      .innerJoin(businesses, and(eq(businesses.id, businessMemberships.businessId), eq(businesses.status, "active")))
      .where(and(eq(businessMemberships.businessId, businessId), eq(businessMemberships.status, "active")));
    if (!owners.length) return [];
    const recent = await tx.select({ recipient: notifications.recipientUserId, payload: notifications.payload }).from(notifications)
      .where(and(eq(notifications.businessId, businessId), eq(notifications.kind, "cash_flow_risk"),
        gte(notifications.createdAt, new Date(now.getTime() - current.cooldownHours * hourMs))));
    const sent = new Set(recent.map((row) => `${row.recipient}:${row.payload?.riskKind}`));
    const changed = new Set<number>();
    for (const { userId } of owners) {
      for (const { severity, title, body, ...details } of alerts) {
        if (sent.has(`${userId}:${details.riskKind}`)) continue;
        const id = await notifyInTx(tx, { businessId, recipientUserId: userId, kind: "cash_flow_risk", severity, title, body,
          payload: { ...details, currency: risk.currency, cutoffAt: risk.cutoffAt, confidence: risk.confidence.level, basis: risk.basis } }, false);
        if (id !== null) changed.add(userId);
      }
    }
    return [...changed];
  });
  for (const userId of recipients) publishRealtime(businessId, null, { kind: "notification.created" }, userId);
}

export async function runCashRiskSweep() {
  const now = new Date();
  const due = await db.select({ policy: policies }).from(policies)
    .innerJoin(businesses, and(eq(businesses.id, policies.businessId), eq(businesses.status, "active")))
    .where(and(eq(policies.alertsEnabled, true), lte(policies.nextCheckAt, now)))
    .orderBy(policies.nextCheckAt, policies.businessId).limit(20);
  for (const { policy } of due) {
    try {
      await checkPolicy(policy);
    } catch (error) {
      console.error(`Cash risk alert check failed for business ${policy.businessId}:`, error);
      await db.update(policies).set({ nextCheckAt: new Date(Date.now() + 5 * 60_000) })
        .where(and(eq(policies.businessId, policy.businessId), eq(policies.nextCheckAt, policy.nextCheckAt)));
    }
  }
}
