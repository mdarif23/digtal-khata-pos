import { layerAvailability, lockLotsAgainstRecall, lotIsRecalled } from "../inventory/batchAvailability.js";
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { db } from "../../db/schema/index.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { locations } from "../../db/schema/locations.js";
import { expenses } from "../../db/schema/expenses.js";
import { businesses } from "../../db/schema/businesses.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { serialNumbers } from "../../db/schema/serialNumbers.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import { stockTransferExceptions, stockTransferItems, stockTransferReceipts, stockTransferShipments, stockTransferShipmentItems, type ShippedTransferLot, type TransferCustodyLot, type TransferReceiptLine, type TransferRequestedUnit } from "../../db/schema/stockTransfers.js";
import { stockTransferLanes, stockTransfers } from "../../db/schema/stockTransfers.js";
import type { TransferPickLine, TransferPickManifest } from "../../db/schema/stockTransfers.js";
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
import { getBusinessTimezone, isLedgerActivatedInTx, postJournalEntry } from "../../services/ledger.js";
import { businessLocalDate } from "../../utils/money.js";
import { readInsightLots } from "../inventoryHealth/inventoryHealth.insightQueries.js";
import { sliceTransferLots } from "./transferLots.js";
import { stockTolerance } from "../inventory/stockAvailability.js";
import { resolveUomContext } from "../uom/uom.service.js";
import { MICROS, quantityToMillis } from "../uom/uom.money.js";
import { requireEnabledTransferLane } from "./transferLane.service.js";
import { calendarDay } from "../demandAnalytics/forecastPlanning.calculations.js";
import type {
  CreateTransferInput,
  ApproveTransferInput,
  ReceiveTransferInput,
  ShipTransferInput,
  PickTransferInput,
  ReverseTransferInput,
} from "./stockTransfers.validation.js";

type Tx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
const replenishmentLocationTypes = ["warehouse", "central_warehouse", "regional_warehouse"];
const baseQuantity = (value: number) => Math.round(value * 1000) / 1000;

function assertTransferQuantity(quantity: number, allowsFractions: boolean) {
  if (!allowsFractions && !Number.isInteger(quantity)) throw new BadRequestError("This variant must move in whole base units.");
}

export async function listReplenishmentWarehouses(businessId: number, userId: number, callerIsOwner: boolean, destinationId: number) {
  await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [destinationId]);
  await loadActiveLocations(db, businessId, [destinationId]);
  return db.select({ id: locations.id, name: locations.name }).from(locations).where(and(
    eq(locations.businessId, businessId), eq(locations.status, "active"), inArray(locations.locationType, replenishmentLocationTypes),
    sql`${locations.id} <> ${destinationId}`,
    sql`NOT EXISTS (SELECT 1 FROM stock_transfer_lanes l WHERE l.business_id = ${businessId}
      AND l.source_id = ${locations.id} AND l.destination_id = ${destinationId} AND NOT l.enabled)`,
  )).orderBy(asc(locations.name), asc(locations.id));
}

export interface TransferItemView {
  id: number;
  variantId: number;
  sku: string | null;
  barcode: string | null;
  productName: string | null;
  variantOptions: string | null;
  variantName: string | null;
  quantity: number;
  quantityShipped: number;
  quantityReceived: number;
  quantityReserved: number;
  soldByWeight: boolean;
  requestedUnits: TransferRequestedUnit[] | null;
  unitCost: number;
  /** C1-02: serial numbers shipped for serial-tracked variants. */
  serialNumbers?: string[] | null;
}

export interface TransferDetail {
  id: number;
  transferNumber: string;
  businessName: string;
  timezone: string;
  createdByUserId: number | null;
  fromLocationId: number;
  fromLocationName: string;
  toLocationId: number;
  toLocationName: string;
  status: string;
  notes: string | null;
  shippedAt: Date | null;
  receivedAt: Date | null;
  createdAt: Date | null;
  authorizedBy: number | null;
  authorizedAt: Date | null;
  reservationExpiresAt: Date | null;
  readyToShip: boolean;
  pendingPick: TransferPickManifest | null;
  reversalOfTransferId: number | null;
  items: TransferItemView[];
  discrepancies: { id: number; itemId: number; shippedQty: number; receivedQty: number; difference: number; reason: string | null; createdAt: Date }[];
  receipts: { id: number; receivedAt: Date; receivedBy: number; lines: TransferReceiptLine[] }[];
  shipments: { id: number; shippedAt: Date; shippedBy: number | null; expectedDate: string | null; pickManifest: TransferPickManifest | null; lines: {
    itemId: number; quantity: number; outstanding: number; serialNumbers: string[];
    batches: { number: string | null; quantity: number; expiresOn: string | null; serials: string[] }[];
  }[] }[];
  exceptions: { id: number; itemId: number; shipmentId: number | null; kind: string; quantity: number;
    reason: string; resolvedAt: Date | null; resolution: string | null; resolutionKind: string | null }[];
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
  reversalOfTransferId: number | null = null,
  automationLaneId: number | null = null,
  storeTx?:import("../../services/audit.js").Tx,
): Promise<TransferDetail> {
  if (input.fromLocationId === input.toLocationId) {
    throw new BadRequestError(
      "Source and destination locations must be different.",
    );
  }
  await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
    ...(input.warehouseRequest ? [] : [input.fromLocationId]),
    input.toLocationId,
  ]);

  const variantIds = [...new Set(input.items.map((item) => item.variantId))];

  return (storeTx??db).transaction(async (tx) => {
    const { requestId, ...intent } = input;
    const requestHash = requestId ? sha256OfJson(reversalOfTransferId ? { ...intent, reversalOfTransferId } : intent) : null;
    if (requestId) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stock-transfer-create:${businessId}:${requestId}`}, 0))`);
      const [created] = await tx.select({ id: stockTransfers.id, requestHash: stockTransfers.requestHash,
        userId: stockTransfers.createdByUserId,
      }).from(stockTransfers).where(and(eq(stockTransfers.businessId, businessId), eq(stockTransfers.requestId, requestId)));
      if (created) {
        if (created.requestHash !== requestHash || created.userId !== userId) throw new ConflictError("This transfer request was already used for different details.");
        return getTransferDetailInTx(tx, businessId, created.id);
      }
    }
    await loadActiveLocations(tx, businessId, [
      input.fromLocationId,
      input.toLocationId,
    ]);
    await requireEnabledTransferLane(tx, businessId, input.fromLocationId, input.toLocationId);
    if (automationLaneId) {
      const [lane] = await tx.select().from(stockTransferLanes).where(and(eq(stockTransferLanes.id, automationLaneId),
        eq(stockTransferLanes.businessId, businessId), eq(stockTransferLanes.sourceId, input.fromLocationId),
        eq(stockTransferLanes.destinationId, input.toLocationId))).for("update");
      const quantity = baseQuantity(input.items.reduce((sum, item) => sum + item.quantity, 0));
      if (!lane?.enabled || !lane.autoDraft || lane.maximumQuantity === null || quantity > lane.maximumQuantity || quantity < lane.minimumQuantity) {
        throw new ConflictError("Scheduled drafts are disabled or the proposed quantities exceed the route limits.");
      }
    }
    if (input.warehouseRequest) {
      const [warehouse] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.businessId, businessId),
        eq(locations.id, input.fromLocationId), inArray(locations.locationType, replenishmentLocationTypes)));
      if (!warehouse) throw new BadRequestError("Choose an active replenishment warehouse.");
    }

    const variants = await tx
      .select({ id: productVariants.id, productId: productVariants.productId,
        soldByWeight: productVariants.soldByWeight, trackingType: products.trackingType })
      .from(productVariants).innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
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
    const variantsById = new Map(variants.map((variant) => [variant.id, variant]));
    const merged = new Map<number, { quantity: number; requestedUnits: TransferRequestedUnit[] }>();
    for (const item of input.items) {
      const variant = variantsById.get(item.variantId)!;
      const line = merged.get(item.variantId) ?? { quantity: 0, requestedUnits: [] };
      let quantity = item.quantity;
      if (item.uomConversionId !== undefined) {
        const unit = await resolveUomContext(tx, businessId, variant.productId, item.variantId, item.uomConversionId);
        const base = quantityToMillis(item.quantity) * unit.factorMicros;
        if (base % MICROS !== 0n || base <= 0n || base / MICROS > 2_147_483_647_000n) {
          throw new BadRequestError("The package must convert exactly to a supported base quantity.");
        }
        quantity = Number(base / MICROS) / 1000;
        line.requestedUnits.push({ quantity: item.quantity, unit: unit.unit.abbreviation || unit.unit.name, factor: unit.factor });
      }
      assertTransferQuantity(quantity, variant.soldByWeight && variant.trackingType !== "serial");
      line.quantity = baseQuantity(line.quantity + quantity);
      merged.set(item.variantId, line);
    }
    if ([...merged.values()].some(({ quantity }) => quantity > 2_147_483_647)) {
      throw new BadRequestError("A merged transfer line exceeds the quantity limit.");
    }

    const number = await nextDocumentNumber(tx, businessId, "stock_transfer");
    const transferNumber = `TRF-${String(number).padStart(6, "0")}`;

    const [transfer] = await tx
      .insert(stockTransfers)
      .values({
        businessId,
        transferNumber,
        requestId: requestId ?? null,
        requestHash,
        reversalOfTransferId,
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
      [...merged.entries()].map(([variantId, line]) => ({
        businessId,
        transferId: transfer.id,
        variantId,
        quantity: line.quantity,
        requestedUnits: line.requestedUnits.length ? line.requestedUnits : null,
      })),
    );
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId: input.toLocationId,
      action: automationLaneId ? "stock_transfer.automated_draft" : reversalOfTransferId ? "stock_transfer.reversal_created"
        : input.warehouseRequest ? "stock_transfer.replenishment_requested" : "stock_transfer.created",
      entityType: "stock_transfer", entityId: transfer.id, metadata: { sourceLocationId: input.fromLocationId, reversalOfTransferId, automationLaneId } });

    return getTransferDetailInTx(tx, businessId, transfer.id);
  });
}

