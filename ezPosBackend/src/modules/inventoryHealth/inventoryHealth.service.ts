import type { Request } from "express";
import { eq } from "drizzle-orm";
import { businesses } from "../../db/schema/businesses.js";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import {
  calculateHealth, classifyMovement, costPercentage, formatCost, healthCalendar, movementClasses,
} from "./inventoryHealth.calculations.js";
import { readHealthFacts } from "./inventoryHealth.query.js";

export function restrictHealthLocations(authorized: number[], requested: number | "all" | undefined) {
  if (requested === undefined || requested === "all") return [...authorized].sort((a, b) => a - b);
  if (!authorized.includes(requested)) throw new ForbiddenError("You do not have access to this location.");
  return [requested];
}

export async function resolveHealthLocations(req: Request, requested: number | "all" | undefined) {
  const ids = await listAccessibleLocationIds(getBusinessId(req), req.user!.id, callerHasPermission(req, "*"));
  return restrictHealthLocations(ids, requested);
}

export async function readHealthScope(businessId: number, locationIds: number[], asOf: Date, client: import("../../services/audit.js").DbLike = db) {
  const [business] = await client.select({ timezone: businesses.timezone, currency: businesses.currency })
    .from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw new NotFoundError("Business not found.");
  return { locationIds, asOf: asOf.toISOString(), methodologyVersion: 1, ...business };
}

export async function loadInventoryHealth(businessId: number, locationIds: number[], asOf = new Date(), search?: string, variantIds?: number[], client: import("../../services/audit.js").DbLike = db) {
  const scope = await readHealthScope(businessId, locationIds, asOf, client);
  const facts = await readHealthFacts(businessId, locationIds, asOf, scope.timezone, search, client, variantIds);
  const age = healthCalendar(asOf, scope.timezone);
  const rows = facts.map((fact) => ({ fact, metrics: calculateHealth(fact, fact, age) }));
  const peerKey = (fact: typeof facts[number]) =>
    `${fact.locationId}:${fact.categoryId}:${fact.unitId}:${fact.lookbackDays}`;
  const peersByKey = new Map<string, number[]>();
  for (const { fact, metrics } of rows) {
    if (fact.categoryId === null || fact.unitId === null || metrics.observationDays !== fact.lookbackDays ||
        metrics.velocity === null || metrics.velocity <= 0) continue;
    const key = peerKey(fact);
    const peers = peersByKey.get(key) ?? [];
    peers.push(metrics.velocity);
    peersByKey.set(key, peers);
  }
  const fastThresholds = new Map<string, number>();
  for (const [key, values] of peersByKey) {
    if (values.length < 5) continue;
    values.sort((a, b) => a - b);
    fastThresholds.set(key, values[Math.ceil(0.75 * values.length) - 1]!);
  }

  return {
    scope,
    rows: rows.map(({ fact, metrics }) => ({
      fact,
      metrics,
      ...classifyMovement(metrics, fact, fact.uncertainSales,
        metrics.observationDays === fact.lookbackDays ? fastThresholds.get(peerKey(fact)) : undefined),
    })),
  };
}

export type LoadedHealth = Awaited<ReturnType<typeof loadInventoryHealth>>;

export function summarizeHealth({ rows, scope }: LoadedHealth, includeCost: boolean) {
  const counts = Object.fromEntries(movementClasses.map((key) => [key, 0])) as Record<typeof movementClasses[number], number>;
  let knownCost = 0n;
  let applicableCost = 0n;
  let deadStockCost = 0n;
  let neverSoldCost = 0n;
  let unpricedRows = 0;
  let inconsistentRows = 0;
  let incompleteSalesRows = 0;
  for (const { classification, metrics, fact } of rows) {
    counts[classification]++;
    knownCost += metrics.knownCost;
    applicableCost += metrics.availableCost;
    if (classification === "dead_stock") deadStockCost += metrics.availableCost;
    if (classification === "never_sold") neverSoldCost += metrics.availableCost;
    if (metrics.unpricedQuantity > 1e-8) unpricedRows++;
    if (metrics.mismatched) inconsistentRows++;
    if (fact.uncertainSales) incompleteSalesRows++;
  }
  return {
    ...scope,
    variantLocationCount: rows.length,
    movementCounts: counts,
    dataQuality: { unpricedRows, inconsistentRows, incompleteSalesRows },
    valuation: includeCost ? {
      knownInventoryCost: formatCost(knownCost),
      applicableKnownCost: formatCost(applicableCost),
      deadStockCapital: formatCost(deadStockCost),
      deadStockCapitalPercentage: costPercentage(deadStockCost, applicableCost),
      neverSoldCapital: formatCost(neverSoldCost),
      pricedStockRows: rows.filter(({ metrics }) => (metrics.onHand ?? 0) > 0 && metrics.unpricedQuantity <= 1e-8).length,
      stockedRows: rows.filter(({ metrics }) => (metrics.onHand ?? 0) > 0).length,
      reservedCostMethod: "proportional_sellable_layer_cost",
    } : null,
  };
}

