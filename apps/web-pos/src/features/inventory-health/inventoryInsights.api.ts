import api from "@/api/axios";
import type { LocationScope } from "./inventoryHealth.api";

export const insightViews = ["aging", "overstock", "expiry", "abc", "score", "efficiency"] as const;
export type InsightView = typeof insightViews[number];
export type AbcBasis = "revenue" | "gross_profit" | "cogs";

export interface InsightFilters {
  view: InsightView;
  locationId: LocationScope;
  categoryId?: number;
  ageBreaks?: string;
  coverageDays: number;
  expiryDays: number;
  urgencyWeight?: number;
  periodDays: number;
  abcBasis: AbcBasis;
  abcLevel: "variant" | "product";
  abcA: number;
  abcB: number;
  annualTurns?: number;
  page: number;
}

interface InsightBase {
  asOf: string;
  timezone: string;
  currency: string;
  period: { from: string; to: string; days: number };
  categories: { id: number; name: string }[];
  coverageDays: number;
  expiryDays: number;
}

interface StockIdentity {
  variantId: number;
  variantName: string;
  locationId: number;
  locationName: string;
  unitLabel: string | null;
}

interface Paged<T> { rows: T[]; total: number; page: number; limit: number }

type Aging = InsightBase & Paged<StockIdentity & {
  knownQuantity: number; unknownQuantity: number; oldestDays: number | null; averageDays: number | null;
}> & { view: "aging"; buckets: { label: string; batches: number; knownCost: string | null }[]; rowsWithUnknownAge: number };

type Overstock = InsightBase & Paged<StockIdentity & {
  available: number; onOrder: number; inTransit: number; target: number | null; excess: number | null;
  projectedExcess: number | null; excessCost: string | null; inactivityReview: boolean;
}> & { view: "overstock"; unavailableRows: number };

type Expiry = InsightBase & Paged<StockIdentity & {
  id: number; batchNumber: string; quantity: number; expiryDate: string; days: number; unsold: number | null; knownCost: string | null;
  blocked: string | null; committed: number; free: number; quarantined: number; sellableDays: number;
  dailyDemand: number | null; expected: number | null; requiredDaily: number | null; coverageDays: number | null;
  onOrder: number; inTransit: number;
  projectedLoss: string | null; revenueAtRisk: string | null; riskScore: number | null; action: string;
  confidence: string; reasons: string[]; eligibleDays: number; stockoutDays: number;
}> & { view: "expiry"; urgencyWeight: number; expiredCost: string | null; expiringCost: string | null; unpricedBatches: number; transfersWithoutExpiry: number };

type Abc = InsightBase & Paged<{
  id: number; name: string; sku: string | null; hasStock: boolean; abc: "A" | "B" | "C" | "Unranked" | "Unavailable";
  contribution: string | null; share: number | null; cumulative: number | null;
}> & { view: "abc"; positiveTotal: string; abcLevel: "variant" | "product"; abcBasis: AbcBasis };

type Score = InsightBase & {
  view: "score"; score: number | null; measuredWeight: number;
  factors: { key: string; score: number | null; evidence: string; action: string; weight: number; coverage?: number | null }[];
};

type Efficiency = InsightBase & Paged<StockIdentity & { opening: number; additions: number; netUnits: number; rate: number }> & {
  view: "efficiency"; excludedRows: number; accounting: {
    reason: string | null;
    metrics: { opening: number; closing: number; average: number; cogs: number; grossProfit: number; turnover: number; dio: number | null; gmroi: number } | null;
  };
};

export type InsightData = Aging | Overstock | Expiry | Abc | Score | Efficiency;

export async function getInventoryInsights(filters: InsightFilters, signal: AbortSignal) {
  const { data } = await api.get<{ data: InsightData }>("/inventory-health/insights", { params: filters, signal });
  return data.data;
}
