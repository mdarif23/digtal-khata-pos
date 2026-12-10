import api from "@/api/axios";

type Envelope<T> = { data: T };
export type Classification = "star" | "traffic_driver" | "hidden_gem" | "underperformer";
type Metrics = { quantity: number; revenue: number; cogs: number; grossProfit: number; margin: number | null; discounts: number };
export type ProfitRow = Metrics & {
  variantId: number; name: string; sku: string; sellingPrice: number; classification: Classification;
  category: string; brand: string;
};
type Breakdown = { name: string; revenue: number; grossProfit: number; cogs?: number; contribution?: number };
export type PricingDashboard = {
  totals: Metrics & {
    contribution: number; belowTarget: number; lossVariants: number; pendingProposals: number | null; scheduledChanges: number | null;
  };
  matrix: { classification: Classification; count: number; grossProfit: number }[];
  series: { day: string; grossProfit: number; revenue: number; margin: number | null; discounts: number }[];
  channels: Breakdown[];
  categories: Breakdown[];
  brands: Breakdown[];
  rows: ProfitRow[];
  totalRows: number;
  thresholds: { highVolume: number; targetMargin: number };
  period: { start: string; end: string };
};
export type PricingSuggestion = {
  variantId: number; name: string; sku: string; currentPrice: number; cost: number;
  costBasis: "supplier_landed" | "sellable_on_hand"; inclusiveVat: number;
  onHandMargin: number | null; replacementMargin: number | null;
  previousMargin: number | null; margin: number | null; suggestedPrice: number | null;
  expectedMargin: number | null; impactPerUnit: number | null; costChangePercent: number | null;
  purchaseCostChangePercent: number | null;
  priceChangePercent: number | null;
  reason: "below_cost" | "below_target" | "supplier_increase" | "supplier_decrease";
  forecastAssumptions: {
    horizonDays: number;
    units: number | null;
    confidence: string;
    stockout: { date: string } | null;
    scheduledIncomingUnits: number | null;
    inventoryReview: string | null;
  } | null;
  supplierChange: {
    supplierId: number; supplierName: string; purchaseId: number; previousPurchaseId: number | null;
    purchaseCost: number; previousPurchaseCost: number | null; landedCost: number; previousLandedCost: number | null;
  } | null;
};
export type PricingRecommendations = {
  targetMargin: number; total: number; belowCost: number; supplierIncreases: number; missingCost: number;
  rows: PricingSuggestion[];
};
export type ScenarioInput = {
  currentPrice: number; proposedPrice: number; unitCost: number; expectedQuantity: number;
  demandChangePercent: number; discountPercent: number; vatPercent: number;
  taxTreatment: "exclusive" | "inclusive"; fixedSellingCost: number; sellingFeePercent: number;
  quantityIncrement: "unit" | "fractional";
};
export type ScenarioMetrics = {
  quantity: number; netUnitRevenue: number; netRevenue: number; grossProfitPerUnit: number;
  grossMargin: number | null; grossProfit: number; contributionPerUnit: number;
  contributionMargin: number | null; contribution: number;
};
type ScenarioResult = { current: ScenarioMetrics; proposed: ScenarioMetrics; requiredQuantity: number | null };

export async function getProfitabilityApi(params: Record<string, string | number | undefined>) {
  return (await api.get<Envelope<PricingDashboard>>("/pricing/intelligence/profitability", { params })).data.data;
}

export async function getRecommendationsApi(targetMargin?: number) {
  return (await api.get<Envelope<PricingRecommendations>>("/pricing/intelligence/recommendations", { params: { targetMargin } })).data.data;
}

export async function simulatePricingApi(input: ScenarioInput) {
  return (await api.post<Envelope<ScenarioResult>>("/pricing/intelligence/simulate", input)).data.data;
}
