import api from "@/api/axios";
import type { LocationScope } from "./inventoryHealth.api";

export const actionTypes = ["clearance", "reduce_purchasing", "supplier_return"] as const;
export const actionStatuses = ["open", "under_review", "in_progress", "completed", "dismissed", "snoozed"] as const;
export const actionStatusFilters = ["active", "all", ...actionStatuses] as const;
export type ActionType = typeof actionTypes[number];
export type ActionStatus = typeof actionStatuses[number];

export const actionLabels: Record<ActionType, string> = {
  clearance: "Review clearance", reduce_purchasing: "Reduce purchasing", supplier_return: "Review supplier return",
};
export const actionStatusLabels: Record<ActionStatus, string> = {
  open: "Open", under_review: "Under review", in_progress: "In progress", completed: "Completed", dismissed: "Dismissed", snoozed: "Snoozed",
};

export interface ActionFilters {
  locationId: LocationScope;
  type?: ActionType;
  status: typeof actionStatusFilters[number];
  page: number;
}

export interface ActionRow {
  key: string;
  locationId: number;
  variantId: number;
  type: ActionType;
  active: boolean;
  status: ActionStatus;
  revision: number;
  trackedAt: string | null;
  snoozedUntil: string | null;
  knownExposure: string | null;
  allowedStatuses: ActionStatus[];
  evidence: {
    variantName: string; locationName: string; sku: string; unitLabel: string | null; priority: "high" | "medium";
    reason: string; available: number; suggestedQuantity: number; daysSinceLastSale: number | null;
    onOrder?: number; inTransit?: number; targetQuantity?: number | null; supplierName?: string; purchaseNumber?: string;
  };
}

export interface ActionPage {
  rows: ActionRow[];
  currency: string;
  timezone: string;
  asOf: string;
  page: number;
  limit: number;
  total: number;
  canViewSupplier: boolean;
}

export interface ActionDetail extends ActionRow {
  canManage: boolean;
  currency: string;
  timezone: string;
  returnDraft?: { purchaseId: number; purchaseItemId: number; quantity: number } | null;
  supplierCreditEstimate: number | null;
  assigneeUserId: number | null;
  assignedTo: string | null;
  assignees: { id: number; name: string }[];
  before: number | null;
  history: {
    id: number; fromStatus: ActionStatus; toStatus: ActionStatus; actorName: string | null;
    createdAt: string; note: string | null; snoozedUntil: string | null;
    fromAssigneeName: string | null; toAssigneeName: string | null;
  }[];
}

export interface ActionChange {
  revision: number;
  status: ActionStatus;
  note?: string;
  assigneeUserId?: number | null;
  snoozedUntil?: string;
}

export interface ClearanceRequest {
  variantId: number;
  locationId: number;
  quantity: number;
  adjustment: { type: "price" | "fixed" | "percentage"; value: number };
  manualVatPercent?: number;
  sellingCosts?: { fixedTotal: number; feePercent: number };
}

export interface ClearanceQuote {
  listPrice: number;
  unitPrice: number;
  quantity: number;
  currency: string;
  revenue: number;
  tax: number;
  cashProceeds: number;
  costReleased: number | null;
  grossProfit: number | null;
  marginPercent: number | null;
  belowCost: boolean | null;
  belowMinimum: boolean;
  netUnitBreakEven: number | null;
  expectedRecovery: number | null;
  contribution: number | null;
  contributionNetUnitBreakEven: number | null;
  available: number;
  stockAgeDays: number | null;
  oldestDatedLotDays: number | null;
  daysUntilExpiry: number | null;
  daysSinceLastSale: number | null;
  dailySalesVelocity: number | null;
  nextExpiry: string | null;
  movement: { reason: string };
  checkoutApprovalRequired: boolean;
  serialEstimate: boolean;
  taxMethod: "configured_rules" | "manual_vat";
}

const root = "/inventory-health";

export async function getActions(filters: ActionFilters, signal: AbortSignal) {
  const response = await api.get<{ data: ActionPage }>(`${root}/recommendations`, { params: filters, signal });
  return response.data.data;
}

export async function getAction(key: string, before: number | null, signal: AbortSignal) {
  const response = await api.get<{ data: ActionDetail }>(`${root}/recommendations/${encodeURIComponent(key)}`, {
    params: before === null ? {} : { before }, signal,
  });
  return response.data.data;
}

export async function updateAction(key: string, patch: ActionChange) {
  const response = await api.patch<{ data: ActionRow }>(`${root}/recommendations/${encodeURIComponent(key)}`, patch);
  return response.data.data;
}

export async function previewClearance(input: ClearanceRequest) {
  const response = await api.post<{ data: ClearanceQuote }>(`${root}/pricing-simulation`, input);
  return response.data.data;
}
