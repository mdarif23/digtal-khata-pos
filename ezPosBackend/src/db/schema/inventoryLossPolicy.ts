export type InventoryLossThresholds = {
  recountQuantity?: number | undefined;
  approvalQuantity?: number | undefined;
  approvalCost?: number | undefined;
  cycleCountDays?: number | undefined;
};

export type InventoryLossPolicy = {
  defaults?: InventoryLossThresholds | undefined;
  locations?: Record<string, InventoryLossThresholds> | undefined;
  categories?: Record<string, InventoryLossThresholds> | undefined;
};
