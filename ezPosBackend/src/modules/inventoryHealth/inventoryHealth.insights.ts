import { businessLocalDate } from "../../utils/money.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { ageBucket, ageBucketLabels, expiryForecast, overstock, rankAbc, scoreHealth, sellThrough, valueShare } from "./inventoryHealth.insightCalculations.js";
import { calendarDaysBetween, costPercentage, formatCost } from "./inventoryHealth.calculations.js";
import { closedPeriod, inventoryInsightCategories, readAbcContributions, readIncomingStock, readInsightLots, readLedgerEfficiency, readSellThroughEvidence, stockKey } from "./inventoryHealth.insightQueries.js";
import { loadInventoryHealth, readHealthScope, type LoadedHealth } from "./inventoryHealth.service.js";
import type { InsightFilters } from "./inventoryHealth.validation.js";

type HealthRow = LoadedHealth["rows"][number];
type Permissions = { cost: boolean; sales: boolean; finance: boolean; owner: boolean };
type InsightLot = Awaited<ReturnType<typeof readInsightLots>>[number];
const tolerance = 1e-8;

function pageRows<T>(rows: T[], { page, limit }: InsightFilters) {
  return { rows: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, limit };
}

function rowIdentity({ fact }: HealthRow) {
  return {
    variantId: fact.variantId, variantName: fact.variantName, locationId: fact.locationId,
    locationName: fact.locationName, unitLabel: fact.unitLabel,
  };
}

function aging(rows: HealthRow[], lots: Map<string, InsightLot[]>, today: string, cost: boolean, filters: InsightFilters) {
  const ageBuckets = ageBucketLabels(filters.ageBreaks);
  const buckets = new Map(ageBuckets.map((bucket) => [bucket, { batches: 0, value: 0n }]));
  const entries = rows.flatMap((row) => {
    const layers = lots.get(stockKey(row.fact.locationId, row.fact.variantId)) ?? [];
    if (!layers.length && !(Number(row.metrics.onHand) > 0)) return [];
    let knownQuantity = 0;
    let unknownQuantity = Math.max(0, (row.metrics.onHand ?? 0) - row.fact.layerQuantity);
    let weightedDays = 0;
    let oldestDays: number | null = null;
    for (const lot of layers) {
      const age = lot.receivedDate && lot.receivedDate <= today ? calendarDaysBetween(lot.receivedDate, today) : null;
      const bucket = buckets.get(ageBucket(age, filters.ageBreaks))!;
      bucket.batches++;
      bucket.value += BigInt(lot.costMicros ?? 0);
      if (age === null) unknownQuantity += lot.quantity;
      else {
        knownQuantity += lot.quantity;
        weightedDays += age * lot.quantity;
        oldestDays = Math.max(oldestDays ?? age, age);
      }
    }
    return [{ ...rowIdentity(row), knownQuantity, unknownQuantity, oldestDays,
      averageDays: knownQuantity > 0 ? weightedDays / knownQuantity : null }];
  });
  entries.sort((a, b) => (b.oldestDays ?? -1) - (a.oldestDays ?? -1) || a.variantId - b.variantId || a.locationId - b.locationId);
  return {
    buckets: ageBuckets.map((label) => ({
      label, batches: buckets.get(label)!.batches,
      knownCost: cost ? formatCost(buckets.get(label)!.value) : null,
    })),
    rowsWithUnknownAge: entries.filter((row) => row.unknownQuantity > tolerance).length,
    ...pageRows(entries, filters),
  };
}

