import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "../../../db/schema/index.js";
import { inventoryBatches } from "../../../db/schema/inventoryBatches.js";
import { serialNumbers } from "../../../db/schema/serialNumbers.js";

type BatchPolicy = Pick<typeof import("../../inventory/batchAvailability.js"), "layerAvailability"> &
  Pick<typeof import("../../inventory/batchExpiry.js"), "batchSaleEligible" | "businessExpiryDateSql" | "expiryPolicyField">;

// GET /variants/:variantId/serials
export async function readAvailableSerials(
  businessId: number,
  locationId: number,
  variantId: number,
) {
  const rows = await db
    .select({ serialNumber: serialNumbers.serialNumber })
    .from(serialNumbers)
    .where(
      and(
        eq(serialNumbers.variantId, variantId),
        eq(serialNumbers.businessId, businessId),
        // Match checkout consumption. Legacy rows without an assigned branch
        // cannot be treated as stock at the active register.
        eq(serialNumbers.locationId, locationId),
        eq(serialNumbers.status, "in_stock"),
      ),
    )
    .orderBy(asc(serialNumbers.id));
  return rows.map((r) => r.serialNumber);
}

/** Location-scoped, eligible layers in checkout allocation order. */
export async function readAvailableBatches(
  policy: BatchPolicy,
  businessId: number,
  locationId: number,
  variantId: number,
): Promise<
  {
    id: number;
    batchNumber: string;
    quantityRemaining: number;
    requiresConnectedCheckout: boolean;
    sellableUntil: number | null;
    expiryDate: string | null;
    expiryStatus: "valid" | "expiring_soon" | "expired" | "no_expiry";
  }[]
> {
  const rows = await readBatchSnapshots(policy, businessId, locationId, [variantId]);
  return rows.map(({ variantId: _variant, ...row }) => row);
}

export async function readBatchSnapshots(
  { layerAvailability, batchSaleEligible, businessExpiryDateSql, expiryPolicyField }: BatchPolicy,
  businessId: number,
  locationId: number,
  variantIds: number[],
) {
  // Correlate policies to the outer batch, including when the policy uses its own variant alias.
  const variantId = sql`inventory_batches.variant_id`;
  const today = businessExpiryDateSql(businessId);
  const freeQuantity = layerAvailability(businessId);
  const rows = await db
    .select({
      variantId: inventoryBatches.variantId,
      id: inventoryBatches.id,
      batchNumber: inventoryBatches.batchNumber,
      scanCode: inventoryBatches.scanCode,
      quantityRemaining: freeQuantity,
      markdown: sql<{ id: number; price: number } | null>`(SELECT jsonb_build_object('id',m.id,'price',m.offer_price)
        FROM inventory_batch_markdowns m JOIN product_variants v ON v.business_id=m.business_id AND v.id=${variantId}
        WHERE m.business_id=${businessId} AND m.batch_id=inventory_batches.id AND m.state='approved'
          AND m.list_price=v.selling_price AND ${today} BETWEEN m.starts_on AND m.ends_on LIMIT 1)`,
      requiresConnectedCheckout: sql<boolean>`COALESCE(${expiryPolicyField(businessId, variantId, "require_exact_batch")}, false)`,
      sellableUntil: sql<number | null>`(SELECT EXTRACT(epoch FROM (
        (${inventoryBatches.expiryDate} + 1 - COALESCE(${expiryPolicyField(businessId, variantId, "min_sale_days")}, 0))
          ::timestamp AT TIME ZONE biz.timezone
        ))::float8 * 1000 FROM businesses biz WHERE biz.id = ${businessId})`,
      expiryDate: sql<string | null>`${inventoryBatches.expiryDate}::text`,
      daysRemaining: sql<number | null>`${inventoryBatches.expiryDate} - ${today}`,
    })
    .from(inventoryBatches)
    .where(
      and(
        eq(inventoryBatches.businessId, businessId),
        inArray(inventoryBatches.variantId, variantIds),
        eq(inventoryBatches.locationId, locationId),
        gt(inventoryBatches.quantityRemaining, 0),
        sql`(${freeQuantity}) > 0`,
        batchSaleEligible(businessId, variantId, sql`${inventoryBatches.expiryDate}`),
      ),
    )
    .orderBy(
      sql`inventory_batches.expiry_date ASC NULLS LAST`,
      asc(inventoryBatches.id),
    );
  return rows.map(({ daysRemaining, ...row }) => ({
    ...row,
    expiryStatus: daysRemaining === null ? "no_expiry" as const : daysRemaining <= 30 ? "expiring_soon" as const : "valid" as const,
  }));
}
