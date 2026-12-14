import api from "../../api/axios.js";
import { useQuery } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";

export type AttributionMode = "selected_optional" | "selected_required" | "cashier" | "disabled";

export function useCommissionAttributionMode() {
  const businessId = useSessionStore((state) => state.businessId);
  return useQuery({
    queryKey: ["commission-attribution-mode", businessId],
    enabled: businessId !== null,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => (await api.get<{ data: AttributionMode }>("/commission/attribution-settings")).data.data,
  });
}

export interface CommissionRule {
  id: number;
  planId?: number | null;
  name: string;
  calcMethod: "percentage_of_sales" | "fixed_per_sale" | "percentage_of_profit" | "fixed_per_unit" | "percentage_of_contribution";
  rate: number;
  categoryId: number | null;
  productId: number | null;
  userId: number | null;
  isActive: boolean;
  reviewState: "draft" | "in_review" | "published" | "archived";
  effectiveOn: string | null;
  policy?: CommissionRulePolicy;
}

type CommissionRulePolicy = { maxAmount?: number; minMarginPercent?: number; minRevenue?: number; startsOn?: string;
  endsOn?: string; paidAtCheckout?: boolean; deferUntilPaid?: boolean; stack?: boolean; variantId?: number; locationId?: number; channel?: string;
  source?: "sale" | "due_collection"; brandId?: number; customerGroupId?: number; deferUntilDelivered?: boolean;
  monthlyLimit?: number; memberUserIds?: number[]; earnByInstallment?: boolean; clearanceActionId?: number;
  includeFulfillmentCosts?: boolean;
  customerOutcome?: "first_verified_purchase" | "repeat_purchase" | "reactivation" | "qualified_referral"; inactivityDays?: number };