export async function createTransferReversal(
  businessId: number, userId: number, callerIsOwner: boolean, originalId: number, input: ReverseTransferInput,
) {
  const original = await getTransferDetail(businessId, userId, callerIsOwner, originalId);
  if (original.status !== "received") throw new ConflictError("Complete the original transfer before creating a reversal.");
  const originalLines = new Map(original.items.map((item) => [item.id, item]));
  if (new Set(input.items.map((line) => line.itemId)).size !== input.items.length) {
    throw new BadRequestError("Submit each reversal line once.");
  }
  const items = input.items.map((line) => {
    const item = originalLines.get(line.itemId);
    if (!item || line.quantity > item.quantityReceived) throw new BadRequestError("Reverse only the quantities received on the original transfer.");
    return { variantId: item.variantId, quantity: line.quantity };
  });
  return createTransfer(businessId, userId, callerIsOwner, {
    fromLocationId: original.toLocationId, toLocationId: original.fromLocationId,
    requestId: input.requestId, notes: input.reason, items,
  }, original.id);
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
      pendingPick: stockTransfers.pendingPick,
      reversalOfTransferId: stockTransfers.reversalOfTransferId,
      shippedAt: stockTransfers.shippedAt,
      receivedAt: stockTransfers.receivedAt,
      authorizedBy: stockTransfers.authorizedBy,
      authorizedAt: stockTransfers.authorizedAt,
      reservationExpiresAt: stockTransfers.reservationExpiresAt,
      createdAt: stockTransfers.createdAt,
      createdByUserId: stockTransfers.createdByUserId,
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
  const reservedItems = await listTransferItemsInTx(tx, businessId, transferId);
  const expired = reservationExpired(header);
  const items = expired ? reservedItems.map((item) => ({ ...item, quantityReserved: 0 })) : reservedItems;
  const names = await loadLocationNames(tx, businessId, [header.fromLocationId, header.toLocationId]);
  const [business] = await tx.select({ name: businesses.name, timezone: businesses.timezone }).from(businesses)
    .where(eq(businesses.id, businessId));
  const discrepancies = await tx.select({
    id: transferDiscrepancies.id, itemId: transferDiscrepancies.itemId, shippedQty: transferDiscrepancies.shippedQty,
    receivedQty: transferDiscrepancies.receivedQty, difference: transferDiscrepancies.difference,
    reason: transferDiscrepancies.reason, createdAt: transferDiscrepancies.createdAt,
  }).from(transferDiscrepancies).where(and(
    eq(transferDiscrepancies.businessId, businessId), eq(transferDiscrepancies.transferId, transferId),
  )).orderBy(asc(transferDiscrepancies.id));
  const receipts = await tx.select({ id: stockTransferReceipts.id, receivedAt: stockTransferReceipts.receivedAt,
    receivedBy: stockTransferReceipts.receivedBy, lines: stockTransferReceipts.lines })
    .from(stockTransferReceipts).where(and(eq(stockTransferReceipts.businessId, businessId), eq(stockTransferReceipts.transferId, transferId)))
    .orderBy(asc(stockTransferReceipts.id));
  const shipmentRows = await tx.select({
    id: stockTransferShipments.id, shippedAt: stockTransferShipments.shippedAt, shippedBy: stockTransferShipments.shippedBy,
    expectedDate: stockTransferShipments.expectedDate,
    pickManifest: stockTransferShipments.pickManifest,
    itemId: stockTransferShipmentItems.itemId, quantity: stockTransferShipmentItems.quantity,
    resolved: stockTransferShipmentItems.quantityResolved, lots: stockTransferShipmentItems.lots,
    resolvedSerials: stockTransferShipmentItems.resolvedSerials,
  }).from(stockTransferShipments).innerJoin(stockTransferShipmentItems, and(
    eq(stockTransferShipmentItems.businessId, stockTransferShipments.businessId),
    eq(stockTransferShipmentItems.transferId, stockTransferShipments.transferId),
    eq(stockTransferShipmentItems.shipmentId, stockTransferShipments.id),
  )).where(and(eq(stockTransferShipments.businessId, businessId), eq(stockTransferShipments.transferId, transferId)))
    .orderBy(asc(stockTransferShipments.id), asc(stockTransferShipmentItems.id));
  const shipments = new Map<number, TransferDetail["shipments"][number]>();
  for (const row of shipmentRows) {
    const shipment = shipments.get(row.id) ?? { id: row.id, shippedAt: row.shippedAt, shippedBy: row.shippedBy,
      expectedDate: row.expectedDate, pickManifest: row.pickManifest, lines: [] };
    const serials = row.lots.flatMap((lot) => lot.serials);
    const accounted = new Set(row.resolvedSerials.length ? row.resolvedSerials : serials.slice(0, row.resolved));
    shipment.lines.push({ itemId: row.itemId, quantity: row.quantity, outstanding: row.quantity - row.resolved,
      serialNumbers: serials.filter((serial) => !accounted.has(serial)),
      batches: row.lots.map((lot) => ({ number: lot.batchNumber ?? null, quantity: lot.quantity,
        expiresOn: lot.expiresOn, serials: lot.serials })) });
    shipments.set(row.id, shipment);
  }
  const exceptions = await tx.select({ id: stockTransferExceptions.id, itemId: stockTransferExceptions.itemId,
    shipmentId: stockTransferExceptions.shipmentId, kind: stockTransferExceptions.kind, quantity: stockTransferExceptions.quantity,
    reason: stockTransferExceptions.reason, resolvedAt: stockTransferExceptions.resolvedAt, resolution: stockTransferExceptions.resolution,
    resolutionKind: stockTransferExceptions.resolutionKind,
  }).from(stockTransferExceptions).where(and(eq(stockTransferExceptions.businessId, businessId),
    eq(stockTransferExceptions.transferId, transferId))).orderBy(asc(stockTransferExceptions.id));
  return {
    ...header,
    businessName: business?.name ?? "",
    timezone: business?.timezone ?? "UTC",
    pendingPick: expired ? null : header.pendingPick,
    fromLocationName: names.get(header.fromLocationId) ?? "",
    toLocationName: names.get(header.toLocationId) ?? "",
    items,
    readyToShip: items.some((item) => item.quantityReserved > 0),
    discrepancies,
    receipts,
    shipments: [...shipments.values()],
    exceptions,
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
      barcode: productVariants.barcode,
      productName: sql<string | null>`(
        SELECT p.name FROM products p
        WHERE p.id = ${productVariants.productId}
      )`,
      quantity: stockTransferItems.quantity,
      quantityShipped: stockTransferItems.quantityShipped,
      quantityReceived: stockTransferItems.quantityReceived,
      quantityReserved: stockTransferItems.quantityReserved,
      requestedUnits: stockTransferItems.requestedUnits,
      soldByWeight: productVariants.soldByWeight,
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

async function lockTransferStock(tx: Tx, businessId: number, locationId: number | number[], variantIds: number[]) {
  await tx.select({ id: inventoryStock.id }).from(inventoryStock)
    .where(and(eq(inventoryStock.businessId, businessId),
      inArray(inventoryStock.locationId, typeof locationId === "number" ? [locationId] : locationId),
      inArray(inventoryStock.variantId, variantIds)))
    .orderBy(asc(inventoryStock.id)).for("update");
}

function reservationExpired(transfer: { reservationExpiresAt: Date | null }, now = new Date()) {
  return transfer.reservationExpiresAt !== null && transfer.reservationExpiresAt <= now;
}

async function releaseExpiredReservation(tx: Tx, transfer: typeof stockTransfers.$inferSelect, now: Date) {
  const released = await tx.update(stockTransferItems).set({ quantityReserved: 0, reservedStockId: null })
    .where(and(eq(stockTransferItems.businessId, transfer.businessId), eq(stockTransferItems.transferId, transfer.id),
      gt(stockTransferItems.quantityReserved, 0))).returning({ id: stockTransferItems.id });
  const [openShipment] = await tx.select({ id: stockTransferShipmentItems.id }).from(stockTransferShipmentItems)
    .where(and(eq(stockTransferShipmentItems.businessId, transfer.businessId), eq(stockTransferShipmentItems.transferId, transfer.id),
      sql`${stockTransferShipmentItems.quantityResolved} < ${stockTransferShipmentItems.quantity}`)).limit(1);
  const close = released.length > 0 && transfer.status === "partially_received" && !openShipment;
  await tx.update(stockTransfers).set({
    reservationExpiresAt: null, pendingPick: null, updatedAt: now,
    ...(transfer.status === "draft" && { authorizedAt: null, authorizedBy: null }),
    ...(close && { status: "received", receivedAt: now }),
  }).where(and(eq(stockTransfers.businessId, transfer.businessId), eq(stockTransfers.id, transfer.id)));
  if (released.length) await recordAuditInTx(tx, {
    businessId: transfer.businessId, actorUserId: null, locationId: transfer.fromLocationId,
    entityType: "stock_transfer", entityId: transfer.id, action: "stock_transfer.reservation_expired",
    metadata: { itemIds: released.map(({ id }) => id), expiredAt: transfer.reservationExpiresAt?.toISOString() },
  });
}

export function expireTransferReservations(now = new Date()) {
  return db.transaction(async (tx) => {
    const expired = await tx.select().from(stockTransfers)
      .where(sql`${stockTransfers.reservationExpiresAt} <= ${now.toISOString()}::timestamptz`)
      .orderBy(asc(stockTransfers.reservationExpiresAt), asc(stockTransfers.id)).limit(100).for("update", { skipLocked: true });
    for (const transfer of expired) await releaseExpiredReservation(tx, transfer, now);
    return expired.length;
  });
}

export async function authorizeTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
  input: ApproveTransferInput,
  automation?: { laneId: number; sourceFloors: ReadonlyMap<number, number> },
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
    await loadActiveLocations(tx, businessId, [transfer.fromLocationId, transfer.toLocationId]);
    let lane = await requireEnabledTransferLane(tx, businessId, transfer.fromLocationId, transfer.toLocationId);
    if (automation) {
      const [policy] = await tx.select().from(stockTransferLanes).where(and(eq(stockTransferLanes.id, automation.laneId),
        eq(stockTransferLanes.businessId, businessId))).for("share");
      if (!policy?.enabled || !policy.autoDraft || !policy.autoReserve || policy.reservationHours === null || lane?.id !== policy.id) {
        throw new ConflictError("Automatic reservations are disabled for this route.");
      }
      lane = policy;
    }
    if (reservationExpired(transfer)) await releaseExpiredReservation(tx, transfer, new Date());
    const items = await tx.select().from(stockTransferItems).where(and(
      eq(stockTransferItems.businessId, businessId), eq(stockTransferItems.transferId, transferId),
    )).orderBy(asc(stockTransferItems.id)).for("update");
    const requested = new Map(input.items?.map((item) => [item.itemId, item.quantity]));
    if (input.items && (requested.size !== input.items.length || [...requested.keys()].some((id) => !items.some((item) => item.id === id)))) {
      throw new BadRequestError("Submit each transfer line at most once.");
    }
    const approval = items.map((item) => ({ item, quantity: input.items ? requested.get(item.id) ?? 0 : item.quantity }));
    if (!approval.some(({ quantity }) => quantity > 0) || approval.some(({ item, quantity }) => quantity > item.quantity)) {
      throw new BadRequestError("Approve a positive quantity within the requested stock.");
    }
    const total = baseQuantity(approval.reduce((sum, line) => sum + line.quantity, 0));
    if (automation && (!lane?.maximumQuantity || total > lane.maximumQuantity || total < lane.minimumQuantity)) {
      throw new ConflictError("Automatic reservation is outside this route’s quantity limits.");
    }
    if (approval.every(({ item, quantity }) => item.quantityReserved === quantity)) {
      return getTransferDetailInTx(tx, businessId, transferId);
    }
    if (items.some((item) => item.quantityReserved > 0)) throw new ConflictError("This transfer already has approved quantities.");
    await lockTransferStock(tx, businessId, transfer.fromLocationId, items.map((item) => item.variantId));
    const today = businessLocalDate(new Date(), await getBusinessTimezone(tx, businessId));
    for (const { item, quantity } of approval.filter((line) => line.quantity > 0)) {
      const { stock, available } = await readTransferableStock(tx, businessId, transfer.fromLocationId, item.variantId,
        quantity, today, 0, transfer.reversalOfTransferId);
      const floor = automation?.sourceFloors.get(item.variantId);
      if (automation && (floor === undefined || available - quantity + stockTolerance < floor)) {
        throw new ConflictError("Source safety stock changed. Review the transfer before reserving.");
      }
      await tx.update(stockTransferItems).set({ reservedStockId: stock.id, quantityReserved: quantity })
        .where(eq(stockTransferItems.id, item.id));
    }
    const authorizedAt = new Date();
    const reservationExpiresAt = lane?.reservationHours ? new Date(authorizedAt.getTime() + lane.reservationHours * 3_600_000) : null;
    await tx
      .update(stockTransfers)
      .set({ authorizedBy: automation ? null : userId, authorizedAt, reservationExpiresAt, updatedAt: authorizedAt })
      .where(eq(stockTransfers.id, transferId));
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: automation ? null : userId,
      action: automation ? "stock_transfer.auto_reserved" : "stock_transfer.authorized",
      entityType: "stock_transfer",
      entityId: transferId,
      metadata: { lines: approval.map(({ item, quantity }) => ({ itemId: item.id, quantity })),
        laneId: automation?.laneId, reservationExpiresAt: reservationExpiresAt?.toISOString() },
    });
    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

