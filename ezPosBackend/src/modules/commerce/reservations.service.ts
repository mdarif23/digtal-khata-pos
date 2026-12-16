import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { channelInventoryAllocations } from "../../db/schema/channelInventoryAllocations.js";
import { integrations } from "../../db/schema/integrations.js";
import { inventoryReservations } from "../../db/schema/inventoryReservations.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { ConflictError } from "../../utils/handleError.js";
import { freeStock, stockTolerance } from "../inventory/stockAvailability.js";
import { totalReservedStockQuantity } from "../sales/posCardStockHolds.js";
import { readPolicy } from "../integrations/channelPolicy.js";
import { createHash } from "node:crypto";
import { readEligibleStock } from "../inventory/batchAvailability.js";

/**
 * Stock reservation engine (Phase 9.1).
 *
 * Active reservations contribute to inventory_stock.reserved_quantity.
 * Checkout locks stock rows in ID order before reading batch eligibility,
 * channel limits and competing order, card and transfer holds. Confirmation
 * and physical sales validate demand again under the same stock locks.
 */

export interface ReservationLineInput {
  variantId: number;
  quantity: number;
}

export interface CreatedReservation {
  reservationId: number;
  variantId: number;
  quantity: number;
  stockId: number;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Creates active reservations for the given lines and bumps
 * reserved_quantity. Caller must run inside a transaction; the stock rows
 * are locked FOR UPDATE so concurrent checkouts serialize.
 */
export async function createReservationsInTx(
  tx: Tx,
  input: {
    businessId: number;
    locationId: number;
    integrationId?: number | null;
    saleId?: number | null;
    lines: ReservationLineInput[];
    idempotencyKey?: string | null;
    expiresAt: Date;
  },
): Promise<CreatedReservation[]> {
  const variantIds = [...new Set(input.lines.map((l) => l.variantId))];
  const stockRows = await tx
    .select({
      id: inventoryStock.id,
      variantId: inventoryStock.variantId,
      quantity: inventoryStock.quantity,
      reservedQuantity: inventoryStock.reservedQuantity,
    })
    .from(inventoryStock)
    .where(
      and(
        eq(inventoryStock.businessId, input.businessId),
        eq(inventoryStock.locationId, input.locationId),
        inArray(inventoryStock.variantId, variantIds),
      ),
    )
    .orderBy(asc(inventoryStock.id))
    .for("update");
  const stockByVariant = new Map(stockRows.map((row) => [row.variantId, row]));
  const remaining=await getOnlineAvailability(input.businessId,input.locationId,input.integrationId??null,variantIds,tx);
  const created: CreatedReservation[] = [];
  for (const line of input.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new Error(`Invalid reservation quantity for variant ${line.variantId}.`);
    }
    const stock = stockByVariant.get(line.variantId);
    if (!stock) {
      throw new ConflictError(
        `No stock record for variant ${line.variantId} at this location.`,
      );
    }
    const onlineAvailable=remaining.get(line.variantId)??0;
    remaining.set(line.variantId,onlineAvailable-line.quantity);
    if (onlineAvailable < line.quantity) {
      throw new ConflictError(
        `Insufficient online stock for variant ${line.variantId}: requested ${line.quantity}, available ${onlineAvailable}.`,
      );
    }

    const [reservation] = await tx
      .insert(inventoryReservations)
      .values({
        businessId: input.businessId,
        variantId: line.variantId,
        locationId: input.locationId,
        saleId: input.saleId ?? null,
        integrationId: input.integrationId ?? null,
        stockId: stock.id,
        quantity: line.quantity,
        status: "active",
        idempotencyKey: input.idempotencyKey
          ? createHash("sha256").update(JSON.stringify([input.businessId,input.integrationId??null,input.idempotencyKey,line.variantId])).digest("hex")
          : null,
        expiresAt: input.expiresAt,
      })
      .returning({ id: inventoryReservations.id });
    if (!reservation) {
      throw new Error("Reservation insert returned no row.");
    }

    await tx
      .update(inventoryStock)
      .set({
        reservedQuantity: sql`${inventoryStock.reservedQuantity} + ${line.quantity}`,
      })
      .where(eq(inventoryStock.id, stock.id));

    created.push({
      reservationId: reservation.id,
      variantId: line.variantId,
      quantity: line.quantity,
      stockId: stock.id,
    });
  }
  return created;
}

/** Releases every ACTIVE reservation of a sale; safe to call repeatedly. */
export async function releaseReservationsForSaleInTx(
  tx: Tx,
  businessId: number,
  saleId: number,
): Promise<number> {
  const active = await tx
    .select({
      id: inventoryReservations.id,
      stockId: inventoryReservations.stockId,
      quantity: inventoryReservations.quantity,
      status: inventoryReservations.status,
    })
    .from(inventoryReservations)
    .where(
      and(
        eq(inventoryReservations.businessId, businessId),
        eq(inventoryReservations.saleId, saleId),
        inArray(inventoryReservations.status, ["active", "expired"]),
      ),
    )
    .for("update");

  for (const reservation of active) {
    if (reservation.status === "active") {
      // Expired rows were already decremented by the expiry sweep.
      await tx
        .update(inventoryStock)
        .set({
          reservedQuantity: sql`greatest(0, ${inventoryStock.reservedQuantity} - ${reservation.quantity})`,
        })
        .where(eq(inventoryStock.id, reservation.stockId));
    }
    await tx
      .update(inventoryReservations)
      .set({ status: "released" })
      .where(eq(inventoryReservations.id, reservation.id));
  }
  return active.length;
}

