import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { getAccountBalances } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor, toMoneyString } from "../../utils/money.js";
import { loadForecastSummary } from "../demandAnalytics/forecastSummary.service.js";
import { simulateClearance } from "../inventoryHealth/inventoryHealth.clearance.js";
import { formatCost } from "../inventoryHealth/inventoryHealth.calculations.js";
import { loadInventoryHealth } from "../inventoryHealth/inventoryHealth.service.js";
import { getReorderDashboard } from "../procurement/reorderPlanning.service.js";
import { cashReserveTarget, type CashRiskHorizon } from "./finance.cashRisk.calculations.js";
import { getCashReservePolicy } from "./finance.cashRisk.service.js";
import { generateCashForecastWithPosition } from "./finance.forecast.service.js";
import { getCapitalSummary } from "./finance.owner.service.js";
import { createCashPlan, type CashCommitment, type PlanOption, type PlannedPayment, type PlanningKind } from "./finance.planning.calculations.js";
import { calculateProfit } from "./finance.profit.service.js";

const recoveryClasses = new Set(["dead_stock", "slow_moving", "never_sold", "at_risk"]);
type ClearancePlan = {
  variantId: number; locationId: number; quantity: number; unitPrice: string; saleDate: string; collectionDate: string; collectedPercent: number;
};
export type PlanningRequest = {
  horizon: CashRiskHorizon;
  kind: PlanningKind;
  currency?: string | undefined;
  options: PlanOption[];
  knownPayments: (PlannedPayment & { label: string })[];
  benefits: (PlannedPayment & { label: string })[];
  clearance?: ClearancePlan | undefined;
};

async function activeLocation(businessId: number, locationId: number) {
  const [location] = await db.select({ id: locations.id, name: locations.name }).from(locations)
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId), eq(locations.status, "active")));
  if (!location) throw new NotFoundError("Active location not found.");
  return location;
}

export async function getPlanningStock(businessId: number, locationId: number, search?: string) {
  const location = await activeLocation(businessId, locationId);
  const [reorder, health] = await Promise.all([
    getReorderDashboard(businessId, locationId, { page: 1, limit: 20, ...(search ? { search } : { status: "attention" }) }),
    loadInventoryHealth(businessId, [locationId], new Date(), search),
  ]);
  const demand = reorder.data.length ? await loadForecastSummary(businessId, locationId, reorder.data.map((row) => row.variantId), 30, 30, true) : [];
  const byVariant = new Map(demand.map((row) => [row.variantId, row]));
  return {
    location, currency: health.scope.currency, reorderCount: reorder.total,
    suggestions: reorder.data.map((row) => {
      const demand = byVariant.get(row.variantId);
      const forecastQuantity = demand?.plan?.recommendation.quantity ?? null;
      const quantity = forecastQuantity ?? row.suggestedQuantity;
      return { variantId: row.variantId, product: row.productName, variant: row.variantName, sku: row.sku, status: row.status,
        available: row.availableQuantity, incoming: row.outstandingOnOrder + row.inTransitQuantity, supplier: row.lastSupplierName,
        forecastQuantity, reorderQuantity: row.suggestedQuantity, orderBy: demand?.plan?.recommendation.orderBy ?? null,
        recommendationStatus: demand?.plan?.recommendation.status ?? null, forecastConfidence: demand?.forecast.confidence.level ?? null,
        projectedDemand: demand?.forecast.selected?.horizonUnits ?? null, stockout: demand?.plan?.stockout ?? null,
        estimatedCost: quantity !== null && row.lastUnitCost !== null ? toMoneyString(quantity * row.lastUnitCost) : null };
    }),
    recovery: health.rows.filter(({ fact, classification, metrics }) => fact.matchesSearch && recoveryClasses.has(classification) && metrics.available > 0)
      .sort((left, right) => Number(right.metrics.availableCost > left.metrics.availableCost) - Number(left.metrics.availableCost > right.metrics.availableCost))
      .slice(0, 30).map(({ fact, classification, metrics, reason }) => ({ variantId: fact.variantId, product: fact.productName, variant: fact.variantName,
        sku: fact.sku, classification, reason, available: metrics.available, unitLabel: fact.unitLabel,
        carryingValue: metrics.mismatched || metrics.unpricedQuantity > 1e-8 ? null : formatCost(metrics.availableCost) })),
  };
}

async function modelClearance(businessId: number, input: ClearancePlan, origin: string) {
  if (input.saleDate < origin) throw new BadRequestError("The proposed clearance sale precedes the forecast date.");
  await activeLocation(businessId, input.locationId);
  const quote = await simulateClearance(businessId, { variantId: input.variantId, locationId: input.locationId,
    quantity: input.quantity, adjustment: { type: "price", value: Number(input.unitPrice) } });
  if (!recoveryClasses.has(quote.movement.classification)) throw new BadRequestError("This variant no longer qualifies for inventory recovery.");
  if (quote.nextExpiry && input.saleDate > quote.nextExpiry) throw new BadRequestError("Some selected stock expires before the proposed sale date.");
  const expected = (amount: number) => formatMinor((decimalToMinor(toMoneyString(amount)) * BigInt(input.collectedPercent) + 50n) / 100n);
  return { quote, saleDate: input.saleDate, collectionDate: input.collectionDate, collectedPercent: input.collectedPercent,
    expectedCash: expected(quote.cashProceeds), cashForPlanning: expected(quote.revenue) };
}