export async function recordTransferPick(
  businessId: number, userId: number, callerIsOwner: boolean, transferId: number, input: PickTransferInput,
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(and(eq(stockTransfers.id, transferId),
      eq(stockTransfers.businessId, businessId))).for("update");
    if (!transfer) throw new NotFoundError("Transfer not found.");
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [transfer.fromLocationId]);
    await loadActiveLocations(tx, businessId, [transfer.fromLocationId, transfer.toLocationId]);
    await requireEnabledTransferLane(tx, businessId, transfer.fromLocationId, transfer.toLocationId);
    if (transfer.status === "received" || transfer.status === "cancelled") throw new ConflictError("This transfer is closed.");
    if (reservationExpired(transfer)) throw new ConflictError("The transfer reservation expired. Review the transfer before picking.");
    const byId = new Map(input.items.map((line) => [line.itemId, line]));
    if (byId.size !== input.items.length) throw new BadRequestError("Submit each pick line once.");
    const items = await tx.select().from(stockTransferItems).where(and(eq(stockTransferItems.businessId, businessId),
      eq(stockTransferItems.transferId, transferId), inArray(stockTransferItems.id, [...byId.keys()])));
    if (items.length !== byId.size || items.some((item) => byId.get(item.id)!.quantity > item.quantityReserved)) {
      throw new ConflictError("Pick quantities must be covered by approved reservations.");
    }
    await lockTransferStock(tx, businessId, transfer.fromLocationId, items.map((item) => item.variantId));
    const timezone = await getBusinessTimezone(tx, businessId);
    if (reservationExpired(transfer)) throw new ConflictError("The transfer reservation expired. Review the transfer before picking.");
    const today = businessLocalDate(new Date(), timezone);
    const pickedItems: TransferPickLine[] = [];
    for (const item of items) {
      const pick = byId.get(item.id)!;
      const evidence = await consumeStockFifoAtLocation(tx, businessId, transfer.fromLocationId, item.variantId,
        pick.quantity, timezone, today, { dryRun: true, pick, reversalOfTransferId: transfer.reversalOfTransferId });
      pickedItems.push({ ...pick, batches: evidence.lots.map((lot) => ({ id: lot.sourceBatchId,
        number: lot.batchNumber ?? null, quantity: lot.quantity, expiresOn: lot.expiresOn, serials: lot.serials })) });
    }
    const pendingPick = { ...input, id: randomUUID(), pickedBy: userId, pickedAt: new Date().toISOString(), items: pickedItems };
    await tx.update(stockTransfers).set({ pendingPick, updatedAt: new Date() }).where(eq(stockTransfers.id, transferId));
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId: transfer.fromLocationId,
      action: "stock_transfer.picked", entityType: "stock_transfer", entityId: transferId, metadata: { pick: pendingPick } });
    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