/**
 * Marks a sale's reservations confirmed. Call AFTER the stock deduction in
 * the same transaction: the physical quantity drop replaces the hold, so
 * reserved_quantity is decremented here.
 */
export async function confirmReservationsForSaleInTx(
  tx: Tx,
  businessId: number,
  saleId: number,
): Promise<number> {
  const active = await tx
    .select({
      id: inventoryReservations.id,
      stockId: inventoryReservations.stockId,
      quantity: inventoryReservations.quantity,
    })
    .from(inventoryReservations)
    .where(
      and(
        eq(inventoryReservations.businessId, businessId),
        eq(inventoryReservations.saleId, saleId),
        eq(inventoryReservations.status, "active"),
      ),
    )
    .for("update");

  for (const reservation of active) {
    await tx
      .update(inventoryReservations)
      .set({ status: "confirmed" })
      .where(eq(inventoryReservations.id, reservation.id));
    await tx
      .update(inventoryStock)
      .set({
        reservedQuantity: sql`greatest(0, ${inventoryStock.reservedQuantity} - ${reservation.quantity})`,
      })
      .where(eq(inventoryStock.id, reservation.stockId));
  }
  return active.length;
}

/** Availability snapshot for storefront reads (Phase 9.2 builds on this). */
export async function getOnlineAvailability(
  businessId: number,
  locationId: number,
  integrationId: number | null,
  variantIds: number[],
  reader?: Pick<typeof db,"select"|"execute">,
  options: { websiteOnly?: boolean } = {},
): Promise<Map<number, number>> {
  if(!variantIds.length)return new Map<number,number>();
  const source=reader??db;
  const policy=await readPolicy(source,businessId,integrationId);
  if(policy&&policy.location_id!==locationId&&!policy.checkout?.branches.includes(locationId))throw new ConflictError("The channel stock source changed.");
  const eligible = await readEligibleStock(reader ?? db, businessId, locationId, variantIds, false);
  const stockRows = await (reader ?? db)
    .select({
      variantId: inventoryStock.variantId,
      quantity: inventoryStock.quantity,
      reservedQuantity: totalReservedStockQuantity,
      held:integrationId?sql<number>`COALESCE((SELECT SUM(r.quantity) FROM inventory_reservations r
        WHERE r.integration_id=${integrationId} AND r.stock_id=inventory_stock.id AND r.status='active'),0)::int`:sql<number>`0`,
      visible:sql<boolean>`EXISTS (SELECT 1 FROM product_variants v JOIN products p ON p.id=v.product_id
        JOIN locations l ON l.id=${locationId} AND l.business_id=p.business_id AND l.status='active'
        WHERE v.id=inventory_stock.variant_id AND p.status='active' AND v.status='active'
        AND v.business_id=${businessId} AND p.business_id=v.business_id
        ${options.websiteOnly ? sql`AND p.product_type='physical' AND p.tracking_type IS DISTINCT FROM 'serial'
          AND NOT EXISTS (SELECT 1 FROM bom_components bc WHERE bc.business_id=v.business_id
            AND bc.parent_variant_id=v.id)` : sql``}
        AND (${policy?.product_ids==null} OR p.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(policy?.product_ids??[])}::jsonb)::int)))`,
    })
    .from(inventoryStock)
    .where(
      and(
        eq(inventoryStock.businessId, businessId),
        eq(inventoryStock.locationId, locationId),
        inArray(inventoryStock.variantId, variantIds),
      ),
    );
  const allocations = integrationId
    ? await source
        .select({
          variantId: channelInventoryAllocations.variantId,
          mode: channelInventoryAllocations.mode,
          allocatedQty: channelInventoryAllocations.allocatedQty,
        })
        .from(channelInventoryAllocations)
        .where(
          and(
            eq(channelInventoryAllocations.businessId, businessId),
            eq(channelInventoryAllocations.integrationId, integrationId),
            eq(channelInventoryAllocations.locationId,locationId),
            inArray(channelInventoryAllocations.variantId, variantIds),
          ),
        )
    : [];
  const allocationByVariant = new Map(
    allocations.map((row) => [row.variantId, row]),
  );

  const result = new Map<number, number>();
  for (const row of stockRows) {
    const available = row.visible ? Math.floor(freeStock(row.quantity,eligible.get(row.variantId),
      Number(row.reservedQuantity??0)+Number(policy?.buffer??0))+stockTolerance) : 0;
    const allocation = allocationByVariant.get(row.variantId);
    result.set(
      row.variantId,
      allocation && allocation.mode === "reserved"
        ? Math.max(0, Math.min(allocation.allocatedQty-row.held, available))
        : Math.max(0, available),
    );
  }
  return result;
}

export async function integrationExists(
  businessId: number,
  integrationId: number,
): Promise<boolean> {
  const [row] = await db
    .select({ id: integrations.id })
    .from(integrations)
    .where(
      and(
        eq(integrations.id, integrationId),
        eq(integrations.businessId, businessId),
      ),
    );
  return row !== undefined;
}