export function overstockRows(rows: HealthRow[], supply: Awaited<ReturnType<typeof readIncomingStock>>, targetDays: number) {
  return rows.map((row) => {
    const { fact, metrics } = row;
    const upcoming = supply.get(stockKey(fact.locationId, fact.variantId));
    const onOrder = upcoming?.onOrder ?? 0;
    const inTransit = upcoming?.inTransit ?? 0;
    const reliable = !metrics.mismatched && metrics.observationDays === fact.lookbackDays;
    const velocity = reliable ? metrics.velocity : null;
    const planned = overstock(metrics.available, onOrder + inTransit, velocity, targetDays);
    const excessCost = planned ? valueShare(metrics.availableCost, planned.excess, metrics.available) : null;
    return {
      ...rowIdentity(row), onOrder, inTransit, available: metrics.available,
      velocity, target: planned?.target ?? null, excess: planned?.excess ?? null,
      projectedExcess: planned?.projectedExcess ?? null, excessCost,
      inactivityReview: velocity === 0 && metrics.available > tolerance,
    };
  });
}

export function expiryRows(rows: HealthRow[], lots: Map<string, InsightLot[]>, today: string, days: number) {
  return rows.flatMap((row) => {
    const { fact, metrics } = row;
    const layers = lots.get(stockKey(fact.locationId, fact.variantId)) ?? [];
    const velocity = !metrics.mismatched && metrics.observationDays === fact.lookbackDays ? metrics.velocity : null;
    return expiryForecast(layers, today, metrics.reserved, velocity)
      .filter((lot) => lot.days !== null && lot.days <= days)
      .map((lot) => ({ ...rowIdentity(row), ...lot, days: lot.days! }));
  }).sort((a, b) => a.days - b.days || a.id - b.id);
}

function costExposure(part: bigint, whole: bigint, measurable: boolean, action: string, unavailable: string) {
  const percent = measurable ? costPercentage(part, whole) : null;
  return { score: percent === null ? null : 100 - percent,
    evidence: percent === null ? unavailable : `${percent}% of measured stock cost is exposed.`, action };
}

