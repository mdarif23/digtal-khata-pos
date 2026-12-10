import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { db } from "../../db/schema/index.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { locations } from "../../db/schema/locations.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { serialNumbers } from "../../db/schema/serialNumbers.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import { stockTransferItems, stockTransferReceipts, type ShippedTransferLot, type TransferReceiptLine } from "../../db/schema/stockTransfers.js";
import { stockTransfers } from "../../db/schema/stockTransfers.js";
import { transferDiscrepancies } from "../../db/schema/stockTransfers.js";
import {
  foldVariantOptionRows,
  variantNameFromMap,
  variantOptionsFromMap,
} from "../../utils/variantDisplay.js";
import { recordAuditInTx } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { nextDocumentNumber } from "../../utils/documentSequence.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { businessLocalDate } from "../../utils/money.js";
import { readInsightLots } from "../inventoryHealth/inventoryHealth.insightQueries.js";
import { sliceTransferLots } from "./transferLots.js";
import type {
  CreateTransferInput,
  ReceiveTransferInput,
} from "./stockTransfers.validation.js";

type Tx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TransferItemView {
  id: number;
  variantId: number;
  sku: string | null;
  productName: string | null;
  variantOptions: string | null;
  variantName: string | null;
  quantity: number;
  quantityShipped: number;
  quantityReceived: number;
  unitCost: number;
  /** C1-02: serial numbers shipped for serial-tracked variants. */
  serialNumbers?: string[] | null;
}

export interface TransferDetail {
  id: number;
  transferNumber: string;
  fromLocationId: number;
  fromLocationName: string;
  toLocationId: number;
  toLocationName: string;
  status: string;
  notes: string | null;
  shippedAt: Date | null;
  receivedAt: Date | null;
  createdAt: Date | null;
  items: TransferItemView[];
  discrepancies: { id: number; itemId: number; shippedQty: number; receivedQty: number; difference: number; reason: string | null; createdAt: Date }[];
  receipts: { id: number; receivedAt: Date; lines: TransferReceiptLine[] }[];
}

/**
 * Server-side location-access check for BOTH transfer endpoints. The caller
 * must be an owner (wildcard) or hold assignments covering the locations
 * they operate on: both endpoints for drafts, the source for shipping, the
 * destination for receiving. Never trusts the frontend's location context.
 */
async function assertCallerAccessesLocations(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  requiredLocationIds: number[],
): Promise<void> {
  if (callerIsOwner) return;
  const accessible = new Set(
    await listAccessibleLocationIds(businessId, userId, false),
  );
  const missing = requiredLocationIds.filter((id) => !accessible.has(id));
  if (missing.length > 0) {
    throw new ForbiddenError(
      "You do not have access to one or more locations in this transfer.",
    );
  }
}

async function loadActiveLocations(
  tx: Tx,
  businessId: number,
  locationIds: number[],
): Promise<Map<number, string>> {
  const rows = await tx
    .select({ id: locations.id, name: locations.name, status: locations.status })
    .from(locations)
    .where(
      and(eq(locations.businessId, businessId), inArray(locations.id, locationIds)),
    );
  const map = new Map<number, string>();
  for (const row of rows) {
    if (row.status !== "active") {
      throw new BadRequestError(
        `Location "${row.name}" is deactivated and cannot be used for transfers.`,
      );
    }
    map.set(row.id, row.name);
  }
  for (const id of locationIds) {
    if (!map.has(id)) {
      throw new BadRequestError("One or more locations do not exist.");
    }
  }
  return map;
}

