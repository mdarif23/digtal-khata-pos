import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { businesses } from "../../db/schema/businesses.js";
import { financialScenarios as scenarios } from "../../db/schema/financialScenarios.js";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import type { CashRiskHorizon } from "./finance.cashRisk.calculations.js";
import { getCashReservePolicy } from "./finance.cashRisk.service.js";
import { generateCashForecastWithPosition } from "./finance.forecast.service.js";
import { canReschedulePayable, evaluateScenario, scenarioPresets, type ScenarioAssumptions } from "./finance.scenario.calculations.js";
import { lockFinancialRequest } from "./financialLossPolicy.js";

const fields = { id: scenarios.id, name: scenarios.name, currency: scenarios.currency, horizon: scenarios.horizon,
  assumptions: scenarios.assumptions, createdAt: scenarios.createdAt };

export async function listFinancialScenarios(businessId: number, before?: number) {
  const rows = await db.select(fields).from(scenarios).where(and(eq(scenarios.businessId, businessId),
    before === undefined ? undefined : lt(scenarios.id, before))).orderBy(desc(scenarios.id)).limit(51);
  const page = rows.slice(0, 50);
  return { rows: page, nextBefore: rows.length > page.length ? page.at(-1)!.id : null };
}

export async function saveFinancialScenario(businessId: number, actorUserId: number, input: {
  name: string; currency: string; horizon: CashRiskHorizon; assumptions: ScenarioAssumptions; requestId: string;
}) {
  return db.transaction(async (tx) => {
    const { name, currency, horizon, assumptions, requestId } = input;
    await lockFinancialRequest(tx, businessId, "financial-scenario", requestId);
    const [prior] = await tx.select(fields).from(scenarios).where(and(eq(scenarios.businessId, businessId), eq(scenarios.requestId, requestId)));
    if (prior) {
      if (prior.name !== name || prior.currency !== currency || prior.horizon !== horizon || !isDeepStrictEqual(prior.assumptions, assumptions)) {
        throw new ConflictError("This request already saved different scenario assumptions.");
      }
      return prior;
    }
    const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId));
    if (!business) throw new NotFoundError("Business not found.");
    if (currency !== business.currency) throw new ConflictError("The business currency changed. Refresh the simulator before saving.");
    const [saved] = await tx.insert(scenarios).values({ businessId, createdBy: actorUserId, requestId, name, currency, horizon, assumptions }).returning(fields);
    if (!saved) throw new Error("Failed to save financial scenario.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "finance.scenario.saved", entityType: "financial_scenario", entityId: saved.id,
      metadata: { name, currency, horizon } });
    return saved;
  });
}

export async function previewFinancialScenarios(businessId: number, input: {
  horizon: CashRiskHorizon; custom?: ScenarioAssumptions | undefined; savedIds: number[]; currency?: string | undefined;
}) {
  const [context, saved] = await Promise.all([
    generateCashForecastWithPosition(businessId, input.horizon),
    input.savedIds.length ? db.select(fields).from(scenarios)
      .where(and(eq(scenarios.businessId, businessId), inArray(scenarios.id, input.savedIds))) : [],
  ]);
  if (saved.length !== input.savedIds.length) throw new NotFoundError("Saved scenario not found.");
  const { forecast, position, calendarRows } = context;
  if ((input.currency && input.currency !== forecast.currency) || saved.some((row) => row.currency !== forecast.currency)) {
    throw new ConflictError("Scenario amounts must use the current business currency.");
  }
  const available = position.asOf === forecast.origin ? position.availableCash : null;
  const policy = await getCashReservePolicy(businessId, forecast.currency);
  const variants = [...scenarioPresets, ...input.custom ? [{ key: "custom", label: "Custom", assumptions: input.custom }] : [],
    ...input.savedIds.map((id) => {
      const scenario = saved.find((row) => row.id === id)!;
      return { key: `saved:${id}`, label: scenario.name, assumptions: scenario.assumptions };
    })];
  const titles = new Map(calendarRows.map((row) => [row.id, row.title]));
  return {
    origin: forecast.origin, from: forecast.from, to: forecast.to, cutoffAt: forecast.cutoffAt, timezone: forecast.timezone, currency: forecast.currency,
    modelVersion: forecast.modelVersion, horizon: forecast.horizon, recordedOpening: forecast.opening, availableOpening: available,
    supplierPayments: forecast.events.filter(canReschedulePayable).map(({ id, date, reference, amount }) => ({ id, date, reference, amount, title: titles.get(id) ?? reference })),
    scenarios: variants.map(({ key, label, assumptions }) => ({ key, label, ...evaluateScenario(forecast, available, policy, assumptions) })),
  };
}
