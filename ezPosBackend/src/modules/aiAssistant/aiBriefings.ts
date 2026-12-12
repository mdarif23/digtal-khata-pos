import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { aiBriefingPreferences as preferences } from "../../db/schema/aiBriefingPreferences.js";
import { businesses } from "../../db/schema/businesses.js";
import { readBusinessActor } from "../../middleware/business.js";
import { hasPermission } from "../../middleware/permissions.js";
import { getEntitlements, planHasFeature, type PlanFeatureKey } from "../../services/entitlements.js";
import { notifyInTx } from "../../services/notifications.js";
import { decimalToMinor } from "../../utils/money.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { resolvedAssistantScopeSchema, selectAssistantScope, type AssistantAccess, type AssistantContext } from "./aiAccess.js";
import { businessAnswerSchema } from "./aiBusinessTools.js";
import { businessRegistry } from "./aiBusinessRegistry.js";
import { explainAssistantResults } from "./aiExplanation.js";
import { resolveAssistantRanges } from "./aiPeriods.js";

export const reviewCadence = z.enum(["daily", "weekly", "monthly"]);
const language = z.enum(["en", "bn"]);
export const briefingSettings = z.strictObject({ enabled: z.boolean(), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  language, cadences: z.array(reviewCadence).max(3).refine((values) => new Set(values).size === values.length),
  salesDropPercent: z.int().min(1).max(100).nullable(), scope: resolvedAssistantScopeSchema });
type Settings = z.output<typeof briefingSettings>;
type Cadence = z.output<typeof reviewCadence>;
export const reviewInput = z.strictObject({ period: z.union([reviewCadence, z.strictObject({ from: z.iso.date(), to: z.iso.date() })]),
  language, scope: resolvedAssistantScopeSchema });

const keys = (access: Pick<AssistantAccess, "businessId" | "actorUserId">) => and(eq(preferences.businessId, access.businessId),
  eq(preferences.actorUserId, access.actorUserId));
export async function readBriefingPreferences(access: AssistantAccess) {
  const [row] = await db.select({ settings: preferences.settings }).from(preferences).where(keys(access));
  return briefingSettings.safeParse(row?.settings).data ?? null;
}

export async function saveBriefingPreferences(access: AssistantAccess, settings: Settings) {
  if (settings.enabled) {
    const scope = selectAssistantScope(settings.scope, access.locationIds, access.businessWide);
    if (!businessRegistry.canReadMetric({ ...access, scope }, "invoiceNetSales")) throw new ForbiddenError("Sales report permission is required for scheduled briefings.");
  }
  await db.insert(preferences).values({ businessId: access.businessId, actorUserId: access.actorUserId, settings })
    .onConflictDoUpdate({ target: [preferences.businessId, preferences.actorUserId], set: { settings } });
  return settings;
}

const presets = { daily: "yesterday", weekly: "last_week", monthly: "last_month" } as const;
export async function buildBusinessReview(access: AssistantAccess, input: z.output<typeof reviewInput>) {
  const scope = selectAssistantScope(input.scope, access.locationIds, access.businessWide);
  const context = { ...access, scope };
  const period = typeof input.period === "string" ? presets[input.period] : input.period;
  const available = new Set(businessRegistry.available(context).map(({ name }) => name));
  const candidates = ["get_sales_summary", "get_profit_summary", "get_expense_summary", "get_inventory_clearance", "get_cash_forecast"];
  const timeout = AbortSignal.timeout(18_000);
  const results = [];
  for (const name of candidates.filter((name) => available.has(name))) {
    const snapshot = name === "get_inventory_clearance" || name === "get_cash_forecast";
    results.push(await readTool(context, name, snapshot ? {} : { period, compare: true }, timeout));
  }
  if (!results.length) throw new ForbiddenError("No business review reports are available for this scope.");
  return { results, notes: explainAssistantResults(results, input.language === "bn") };
}

async function readTool(context: AssistantContext, name: string, input: unknown, signal: AbortSignal) {
  return businessAnswerSchema.parse(await businessRegistry.execute(context, { name, input }, signal, async () => {}));
}

async function backgroundContext(businessId: number, actorUserId: number, scope: Settings["scope"]) {
  const actor = await readBusinessActor(businessId, actorUserId);
  if (actor?.status !== "active" || actor.subscriptionAccess.accessMode !== "full") return;
  const permissions = actor.membership.permissions;
  if (!hasPermission(permissions, "ai.assistant.use")) return;
  const entitlements = await getEntitlements(businessId);
  if (!planHasFeature(entitlements, "aiAssistant")) return;
  const features = new Set<PlanFeatureKey>(["aiAssistant"]);
  const owner = permissions.includes("*");
  const allowed = await listAccessibleLocationIds(businessId, actorUserId, owner);
  try { return { businessId, actorUserId, permissions, features, scope: selectAssistantScope(scope, allowed, owner) }; }
  catch (error) { if (!(error instanceof ForbiddenError)) throw error; }
}