export async function createTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  input: CreateTransferInput,
): Promise<TransferDetail> {
  if (input.fromLocationId === input.toLocationId) {
    throw new BadRequestError(
      "Source and destination locations must be different.",
    );
  }
  await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
    input.fromLocationId,
    input.toLocationId,
  ]);

  const variantIds = [...new Set(input.items.map((item) => item.variantId))];

  return db.transaction(async (tx) => {
    await loadActiveLocations(tx, businessId, [
      input.fromLocationId,
      input.toLocationId,
    ]);

    const variants = await tx
      .select({ id: productVariants.id, sku: productVariants.sku })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.businessId, businessId),
          inArray(productVariants.id, variantIds),
        ),
      );
    if (variants.length !== variantIds.length) {
      throw new BadRequestError(
        "One or more variants do not exist in this business.",
      );
    }
    const skuByVariant = new Map(variants.map((v) => [v.id, v.sku]));

    // Merge duplicate variant lines defensively.
    const merged = new Map<number, number>();
    for (const item of input.items) {
      merged.set(
        item.variantId,
        (merged.get(item.variantId) ?? 0) + item.quantity,
      );
    }

    const number = await nextDocumentNumber(tx, businessId, "stock_transfer");
    const transferNumber = `TRF-${String(number).padStart(6, "0")}`;

    const [transfer] = await tx
      .insert(stockTransfers)
      .values({
        businessId,
        transferNumber,
        fromLocationId: input.fromLocationId,
        toLocationId: input.toLocationId,
        notes: input.notes ?? null,
        createdByUserId: userId,
      })
      .returning();
    if (!transfer) {
      throw new Error("Transfer insert returned no row.");
    }

    await tx.insert(stockTransferItems).values(
      [...merged.entries()].map(([variantId, quantity]) => ({
        businessId,
        transferId: transfer.id,
        variantId,
        quantity,
      })),
    );

    return getTransferDetailInTx(tx, businessId, transfer.id);
  });
}

async function getTransferDetailInTx(
  tx: Tx,
  businessId: number,
  transferId: number,
): Promise<TransferDetail> {
  const [header] = await tx
    .select({
      id: stockTransfers.id,
      transferNumber: stockTransfers.transferNumber,
      fromLocationId: stockTransfers.fromLocationId,
      toLocationId: stockTransfers.toLocationId,
      status: stockTransfers.status,
      notes: stockTransfers.notes,
      shippedAt: stockTransfers.shippedAt,
      receivedAt: stockTransfers.receivedAt,
      authorizedBy: stockTransfers.authorizedBy,
      authorizedAt: stockTransfers.authorizedAt,
      createdAt: stockTransfers.createdAt,
    })
    .from(stockTransfers)
    .where(
      and(
        eq(stockTransfers.id, transferId),
        eq(stockTransfers.businessId, businessId),
      ),
    )
    .for("update");
  if (!header) {
    throw new NotFoundError("Transfer not found.");
  }
  const items = await listTransferItemsInTx(tx, businessId, transferId);
  const names = await loadLocationNames(tx, businessId, [header.fromLocationId, header.toLocationId]);
  const discrepancies = await tx.select({
    id: transferDiscrepancies.id, itemId: transferDiscrepancies.itemId, shippedQty: transferDiscrepancies.shippedQty,
    receivedQty: transferDiscrepancies.receivedQty, difference: transferDiscrepancies.difference,
    reason: transferDiscrepancies.reason, createdAt: transferDiscrepancies.createdAt,
  }).from(transferDiscrepancies).where(and(
    eq(transferDiscrepancies.businessId, businessId), eq(transferDiscrepancies.transferId, transferId),
  )).orderBy(asc(transferDiscrepancies.id));
  const receipts = await tx.select({ id: stockTransferReceipts.id, receivedAt: stockTransferReceipts.receivedAt, lines: stockTransferReceipts.lines })
    .from(stockTransferReceipts).where(and(eq(stockTransferReceipts.businessId, businessId), eq(stockTransferReceipts.transferId, transferId)))
    .orderBy(asc(stockTransferReceipts.id));
  return {
    ...header,
    fromLocationName: names.get(header.fromLocationId) ?? "",
    toLocationName: names.get(header.toLocationId) ?? "",
    items,
    discrepancies,
    receipts,
  };
}

