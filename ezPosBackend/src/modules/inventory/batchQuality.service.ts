import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { inventoryBatchQualityCases as cases, inventoryBatchQualityEvents as events, inventoryLotRecalls as recalls } from "../../db/schema/inventoryBatchQuality.js";
import { inventoryManufacturerLots as lots } from "../../db/schema/inventoryManufacturerLots.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { isLedgerActivatedInTx, postJournalEntry } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { lockLotsAgainstRecall, lotIsRecalled, quarantinedQuantity } from "./batchAvailability.js";
import { businessExpiryDateSql } from "./batchExpiry.js";
import { decrementStockGuarded } from "./inventory.service.js";

interface QualityInput {
  action: "quarantine" | "release" | "dispose";
  quantity: number;
  reason: string;
  requestKey: string;
  serialNumber?: string | undefined;
  caseId?: number | undefined;
}

async function lockRequest(tx: Tx, businessId: number, requestKey: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`batch-quality:${businessId}:${requestKey}`}, 0))`);
}

export async function applyBatchQuality(
  businessId: number, actorUserId: number, batchId: number, locationScope: ReportLocationScope | undefined, input: QualityInput,
) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, businessId, input.requestKey);
    const [target] = (await tx.execute<{ locationId: number; variantId: number; trackingType: string }>(sql`
      SELECT b.location_id AS "locationId", b.variant_id AS "variantId", p.tracking_type AS "trackingType"
      FROM inventory_batches b JOIN product_variants v ON v.business_id = b.business_id AND v.id = b.variant_id
      JOIN products p ON p.business_id = v.business_id AND p.id = v.product_id
      WHERE b.business_id = ${businessId} AND b.id = ${batchId} AND b.location_id IS NOT NULL
      ${reportLocationFilter(sql`b.location_id`, locationScope)}
    `)).rows;
    if (!target) throw new NotFoundError("Batch not found.");
    const { locationId, variantId, trackingType } = target;
    if (trackingType === "serial" ? !input.serialNumber || input.quantity !== 1 : !!input.serialNumber) {
      throw new ConflictError("For serial stock, choose exactly one matching serial per action.");
    }
    const requestHash = sha256OfJson({ batchId, ...input });
    const [previous] = await tx.select().from(events)
      .where(and(eq(events.businessId, businessId), eq(events.requestKey, input.requestKey)));
    if (previous) {
      if (previous.requestHash !== requestHash) throw new ConflictError("This request key already records a different action.");
      return { eventId: previous.id, caseId: previous.caseId };
    }

    await tx.select({ id: inventoryStock.id }).from(inventoryStock)
      .where(and(eq(inventoryStock.businessId, businessId), eq(inventoryStock.locationId, locationId),
        eq(inventoryStock.variantId, variantId))).for("update");
    const serial = input.serialNumber;
    if (serial) {
      const expected = input.caseId ? "quarantined" : "in_stock";
      const next = input.action === "release" ? "in_stock" : input.action === "dispose" ? "disposed" : "quarantined";
      const changed = await tx.execute(sql`UPDATE serial_numbers SET status=${next}::serial_status
        WHERE business_id=${businessId} AND location_id=${locationId} AND variant_id=${variantId}
          AND batch_id=${batchId} AND serial_number=${serial} AND status=${expected}::serial_status
        RETURNING id`);
      if (!changed.rows.length) throw new ConflictError("Serial unavailable or outside this batch.");
    }
    const batchScope = and(eq(inventoryBatches.businessId, businessId), eq(inventoryBatches.id, batchId),
      eq(inventoryBatches.locationId, locationId), eq(inventoryBatches.variantId, variantId));
    const [batch] = await tx.select().from(inventoryBatches).where(batchScope).for("update");
    if (!batch) throw new NotFoundError("Batch not found.");
    await lockLotsAgainstRecall(tx, businessId, [batch.manufacturerLotId]);
    const restriction = (await tx.execute<{ recalled: boolean; expired: boolean; quarantined: number }>(sql`
      SELECT ${lotIsRecalled(businessId, batch.manufacturerLotId)} AS recalled,
        coalesce(${batch.expiryDate?.toISOString().slice(0, 10) ?? null}::date < ${businessExpiryDateSql(businessId)}, false) AS expired,
        ${quarantinedQuantity(businessId, batchId)} AS quarantined
    `)).rows[0]!;

    const { quantity, action } = input;
    if (quantity > batch.quantityRemaining) throw new ConflictError("The quantity exceeds physical stock in this batch.");
    let caseId = input.caseId ?? null;
    if (action === "quarantine") {
      if (restriction.recalled) throw new ConflictError("This manufacturer lot is already recalled.");
      if (quantity > batch.quantityRemaining - restriction.quarantined) throw new ConflictError("The batch has fewer unquarantined units.");
      const [created] = await tx.insert(cases).values({ businessId, batchId, serialNumber: serial ?? null, openQuantity: quantity }).returning({ id: cases.id });
      caseId = created!.id;
    } else if (caseId !== null) {
      const scope = and(eq(cases.businessId, businessId), eq(cases.batchId, batchId), eq(cases.id, caseId));
      const [openCase] = await tx.select().from(cases).where(scope).for("update");
      if (!openCase || openCase.serialNumber !== (serial ?? null) || quantity > openCase.openQuantity) throw new ConflictError("The case has fewer quarantined units.");
      if (action === "release" && (restriction.recalled || restriction.expired)) {
        throw new ConflictError("Expired or recalled inventory cannot be released.");
      }
      await tx.update(cases).set({ openQuantity: openCase.openQuantity - quantity }).where(scope);
    } else {
      if (action === "release") throw new ConflictError("Choose an open quarantine case to release.");
      if (!restriction.expired && !restriction.recalled) throw new ConflictError("Quarantine the units before disposal.");
      if (quantity > batch.quantityRemaining - restriction.quarantined) throw new ConflictError("Choose a quarantine case for those units.");
    }

    const unitCost = action === "dispose" ? batch.landedCostPerUnit : null;
    const [event] = await tx.insert(events).values({
      businessId, batchId, locationId, caseId, actorUserId, action,
      serialNumber: serial ?? null, quantity, unitCost, requestKey: input.requestKey, requestHash, reason: input.reason,
    }).returning({ id: events.id });
    if (!event) throw new Error("Quality event was not recorded.");

    if (action === "dispose" && unitCost !== null) {
      if (!await decrementStockGuarded(tx, { businessId, locationId, variantId, quantity })) {
        throw new ConflictError("Physical stock is below the disposal quantity. Reconcile the batch first.");
      }
      await tx.update(inventoryBatches).set({ quantityRemaining: batch.quantityRemaining - quantity }).where(batchScope);
      await tx.insert(inventoryMovements).values({ businessId, variantId, locationId, batchId, movementType: "adjustment",
        referenceType: "batch_disposal", referenceId: event.id, quantity: -quantity });
      const value = roundMoney(quantity * unitCost);
      if (value > 0 && await isLedgerActivatedInTx(tx, businessId)) {
        await postJournalEntry(tx, {
          businessId, actorUserId, sourceType: "batch_disposal", sourceId: event.id,
          memo: `Disposal of batch ${batch.batchNumber}`, cashFlowCategory: "operating",
          lines: [{ accountCode: "5070", debit: value, locationId }, { accountCode: "1050", credit: value, locationId }],
        });
      }
    }
    await recordAuditInTx(tx, { businessId, actorUserId, locationId, action: `inventory.batch_${action}`,
      entityType: "inventory_batch", entityId: batchId, metadata: { eventId: event.id, caseId, quantity, serialNumber: serial ?? null, reason: input.reason } });
    return { eventId: event.id, caseId };
  });
}

export async function activateManufacturerLotRecall(
  businessId: number, actorUserId: number, lotId: number, reason: string, requestKey: string,
) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, businessId, requestKey);
    const [lot] = await tx.select().from(lots).where(and(eq(lots.businessId, businessId), eq(lots.id, lotId))).for("update");
    if (!lot) throw new NotFoundError("Manufacturer lot not found.");
    const [previous] = await tx.select().from(recalls).where(and(
      eq(recalls.businessId, businessId), sql`(${recalls.lotId} = ${lotId} OR ${recalls.requestKey} = ${requestKey})`,
    )).limit(1);
    if (previous) {
      if (previous.lotId !== lotId || previous.reason !== reason || previous.requestKey !== requestKey) {
        throw new ConflictError("This manufacturer lot or request already has a recall.");
      }
      return { recallId: previous.id };
    }
    const [created] = await tx.insert(recalls).values({
      businessId, actorUserId, lotId, variantId: lot.variantId, reason, requestKey,
    }).returning({ id: recalls.id });
    const recallId = created!.id;
    await recordAuditInTx(tx, { businessId, actorUserId, action: "inventory.lot_recalled",
      entityType: "inventory_manufacturer_lot", entityId: lotId, metadata: { recallId, reason } });
    return { recallId };
  });
}
