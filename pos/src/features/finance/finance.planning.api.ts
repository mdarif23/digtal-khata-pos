import api from "@/api/axios";
import type { CashRisk, CashRiskSettings } from "./finance.cashRisk.api";

export type PlanningKind = "purchase" | "reinvestment" | "withdrawal";
export type Payment = { date: string; amount: string };
export type LabeledPayment = Payment & { label: string };
export type PlanOption = { name: string; payments: Payment[] };
export type ClearancePlan = {
  variantId: number; locationId: number; quantity: number; unitPrice: string; saleDate: string; collectionDate: string; collectedPercent: number;
};
export type PlanningRequest = {
  horizon: CashRiskSettings["horizon"]; kind: PlanningKind; currency?: string; options?: PlanOption[];
  knownPayments?: LabeledPayment[]; benefits?: LabeledPayment[]; clearance?: ClearancePlan;
};
export type PlanningDay = {
  date: string; inflow: string; outflow: string; committed: string; payment: string; proceeds: string;
  recordedClose: string; availableClose: string; capacityFromDate: string | null;
  shortage: boolean; reserveBreach: boolean;
};
export type Impact = {
  status: "within_model" | "breach" | "outside_horizon" | "unavailable";
  firstShortage: string | null; firstReserveBreach: string | null; fundingGap: string | null;
  closingAvailable: string | null; minimumLiquidity: string | null; immediatePayment: string;
  futurePayment: string; totalPayment: string; paymentsOutside: string; proceedsOutside: string; daily: PlanningDay[];
};
export type Commitment = LabeledPayment & { id: string; basis: string };
export type PlanningPreview = {
  origin: string; to: string; cutoffAt: string; currency: string;
  confidence: CashRisk["confidence"]; available: string | null; reserveTarget: string | null; immediateCapacity: string | null;
  baseline: Impact; commitments: Commitment[]; commitmentCount: number;
  options: (Impact & { name: string; costDifference: string; obligationsOnRiskDates: (LabeledPayment & { id: string })[]; withPotentialBenefits: Impact | null })[];
  growth: { periodStart: string; netProfit: string | null; retainedEarnings: string | null;
    owner: { contributed: string; returned: string; distributed: string; position: string } };
  recovery: { quote: { variantName: string; locationName: string; quantity: number; costReleased: number | null; revenue: number; tax: number;
    cashProceeds: number; grossProfit: number | null; checkoutApprovalRequired: boolean };
    saleDate: string; collectionDate: string; collectedPercent: number; expectedCash: string; cashForPlanning: string; impact: Impact } | null;
};
export type StockPlanning = {
  currency: string; location: { id: number; name: string }; reorderCount: number;
  suggestions: { variantId: number; product: string; variant: string | null; sku: string | null; available: number; supplier: string | null;
    incoming: number; forecastQuantity: number | null; reorderQuantity: number | null; estimatedCost: string | null; orderBy: string | null;
    forecastConfidence: string | null; projectedDemand: number | null; recommendationStatus: string | null;
    stockout: { date: string; daysRemaining: number; timing: "current" | "projected" } | null }[];
  recovery: { variantId: number; product: string; variant: string; sku: string | null; classification: string; reason: string;
    available: number; unitLabel: string | null; carryingValue: string | null }[];
};

export async function previewPlanning(input: PlanningRequest) {
  return (await api.post<PlanningPreview>("/finance/planning/preview", input)).data;
}

export async function fetchPlanningStock(locationId: number, search: string) {
  return (await api.get<StockPlanning>("/finance/planning/stock", { params: { locationId, ...(search && { search }) } })).data;
}