async function loadLocationNames(
  tx: Tx,
  businessId: number,
  locationIds: number[],
): Promise<Map<number, string>> {
  const rows = await tx
    .select({ id: locations.id, name: locations.name })
    .from(locations)
    .where(
      and(eq(locations.businessId, businessId), inArray(locations.id, locationIds)),
    );
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function listTransferItemsInTx(
  tx: Tx,
  businessId: number,
  transferId: number,
): Promise<TransferItemView[]> {
  const rows = await tx
    .select({
      id: stockTransferItems.id,
      variantId: stockTransferItems.variantId,
      sku: productVariants.sku,
      productName: sql<string | null>`(
        SELECT p.name FROM products p
        WHERE p.id = ${productVariants.productId}
      )`,
      quantity: stockTransferItems.quantity,
      quantityShipped: stockTransferItems.quantityShipped,
      quantityReceived: stockTransferItems.quantityReceived,
      unitCost: stockTransferItems.unitCost,
      serialNumbers: stockTransferItems.serialNumbers,
    })
    .from(stockTransferItems)
    .innerJoin(
      productVariants,
      eq(productVariants.id, stockTransferItems.variantId),
    )
    .where(
      and(
        eq(stockTransferItems.transferId, transferId),
        eq(stockTransferItems.businessId, businessId),
      ),
    )
    .orderBy(asc(stockTransferItems.id));

  // Option labels batched per distinct variant (a join would fan out rows).
  const variantIds = [...new Set(rows.map((row) => row.variantId))];
  let optionsByVariant = new Map<number, string[]>();
  if (variantIds.length > 0) {
    const optRows = await tx
      .select({
        variantId: variantValues.variantId,
        value: variantOptions.value,
      })
      .from(variantValues)
      .innerJoin(variantOptions, eq(variantValues.optionId, variantOptions.id))
      .where(inArray(variantValues.variantId, variantIds))
      .orderBy(asc(variantValues.optionId));
    optionsByVariant = foldVariantOptionRows(optRows);
  }

  return rows.map((row) => ({
    ...row,
    unitCost: Number(row.unitCost),
    variantOptions: variantOptionsFromMap(optionsByVariant, row.variantId),
    variantName: variantNameFromMap(optionsByVariant, row.variantId, row.productName),
  }));
}

/**
 * Ships a draft transfer: consumes FIFO batches at the source location and
 * deducts its stock. The destination is NOT touched until receiving — the
 * shipped quantity is the in-transit balance. Row locks (FOR UPDATE) on the
 * stock rows prevent two concurrent ships from overselling the same stock.
 */
/**
 * Phase 4 (Feature 17): explicit authorization step on a draft transfer.
 * Shipping still auto-authorizes when skipped — existing flows keep working.
 */
export async function authorizeTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx
      .select()
      .from(stockTransfers)
      .where(
        and(
          eq(stockTransfers.id, transferId),
          eq(stockTransfers.businessId, businessId),
        ),
      )
      .for("update");
    if (!transfer) {
      throw new NotFoundError("Transfer not found.");
    }
    if (transfer.status !== "draft") {
      throw new ConflictError("Only draft transfers can be authorized.");
    }
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
      transfer.fromLocationId,
    ]);
    await tx
      .update(stockTransfers)
      .set({ authorizedBy: userId, authorizedAt: new Date(), updatedAt: new Date() })
      .where(eq(stockTransfers.id, transferId));
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "stock_transfer.authorized",
      entityType: "stock_transfer",
      entityId: transferId,
    });
    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

export async function shipTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx
      .select()
      .from(stockTransfers)
      .where(
        and(
          eq(stockTransfers.id, transferId),
          eq(stockTransfers.businessId, businessId),
        ),
      )
      .for("update");
    if (!transfer) {
      throw new NotFoundError("Transfer not found.");
    }
    if (transfer.status !== "draft") {
      throw new ConflictError("Only draft transfers can be shipped.");
    }
    // Phase 4: shipping implies authorization when the step was skipped.
    await tx
      .update(stockTransfers)
      .set({
        authorizedBy: transfer.authorizedBy ?? userId,
        authorizedAt: transfer.authorizedAt ?? new Date(),
      })
      .where(eq(stockTransfers.id, transferId));
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
      transfer.fromLocationId,
    ]);

    const items = await tx
      .select()
      .from(stockTransferItems)
      .where(
        and(
          eq(stockTransferItems.transferId, transferId),
          eq(stockTransferItems.businessId, businessId),
        ),
      )
      .for("update");

    const timezone = await getBusinessTimezone(tx, businessId);
    const today = businessLocalDate(new Date(), timezone);
    for (const item of items) {
      const [variant] = await tx.select({ trackingType: products.trackingType })
        .from(productVariants)
        .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
        .where(and(eq(productVariants.id, item.variantId), eq(productVariants.businessId, businessId)));
      const consumed = await consumeStockFifoAtLocation(
        tx, businessId, transfer.fromLocationId, item.variantId, item.quantity,
        variant?.trackingType === "serial", timezone, today,
      );
      await tx.update(stockTransferItems).set({
        quantityShipped: item.quantity,
        unitCost: roundMoney(consumed.totalCost / item.quantity),
        shippedLots: consumed.lots,
        ...(variant?.trackingType === "serial" ? { serialNumbers: consumed.lots.flatMap((lot) => lot.serials) } : {}),
      }).where(eq(stockTransferItems.id, item.id));

      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: item.variantId,
        locationId: transfer.fromLocationId,
        movementType: "transfer_out",
        quantity: -item.quantity,
        referenceType: "stock_transfer",
        referenceId: transfer.id,
      });

    }

    await tx
      .update(stockTransfers)
      .set({ status: "shipped", shippedAt: new Date(), updatedAt: new Date() })
      .where(eq(stockTransfers.id, transferId));

    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