export async function shipTransfer(
  businessId: number,
  userId: number,
  callerIsOwner: boolean,
  transferId: number,
  input: ShipTransferInput,
  storeTx?:import("../../services/audit.js").Tx,
): Promise<TransferDetail> {
  return (storeTx??db).transaction(async (tx) => {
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
      transfer.fromLocationId,
    ]);
    const { requestId = randomUUID(), ...payload } = input;
    const requestHash = sha256OfJson({ ...payload, items: payload.items?.slice().sort((a, b) => a.itemId - b.itemId) });
    const [prior] = await tx.select().from(stockTransferShipments).where(and(
      eq(stockTransferShipments.businessId, businessId), eq(stockTransferShipments.transferId, transferId),
      eq(stockTransferShipments.requestId, requestId),
    ));
    if (prior) {
      if (prior.requestHash !== requestHash || prior.shippedBy !== userId) {
        throw new ConflictError("This dispatch request was already used for different details.");
      }
      return getTransferDetailInTx(tx, businessId, transferId);
    }
    if (transfer.status === "received" || transfer.status === "cancelled") {
      throw new ConflictError("This transfer is closed.");
    }
    if (input.pickId && input.pickId !== transfer.pendingPick?.id) {
      throw new ConflictError("The pick changed. Refresh this transfer before dispatching.");
    }
    await loadActiveLocations(tx, businessId, [transfer.fromLocationId, transfer.toLocationId]);
    const lane = await requireEnabledTransferLane(tx, businessId, transfer.fromLocationId, transfer.toLocationId);

    const items = await tx
      .select()
      .from(stockTransferItems)
      .where(
        and(
          eq(stockTransferItems.transferId, transferId),
          eq(stockTransferItems.businessId, businessId),
        ),
      )
      .orderBy(asc(stockTransferItems.id)).for("update");

    const submitted = input.items ?? transfer.pendingPick?.items;
    const requested = new Map(submitted?.map((item) => [item.itemId, item.quantity]));
    if (submitted && requested.size !== submitted.length) throw new BadRequestError("Submit each dispatch line once.");
    const pickByItem = new Map(transfer.pendingPick?.items.map((item) => [item.itemId, item]));
    const dispatch = items.map((item) => ({ item, quantity: submitted ? requested.get(item.id) ?? 0 : item.quantityReserved }))
      .filter((line) => line.quantity > 0);
    if (submitted && dispatch.length !== requested.size) throw new BadRequestError("A dispatch line does not belong to this transfer.");
    if (transfer.pendingPick && (pickByItem.size !== dispatch.length || dispatch.some(({ item, quantity }) => pickByItem.get(item.id)?.quantity !== quantity))) {
      throw new ConflictError("Dispatch must match the confirmed pick. Record a new pick to change the quantities.");
    }
    if (!dispatch.length || dispatch.some(({ item, quantity }) => quantity > item.quantityReserved)) {
      throw new ConflictError("Dispatch quantities must be covered by an approved transfer reservation.");
    }
    const totalDispatched = baseQuantity(dispatch.reduce((total, line) => total + line.quantity, 0));
    if (lane && (totalDispatched < lane.minimumQuantity || (lane.maximumQuantity !== null && totalDispatched > lane.maximumQuantity))) {
      throw new ConflictError("The shipment quantity is outside this route’s configured limits.");
    }
    await lockTransferStock(tx, businessId, transfer.fromLocationId, dispatch.map(({ item }) => item.variantId));
    if (reservationExpired(transfer)) throw new ConflictError("The transfer reservation expired. Review the transfer before dispatching.");

    const timezone = await getBusinessTimezone(tx, businessId);
    const today = businessLocalDate(new Date(), timezone);
    if (input.expectedDate && input.expectedDate < today) throw new BadRequestError("Expected arrival cannot be before dispatch.");
    const expectedDate = input.expectedDate ?? (lane ? calendarDay(today, lane.leadDays) : null);
    const [shipment] = await tx.insert(stockTransferShipments).values({ businessId, transferId, requestId, requestHash,
      expectedDate, pickManifest: transfer.pendingPick, shippedBy: userId }).returning({ id: stockTransferShipments.id });
    if (!shipment) throw new ConflictError("Unable to record shipment.");
    for (const { item, quantity } of dispatch) {
      const quantityReserved = baseQuantity(item.quantityReserved - quantity);
      await tx.update(stockTransferItems).set({ quantityReserved, reservedStockId: quantityReserved ? item.reservedStockId : null })
        .where(eq(stockTransferItems.id, item.id));
      const consumed = await consumeStockFifoAtLocation(
        tx, businessId, transfer.fromLocationId, item.variantId, quantity,
        timezone, expectedDate ?? today, { pick: pickByItem.get(item.id), reversalOfTransferId: transfer.reversalOfTransferId },
      );
      const serials = consumed.lots.flatMap((lot) => lot.serials);
      await tx.update(stockTransferItems).set({
        quantityShipped: baseQuantity(item.quantityShipped + quantity),
        unitCost: roundMoney((item.unitCost * item.quantityShipped + consumed.totalCost) / (item.quantityShipped + quantity)),
        ...(serials.length ? { serialNumbers: [...(item.serialNumbers ?? []), ...serials] } : {}),
      }).where(eq(stockTransferItems.id, item.id));

      await tx.insert(stockTransferShipmentItems).values({ businessId, transferId, shipmentId: shipment.id,
        itemId: item.id, quantity, lots: consumed.lots });

      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: item.variantId,
        locationId: transfer.fromLocationId,
        movementType: "transfer_out",
        quantity: -quantity,
        referenceType: "stock_transfer",
        referenceId: transfer.id,
      });

    }

    await tx
      .update(stockTransfers)
      .set({ status: transfer.status === "partially_received" ? "partially_received" : "shipped",
        pendingPick: null, shippedAt: transfer.shippedAt ?? new Date(), updatedAt: new Date(),
        ...(items.every((item) => item.quantityReserved === (dispatch.find((line) => line.item.id === item.id)?.quantity ?? 0))
          && { reservationExpiresAt: null }) })
      .where(eq(stockTransfers.id, transferId));
    await recordAuditInTx(tx, {
      businessId, actorUserId: userId, locationId: transfer.fromLocationId,
      action: "stock_transfer.shipped", entityType: "stock_transfer", entityId: transferId,
      metadata: { shipmentId: shipment.id, lines: dispatch.map(({ item, quantity }) => ({ itemId: item.id, quantity })) },
    });

    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