const titles = {
  en: { daily: "Daily business briefing", weekly: "Weekly business review", monthly: "Monthly business review", alert: "Sales alert" },
  bn: { daily: "দৈনিক ব্যবসার সারাংশ", weekly: "সাপ্তাহিক ব্যবসা পর্যালোচনা", monthly: "মাসিক ব্যবসা পর্যালোচনা", alert: "বিক্রির সতর্কতা" },
};

export async function runAssistantBriefings(now = new Date()) {
  if (!env.aiAssistantMockEnabled) return 0;
  const instant = sql`${now.toISOString()}::timestamptz`;
  const local = sql`(${instant} AT TIME ZONE ${businesses.timezone})`;
  const due = await db.select({ businessId: preferences.businessId, actorUserId: preferences.actorUserId,
    settings: preferences.settings, timezone: businesses.timezone, day: sql<string>`${local}::date::text`, weekday: sql<number>`extract(isodow from ${local})::int` })
    .from(preferences).innerJoin(businesses, eq(businesses.id, preferences.businessId))
    .where(sql`${preferences.settings}->>'enabled' = 'true' AND ${preferences.settings}->>'time' <= to_char(${local}, 'HH24:MI')
      AND (${preferences.lastCheckedOn} IS NULL OR ${preferences.lastCheckedOn} < ${local}::date)`)
    .orderBy(sql`${preferences.lastCheckedOn} NULLS FIRST`, preferences.businessId, preferences.actorUserId).limit(30);
  let sent = 0;
  for (const row of due) {
    try {
      const settings = briefingSettings.safeParse(row.settings).data;
      const context = settings ? await backgroundContext(row.businessId, row.actorUserId, settings.scope) : undefined;
      const ready: Array<Cadence | "alert"> = [];
      if (settings && context && businessRegistry.canReadMetric(context, "invoiceNetSales")) {
        ready.push(...settings.cadences.filter((cadence) => cadence === "daily" || (cadence === "weekly" && row.weekday === 1) ||
          (cadence === "monthly" && row.day.endsWith("-01"))));
        if (settings.salesDropPercent !== null) {
          const yesterday = new Date(Date.parse(`${row.day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
          const report = await readTool(context, "get_sales_summary", { period: { from: yesterday, to: yesterday }, compare: true }, AbortSignal.timeout(8_000));
          const current = report.current.status === "available" && report.current.values.netSales;
          const before = report.comparison?.status === "available" && report.comparison.values.netSales;
          if (typeof current === "string" && typeof before === "string") {
            const baseline = decimalToMinor(before);
            if (baseline > 0n && (baseline - decimalToMinor(current)) * 100n >= baseline * BigInt(settings.salesDropPercent)) ready.push("alert");
          }
        }
      }
      const delivered = await db.transaction(async (tx) => {
        const [claimed] = await tx.update(preferences).set({ lastCheckedOn: row.day }).where(and(keys(row),
          sql`${preferences.settings} = ${JSON.stringify(row.settings)}::jsonb`,
          sql`(${preferences.lastCheckedOn} IS NULL OR ${preferences.lastCheckedOn} < ${row.day}::date)`)).returning({ id: preferences.actorUserId });
        if (!claimed || !settings) return 0;
        let count = 0;
        for (const cadence of ready) {
          const kind = cadence === "alert" ? "daily" : cadence;
          const { current: period } = resolveAssistantRanges({ period: presets[kind] }, now, row.timezone);
          const id = await notifyInTx(tx, { businessId: row.businessId, recipientUserId: row.actorUserId,
            kind: cadence === "alert" ? "ai_sales_alert" : "ai_business_review", severity: cadence === "alert" ? "warning" : "info",
            title: titles[settings.language][cadence], body: settings.language === "bn" ? "ব্যবসা পর্যালোচনা খুলুন।" : "Open the business review.",
            payload: { cadence: kind, scope: settings.scope, period }, dedupeWindow: "exact",
            dedupeKey: `assistant-review:${row.actorUserId}:${cadence}:${row.day}` }, false);
          if (id) count++;
        }
        return count;
      });
      if (delivered) publishRealtime(row.businessId, null, { kind: "notification.created" }, row.actorUserId);
      sent += delivered;
    } catch { console.warn("Assistant briefing sweep could not process a preference", { businessId: row.businessId }); }
  }
  return sent;
}