async function consumeStockFifoAtLocation(
  tx: Tx, businessId: number, locationId: number, variantId: number, quantity: number,
  serialTracked: boolean, timezone: string, today: string,
) {
  const [stock] = await tx.select({ id: inventoryStock.id, quantity: inventoryStock.quantity })
    .from(inventoryStock)
    .where(and(eq(inventoryStock.variantId, variantId), eq(inventoryStock.businessId, businessId),
      eq(inventoryStock.locationId, locationId)))
    .for("update");
  const held = stock ? await tx.execute<{ quantity: number }>(sql`
    SELECT (COALESCE(SUM(quantity), 0) + pos_card_held_quantity(${stock.id}))::float8 AS quantity
    FROM inventory_reservations
    WHERE stock_id = ${stock.id} AND business_id = ${businessId}
      AND variant_id = ${variantId} AND location_id = ${locationId} AND quantity > 0
      AND status = 'active' AND expires_at > clock_timestamp()
  `) : null;
  const available = Math.max(0, Number(stock?.quantity ?? 0) - (held?.rows[0]?.quantity ?? 0));
  if (!stock || available < quantity) {
    throw new BadRequestError(
      `Insufficient unreserved stock at the source for variant ${variantId}. Available: ${available}, requested: ${quantity}`,
    );
  }
  const batches = await tx.select().from(inventoryBatches)
    .where(and(eq(inventoryBatches.variantId, variantId), eq(inventoryBatches.businessId, businessId),
      eq(inventoryBatches.locationId, locationId), gt(inventoryBatches.quantityRemaining, 0),
      sql`${inventoryBatches.quantityRemaining} < 'Infinity'::float8`,
      or(isNull(inventoryBatches.expiryDate), sql`inventory_batches.expiry_date >= GREATEST(CURRENT_DATE, ${today}::date)`)))
    .orderBy(sql`inventory_batches.expiry_date ASC NULLS LAST`, asc(inventoryBatches.id))
    .for("update");
  const sellable = batches.reduce((sum, batch) => sum + batch.quantityRemaining, 0);
  if (sellable - (held?.rows[0]?.quantity ?? 0) + 1e-8 < quantity) {
    throw new BadRequestError(`Insufficient sellable unreserved batches for variant ${variantId} at the source.`);
  }
  const evidence = new Map((await readInsightLots(businessId, [locationId], timezone, tx, variantId))
    .map((lot) => [lot.id, lot]));
  const lots: ShippedTransferLot[] = [];
  let remaining = quantity;
  let totalCost = 0;
  for (const batch of batches) {
    if (remaining <= 1e-8) break;
    let take = Math.min(batch.quantityRemaining, remaining);
    let serials: string[] = [];
    if (serialTracked) {
      if (take < 1) continue;
      const picked = await tx.select({ id: serialNumbers.id, number: serialNumbers.serialNumber })
        .from(serialNumbers)
        .where(and(eq(serialNumbers.businessId, businessId), eq(serialNumbers.variantId, variantId),
          eq(serialNumbers.locationId, locationId), eq(serialNumbers.batchId, batch.id), eq(serialNumbers.status, "in_stock")))
        .orderBy(asc(serialNumbers.id)).limit(Math.floor(take)).for("update");
      take = picked.length;
      if (!take) continue;
      await tx.update(serialNumbers).set({ status: "in_transit" })
        .where(inArray(serialNumbers.id, picked.map((serial) => serial.id)));
      serials = picked.map((serial) => serial.number);
    }
    await tx.update(inventoryBatches).set({ quantityRemaining: batch.quantityRemaining - take })
      .where(eq(inventoryBatches.id, batch.id));
    const original = evidence.get(batch.id);
    lots.push({
      sourceBatchId: batch.id, quantity: take, purchasePrice: batch.purchasePrice,
      additionalCostPerUnit: batch.additionalCostPerUnit, acquiredOn: original?.receivedDate ?? null,
      manufacturedOn: batch.manufacturedDate?.toISOString().slice(0, 10) ?? null,
      expiresOn: batch.expiryDate?.toISOString().slice(0, 10) ?? null,
      expiryKnown: original?.expiryKnown ?? false, serials,
    });
    totalCost += take * batch.landedCostPerUnit;
    remaining -= take;
  }
  if (remaining > 1e-8) {
    throw new ConflictError(`Sellable batches or their serials are short for variant ${variantId} at the source.`);
  }
  await tx.update(inventoryStock).set({ quantity: sql`${inventoryStock.quantity} - ${quantity}` })
    .where(eq(inventoryStock.id, stock.id));
  return { totalCost, lots };
}

