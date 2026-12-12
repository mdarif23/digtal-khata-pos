import api from "@/api/axios";

const root = "/procurement/intelligence";
export type Period = { from: string; to: string; today: string; currency: string };
export type DateFilter = { from?: string; to?: string };
export type Spend = {
  netPurchases: string; orders: number; excludedCurrencyOrders: number;
  monthly: { month: string; amount: string }[];
  suppliers: { id: number; name: string; amount: string; orders: number; share: number | null }[];
};
export type Dashboard = {
  period: Period; spend: Spend;
  branch: {
    activeSuppliers: number; preferredSuppliers: number; highRiskSuppliers: number; openIssues: number | null;
    issueMonths: { month: string; opened: number; closed: number }[] | null;
    trackedReceipts: number; inspectedReceipts: number; verifiedInspected: number; supplierDefects: number; defectRate: number | null;
    expiring: { requestId: number; supplierId: number; name: string; validThrough: string }[];
    scores: { supplierId: number; name: string; capturedOn: string; score: number | null; confidence: string; from: string; to: string }[];
  };
  delivery: {
    eligibleCompleted: number; onTimeRate: number | null; otifRate: number | null; sampleLimited: boolean;
    ordersInPeriod: number; overdueOpen: number; overdue: { purchaseId: number; purchaseOrderNumber: string; promisedDate: string | null }[];
  };
  payables: { outstanding: number; overdue: number; ordered: number; buckets: { bucket: string; amount: string; orders: number }[] } | null;
};
export type BasketInput = { currentSupplierId: number; requiredBy: string | null; lines: { variantId: number; quantity: number }[] };
export type Opportunities = {
  currency: string; today: string; currentSupplierId: number;
  variants: { variantId: number; name: string; sku: string }[];
  suppliers: {
    supplierId: number; supplierName: string; issues: string[]; landed: number | null; freight: number | null;
    validThrough: string | null; deliveryDays: number | null; saving: number | null;
    consolidation: { separate: number; combined: number; saving: number } | null;
    commercial: { paymentDays: number | null; scoreDate: string | null; qualityScore: number | null; eligibleDeliveryOrders: number | null; onTime: number | null } | null;
    lines: { variantId: number; quantity: number; unitName: string | null; quotedUnitPrice: number | null;
      enteredQuantity: number | null; tierMinimum: number | null; availabilityCheckedOn: string | null }[];
  }[];
};
export type Negotiation = {
  period: Period; supplierName: string; supplierId: number; spend: Spend;
  scenario: { reductionPercent: number; savings: string };
  delivery: { eligibleCompleted: number; onTimeRate: number | null; otifRate: number | null; overdueOpen: number };
  quality: { receipts: number; reviewedReceipts: number; meanVariantDefectRate: number | null };
  finance: { balances: { currency: string | null; outstanding: number; paid: number; creditBalance: number }[] } | null;
  scores: { day: string; score: number | null; delivery: number | null; quality: number | null }[];
  variants: { variantId: number; name: string; sku: string; quantity: number; returns: number; unitPrice: string | null;
    rejected: number; dated: number; shelfDays: number | null; shortDated: number; expiredOnArrival: number }[];
};
export type SavingsStatus = "realized" | "pending" | "review";
export type SavingsCategory = "supplier_switch" | "negotiated_price" | "transportation" | "other_acquisition";
export type SavingsFilter = DateFilter & { supplierId?: number; status?: SavingsStatus; page?: number };
export type Savings = {
  period: Period; summary: { total: number; realized: string; approved: string; realizedLines: number };
  rows: {
    id: number; purchaseId: number; supplierId: number; baselineSupplierId: number; variantId: number; quantity: string;
    approvedAt: string; category: SavingsCategory; currency: string; status: SavingsStatus; state: string; methodology: string;
    evidence: { sourceOrder: string; targetOrder: string; sourceSupplierName: string; targetSupplierName: string; variantName: string; sourceReceivedOn: string };
    baseline: string; planned: string; approvedSavings: string; actual: string | null; realized: string | null;
  }[]; page: number; limit: number;
};
type OrderEvidence = {
  purchaseId: number; itemId: number; supplierId: number; supplierName: string; variantId: number; variantName: string;
  orderNumber: string; quantity: string; currency: string; amount: string | null; plannedAmount: string;
  receivedOn: string | null; state: string;
};
export type BaselineOptions = { target: OrderEvidence; eligible: boolean; existingId: number | null; options: OrderEvidence[] };
export type BaselineInput = { purchaseId: number; sourceItemId: number; plannedAmount: string; baselineAmount: string; category: SavingsCategory; reason: string; approve: true };

async function get<T>(path: string, params?: object): Promise<T> {
  return (await api.get<{ data: T }>(`${root}${path}`, { params })).data.data;
}
async function post<T>(path: string, body: object): Promise<T> {
  return (await api.post<{ data: T }>(`${root}${path}`, body)).data.data;
}

export const intelligenceApi = {
  dashboard: (params: DateFilter) => get<Dashboard>("/dashboard", params),
  negotiation: (supplierId: number, params: DateFilter & { percent: number }) => get<Negotiation>(`/negotiation/${supplierId}`, params),
  opportunities: (input: BasketInput) => post<Opportunities>("/opportunities", input),
  notify: (basket: BasketInput, threshold: number) => post<{ created: boolean }>("/opportunities/notify", { basket, threshold }),
  savings: (params: SavingsFilter) => get<Savings>("/savings", params),
  baselineOptions: (purchaseId: number) => get<BaselineOptions>(`/savings/options/${purchaseId}`),
  approveBaseline: (input: BaselineInput) => post<{ id: number; replayed: boolean }>("/savings/approve", input),
  async downloadSavings(params: SavingsFilter) {
    const { data } = await api.get<Blob>(`${root}/savings.csv`, { params, responseType: "blob" });
    const url = URL.createObjectURL(data);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `procurement-savings-page-${params.page ?? 1}.csv`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