export async function inventoryInsights(businessId: number, ids: number[], filters: InsightFilters, permissions: Permissions) {
  const asOf = new Date();
  // Use the same scope and effective movement rules as the Phase 2 worklist.
  const [health, categories] = await Promise.all([
    filters.view === "abc" ? null : loadInventoryHealth(businessId, ids, asOf), inventoryInsightCategories(businessId),
  ]);
  const scope = health?.scope ?? await readHealthScope(businessId, ids, asOf);
  const rows = (health?.rows ?? []).filter(({ fact }) => filters.categoryId === undefined || fact.categoryId === filters.categoryId);
  const today = businessLocalDate(asOf, scope.timezone);
  const period = closedPeriod(scope.asOf, scope.timezone, filters.periodDays);
  const base = { ...scope, period, categories, coverageDays: filters.coverageDays, expiryDays: filters.expiryDays };

  if (filters.view === "abc") {
    if (filters.abcBasis === "revenue" ? !permissions.sales : !permissions.cost || !permissions.finance) {
      throw new ForbiddenError("You do not have permission to view the selected ABC contribution.");
    }
    const values = await readAbcContributions(businessId, ids, scope.asOf, scope.timezone, period, filters.abcLevel, filters.categoryId);
    const analysis = rankAbc(values.map((row) => {
      const needsRevenue = filters.abcBasis !== "cogs";
      const needsCost = filters.abcBasis !== "revenue";
      const incomplete = row.incompleteDemand || (needsRevenue && row.incompleteRevenue) || (needsCost && row.incompleteCost);
      const contribution = incomplete ? null : filters.abcBasis === "revenue" ? BigInt(row.revenue) :
        filters.abcBasis === "cogs" ? BigInt(row.cogs) : BigInt(row.revenue) - BigInt(row.cogs);
      return { id: row.id, name: row.name, sku: row.sku, hasStock: row.hasStock, contribution };
    }), filters.abcA, filters.abcB);
    return { ...base, view: filters.view, abcBasis: filters.abcBasis, abcLevel: filters.abcLevel,
      positiveTotal: formatCost(analysis.total), ...pageRows(analysis.rows.map((row) => ({
        ...row, contribution: row.contribution === null ? null : formatCost(row.contribution),
      })), filters) };
  }

  const ledgerScope = permissions.owner && permissions.finance && permissions.cost &&
    (filters.locationId === undefined || filters.locationId === "all") && filters.categoryId === undefined;
  const ledger = () => ledgerScope ? readLedgerEfficiency(businessId, period, scope.timezone) :
    Promise.resolve({ metrics: null, reason: "Ledger ratios require the whole business and an owner with cost and profit access." });
  if (filters.view === "efficiency") {
    const [accounting, movement] = await Promise.all([
      ledger(), readSellThroughEvidence(businessId, ids, scope.asOf, scope.timezone, period),
    ]);
    const eligible = rows.flatMap((row) => {
      const entry = movement.get(stockKey(row.fact.locationId, row.fact.variantId));
      if (!entry?.eligible || row.metrics.onHand === null || row.metrics.mismatched ||
          Math.abs(entry.movementNet - row.metrics.onHand) > tolerance || Math.abs(entry.sold - entry.grossUnits) > tolerance) return [];
      const rate = sellThrough(entry.netUnits, entry.opening, entry.additions);
      return rate === null ? [] : [{ ...rowIdentity(row), opening: entry.opening, additions: entry.additions, netUnits: entry.netUnits, rate }];
    }).sort((a, b) => b.rate - a.rate || a.variantId - b.variantId || a.locationId - b.locationId);
    return { ...base, view: filters.view, accounting, excludedRows: rows.length - eligible.length, ...pageRows(eligible, filters) };
  }

  const wantsLots = filters.view !== "overstock";
  const wantsSupply = filters.view === "overstock";
  const [stockLots, incoming] = await Promise.all([
    wantsLots ? readInsightLots(businessId, ids, scope.timezone) : [],
    wantsSupply ? readIncomingStock(businessId, ids) : new Map<string, { onOrder: number; inTransit: number }>(),
  ]);
  const lots = new Map<string, InsightLot[]>();
  for (const lot of stockLots) {
    const key = stockKey(lot.locationId, lot.variantId);
    const layer = lots.get(key);
    if (layer) layer.push(lot);
    else lots.set(key, [lot]);
  }
  if (filters.view === "aging") return { ...base, view: filters.view, ...aging(rows, lots, today, permissions.cost, filters) };

  if (filters.view === "overstock") {
    const all = overstockRows(rows, incoming, filters.coverageDays);
    const actionable = all.filter((row) => (row.projectedExcess ?? 0) > tolerance || row.inactivityReview)
      .sort((a, b) => (b.excess ?? -1) - (a.excess ?? -1) || a.variantId - b.variantId || a.locationId - b.locationId);
    return { ...base, view: filters.view, unavailableRows: all.filter((row) => row.target === null && !row.inactivityReview).length,
      ...pageRows(actionable.map((row) => ({ ...row, excessCost: permissions.cost && row.excessCost !== null ? formatCost(row.excessCost) : null })), filters) };
  }

  const expiry = expiryRows(rows, lots, today, filters.expiryDays);
  const transfersWithoutExpiry = rows.reduce((count, { fact }) => count +
    (lots.get(stockKey(fact.locationId, fact.variantId)) ?? [])
      .filter((lot) => !lot.expiryKnown).length, 0);
  if (filters.view === "expiry") {
    const sumCost = (expired: boolean) => expiry.filter((row) => (row.days < 0) === expired)
      .reduce((value, row) => value + BigInt(row.costMicros ?? 0), 0n);
    return { ...base, view: filters.view, expiredCost: permissions.cost ? formatCost(sumCost(true)) : null,
      expiringCost: permissions.cost ? formatCost(sumCost(false)) : null,
      transfersWithoutExpiry,
      unpricedBatches: expiry.filter((row) => row.costMicros === null).length,
      ...pageRows(expiry.map(({ costMicros, ...lot }) => ({
        ...lot, knownCost: permissions.cost && costMicros !== null ? formatCost(BigInt(costMicros)) : null,
      })), filters) };
  }

  const turnover = filters.annualTurns ? (await ledger()).metrics?.turnover ?? null : null;
  const periodTarget = filters.annualTurns ? filters.annualTurns * period.days / 365 : null;
  return { ...base, view: "score" as const, ...inventoryScore(rows, incoming, expiry, transfersWithoutExpiry, filters.coverageDays, permissions.cost, turnover, periodTarget) };
}

