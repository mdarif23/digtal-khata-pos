import api from "@/api/axios";

export const scoreLabels = {
  pricing: "Pricing", delivery: "Delivery", quality: "Quality", fulfillment: "Fulfillment", commercial: "Commercial terms",
} as const;
export type ScoreDimension = keyof typeof scoreLabels;
export type ScoreSettings = {
  revision: number;
  weights: Record<ScoreDimension, number>;
  lateToleranceDays: number;
  targetPaymentDays: number;
  targetAdvancePercent: number;
};
type Scorecard = {
  score: number | null;
  coverage: number;
  confidence: "insufficient" | "preliminary" | "established";
  classification: "excellent" | "good" | "acceptable" | "improve" | "review" | null;
  dimensions: {
    key: ScoreDimension; score: number | null; samples: number; minimum: number; basis: string;
    weight: number; usable: boolean; effectiveWeight: number; contribution: number | null;
  }[];
};
export type LeadTimes = {
  samples: number; mean: number | null; median: number | null; min: number | null; max: number | null;
  recent: number | null; standardDeviation: number | null; conservativeDays: number | null;
};
export type PerformanceReport = {
  rulesVersion: number;
  period: { today: string; from: string; to: string };
  settings: ScoreSettings;
  delivery: {
    ordersInPeriod: number; confirmedBaselineOrders: number; incompleteEvidenceOrders: number;
    missingIssueOrders: number; buyerAdjustedOrders: number; closedWithoutDelivery: number; overdueOpen: number; eligibleCompleted: number;
    onTimeFirst: number; onTimeFull: number; otif: number; firstOnTimeRate: number | null; onTimeRate: number | null; otifRate: number | null;
    fulfillmentSamples: number; inFull: number; inFullRate: number | null; meanFillRate: number | null;
    leadTime: { first: LeadTimes; full: LeadTimes; afterAcceptance: LeadTimes };
    recentOrders: {
      purchaseId: number; purchaseOrderNumber: string; issueDay: string | null; acceptanceDay: string | null;
      originalPromise: string | null; revisedPromise: string | null; revisionCause: string | null;
      firstDay: string | null; lastDay: string | null; fullPhysicalDay: string | null; fullAcceptedDay: string | null;
      confirmed: boolean; consistent: boolean; closed: boolean; overdue: boolean; deliveryEligible: boolean;
      otif: boolean; revisedOtif: boolean | null; fillRate: number | null;
      estimatedFullDay: string | null; conservativeFullDay: string | null;
      lines: { purchaseItemId: number; name: string; sku: string; unit: string | null; ordered: number;
        eligibleOrdered: number; delivered: number; accepted: number; rejected: number; cancelled: number; outstanding: number; overDelivered: number; fillRate: number | null }[];
    }[];
  };
  quality: {
    receipts: number; reviewedReceipts: number; attributableReceipts: number; receiptCoverage: number | null; attributionCoverage: number | null;
    meanVariantDefectRate: number | null; variantCount: number;
    variants: { variantId: number; name: string; sku: string; unit: string | null; inspected: number; delivered: number; supplierDefects: number;
      otherDefects: number; unattributedDefects: number; inspectionCoverage: number | null; defectRate: number | null }[];
  };
  pricing: {
    samples: number; score: number | null; comparableGroups: number;
    variants: { variantId: number; sku: string; name: string; currency: string; supplierAverage: number; benchmark: number; samples: number; peers: number; score: number }[];
  };
  commercial: { paymentTermDays: number | null; advancePaymentPercent: number | null; paymentScore: number | null; advanceScore: number | null };
  score: Scorecard;
  snapshots: { id: number; periodFrom: string; periodTo: string; capturedOn: string; rulesVersion: number;
    settingsRevision: number; outdated: boolean; score: Scorecard }[];
};

export type PerformancePeriod = { from?: string | undefined; to?: string | undefined };
const path = (supplierId: number) => `/procurement/suppliers/${supplierId}/performance`;

export async function readSupplierPerformance(supplierId: number, period: PerformancePeriod) {
  return (await api.get<{ data: PerformanceReport }>(path(supplierId), { params: period })).data.data;
}

export async function captureSupplierScore(supplierId: number, period: PerformancePeriod) {
  return (await api.post<{ data: { id: number; replayed: boolean } }>(`${path(supplierId)}/snapshots`, period)).data.data;
}

export async function saveSupplierScoreSettings({ revision, ...settings }: ScoreSettings) {
  return (await api.put<{ data: ScoreSettings }>("/procurement/supplier-score-settings", { ...settings, expectedRevision: revision })).data.data;
}