/**
 * Receives a shipped (or partially received) transfer at the destination
 * location. Per-item quantities default to "receive everything remaining";
 * receiving less records the shortfall as shrinkage (nothing auto-restocks
 * the source — that is a deliberate human decision via a new transfer).
 * Each destination lot retains the source lot's dates and valuation.
 */
export async function receiveTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
  input: ReceiveTransferInput,
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx
      .select()
      .from(stockTransfers)
      .where(
        and(
          eq(stockTransfers.id, transferId),
          eq(stockTransfers.businessId, businessId),
        ),
      )
      .for("update");
    if (!transfer) {
      throw new NotFoundError("Transfer not found.");
    }
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
      transfer.toLocationId, ...(input.items?.some((item) => (item.returned ?? 0) > 0) ? [transfer.fromLocationId] : []),
    ]);
    const { requestId = randomUUID(), ...payload } = input;
    const requestHash = sha256OfJson({ ...payload, items: payload.items?.slice().sort((a, b) => a.itemId - b.itemId) });
    const [existingReceipt] = await tx.select({ requestHash: stockTransferReceipts.requestHash, receivedBy: stockTransferReceipts.receivedBy })
      .from(stockTransferReceipts).where(and(eq(stockTransferReceipts.businessId, businessId),
        eq(stockTransferReceipts.transferId, transferId), eq(stockTransferReceipts.requestId, requestId)));
    if (existingReceipt) {
      if (existingReceipt.requestHash !== requestHash || existingReceipt.receivedBy !== userId) {
        throw new ConflictError("This receipt request was already used for different details.");
      }
      return getTransferDetailInTx(tx, businessId, transferId);
    }
    if (transfer.status !== "shipped" && transfer.status !== "partially_received") {
      throw new ConflictError(
        "Only shipped transfers can be received.",
      );
    }

    const items = await tx
      .select()
      .from(stockTransferItems)
      .where(
        and(
          eq(stockTransferItems.transferId, transferId),
          eq(stockTransferItems.businessId, businessId),
        ),
      )
      .for("update");

    const requested = new Map(input.items?.map((entry) => [entry.itemId, entry]));
    if (input.items && requested.size !== input.items.length) throw new BadRequestError("Submit each received line once.");
    const validItemIds = new Set(items.map((item) => item.id));
    if ([...requested.keys()].some((id) => !validItemIds.has(id))) {
      throw new BadRequestError("One or more receipt lines do not belong to this transfer.");
    }
    const receipt: TransferReceiptLine[] = [];
    let fullyReceived = true;
    let shortfall = 0;

    for (const item of items) {
      const outstanding = item.quantityShipped - item.quantityReceived;
      const entry = requested.get(item.id);
      if (entry?.expectedReceived !== undefined && entry.expectedReceived !== item.quantityReceived) {
        throw new ConflictError("This transfer has a newer receipt. Refresh it before submitting another count.");
      }
      const receiveNow =
        input.items === undefined ? outstanding : (entry?.quantity ?? 0);
      const returned = entry?.returned ?? 0;
      const damaged = entry?.damaged ?? 0;
      if (!input.forceComplete && (returned || damaged)) throw new BadRequestError("Record returned or damaged units when closing the transfer.");
      if (receiveNow + returned + damaged > outstanding) {
        throw new BadRequestError(`Cannot receive more than was shipped for item ${item.id}. Outstanding: ${outstanding}`);
      }
      const missing = input.forceComplete ? outstanding - receiveNow - returned - damaged : 0;
      const reason = input.reasons?.[String(item.id)] ?? null;
      if ((returned || damaged || missing) && (reason?.length ?? 0) < 3) {
        throw new BadRequestError("Enter a reason for every line you are closing short.");
      }
      const accounted = receiveNow + returned + damaged + missing;
      fullyReceived &&= accounted === outstanding;
      if (!accounted) continue;
      const legacySerials = item.serialNumbers ?? [];
      const segment = (offset: number, quantity: number): (Omit<ShippedTransferLot, "sourceBatchId"> & { sourceBatchId: number | null })[] => {
        if (quantity === 0) return [];
        const legacySlice = legacySerials.slice(offset, offset + quantity);
        if (!item.shippedLots && legacySerials.length && legacySlice.length !== quantity) {
          throw new ConflictError(`The shipped serials do not cover the receipt for item ${item.id}.`);
        }
        return item.shippedLots ? sliceTransferLots(item.shippedLots, offset, quantity) : [{
            sourceBatchId: null, purchasePrice: Number(item.unitCost), additionalCostPerUnit: null,
            acquiredOn: null, manufacturedOn: null, expiresOn: null, expiryKnown: false,
            quantity, serials: legacySlice,
        }];
      };
      let receivedLots = segment(item.quantityReceived, receiveNow);
      let returnedLots = segment(item.quantityReceived + receiveNow, returned);
      let damagedLots = segment(item.quantityReceived + receiveNow + returned, damaged);
      let missingLots = segment(item.quantityReceived + receiveNow + returned + damaged, missing);
      const dispositionSerials = entry?.dispositionSerials ?? [];
      const classifiedLots = [...returnedLots, ...damagedLots, ...missingLots];
      if (classifiedLots.some((lot) => lot.serials.length > 0)) {
        const outstandingLots = segment(item.quantityReceived, outstanding);
        const remainingSerials = new Set(outstandingLots.flatMap((lot) => lot.serials));
        if (remainingSerials.size !== outstanding || dispositionSerials.length !== returned + damaged + missing ||
            new Set(dispositionSerials).size !== dispositionSerials.length || dispositionSerials.some((serial) => !remainingSerials.has(serial))) {
          throw new BadRequestError("Confirm the shipped serials being returned, damaged, or marked missing.");
        }
        const selectSerialLots = (serials: string[]) => {
          const selected = new Set(serials);
          return outstandingLots.flatMap((lot) => {
            const matches = lot.serials.filter((serial) => selected.has(serial));
            return matches.length ? [{ ...lot, serials: matches, quantity: matches.length }] : [];
          });
        };
        for (const serial of dispositionSerials) remainingSerials.delete(serial);
        receivedLots = selectSerialLots([...remainingSerials]);
        returnedLots = selectSerialLots(dispositionSerials.slice(0, returned));
        damagedLots = selectSerialLots(dispositionSerials.slice(returned, returned + damaged));
        missingLots = selectSerialLots(dispositionSerials.slice(returned + damaged));
      } else if (dispositionSerials.length) {
        throw new BadRequestError("Serial evidence only applies to unreceived serial-tracked stock.");
      }
      const setSerials = async (lot: (typeof receivedLots)[number], status: "in_stock" | "damaged" | "lost", locationId: number, batchId: number | null) => {
        if (!lot.serials.length) return;
        const moved = await tx.update(serialNumbers).set({ status, locationId, batchId })
          .where(and(eq(serialNumbers.variantId, item.variantId), eq(serialNumbers.businessId, businessId),
            eq(serialNumbers.locationId, transfer.fromLocationId), eq(serialNumbers.status, "in_transit"),
            lot.sourceBatchId ? eq(serialNumbers.batchId, lot.sourceBatchId) : undefined,
            inArray(serialNumbers.serialNumber, lot.serials))).returning({ id: serialNumbers.id });
        if (moved.length !== lot.serials.length) throw new ConflictError(`Some serials for transfer item ${item.id} are missing from the source shipment.`);
      };
      const restoreLots = async (lots: typeof receivedLots, locationId: number, quantity: number, referenceType: string) => {
        if (!quantity) return;
        await tx.insert(inventoryStock).values({ businessId, locationId, variantId: item.variantId, quantity })
          .onConflictDoUpdate({ target: [inventoryStock.businessId, inventoryStock.variantId, inventoryStock.locationId],
            set: { quantity: sql`coalesce(${inventoryStock.quantity}, 0) + ${quantity}` } });
        for (const [index, lot] of lots.entries()) {
          const [batch] = await tx.insert(inventoryBatches).values({
            businessId,
            locationId,
            variantId: item.variantId,
            batchNumber: `${transfer.transferNumber}-${item.id}-${item.quantityReceived}-${index}${referenceType === "stock_transfer_return" ? "-RT" : ""}`,
            purchasePrice: lot.purchasePrice,
            additionalCostPerUnit: lot.additionalCostPerUnit,
            quantityReceived: lot.quantity,
            quantityRemaining: lot.quantity,
            sourceBatchId: lot.sourceBatchId,
            originalAcquiredOn: lot.acquiredOn,
            manufacturedDate: lot.manufacturedOn ? new Date(lot.manufacturedOn + "T00:00:00Z") : null,
            expiryDate: lot.expiresOn ? new Date(lot.expiresOn + "T00:00:00Z") : null,
            transferExpiryKnown: lot.expiryKnown,
          }).returning({ id: inventoryBatches.id });
          if (!batch) throw new ConflictError("Unable to record the received transfer lot.");
          await setSerials(lot, "in_stock", locationId, batch.id);
          await tx.insert(inventoryMovements).values({
            businessId, variantId: item.variantId, locationId, batchId: batch.id,
            movementType: "transfer_in", quantity: lot.quantity, referenceType, referenceId: transfer.id,
          });
        }
      };
      await restoreLots(receivedLots, transfer.toLocationId, receiveNow, "stock_transfer");
      await restoreLots(returnedLots, transfer.fromLocationId, returned, "stock_transfer_return");
      for (const lot of damagedLots) await setSerials(lot, "damaged", transfer.toLocationId, null);
      for (const lot of missingLots) await setSerials(lot, "lost", transfer.fromLocationId, lot.sourceBatchId);

      await tx
        .update(stockTransferItems)
        .set({ quantityReceived: item.quantityReceived + receiveNow })
        .where(eq(stockTransferItems.id, item.id));

      receipt.push({ itemId: item.id, received: receiveNow, returned, damaged, missing, reason,
        ...(dispositionSerials.length > 0 && { dispositionSerials }) });
      if (damaged + missing > 0) {
        shortfall += damaged + missing;
        await tx.insert(transferDiscrepancies).values({
          businessId,
          transferId,
          itemId: item.id,
          shippedQty: item.quantityShipped,
          receivedQty: item.quantityReceived + receiveNow,
          difference: damaged + missing,
          reason,
          recordedBy: userId,
        });
      }
    }

    if (!receipt.length) throw new BadRequestError("Enter at least one received quantity or stock disposition.");
    await tx.insert(stockTransferReceipts).values({ businessId, transferId, requestId, requestHash,
      lines: receipt, receivedBy: userId });
    await tx
      .update(stockTransfers)
      .set({
        status: fullyReceived ? "received" : "partially_received",
        receivedAt: fullyReceived ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(stockTransfers.id, transferId));

    await recordAuditInTx(tx, {
      businessId, actorUserId: userId, locationId: transfer.toLocationId, action: "stock_transfer.received",
      entityType: "stock_transfer", entityId: transferId, metadata: { receipt, shortfall, complete: fullyReceived },
    });
    if (shortfall > 0) {
      await notifyInTx(tx, {
        businessId, recipientUserId: userId, kind: "stock_transfer_discrepancy", severity: "warning",
        title: `Transfer ${transfer.transferNumber} closed short`,
        body: `${shortfall} units remain unreceived. Review the recorded reasons in Stock Transfers.`,
        payload: { transferId, locationId: transfer.toLocationId, shortfall },
        dedupeKey: `transfer-shortfall:${transferId}`,
      });
    }
    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

/** Only drafts can be cancelled — shipped stock must be received (and any
 *  shortfall handled explicitly), never silently reversed. */
export async function cancelTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx
      .select()
      .from(stockTransfers)
      .where(
        and(
          eq(stockTransfers.id, transferId),
          eq(stockTransfers.businessId, businessId),
        ),
      )
      .for("update");
    if (!transfer) {
      throw new NotFoundError("Transfer not found.");
    }
    if (transfer.status !== "draft") {
      throw new ConflictError(
        "Only draft transfers can be cancelled. Shipped transfers must be received.",
      );
    }
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
      transfer.fromLocationId,
      transfer.toLocationId,
    ]);

    await tx
      .update(stockTransfers)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(eq(stockTransfers.id, transferId));

    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