export function inventoryScore(rows: HealthRow[], incoming: Awaited<ReturnType<typeof readIncomingStock>>,
  expiry: ReturnType<typeof expiryRows>, transfersWithoutExpiry: number, coverageDays: number, canViewCost: boolean,
  turnover: number | null = null, periodTarget: number | null = null) {
  const costComplete = canViewCost && rows.every(({ metrics }) => !metrics.mismatched && metrics.unpricedQuantity <= tolerance);
  const availableCost = rows.reduce((total, row) => total + row.metrics.availableCost, 0n);
  const knownCost = rows.reduce((total, row) => total + row.metrics.knownCost, 0n);
  const movementComplete = costComplete && rows.every(({ metrics, classification }) =>
    metrics.available <= tolerance || classification !== "insufficient_data");
  const movementCost = (valid: string[]) => rows.filter((row) => valid.includes(row.classification))
    .reduce((sum, row) => sum + row.metrics.availableCost, 0n);
  const excess = overstockRows(rows, incoming, coverageDays);
  // Unmeasurable excess stays out of both sides of this component. Show the covered capital percentage.
  const measuredExcess = rows.reduce((sum, row, index) => sum + (excess[index]!.target !== null ? row.metrics.availableCost : 0n), 0n);
  const overstockCoverage = costPercentage(measuredExcess, availableCost);
  const excessCost = excess.reduce((sum, row) => sum + (row.excessCost ?? 0n), 0n);
  const expiryCost = expiry.reduce((total, row) => total + BigInt(row.costMicros ?? 0), 0n);
  const demanded = rows.filter(({ metrics, fact }) => !metrics.mismatched && metrics.observationDays === fact.lookbackDays &&
    metrics.velocity !== null && metrics.velocity > 0);
  const availableShare = demanded.length ? Math.round(100 * demanded.filter(({ metrics }) => metrics.available > tolerance).length / demanded.length) : null;
  return scoreHealth({
    deadStock: costExposure(movementCost(["dead_stock"]), availableCost, movementComplete,
      "Review dead stock in the worklist.", "Needs reliable movement and cost coverage for available stock."),
    slowStock: costExposure(movementCost(["slow_moving", "at_risk"]), availableCost, movementComplete,
      "Review slow-moving and at-risk stock.", "Needs reliable movement and cost coverage for available stock."),
    overstock: {
      ...costExposure(excessCost, measuredExcess, costComplete,
        "Review excess stock and incoming supply.", "Needs reliable demand and cost evidence for available stock."),
      coverage: canViewCost ? overstockCoverage : null,
    },
    expiry: costExposure(expiryCost, knownCost, costComplete && transfersWithoutExpiry === 0,
      "Review batches nearing expiry or already expired.", "Needs reconciled layer costs and expiry evidence for transferred lots."),
    availability: { score: availableShare, evidence: availableShare === null ? "Needs a full demand lookback with retained sales." :
      `${availableShare}% of variants with measured demand have units available.`, action: "Review availability for products with recent sales." },
    turnover: { score: turnover === null || periodTarget === null ? null : 100 * turnover / periodTarget,
      evidence: turnover === null || periodTarget === null ? "Needs a full-business ledger period and an annual turnover target." :
        `Period turnover ${turnover.toFixed(2)}× against a ${periodTarget.toFixed(2)}× period target.`,
      action: "Review stock investment relative to cost of goods sold." },
  });
}