export interface CommissionEntryRow {
  id: number;
  saleId: number;
  salespersonUserId: number;
  salespersonName: string;
  ruleName: string;
  calcMethod: string;
  baseAmount: string | null;
  amount: number;
  rate: number;
  shareBps: number | null;
  outstanding: string;
  settled: string;
  overpaid: string;
  legacyApproval?: boolean;
  reviewHeld?: boolean;
  status: "calculated" | "pending" | "approved" | "payable" | "paid" | "reversed";
  refundId: number | null;
  originalEntryId?: number | null;
  reason: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface CommissionTotals {
  pending: number;
  estimated: number;
  approved: number;
  paid: number;
  reversed: number;
  overpaid: number;
}

export interface SalesTargetRow {
  id: number;
  userId: number;
  userName: string;
  periodType: string;
  periodStart: string;
  periodEnd: string;
  targetAmount: string;
}

export type TargetMetric = "revenue" | "gross_profit" | "quantity" | "transactions" | "average_order_value" | "collections" | "customer_acquisition" | "customer_retention";
export const targetMetricLabels: Record<TargetMetric, string> = {
  revenue: "Net sales", gross_profit: "Gross profit", quantity: "Units sold", transactions: "Transactions",
  average_order_value: "Average order value", collections: "Due collections", customer_acquisition: "First-time customers", customer_retention: "Returning customers",
};
export type TargetScope = { memberUserIds?: number[]; branchWide?: boolean; locationId?: number; productId?: number; categoryId?: number; brandId?: number };

export interface TargetAchievement {
  id: number;
  userId: number;
  userName: string;
  targetAmount: number;
  actualAmount: number | null;
  achievementPercent: number | null;
  periodStart: string;
  periodEnd: string;
  periodType: string;
  metric: TargetMetric;
  scope: TargetScope;
  remainingAmount: number | null;
  elapsedDays: number;
  remainingDays: number;
  expectedProgress: number;
  requiredPerDay: number | null;
  projectedAmount: number | null;
}

export function displayTargetAmount(metric: TargetMetric, amount: number | null) {
  if (amount === null) return "Unavailable";
  return `${["revenue", "gross_profit", "average_order_value", "collections"].includes(metric) ? "৳" : ""}${amount.toLocaleString()}`;
}

export interface SalespersonPerformanceRow {
  userId: number;
  userName: string;
  salesCount: string;
  netSales: string;
  commissionEarned: string;
  grossProfit: string | null;
  discounts: string;
  refundedSales: string;
  units: string;
  averageOrderValue: string | null;
  grossMarginPercent: string | null;
  profitAfterCommission: string | null;
  commissionRevenuePercent: string | null;
  commissionGrossProfitPercent: string | null;
}

export async function listRulesApi(): Promise<CommissionRule[]> {
  const res = await api.get<{ success: boolean; data: CommissionRule[] }>(
    "/commission/rules",
  );
  return res.data.data;
}

export async function createRuleApi(input: {
  name: string;
  calcMethod: string;
  rate: number;
  userId: number | null;
  isActive: boolean;
  draft?: boolean;
  useBusinessDefaults?: boolean;
  productId?: number;
  categoryId?: number;
  policy?: CommissionRulePolicy;
}): Promise<CommissionRule> {
  const res = await api.post<{ success: boolean; data: CommissionRule }>(
    "/commission/rules",
    input,
  );
  return res.data.data;
}

export async function updateRuleApi(
  id: number,
  patch: { isActive?: boolean; rate?: number; name?: string; draft?: boolean; policy?: CommissionRulePolicy },
): Promise<void> {
  await api.patch(`/commission/rules/${id}`, patch);
}

export async function changeRulePublication(id: number, action: "submit" | "return" | "publish" | "archive") {
  await api.post(`/commission/rules/${id}/publication`, { action });
}

export async function listEntriesApi(filters: {
  status?: string;
}): Promise<{ rows: CommissionEntryRow[]; totals: CommissionTotals }> {
  const res = await api.get<{
    success: boolean;
    data: { rows: CommissionEntryRow[]; totals: CommissionTotals };
  }>("/commission/entries", {
    params: { ...(filters.status ? { status: filters.status } : {}) },
  });
  return res.data.data;
}

export async function transitionEntryApi(
  id: number,
  status: "approved" | "payable" | "paid" | "reversed",
  dueOn?: string,
): Promise<void> {
  await api.post(`/commission/entries/${id}/status`, {
    status,
    ...(dueOn ? { dueOn } : {}),
  });
}

export async function recordCommissionSettlement(id: number, input: {
  clientKey: string; amount: number; method: string; paymentAccountId: number; reference: string;
}) {
  return api.post(`/commission/entries/${id}/settlements`, input);
}

export async function getMyCommission(offset = 0) {
  const { data } = await api.get<{ data: { rows: CommissionEntryRow[]; totals: CommissionTotals } }>("/commission/me", {
    params: { offset },
  });
  return data.data;
}

export async function getMyTargets() {
  const { data } = await api.get<{ data: TargetAchievement[] }>("/commission/me/targets");
  return data.data;
}

export async function getMyPerformance(from: string, to: string) {
  const { data } = await api.get<{ data: SalespersonPerformanceRow[] }>("/commission/me/performance", { params: { from, to } });
  return data.data;
}

export async function downloadMyCommission(offset: number) {
  const { data } = await api.get<Blob>("/commission/me/statement", {
    params: { offset }, responseType: "blob",
  });
  const url = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = url;
  link.download = "commission-statement.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function listTargetsApi(): Promise<SalesTargetRow[]> {
  const res = await api.get<{ success: boolean; data: SalesTargetRow[] }>(
    "/targets",
  );
  return res.data.data;
}

export async function setTargetApi(input: {
  userId: number;
  periodType: string;
  periodStart: string;
  periodEnd: string;
  targetAmount: number;
  metric?: TargetMetric;
  scope?: TargetScope;
}): Promise<void> {
  await api.put("/targets", input);
}

export async function getAchievementsApi(): Promise<TargetAchievement[]> {
  const res = await api.get<{ success: boolean; data: TargetAchievement[] }>(
    "/targets/achievement",
  );
  return res.data.data;
}

export async function getPerformanceApi(
  from: string,
  to: string,
): Promise<SalespersonPerformanceRow[]> {
  const res = await api.get<{ success: boolean; data: SalespersonPerformanceRow[] }>(
    "/commission/performance",
    { params: { from, to } },
  );
  return res.data.data;
}