export function healthVariant({ rows, scope }: LoadedHealth, variantId: number, includeCost: boolean) {
  const locations = rows.filter(({ fact }) => fact.variantId === variantId).sort((a, b) => a.fact.locationId - b.fact.locationId);
  if (!locations.length) throw new NotFoundError("Variant inventory not found in the selected locations.");
  const { productId, productName, variantName, sku, barcode, categoryId, categoryName, brandName, unitId, unitLabel,
    sellingPrice, soldByWeight } = locations[0]!.fact;
  return {
    ...scope, variantId, productId, productName, variantName, sku, barcode, categoryId, categoryName, brandName, unitId, unitLabel,
    sellingPrice, soldByWeight,
    locations: locations.map(({ fact, metrics, classification, reason }) => ({
      locationId: fact.locationId,
      locationName: fact.locationName,
      clearanceEligible: metrics.available > 1e-8 && !metrics.mismatched && !fact.assembledOnSale &&
        (fact.productType === null || fact.productType === "physical") &&
        fact.productStatus !== "inactive" && fact.variantStatus !== "inactive",
      classification, reason,
      rules: {
        slowDays: fact.slowDays, atRiskDays: fact.atRiskDays, deadDays: fact.deadDays,
        newDays: fact.newDays, neverSoldDays: fact.neverSoldDays, lookbackDays: fact.lookbackDays,
      },
      onHand: metrics.onHand, expired: metrics.expired, reserved: metrics.reserved,
      onlineReserved: metrics.onlineReserved, cardReserved: metrics.cardReserved, transferReserved: metrics.transferReserved, available: metrics.available,
      lastSoldAt: fact.lastSaleAt?.toISOString() ?? null, daysSinceLastSale: metrics.daysSinceLastSale,
      netSalesQuantity: metrics.netSalesQuantity, observationDays: metrics.observationDays,
      averageDailySales: metrics.velocity, coverageDays: metrics.coverageDays,
      dataQuality: { stockMismatch: metrics.mismatched, incompleteSales: fact.uncertainSales, unpricedQuantity: metrics.unpricedQuantity },
      valuation: includeCost ? {
        knownInventoryCost: formatCost(metrics.knownCost),
        applicableKnownCost: formatCost(metrics.availableCost),
        deadStockCapital: formatCost(classification === "dead_stock" ? metrics.availableCost : 0n),
      } : null,
    })),
  };
}

/** Adapter for the existing report's custom window and single row per variant.
 * Its legacy view includes variants with no retained sale immediately. */
export function legacyDeadStockRows({ rows }: LoadedHealth, days: number) {
  type Fact = LoadedHealth["rows"][number]["fact"];
  const matching = new Map<number, { fact: Fact; currentStock: number; cost: bigint; daysSinceLastSale: number | null }>();
  for (const { fact, metrics } of rows) {
    if (metrics.available <= 1e-8 || fact.uncertainSales ||
        (metrics.daysSinceLastSale !== null && metrics.daysSinceLastSale < days)) continue;
    const existing = matching.get(fact.variantId);
    if (!existing) {
      matching.set(fact.variantId, { fact, currentStock: metrics.available, cost: metrics.availableCost, daysSinceLastSale: metrics.daysSinceLastSale });
      continue;
    }
    existing.currentStock += metrics.available;
    existing.cost += metrics.availableCost;
    if (fact.lastSaleAt && (!existing.fact.lastSaleAt || fact.lastSaleAt > existing.fact.lastSaleAt)) {
      existing.fact = fact;
      existing.daysSinceLastSale = metrics.daysSinceLastSale;
    }
  }
  return [...matching.values()]
    .sort((a, b) => a.cost === b.cost ? a.fact.variantId - b.fact.variantId : a.cost > b.cost ? -1 : 1)
    .map(({ fact, currentStock, cost, daysSinceLastSale }) => ({
      variantId: fact.variantId, productId: fact.productId, productName: fact.productName,
      variantOptions: fact.variantOptions, variantName: fact.variantName, sku: fact.sku,
      currentStock, stockValue: Number(formatCost(cost)),
      lastSoldAt: fact.lastSaleAt?.toISOString() ?? null, daysSinceLastSale, daysOnShelf: null,
    }));
}