async function readTransferableStock(
  tx: Tx, businessId: number, locationId: number, variantId: number, quantity: number,
  today: string, reservationCredit = 0, reversalOfTransferId: number | null = null,
) {
  const [stock] = await tx.select({ id: inventoryStock.id, quantity: inventoryStock.quantity, reserved: inventoryStock.reservedQuantity })
    .from(inventoryStock)
    .where(and(eq(inventoryStock.variantId, variantId), eq(inventoryStock.businessId, businessId),
      eq(inventoryStock.locationId, locationId)))
    .for("update");
  const held = stock ? await tx.execute<{ quantity: number }>(sql`
    SELECT (GREATEST(${stock.reserved ?? 0}::float8, COALESCE((SELECT SUM(quantity) FROM inventory_reservations
          WHERE stock_id = ${stock.id} AND business_id = ${businessId} AND location_id = ${locationId} AND variant_id = ${variantId}
          AND status = 'active' AND expires_at > clock_timestamp()), 0))
      + pos_card_held_quantity(${stock.id}) + stock_transfer_held_quantity(${stock.id})
      + COALESCE((SELECT SUM(GREATEST(allocated_qty - consumed_qty, 0)) FROM offline_allocations
          WHERE business_id = ${businessId} AND location_id = ${locationId} AND variant_id = ${variantId}
          AND status = 'active'), 0))::float8 AS quantity
  `) : null;
  const otherHolds = Math.max(0, (held?.rows[0]?.quantity ?? 0) - reservationCredit);
  const available = Math.max(0, Number(stock?.quantity ?? 0) - otherHolds);
  if (!stock || !Number.isFinite(available) || available + stockTolerance < quantity) {
    throw new BadRequestError(
      `Insufficient unreserved stock at the source for variant ${variantId}. Available: ${available}, requested: ${quantity}`,
    );
  }
  const batches = await tx.select().from(inventoryBatches)
    .where(and(eq(inventoryBatches.variantId, variantId), eq(inventoryBatches.businessId, businessId),
      eq(inventoryBatches.locationId, locationId), gt(inventoryBatches.quantityRemaining, 0),
      sql`${inventoryBatches.quantityRemaining} < 'Infinity'::float8`,
      reversalOfTransferId ? sql`EXISTS (SELECT 1 FROM inventory_movements m WHERE m.business_id = ${businessId}
        AND m.location_id = ${locationId} AND m.variant_id = ${variantId} AND m.batch_id = ${inventoryBatches.id}
        AND m.movement_type = 'transfer_in' AND m.reference_type = 'stock_transfer' AND m.reference_id = ${reversalOfTransferId})` : undefined,
      or(isNull(inventoryBatches.expiryDate), sql`inventory_batches.expiry_date >= ${today}::date`)))
    .orderBy(sql`inventory_batches.expiry_date ASC NULLS LAST`, asc(inventoryBatches.id))
    .for("update");
  await lockLotsAgainstRecall(tx, businessId, batches.map((batch) => batch.manufacturerLotId));
  const eligible = batches.length === 0 ? [] : await tx.select({
    id: inventoryBatches.id, available: layerAvailability(businessId),
  }).from(inventoryBatches).where(and(eq(inventoryBatches.businessId, businessId),
    inArray(inventoryBatches.id, batches.map((batch) => batch.id))));
  const availability = new Map(eligible.map((batch) => [batch.id, batch.available]));
  const sellable = eligible.reduce((sum, batch) => sum + batch.available, 0);
  if (sellable - otherHolds + stockTolerance < quantity) {
    throw new BadRequestError(`Insufficient sellable unreserved batches for variant ${variantId} at the source.`);
  }
  const [tracking] = await tx.select({ type: products.trackingType, productType: products.productType,
    productStatus: products.status, variantStatus: productVariants.status, soldByWeight: productVariants.soldByWeight,
  }).from(productVariants).innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
    .where(and(eq(productVariants.id, variantId), eq(productVariants.businessId, businessId)));
  if (!tracking || tracking.productStatus === "inactive" || tracking.variantStatus === "inactive" ||
    (tracking.productType !== null && tracking.productType !== "physical")) {
    throw new BadRequestError(`Variant ${variantId} is unavailable for stock transfers.`);
  }
  assertTransferQuantity(quantity, tracking.soldByWeight && tracking.type !== "serial");
  if (tracking.type === "serial") {
    const count = await tx.select({ quantity: sql<number>`count(*)::int` }).from(serialNumbers).where(and(
      eq(serialNumbers.businessId, businessId), eq(serialNumbers.variantId, variantId), eq(serialNumbers.locationId, locationId),
      eq(serialNumbers.status, "in_stock"), inArray(serialNumbers.batchId, eligible.filter((batch) => batch.available > 0).map((batch) => batch.id)),
    ));
    if ((count[0]?.quantity ?? 0) - otherHolds < quantity) throw new ConflictError(`Insufficient eligible serials for variant ${variantId}.`);
  }
  return { stock, batches: batches.map((batch) => ({ ...batch, available: availability.get(batch.id) ?? 0 })),
    available: Math.min(available, sellable - otherHolds), serialTracked: tracking.type === "serial" };
}

