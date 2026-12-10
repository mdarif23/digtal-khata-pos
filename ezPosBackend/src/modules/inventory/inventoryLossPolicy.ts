import { eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { posSettings } from "../../db/schema/posSettings.js";
import type { InventoryLossPolicy, InventoryLossThresholds } from "../../db/schema/inventoryLossPolicy.js";

export async function readInventoryLossPolicy(businessId: number, executor: Pick<typeof db, "select"> = db) {
  const [row] = await executor.select({ policy: posSettings.inventoryLossPolicy })
    .from(posSettings).where(eq(posSettings.businessId, businessId));
  return row?.policy ?? null;
}

export function inventoryLossThreshold(
  policy: InventoryLossPolicy | null, locationId: number, categoryId: number | null, key: keyof InventoryLossThresholds,
) {
  const limits = [policy?.defaults?.[key], policy?.locations?.[locationId]?.[key],
    categoryId === null ? undefined : policy?.categories?.[categoryId]?.[key]];
  return Math.min(...limits.filter((value): value is number => typeof value === "number"));
}
