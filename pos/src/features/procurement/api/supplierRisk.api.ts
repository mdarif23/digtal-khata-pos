import api from "@/api/axios";

export const supplierProcurementPath = (supplierId: number) => `/procurement/suppliers/${supplierId}`;
export type FinanceSummary = {
  currency: string; today: string;
  balances: { currency: string | null; gross: number; net: number; returns: number; cancelled: number; paid: number;
    appliedAdvance: number; outstanding: number; creditBalance: number; ledgerBalance: number; orderedOutstanding: number; disputed: number }[];
  advances: { currency: string | null; paid: number; unapplied: number }[];
  aging: { bucket: string; amount: number; count: number }[];
  orders: { purchaseId: number; orderNumber: string; invoiceNumber: string | null; dueDate: string | null; amount: number; agingGap: string | null }[];
  attributedGeneralLedger: number | null;
  paymentTiming: { averageDays: number | null; count: number };
  terms: { paymentTermDays: number | null; advancePaymentPercent: number | null };
  credit: { currency: string; limitCurrency: string | null; limit: number | null; exposure: number; uncertain: number;
    pendingOrders: number; otherCurrencyOrders: number; available: number | null; utilization: number | null; aboveLimit: number | null } | null;
};
export type RiskSettings = { enabled: boolean; concentrationPercent: number; creditWarningPercent: number };
export type RiskPeriod = { from?: string | undefined; to?: string | undefined };
export type SupplierRiskReport = {
  currency: string; period: { from: string; to: string; today: string }; policy: RiskSettings;
  risks: { code: string; kind: string; severity: string; title: string; value: number; threshold: number;
    unit: "percent" | "orders" | "variants" | "issues" | "currency"; confidence: "preliminary" | "established"; basis: string; action: string; evidenceIds: number[] }[];
  dependency: {
    spend: { supplierSpend: number; totalSpend: number; share: number | null; topShare: number | null; topThreeShare: number | null;
      sampleOrders: number; supplierOrders: number; excludedCurrencyOrders: number };
    trackedVariants: number; soleSourceVariants: number; unverifiedBackupVariants: number;
    variants: { variantId: number; name: string; sku: string; critical: boolean; activeSources: number; verifiedBackups: number;
      focalEligible: boolean; leadTimeDays: number | null;
      backups: { supplierId: number; name: string; availability: string; verified: boolean; checkedOn: string | null }[] }[];
  };
};

export async function getSupplierFinances(supplierId: number) {
  return (await api.get<{ data: FinanceSummary }>(`${supplierProcurementPath(supplierId)}/finance`)).data.data;
}
export async function updateCreditLimit(supplierId: number, amount: number | null, reason: string) {
  await api.put(`${supplierProcurementPath(supplierId)}/credit-limit`, { amount, reason });
}
export async function getSupplierRisk(supplierId: number, period: RiskPeriod) {
  return (await api.get<{ data: SupplierRiskReport }>(`${supplierProcurementPath(supplierId)}/risk`, { params: period })).data.data;
}
export async function updateRiskSettings(supplierId: number, input: RiskSettings) {
  await api.put(`${supplierProcurementPath(supplierId)}/risk/settings`, input);
}
export async function runSupplierRiskCheck(supplierId: number) {
  return (await api.post<{ data: { created: number } }>(`${supplierProcurementPath(supplierId)}/risk/check`)).data.data;
}