export async function previewFinancialPlanning(businessId: number, request: PlanningRequest) {
  const { forecast, position, calendarRows } = await generateCashForecastWithPosition(businessId, request.horizon);
  if (request.currency && request.currency !== forecast.currency) throw new ConflictError("The business currency changed. Reload the plan.");
  const knownPayments = [...request.options.flatMap((option) => option.payments), ...request.knownPayments, ...request.benefits];
  if (knownPayments.some((row) => row.date < forecast.origin)) throw new BadRequestError("Use today or a future date for planned transactions.");
  const periodStart = `${forecast.origin.slice(0, 7)}-01`;
  const [policy, accounts, profit, owner, recovery] = await Promise.all([
    getCashReservePolicy(businessId, forecast.currency),
    forecast.opening === null ? [] : getAccountBalances(db, businessId, { toDate: forecast.origin }),
    forecast.opening === null ? null : calculateProfit(businessId, periodStart, forecast.origin),
    getCapitalSummary(businessId),
    request.clearance ? modelClearance(businessId, request.clearance, forecast.origin) : null,
  ]);
  if (recovery && recovery.quote.currency !== forecast.currency) throw new ConflictError("Clearance prices must use the current business currency.");

  const included = new Set(forecast.events.map((row) => row.id));
  const known = calendarRows.filter((row) => row.direction === "out" && !included.has(row.id) && decimalToMinor(row.remaining) > 0n);
  const relevant = known.filter((row) => row.dueDate === null || row.dueDate <= forecast.to);
  const commitments: CashCommitment[] = relevant.filter((row) => row.currency === forecast.currency).map((row) => ({
    id: row.id, label: `${row.reference} · ${row.title}`, amount: row.remaining,
    date: row.dueDate === null || row.dueDate < forecast.origin ? forecast.origin : row.dueDate,
    basis: row.kind === "commitment" && row.dueDate ? "Unreceived order held from expected delivery" :
      row.dueDate && row.dueDate >= forecast.origin ? "Outstanding obligation held on its scheduled date" : "Undated or overdue obligation held from today",
  }));
  commitments.push(...request.knownPayments.map((row, index) => ({ ...row, id: `manual:${index}`, basis: "User-entered obligation" })));
  const reserve = cashReserveTarget(policy, forecast.currency);
  const foreign = relevant.some((row) => row.currency !== forecast.currency);
  const outdatedReserve = policy.reserveMethod !== "none" && reserve === null;
  const notes = [...forecast.confidence.reasons];
  if (foreign) notes.push("Some recorded obligations use another currency. The spending limit is unavailable until they are reviewed.");
  if (outdatedReserve) notes.push("The reserve policy uses another currency. Update it before estimating spending capacity.");
  if (position.availableCash === null) notes.push("A verified available balance is needed to estimate spending capacity.");
  if (request.knownPayments.some((row) => row.date > forecast.to)) notes.push("Some manually entered obligations are beyond this forecast window.");
  const available = position.asOf === forecast.origin ? position.availableCash : null;
  const cash = createCashPlan(forecast, available, reserve, commitments, foreign || outdatedReserve);
  const firstTotal = request.options[0]?.payments.reduce((sum, row) => sum + decimalToMinor(row.amount), 0n) ?? 0n;
  const obligations = forecast.events.filter((event) => event.direction === "out" && event.confidence !== "recorded")
    .map((row) => ({ id: row.id, label: row.reference, date: row.date, amount: row.amount })).concat(commitments);

  const options = request.options.map((option) => {
    const plan = cash.evaluate(option.payments);
    const tightDates = new Set(plan.daily.filter((row) => row.shortage || row.reserveBreach).map((row) => row.date));
    return { name: option.name, ...plan, costDifference: formatMinor(decimalToMinor(plan.totalPayment) - firstTotal),
      obligationsOnRiskDates: obligations.filter((row) => tightDates.has(row.date)).slice(0, 15),
      withPotentialBenefits: request.benefits.length ? cash.evaluate(option.payments, request.benefits) : null };
  });
  const retained = accounts.find((row) => row.code === "3030");
  return {
    origin: forecast.origin, to: forecast.to, cutoffAt: forecast.cutoffAt, currency: forecast.currency,
    confidence: { level: cash.baseline.status === "unavailable" ? "unavailable" : notes.length || commitments.length ? "limited" : forecast.confidence.level, reasons: notes },
    available, reserveTarget: reserve === null ? null : formatMinor(reserve), immediateCapacity: cash.immediateCapacity,
    baseline: cash.baseline, commitments: commitments.slice(0, 100), commitmentCount: commitments.length, options,
    growth: { periodStart, netProfit: profit?.netProfit ?? null,
      retainedEarnings: forecast.opening === null ? null : formatMinor(-decimalToMinor(retained?.balance ?? "0.00")), owner: owner.totals },
    recovery: recovery ? { ...recovery, impact: cash.evaluate([], [{ date: recovery.collectionDate, amount: recovery.cashForPlanning }]) } : null,
  };
}