export interface TransferListItem {
  id: number;
  transferNumber: string;
  fromLocationId: number;
  fromLocationName: string;
  toLocationId: number;
  toLocationName: string;
  status: string;
  itemCount: number;
  totalQuantity: number;
  createdAt: Date | null;
  shippedAt: Date | null;
  receivedAt: Date | null;
}

export async function listTransfers(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  status?: string,
): Promise<TransferListItem[]> {
  const accessibleIds = await listAccessibleLocationIds(
    businessId,
    userId,
    callerIsOwner,
  );
  // Staff see transfers touching THEIR locations only; owners see all.
  const scopePredicate =
    callerIsOwner || accessibleIds.length === 0
      ? callerIsOwner
        ? undefined
        : sql`false`
      : or(
          inArray(stockTransfers.fromLocationId, accessibleIds),
          inArray(stockTransfers.toLocationId, accessibleIds),
        );

  const rows = await db
    .select({
      id: stockTransfers.id,
      transferNumber: stockTransfers.transferNumber,
      fromLocationId: stockTransfers.fromLocationId,
      toLocationId: stockTransfers.toLocationId,
      status: stockTransfers.status,
      createdAt: stockTransfers.createdAt,
      shippedAt: stockTransfers.shippedAt,
      receivedAt: stockTransfers.receivedAt,
      itemCount: sql<number>`(
        SELECT count(*)::int FROM stock_transfer_items i WHERE i.transfer_id = ${stockTransfers.id}
      )`,
      totalQuantity: sql<number>`(
        SELECT COALESCE(SUM(i.quantity), 0)::int FROM stock_transfer_items i WHERE i.transfer_id = ${stockTransfers.id}
      )`,
    })
    .from(stockTransfers)
    .where(
      and(
        eq(stockTransfers.businessId, businessId),
        status !== undefined
          ? sql`${stockTransfers.status}::text = ${status}`
          : undefined,
        scopePredicate,
      ),
    )
    .orderBy(desc(stockTransfers.id))
    .limit(200);

  const names = await loadLocationNames(
    db,
    businessId,
    rows.flatMap((r) => [r.fromLocationId, r.toLocationId]),
  );

  return rows.map((row) => ({
    ...row,
    fromLocationName: names.get(row.fromLocationId) ?? "",
    toLocationName: names.get(row.toLocationId) ?? "",
  }));
}

export async function getTransferDetail(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
): Promise<TransferDetail> {
  const [header] = await db
    .select()
    .from(stockTransfers)
    .where(
      and(
        eq(stockTransfers.id, transferId),
        eq(stockTransfers.businessId, businessId),
      ),
    );
  if (!header) {
    throw new NotFoundError("Transfer not found.");
  }
  if (!callerIsOwner) {
    const accessible = new Set(
      await listAccessibleLocationIds(businessId, userId, false),
    );
    if (
      !accessible.has(header.fromLocationId) &&
      !accessible.has(header.toLocationId)
    ) {
      // Indistinguishable from non-existent — no enumeration leak.
      throw new NotFoundError("Transfer not found.");
    }
  }
  return db.transaction(async (tx) =>
    getTransferDetailInTx(tx, businessId, transferId),
  );
}
