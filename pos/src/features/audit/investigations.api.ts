import api from "@/api/axios";

export const investigationPermissions = ["audit.view", "loss_prevention.case_view"];
export const caseCategories = ["cash_shortage", "inventory_shrinkage", "damage", "expiry", "payment_discrepancy", "supplier_discrepancy",
  "customer_credit_loss", "unauthorized_discount", "refund_loss", "delivery_loss", "other"] as const;
export const caseOutcomes = ["operational_error", "counting_error", "accounting_discrepancy", "authorized_exception", "policy_violation",
  "confirmed_fraud", "insufficient_evidence", "false_positive", "other"] as const;
export const casePriorities = ["low", "normal", "high", "critical"] as const;
export const sourceTypes = {
  sale: "Sale receipt", sale_payment: "Sale payment", refund: "Refund", supplier_invoice: "Supplier invoice", stock_count: "Stock count",
  register_reconciliation: "Register reconciliation", inventory_movement: "Inventory movement", receivable_write_off: "Receivable write-off",
  transaction_audit: "Transaction audit event",
} as const;

export type CaseRow = {
  id: number; title: string; locationId: number | null; incidentDate: string; category: string; priority: string;
  status: "open" | "under_review" | "escalated" | "closed"; outcome: string | null; reviewerUserId: number | null;
  potentialExposure: string | null; preventedExposure: string | null;
};
export type Totals = { confirmedLoss: string; recovered: string; netConfirmedLoss: string };
export type CaseReport = {
  summary: Totals & { incidents: number; potentialExposure: string; preventedExposure: string };
  rows: (CaseRow & Totals)[]; hasNext: boolean;
};
export type CaseDetail = CaseRow & {
  version: number; description: string; createdAt: string;
  timeline: { id: number; kind: string; body: string; actorUserId: number; previousId: number | null; createdAt: string }[];
  financials: { id: number; kind: string; amount: string; effectiveDate: string; originalAmountId: number | null }[];
  audit: { id: number; action: string; actorUserId: number | null; createdAt: string; metadata: Record<string, unknown> }[];
};
export type CaseLinks = {
  alerts: { alertId: number; rule: string }[];
  sources: { id: number; sourceId: number; sourceType: keyof typeof sourceTypes; reference: string | null; stockAdjustment: boolean;
    cashRecovery: boolean; journal: { id: number; status: string } | null }[];
};
export type CaseFile = { id: number; fileName: string; contentType: string; bytes: number; registeredAt: string };
export const casesApi = "/loss-prevention/cases";
export const casePath = (id: number) => `${casesApi}/${id}`;
export const caseLabel = (value: string) => value.split("_").join(" ").replace(/^./, (first) => first.toUpperCase());
export const caseSelect = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";

export async function caseGet<T>(path: string, params?: Record<string, string | number>) {
  return (await api.get<{ data: T }>(path, { params })).data.data;
}

export async function casePost<T = unknown>(path: string, input?: Record<string, unknown>) {
  return (await api.post<{ data: T }>(path, input)).data.data;
}

export async function exportCases(filters: Record<string, string>) {
  const { data } = await api.get<Blob>(`${casesApi}/export`, { params: filters, responseType: "blob" });
  const blob = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = blob;
  link.download = "loss-prevention-cases.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(blob), 1_000);
}