async function consumeStockFifoAtLocation(
  tx: Tx, businessId: number, locationId: number, variantId: number, quantity: number,
  timezone: string, today: string, options: { dryRun?: boolean; pick?: TransferPickLine | undefined; reversalOfTransferId?: number | null } = {},
) {
  const { stock, batches, serialTracked } = await readTransferableStock(tx, businessId, locationId, variantId, quantity, today,
    options.dryRun ? quantity : 0, options.reversalOfTransferId ?? null);
  const selection = options.pick?.batches ? new Map(options.pick.batches.map((batch) => [batch.id, batch])) : undefined;
  const chosenSerials = options.pick?.serials;
  if (chosenSerials && (!serialTracked || chosenSerials.length !== quantity || new Set(chosenSerials).size !== quantity)) {
    throw new BadRequestError("Select one unique serial per unit on a serial-tracked line.");
  }
  const evidence = new Map((await readInsightLots(businessId, [locationId], timezone, tx, variantId))
    .map((lot) => [lot.id, lot]));
  const lots: ShippedTransferLot[] = [];
  let remaining = quantity;
  let totalCost = 0;
  for (const batch of batches) {
    if (remaining <= 1e-8) break;
    if (options.pick?.batchId && options.pick.batchId !== batch.id) continue;
    const confirmed = selection?.get(batch.id);
    if (selection && !confirmed) continue;
    let take = confirmed?.quantity ?? Math.min(batch.available, remaining);
    if (take <= 0) continue;
    if (take > batch.available + stockTolerance) throw new ConflictError("A picked lot changed. Confirm a new pick before dispatching.");
    let serials: string[] = [];
    if (serialTracked) {
      if (take < 1) continue;
      const picked = await tx.select({ id: serialNumbers.id, number: serialNumbers.serialNumber })
        .from(serialNumbers)
        .where(and(eq(serialNumbers.businessId, businessId), eq(serialNumbers.variantId, variantId),
          eq(serialNumbers.locationId, locationId), eq(serialNumbers.batchId, batch.id), eq(serialNumbers.status, "in_stock"),
          confirmed ? inArray(serialNumbers.serialNumber, confirmed.serials) : chosenSerials ? inArray(serialNumbers.serialNumber, chosenSerials) : undefined))
        .orderBy(asc(serialNumbers.id)).limit(Math.floor(take)).for("update");
      take = picked.length;
      if (!take) continue;
      if (!options.dryRun) await tx.update(serialNumbers).set({ status: "in_transit" })
        .where(inArray(serialNumbers.id, picked.map((serial) => serial.id)));
      serials = picked.map((serial) => serial.number);
    }
    if (!options.dryRun) await tx.update(inventoryBatches).set({ quantityRemaining: Math.max(0, batch.quantityRemaining - take) })
      .where(eq(inventoryBatches.id, batch.id));
    const original = evidence.get(batch.id);
    lots.push({
      sourceBatchId: batch.id, batchNumber: batch.batchNumber, quantity: take, purchasePrice: batch.purchasePrice,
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
  if (!options.dryRun) await tx.update(inventoryStock).set({ quantity: sql`greatest(0, ${inventoryStock.quantity} - ${quantity})` })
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
  storeTx?:import("../../services/audit.js").Tx,
): Promise<TransferDetail> {
  return (storeTx??db).transaction(async (tx) => {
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
    const receiptLocations = [transfer.toLocationId,
      ...(input.items?.some((item) => (item.returned ?? 0) > 0) ? [transfer.fromLocationId] : [])];
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, receiptLocations);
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

    const shipmentLines = await tx.select().from(stockTransferShipmentItems).where(and(
      eq(stockTransferShipmentItems.businessId, businessId), eq(stockTransferShipmentItems.transferId, transferId),
    )).orderBy(asc(stockTransferShipmentItems.id)).for("update");
    const openShipments = [...new Set(shipmentLines.filter((line) => line.quantityResolved < line.quantity).map((line) => line.shipmentId))];
    const shipmentId = input.shipmentId ?? (openShipments.length === 1 ? openShipments[0] : undefined);
    if (openShipments.length > 1 && !shipmentId) throw new BadRequestError("Choose the shipment being received.");
    if ((shipmentId || shipmentLines.length) && (!shipmentId || !openShipments.includes(shipmentId))) {
      throw new ConflictError("This shipment has no outstanding stock.");
    }
    const currentLines = new Map(shipmentLines.filter((line) => line.shipmentId === shipmentId).map((line) => [line.itemId, line]));
    const receiptItems = (shipmentId ? items.filter((item) => currentLines.has(item.id)) : items)
      .sort((a, b) => a.variantId - b.variantId || a.id - b.id);
    const requested = new Map(input.items?.map((entry) => [entry.itemId, entry]));
    if (input.items && requested.size !== input.items.length) throw new BadRequestError("Submit each received line once.");
    const validItemIds = new Set(receiptItems.map((item) => item.id));
    if ([...requested.keys()].some((id) => !validItemIds.has(id))) {
      throw new BadRequestError("One or more receipt lines do not belong to this transfer.");
    }
    await lockTransferStock(tx, businessId, receiptLocations, receiptItems.map((item) => item.variantId));
    const receipt: TransferReceiptLine[] = [];
    let fullyReceived = (reservationExpired(transfer) || !items.some((item) => item.quantityReserved > 0)) && openShipments.length <= 1;
    let shortfall = 0;
    const today = businessLocalDate(new Date(), await getBusinessTimezone(tx, businessId));
    const legacyExpiry = shipmentId ? [] : await tx.select({ itemId: stockTransferExceptions.itemId,
      quantity: sql<number>`SUM(${stockTransferExceptions.quantity})::float8`,
    }).from(stockTransferExceptions).where(and(eq(stockTransferExceptions.businessId, businessId),
      eq(stockTransferExceptions.transferId, transferId), eq(stockTransferExceptions.kind, "expired"),
      isNull(stockTransferExceptions.shipmentId))).groupBy(stockTransferExceptions.itemId);
    const expiredByItem = new Map(legacyExpiry.map(({ itemId, quantity }) => [itemId, quantity]));
    const fractionalVariants = new Set((await tx.select({ id: productVariants.id }).from(productVariants)
      .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
      .where(and(eq(productVariants.businessId, businessId), inArray(productVariants.id, receiptItems.map((item) => item.variantId)),
        eq(productVariants.soldByWeight, true), sql`${products.trackingType} IS DISTINCT FROM 'serial'`))).map((row) => row.id));

    for (const item of receiptItems) {
      const shipmentLine = currentLines.get(item.id);
      const consumedOffset = shipmentLine?.quantityResolved ?? baseQuantity(item.quantityReceived + (expiredByItem.get(item.id) ?? 0));
      const shippedLots = shipmentLine?.lots ?? item.shippedLots;
      const outstanding = baseQuantity((shipmentLine?.quantity ?? item.quantityShipped) - consumedOffset);
      const entry = requested.get(item.id);
      if (entry?.expectedReceived !== undefined && entry.expectedReceived !== item.quantityReceived) {
        throw new ConflictError("This transfer has a newer receipt. Refresh it before submitting another count.");
      }
      const receiveNow =
        input.items === undefined ? outstanding : (entry?.quantity ?? 0);
      const returned = entry?.returned ?? 0;
      const damaged = entry?.damaged ?? 0;
      for (const quantity of [receiveNow, returned, damaged]) {
        assertTransferQuantity(quantity, fractionalVariants.has(item.variantId) || !Number.isInteger(outstanding));
      }
      if (!input.forceComplete && (returned || damaged)) throw new BadRequestError("Record returned or damaged units when closing the transfer.");
      const reported = baseQuantity(receiveNow + returned + damaged);
      if (reported > outstanding) {
        throw new BadRequestError(`Cannot receive more than was shipped for item ${item.id}. Outstanding: ${outstanding}`);
      }
      const missing = input.forceComplete ? baseQuantity(outstanding - reported) : 0;
      const reason = input.reasons?.[String(item.id)] ?? null;
      if ((returned || damaged || missing) && (reason?.length ?? 0) < 3) {
        throw new BadRequestError("Enter a reason for every line you are closing short.");
      }
      const accounted = baseQuantity(reported + missing);
      fullyReceived &&= accounted === outstanding;
      if (!accounted) continue;
      const legacySerials = item.serialNumbers ?? [];
      const shipmentSerials = shipmentLine?.lots.flatMap((lot) => lot.serials) ?? [];
      const previousSerials = shipmentLine?.resolvedSerials.length ? shipmentLine.resolvedSerials : shipmentSerials.slice(0, consumedOffset);
      const serialsAlreadyResolved = new Set(previousSerials);
      const pendingSerialLots = shipmentSerials.length ? (shippedLots ?? []).flatMap((lot) => {
        const serials = lot.serials.filter((serial) => !serialsAlreadyResolved.has(serial));
        return serials.length ? [{ ...lot, serials, quantity: serials.length }] : [];
      }) : null;
      const segment = (offset: number, quantity: number): TransferCustodyLot[] => {
        if (quantity === 0) return [];
        if (pendingSerialLots) return sliceTransferLots(pendingSerialLots, offset - consumedOffset, quantity);
        const legacySlice = legacySerials.slice(offset, offset + quantity);
        if (!shippedLots && legacySerials.length && legacySlice.length !== quantity) {
          throw new ConflictError(`The shipped serials do not cover the receipt for item ${item.id}.`);
        }
        return shippedLots ? sliceTransferLots(shippedLots, offset, quantity) : [{
            sourceBatchId: null, purchasePrice: Number(item.unitCost), additionalCostPerUnit: null,
            acquiredOn: null, manufacturedOn: null, expiresOn: null, expiryKnown: false,
            quantity, serials: legacySlice,
        }];
      };
      let receivedLots = segment(consumedOffset, receiveNow);
      let returnedLots = segment(consumedOffset + receiveNow, returned);
      let damagedLots = segment(consumedOffset + receiveNow + returned, damaged);
      let missingLots = segment(consumedOffset + receiveNow + returned + damaged, missing);
      const dispositionSerials = entry?.dispositionSerials ?? [];
      const receivedSerials = entry?.receivedSerials;
      const classifiedLots = [...returnedLots, ...damagedLots, ...missingLots];
      if (classifiedLots.some((lot) => lot.serials.length > 0)) {
        const outstandingLots = segment(consumedOffset, outstanding);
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
      if (receivedSerials) {
        const availableLots = classifiedLots.length ? receivedLots : segment(consumedOffset, outstanding);
        const eligible = new Set(availableLots.flatMap((lot) => lot.serials));
        const scanned = new Set(receivedSerials);
        if (scanned.size !== receiveNow || scanned.size !== receivedSerials.length || receivedSerials.some((serial) => !eligible.has(serial)) ||
          (!shipmentLine && receivedSerials.some((serial) => !receivedLots.some((lot) => lot.serials.includes(serial))))) {
          throw new BadRequestError("Scanned serials must match the received quantity and the remaining shipment.");
        }
        receivedLots = availableLots.flatMap((lot) => {
          const serials = lot.serials.filter((serial) => scanned.has(serial));
          return serials.length ? [{ ...lot, serials, quantity: serials.length }] : [];
        });
      }
      const expiredLots = receivedLots.filter((lot) => lot.expiresOn !== null && lot.expiresOn < today);
      receivedLots = receivedLots.filter((lot) => lot.expiresOn === null || lot.expiresOn >= today);
      if (returnedLots.some((lot) => lot.expiresOn !== null && lot.expiresOn < today)) {
        throw new ConflictError("Expired lots cannot be returned as sellable stock.");
      }
      const quarantined = baseQuantity(expiredLots.reduce((sum, lot) => sum + lot.quantity, 0));
      const accepted = baseQuantity(receiveNow - quarantined);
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
        await restoreTransferLots(tx, { lots, locationId, businessId, variantId: item.variantId, transferId: transfer.id,
          batchPrefix: `${transfer.transferNumber}-${item.id}-${shipmentId ?? 0}-${consumedOffset}${referenceType === "stock_transfer_return" ? "-RT" : ""}`,
          referenceType, moveSerials: (lot, batchId) => setSerials(lot, "in_stock", locationId, batchId),
        });
      };
      await restoreLots(receivedLots, transfer.toLocationId, accepted, "stock_transfer");
      await restoreLots(returnedLots, transfer.fromLocationId, returned, "stock_transfer_return");
      for (const lot of damagedLots) await setSerials(lot, "damaged", transfer.toLocationId, null);
      for (const lot of expiredLots) await setSerials(lot, "damaged", transfer.toLocationId, null);
      for (const lot of missingLots) await setSerials(lot, "lost", transfer.fromLocationId, lot.sourceBatchId);

      await tx
        .update(stockTransferItems)
        .set({ quantityReceived: baseQuantity(item.quantityReceived + accepted) })
        .where(eq(stockTransferItems.id, item.id));
      if (shipmentLine) await tx.update(stockTransferShipmentItems).set({ quantityResolved: baseQuantity(consumedOffset + accounted),
        resolvedSerials: [...previousSerials, ...[...receivedLots, ...returnedLots, ...damagedLots, ...expiredLots, ...missingLots].flatMap((lot) => lot.serials)],
      })
        .where(eq(stockTransferShipmentItems.id, shipmentLine.id));

      const exceptions = [
        { kind: "damaged" as const, lots: damagedLots, quantity: damaged, reason },
        { kind: "missing" as const, lots: missingLots, quantity: missing, reason },
        { kind: "expired" as const, lots: expiredLots, quantity: quarantined, reason: "Expired before receipt" },
      ].filter((exception) => exception.quantity > 0);
      for (const exception of exceptions) await tx.insert(stockTransferExceptions).values({
        ...exception, reason: exception.reason ?? "Stock exception", businessId, transferId, itemId: item.id, shipmentId: shipmentId ?? null,
      });

      const acceptedSerials = receivedLots.flatMap((lot) => lot.serials);
      receipt.push({ itemId: item.id, received: accepted, returned, damaged, missing, reason,
        ...(quarantined > 0 && { quarantined }),
        ...(shipmentId && { shipmentId }),
        ...(acceptedSerials.length > 0 && { receivedSerials: acceptedSerials }),
        ...(dispositionSerials.length > 0 && { dispositionSerials }) });
      if (damaged + missing + quarantined > 0) {
        shortfall += damaged + missing + quarantined;
        await tx.insert(transferDiscrepancies).values({
          businessId,
          transferId,
          itemId: item.id,
          shippedQty: item.quantityShipped,
          receivedQty: baseQuantity(item.quantityReceived + accepted),
          difference: baseQuantity(damaged + missing + quarantined),
          reason: reason ?? (quarantined ? "Expired before receipt" : null),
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

async function restoreTransferLots(tx: Tx, input: { lots: TransferCustodyLot[]; businessId: number; locationId: number;
  variantId: number; transferId: number; batchPrefix: string; referenceType: string;
  moveSerials: (lot: TransferCustodyLot, batchId: number) => Promise<void> }) {
  const { lots, businessId, locationId, variantId, transferId, batchPrefix, referenceType } = input;
  const sourceIds = lots.flatMap((lot) => lot.sourceBatchId === null ? [] : [lot.sourceBatchId]);
  const sources = sourceIds.length === 0 ? [] : await tx.select({
    id: inventoryBatches.id, manufacturerLotId: inventoryBatches.manufacturerLotId,
  }).from(inventoryBatches).where(and(
    eq(inventoryBatches.businessId, businessId), eq(inventoryBatches.variantId, variantId),
    inArray(inventoryBatches.id, sourceIds),
  ));
  const lotBySource = new Map(sources.map((batch) => [batch.id, batch.manufacturerLotId]));
  const quantity = baseQuantity(lots.reduce((sum, lot) => sum + lot.quantity, 0));
  await tx.insert(inventoryStock).values({ businessId, locationId, variantId, quantity })
    .onConflictDoUpdate({ target: [inventoryStock.businessId, inventoryStock.variantId, inventoryStock.locationId],
      set: { quantity: sql`coalesce(${inventoryStock.quantity}, 0) + ${quantity}` } });
  for (const [index, lot] of lots.entries()) {
    const [batch] = await tx.insert(inventoryBatches).values({
      businessId, locationId, variantId, batchNumber: `${batchPrefix}-${index}`, purchasePrice: lot.purchasePrice,
      additionalCostPerUnit: lot.additionalCostPerUnit, quantityReceived: lot.quantity, quantityRemaining: lot.quantity,
      sourceBatchId: lot.sourceBatchId, originalAcquiredOn: lot.acquiredOn,
      manufacturerLotId: lot.sourceBatchId === null ? null : lotBySource.get(lot.sourceBatchId) ?? null,
      manufacturedDate: lot.manufacturedOn ? new Date(lot.manufacturedOn + "T00:00:00Z") : null,
      expiryDate: lot.expiresOn ? new Date(lot.expiresOn + "T00:00:00Z") : null, transferExpiryKnown: lot.expiryKnown,
    }).returning({ id: inventoryBatches.id });
    if (!batch) throw new ConflictError("Unable to record the received transfer lot.");
    await input.moveSerials(lot, batch.id);
    await tx.insert(inventoryMovements).values({ businessId, variantId, locationId, batchId: batch.id,
      movementType: "transfer_in", quantity: lot.quantity, referenceType, referenceId: transferId });
  }
}

export async function resolveStockTransferException(
  businessId: number, userId: number, callerIsOwner: boolean, transferId: number, exceptionId: number, reason: string,
  resolution: "written_off" | "received" | "returned",
): Promise<TransferDetail> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(and(
      eq(stockTransfers.businessId, businessId), eq(stockTransfers.id, transferId),
    )).for("update");
    if (!transfer) throw new NotFoundError("Transfer not found.");
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [transfer.fromLocationId, transfer.toLocationId]);
    const [exception] = await tx.select().from(stockTransferExceptions).where(and(
      eq(stockTransferExceptions.businessId, businessId), eq(stockTransferExceptions.transferId, transferId),
      eq(stockTransferExceptions.id, exceptionId),
    )).for("update");
    if (!exception) throw new NotFoundError("Transfer exception not found.");
    if (exception.resolvedAt) {
      if (exception.resolvedBy === userId && exception.resolution === reason && exception.resolutionKind === resolution) {
        return getTransferDetailInTx(tx, businessId, transferId);
      }
      throw new ConflictError("This transfer exception was already resolved.");
    }
    const value = roundMoney(exception.lots.reduce((sum, lot) => sum + lot.quantity * (lot.purchasePrice + (lot.additionalCostPerUnit ?? 0)), 0));
    const locationId = resolution === "returned" || (resolution === "written_off" && exception.kind === "missing")
      ? transfer.fromLocationId : transfer.toLocationId;
    if (resolution !== "written_off") {
      const [item] = await tx.select().from(stockTransferItems).where(and(eq(stockTransferItems.id, exception.itemId),
        eq(stockTransferItems.businessId, businessId), eq(stockTransferItems.transferId, transfer.id))).for("update");
      if (!item) throw new ConflictError("The exception has no transfer line.");
      const today = businessLocalDate(new Date(), await getBusinessTimezone(tx, businessId));
      if (exception.kind === "expired" || exception.lots.some((lot) => lot.expiresOn !== null && lot.expiresOn < today)) {
        throw new ConflictError("Expired stock cannot be recovered into sellable inventory.");
      }
      await lockTransferStock(tx, businessId, locationId, [item.variantId]);
      const sourceIds = exception.lots.flatMap((lot) => lot.sourceBatchId === null ? [] : [lot.sourceBatchId]);
      if (sourceIds.length > 0) {
        const sourceLots = await tx.select({ id: inventoryBatches.manufacturerLotId }).from(inventoryBatches)
          .where(and(eq(inventoryBatches.businessId, businessId), inArray(inventoryBatches.id, sourceIds)));
        await lockLotsAgainstRecall(tx, businessId, sourceLots.map((lot) => lot.id));
        const [recalled] = await tx.select({ id: inventoryBatches.id }).from(inventoryBatches)
          .where(and(eq(inventoryBatches.businessId, businessId), inArray(inventoryBatches.id, sourceIds),
            lotIsRecalled(businessId, sql`${inventoryBatches.manufacturerLotId}`))).limit(1);
        if (recalled) throw new ConflictError("A recalled lot cannot be recovered into sellable inventory.");
      }
      await restoreTransferLots(tx, { lots: exception.lots, businessId, locationId, variantId: item.variantId,
        transferId: transfer.id, batchPrefix: `${transfer.transferNumber}-REC-${exception.id}`,
        referenceType: resolution === "received" ? "stock_transfer" : "stock_transfer_return",
        moveSerials: async (lot, batchId) => {
          if (!lot.serials.length) return;
          const missing = exception.kind === "missing";
          const moved = await tx.update(serialNumbers).set({ locationId, batchId, status: "in_stock" }).where(and(
            eq(serialNumbers.businessId, businessId), eq(serialNumbers.variantId, item.variantId),
            eq(serialNumbers.locationId, missing ? transfer.fromLocationId : transfer.toLocationId),
            eq(serialNumbers.status, missing ? "lost" : "damaged"), inArray(serialNumbers.serialNumber, lot.serials),
          )).returning({ id: serialNumbers.id });
          if (moved.length !== lot.serials.length) throw new ConflictError("The recorded serials are no longer in exception custody.");
        },
      });
      if (resolution === "received") await tx.update(stockTransferItems)
        .set({ quantityReceived: baseQuantity(item.quantityReceived + exception.quantity) }).where(eq(stockTransferItems.id, item.id));
    } else if (value > 0 && await isLedgerActivatedInTx(tx, businessId)) {
      await postJournalEntry(tx, { businessId, actorUserId: userId, sourceType: "stock_transfer_loss", sourceId: exception.id,
        memo: `Transfer ${transfer.transferNumber} stock write-off`, cashFlowCategory: "operating", lines: [
          { accountCode: "5070", debit: value, locationId }, { accountCode: "1050", credit: value, locationId },
        ] });
    }
    await tx.update(stockTransferExceptions).set({ resolvedAt: new Date(), resolvedBy: userId, resolution: reason, resolutionKind: resolution })
      .where(eq(stockTransferExceptions.id, exception.id));
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId, action: `stock_transfer.exception_${resolution}`,
      entityType: "stock_transfer", entityId: transferId, metadata: { exceptionId, quantity: exception.quantity, kind: exception.kind, reason } });
    return getTransferDetailInTx(tx, businessId, transferId);
  });
}

/** Close unshipped commitments while preserving all shipment custody. */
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
    await assertCallerAccessesLocations(businessId, userId, callerIsOwner, [
      transfer.fromLocationId,
      transfer.toLocationId,
    ]);

    const items = await tx.select({ variantId: stockTransferItems.variantId })
      .from(stockTransferItems).where(and(eq(stockTransferItems.businessId, businessId),
        eq(stockTransferItems.transferId, transferId), gt(stockTransferItems.quantityReserved, 0)));
    if (transfer.status !== "draft" && items.length === 0) {
      throw new ConflictError("There are no unshipped commitments to cancel.");
    }
    await lockTransferStock(tx, businessId, transfer.fromLocationId, items.map((item) => item.variantId));
    await tx.update(stockTransferItems).set({ quantityReserved: 0, reservedStockId: null })
      .where(and(eq(stockTransferItems.businessId, businessId), eq(stockTransferItems.transferId, transferId)));

    const [openShipment] = await tx.select({ id: stockTransferShipmentItems.id }).from(stockTransferShipmentItems).where(and(
      eq(stockTransferShipmentItems.businessId, businessId), eq(stockTransferShipmentItems.transferId, transferId),
      sql`${stockTransferShipmentItems.quantityResolved} < ${stockTransferShipmentItems.quantity}`,
    )).limit(1);
    const status = transfer.status === "draft" ? "cancelled" : openShipment ? transfer.status : "received";
    await tx
      .update(stockTransfers)
      .set({ status, pendingPick: null, reservationExpiresAt: null, ...(status === "received" && { receivedAt: new Date() }), updatedAt: new Date() })
      .where(eq(stockTransfers.id, transferId));
    await recordAuditInTx(tx, {
      businessId, actorUserId: userId, locationId: transfer.fromLocationId,
      action: status === "cancelled" ? "stock_transfer.cancelled" : "stock_transfer.remaining_cancelled",
      entityType: "stock_transfer", entityId: transferId,
    });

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
  inTransit: number;
  delayedShipments: number;
  unresolvedExceptions: number;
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
  const today = businessLocalDate(new Date(), await getBusinessTimezone(db, businessId));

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
        SELECT COALESCE(SUM(i.quantity), 0)::float8 FROM stock_transfer_items i WHERE i.transfer_id = ${stockTransfers.id}
      )`,
      inTransit: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM stock_transfer_shipments sh
          WHERE sh.business_id = ${stockTransfers.businessId} AND sh.transfer_id = ${stockTransfers.id})
        THEN (SELECT COALESCE(SUM(si.quantity - si.quantity_resolved), 0)::float8 FROM stock_transfer_shipment_items si
          WHERE si.business_id = ${stockTransfers.businessId} AND si.transfer_id = ${stockTransfers.id})
        WHEN ${stockTransfers.status} IN ('shipped', 'partially_received')
        THEN (SELECT COALESCE(SUM(i.quantity_shipped - i.quantity_received), 0)::float8 FROM stock_transfer_items i
          WHERE i.business_id = ${stockTransfers.businessId} AND i.transfer_id = ${stockTransfers.id}) ELSE 0 END`,
      delayedShipments: sql<number>`(SELECT count(*)::int FROM stock_transfer_shipments sh
        WHERE sh.business_id = ${stockTransfers.businessId} AND sh.transfer_id = ${stockTransfers.id}
          AND sh.expected_date < ${today}::date AND EXISTS (SELECT 1 FROM stock_transfer_shipment_items si
            WHERE si.business_id = sh.business_id AND si.transfer_id = sh.transfer_id AND si.shipment_id = sh.id
              AND si.quantity_resolved < si.quantity))`,
      unresolvedExceptions: sql<number>`(SELECT count(*)::int FROM stock_transfer_exceptions e
        WHERE e.business_id = ${stockTransfers.businessId} AND e.transfer_id = ${stockTransfers.id} AND e.resolved_at IS NULL)`,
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

export async function getTransferExpenses(businessId: number, userId: number, callerIsOwner: boolean, transferId: number) {
  const transfer = await getTransferDetail(businessId, userId, callerIsOwner, transferId);
  const endpointIds = [transfer.fromLocationId, transfer.toLocationId];
  await assertCallerAccessesLocations(businessId, userId, callerIsOwner, endpointIds);
  const eligible = and(eq(expenses.businessId, businessId), isNull(expenses.deletedAt), isNull(expenses.saleId),
    inArray(expenses.locationId, endpointIds));
  const columns = { id: expenses.id, title: expenses.title, amount: expenses.amount, expenseDate: expenses.expenseDate,
    locationId: expenses.locationId, paidAmount: expenses.paidAmount };
  const [linked, candidates] = await Promise.all([
    db.select(columns).from(expenses).where(and(eligible, eq(expenses.stockTransferId, transferId))).orderBy(desc(expenses.expenseDate)),
    db.select(columns).from(expenses).where(and(eligible, isNull(expenses.stockTransferId)))
      .orderBy(desc(expenses.expenseDate), desc(expenses.id)).limit(50),
  ]);
  return { linked, candidates, totals: { booked: roundMoney(linked.reduce((sum, row) => sum + row.amount, 0)),
    paid: roundMoney(linked.reduce((sum, row) => sum + row.paidAmount, 0)) } };
}

export async function linkTransferExpense(businessId: number, userId: number, callerIsOwner: boolean, transferId: number, expenseId: number) {
  const transfer = await getTransferDetail(businessId, userId, callerIsOwner, transferId);
  const endpoints = [transfer.fromLocationId, transfer.toLocationId];
  await assertCallerAccessesLocations(businessId, userId, callerIsOwner, endpoints);
  await db.transaction(async (tx) => {
    const [expense] = await tx.select({ id: expenses.id, stockTransferId: expenses.stockTransferId, locationId: expenses.locationId })
      .from(expenses).where(and(eq(expenses.id, expenseId), eq(expenses.businessId, businessId), isNull(expenses.deletedAt),
        isNull(expenses.saleId), inArray(expenses.locationId, endpoints))).for("update");
    if (!expense) throw new NotFoundError("An eligible operating expense was not found.");
    if (expense.stockTransferId === transferId) return;
    if (expense.stockTransferId !== null) throw new ConflictError("This expense is already linked to another transfer.");
    await tx.update(expenses).set({ stockTransferId: transferId }).where(eq(expenses.id, expense.id));
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId: expense.locationId ?? transfer.fromLocationId,
      action: "stock_transfer.expense_linked", entityType: "stock_transfer", entityId: transferId, metadata: { expenseId } });
  });
  return getTransferExpenses(businessId, userId, callerIsOwner, transferId);
}
