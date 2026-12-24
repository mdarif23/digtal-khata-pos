import api from "@/api/axios";
import { supplierProcurementPath } from "./supplierRisk.api";

export const issueCategories = {
  late_delivery: "Late delivery", missing_quantity: "Missing quantity", incorrect_product: "Incorrect product",
  damaged_product: "Damaged product", manufacturing_defect: "Manufacturing defect", incorrect_invoice: "Incorrect invoice",
  price_discrepancy: "Price discrepancy", missing_credit: "Missing credit note", warranty_claim: "Warranty claim",
  payment_dispute: "Payment dispute", other: "Other",
} as const;
export const issueStatuses = {
  open: "Open", reported: "Reported to supplier", awaiting_response: "Awaiting response", in_review: "Under review",
  replacement_agreed: "Replacement agreed", credit_agreed: "Credit agreed", resolved: "Resolved", closed_without_resolution: "Closed without resolution",
} as const;
export const issueCauses = {
  undetermined: "Cause undetermined", supplier: "Supplier-caused", internal: "Internal error",
  shared: "Shared responsibility", external: "External cause",
} as const;
export const resolutions = {
  replacement: "Replacement goods", supplier_credit: "Supplier credit", supplier_refund: "Supplier refund",
  purchase_correction: "Purchase correction", write_off: "Authorized write-off", other: "Other agreed resolution",
} as const;
export const issueLinkLabels = {
  purchaseItemId: "Purchase line ID", receiptId: "Receipt ID", variantId: "Variant ID", batchId: "Batch ID",
  serialId: "Serial record ID", discrepancyId: "Discrepancy ID", invoiceId: "Supplier invoice ID", warrantyClaimId: "Warranty claim ID",
} as const;

export type IssueCategory = keyof typeof issueCategories;
export type IssueCause = keyof typeof issueCauses;
export type IssueStatus = keyof typeof issueStatuses;
export type IssueResolution = keyof typeof resolutions;
export type IssueLink = keyof typeof issueLinkLabels;
export type Assignee = { id: number; name: string };
export type Issue = {
  id: number; purchaseId: number | null; links: Partial<Record<IssueLink, number>>;
  category: IssueCategory; cause: IssueCause; title: string; evidence: string; quantity: number | null; estimatedExposure: number | null; currency: string;
  assignedUserId: number | null; targetDate: string | null; status: IssueStatus; nextStatuses: IssueStatus[]; version: number;
  resolution: IssueResolution | null; resolutionRefType: "purchase_return" | "receiving_record" | null; resolutionRefId: number | null;
  recoveredAmount: number | null; createdAt: string;
};
export type IssueList = {
  issues: Issue[]; hasNextPage: boolean; assignees: Assignee[];
  summary: { category: IssueCategory; cause: IssueCause; currency: string; open: number; overdue: number; resolved: number; closedUnresolved: number;
    resolvedHours: number; recovered: number; count: number }[];
};
type IssueEvent = { id: number; status: IssueStatus; cause: IssueCause; note: string; createdAt: string; assignedUserId: number | null; targetDate: string | null };
export type NewIssue = { requestId: string; category: IssueCategory; cause: IssueCause; title: string; evidence: string; purchaseNumber: string | null;
  links: Issue["links"]; quantity: number | null; estimatedExposure: number | null; assignedUserId: number | null; targetDate: string | null };
export type IssueTransition = { expectedVersion: number; status: IssueStatus; cause: IssueCause; note: string; assignedUserId: number | null; targetDate: string | null;
  resolution?: IssueResolution | undefined; reference?: { type: "purchase_return" | "receiving_record"; id: number } | undefined };

const path = (supplierId: number) => `${supplierProcurementPath(supplierId)}/issues`;
export async function listSupplierIssues(supplierId: number, page: number) {
  return (await api.get<{ data: IssueList }>(path(supplierId), { params: { page } })).data.data;
}
export async function createSupplierIssue(supplierId: number, input: NewIssue) {
  await api.post(path(supplierId), input);
}
export async function updateSupplierIssue(supplierId: number, id: number, input: IssueTransition) {
  await api.post(`${path(supplierId)}/${id}/events`, input);
}
export async function listSupplierIssueEvents(supplierId: number, id: number, page: number) {
  return (await api.get<{ data: { events: IssueEvent[]; hasNextPage: boolean } }>(`${path(supplierId)}/${id}/events`, { params: { page } })).data.data;
}
