export const recommendationTypes = ["clearance", "reduce_purchasing", "supplier_return"] as const;
export const actionStatuses = ["open", "under_review", "in_progress", "completed", "dismissed", "snoozed"] as const;
export type RecommendationType = typeof recommendationTypes[number];
export type ActionStatus = typeof actionStatuses[number];

const transitions: Record<ActionStatus, readonly ActionStatus[]> = {
  open: ["under_review", "in_progress", "completed", "dismissed", "snoozed"],
  under_review: ["open", "in_progress", "completed", "dismissed", "snoozed"],
  in_progress: ["under_review", "completed", "dismissed", "snoozed"],
  completed: ["open"],
  dismissed: ["open"],
  snoozed: ["open", "under_review", "in_progress", "dismissed", "snoozed"],
};

export function effectiveActionStatus(status: ActionStatus, snoozedUntil: Date | null, now: Date): ActionStatus {
  return status === "snoozed" && snoozedUntil !== null && snoozedUntil <= now ? "open" : status;
}

export function allowedActionStatuses(status: ActionStatus, active: boolean): ActionStatus[] {
  return transitions[status].filter((next) => active || next === "completed" || next === "dismissed");
}

export interface ActionIdentity {
  locationId: number;
  variantId: number;
  type: RecommendationType;
  sourceId: number;
}

export function actionKey({ locationId, variantId, type, sourceId }: ActionIdentity) {
  return `${locationId}:${variantId}:${type}:${sourceId}`;
}

export interface RecommendationEvidence {
  variantName: string;
  locationName: string;
  sku: string;
  unitLabel: string | null;
  priority: "high" | "medium";
  reason: string;
  available: number;
  suggestedQuantity: number;
  daysSinceLastSale: number | null;
  onOrder?: number;
  inTransit?: number;
  targetQuantity?: number | null;
  supplierName?: string;
  purchaseNumber?: string;
}
