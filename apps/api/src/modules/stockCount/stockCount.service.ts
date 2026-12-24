import { quarantinedQuantity } from "../inventory/batchAvailability.js";
import { and, asc, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import {
  foldVariantOptionRows,
  variantNameFromMap,
  variantOptionsFromMap,
} from "../../utils/variantDisplay.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import {
  stockCountLines,
  stockCountObservations,
  stockCountSessions,
} from "../../db/schema/stockCount.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { serialNumbers } from "../../db/schema/serialNumbers.js";
import { inventoryLossThreshold, readInventoryLossPolicy } from "../inventory/inventoryLossPolicy.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { recordAuditInTx } from "../../services/audit.js";
import { createHmac } from "node:crypto";
import { env } from "../../config/env.js";
import { consumeApprovalInTx, isApprovalRequired } from "../../services/managerApproval.js";
import { canonicalJsonStringify } from "../../utils/canonicalJson.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { postStockCountLedgerEntry } from "../landed-cost/landed-cost.ledger.js";
type CountTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const roundQuantity = (value: number) => Math.round(value * 10_000) / 10_000;

async function latestObservations(executor: typeof db | CountTx, businessId: number, sessionId: number) {
  const rows = await executor.selectDistinctOn([stockCountObservations.variantId]).from(stockCountObservations)
    .where(and(eq(stockCountObservations.businessId, businessId), eq(stockCountObservations.sessionId, sessionId)))
    .orderBy(asc(stockCountObservations.variantId), desc(stockCountObservations.id));
  return new Map(rows.map((row) => [row.variantId, row]));
}

/**
 * Stock-count sessions (Module 2A/2B): create a count (whole location or a
 * variant subset for cycle counts), count by barcode/SKU (partial counts
 * fine), then approve. Submission captures the system balance under a lock.
 * Approval applies the variance measured at submission to the live balance.
 */

export interface CreateSessionInput {
  businessId: number;
  locationId: number;
  actorUserId: number;
  note?: string | null;
  /** Cycle-count subset: only these variants are lined up. */
  variantIds?: number[] | undefined;
  categoryId?: number | undefined;
  sample?: { mode: "random" | "high_value"; size: number } | undefined;
  blind?: boolean | undefined;
}

export async function createStockCountSession(input: CreateSessionInput, parent?: CountTx) {
  return (parent ?? db).transaction(async (tx) => {
    let lines: { variantId: number; expected: number }[];
    if (input.variantIds && input.variantIds.length > 0) {
      const uniqueIds = [...new Set(input.variantIds)];
      const rows = await tx
        .select({
          variantId: inventoryStock.variantId,
          quantity: inventoryStock.quantity,
        })
        .from(inventoryStock)
        .innerJoin(productVariants, and(eq(productVariants.id, inventoryStock.variantId), eq(productVariants.businessId, input.businessId)))
        .where(
          and(
            eq(inventoryStock.businessId, input.businessId),
            eq(inventoryStock.locationId, input.locationId),
            inArray(inventoryStock.variantId, uniqueIds),
          ),
        );
      if (rows.length !== uniqueIds.length) {
        throw new NotFoundError(
          "One or more variants have no stock record at this location.",
        );
      }
      lines = rows.map((r) => ({
        variantId: r.variantId,
        expected: roundQuantity(r.quantity ?? 0),
      }));
    } else {
      const candidates = tx
        .select({
          variantId: inventoryStock.variantId,
          quantity: inventoryStock.quantity,
        })
        .from(inventoryStock)
        .innerJoin(productVariants, and(eq(productVariants.id, inventoryStock.variantId), eq(productVariants.businessId, input.businessId)))
        .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, input.businessId)))
        .where(
          and(
            eq(inventoryStock.businessId, input.businessId),
            eq(inventoryStock.locationId, input.locationId),
            input.categoryId ? eq(products.categoryId, input.categoryId) : undefined,
            input.sample ? eq(products.status, "active") : undefined,
            input.sample ? gt(inventoryStock.quantity, 0) : undefined,
          ),
        );
      const rows = !input.sample ? await candidates : await candidates.orderBy(input.sample.mode === "random" ? sql`random()` : sql`(
        SELECT coalesce(sum(${inventoryBatches.quantityRemaining} * ${inventoryBatches.landedCostPerUnit}), 0)
        FROM ${inventoryBatches}
        WHERE ${inventoryBatches.businessId} = ${input.businessId} AND ${inventoryBatches.locationId} = ${input.locationId}
          AND ${inventoryBatches.variantId} = ${inventoryStock.variantId} AND ${inventoryBatches.quantityRemaining} > 0
      ) DESC`, inventoryStock.variantId).limit(input.sample.size);
      if (rows.length === 0) {
        throw new BadRequestError(
          "This location has no stock to count yet.",
        );
      }
      lines = rows.map((r) => ({
        variantId: r.variantId,
        expected: roundQuantity(r.quantity ?? 0),
      }));
    }

    if (!lines.length) throw new BadRequestError("This location has no balances to count.");
    const [session] = await tx
      .insert(stockCountSessions)
      .values({
        businessId: input.businessId,
        locationId: input.locationId,
        createdByUserId: input.actorUserId,
        note: input.note ?? null,
        scope: {
          submissionBaseline: true, blind: input.blind === true,
          ...(input.variantIds?.length && { variantIds: input.variantIds }),
          ...(!input.variantIds?.length && input.categoryId && { categoryIds: [input.categoryId] }),
          ...(input.sample && { selection: input.sample.mode }),
        },
      })
      .returning({ id: stockCountSessions.id });
    if (!session) throw new Error("Session insert returned no row.");

    await tx.insert(stockCountLines).values(
      lines.map((line) => ({
        businessId: input.businessId,
        sessionId: session.id,
        variantId: line.variantId,
        expectedQuantity: line.expected,
      })),
    );

    await recordAuditInTx(tx, {
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      action: "stock_count.created",
      entityType: "stock_count_session",
      entityId: session.id,
      metadata: {
        locationId: input.locationId,
        lineCount: lines.length,
        scoped: Boolean(input.variantIds?.length || input.categoryId || input.sample),
        selection: input.sample?.mode,
      },
    });
    return { sessionId: session.id, lineCount: lines.length };
  });
}

export async function listStockCountSessions(
  businessId: number,
  locationId: number,
) {
  return db
    .select({
      id: stockCountSessions.id,
      status: stockCountSessions.status,
      note: stockCountSessions.note,
      createdAt: stockCountSessions.createdAt,
      completedAt: stockCountSessions.completedAt,
      createdByUserId: stockCountSessions.createdByUserId,
    })
    .from(stockCountSessions)
    .where(
      and(
        eq(stockCountSessions.businessId, businessId),
        eq(stockCountSessions.locationId, locationId),
      ),
    )
    .orderBy(desc(stockCountSessions.id))
    .limit(100);
}

/** One session with its lines and product names (for the count screen). */
export async function getStockCountSession(
  businessId: number,
  locationId: number,
  sessionId: number,
) {
  const [session] = await db
    .select()
    .from(stockCountSessions)
    .where(
      and(
        eq(stockCountSessions.id, sessionId),
        eq(stockCountSessions.businessId, businessId),
        eq(stockCountSessions.locationId, locationId),
      ),
    )
    .limit(1);
  if (!session) throw new NotFoundError("Stock-count session not found.");

  const lines = await db
    .select({
      id: stockCountLines.id,
      variantId: stockCountLines.variantId,
      productName: products.name,
      sku: productVariants.sku,
      barcode: productVariants.barcode,
      expectedQuantity: stockCountLines.expectedQuantity,
      countedQuantity: stockCountLines.countedQuantity,
      countedAt: stockCountLines.countedAt,
      soldByWeight: productVariants.soldByWeight,
      trackingType: products.trackingType,
    })
    .from(stockCountLines)
    .innerJoin(
      productVariants,
      eq(productVariants.id, stockCountLines.variantId),
    )
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(eq(stockCountLines.businessId, businessId), eq(stockCountLines.sessionId, sessionId)))
    .orderBy(stockCountLines.id);

  // Option labels batched per distinct variant — sibling variants of one
  // product must be distinguishable on the count screen.
  const variantIds = [...new Set(lines.map((l) => l.variantId))];
  let optionsByVariant = new Map<number, string[]>();
  if (variantIds.length > 0) {
    const optRows = await db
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

  const observations = await latestObservations(db, businessId, sessionId);
  const linesWithLabels = lines.map((line) => ({
    ...line,
    expectedQuantity: session.scope?.blind && session.status === "open" ? null : line.expectedQuantity,
    observationId: observations.get(line.variantId)?.id ?? null,
    batchId: observations.get(line.variantId)?.batchId ?? null,
    wasRecounted: observations.get(line.variantId)?.previousId != null,
    variantOptions: variantOptionsFromMap(optionsByVariant, line.variantId),
    variantName: variantNameFromMap(optionsByVariant, line.variantId, line.productName),
  }));

  const counted = lines.filter((l) => l.countedQuantity !== null).length;
  const history = await db.select({
    id: stockCountObservations.id, variantId: stockCountObservations.variantId, previousId: stockCountObservations.previousId,
    batchId: stockCountObservations.batchId, countedQuantity: stockCountObservations.countedQuantity,
    expectedQuantity: stockCountObservations.expectedQuantity, countedAt: stockCountObservations.countedAt,
    countedBy: stockCountObservations.countedBy, reason: stockCountObservations.reason,
  }).from(stockCountObservations).where(and(eq(stockCountObservations.businessId, businessId),
    eq(stockCountObservations.sessionId, sessionId))).orderBy(desc(stockCountObservations.id)).limit(500);
  return { session, lines: linesWithLabels, counted, total: lines.length,
    history: history.map((row) => ({ ...row, expectedQuantity: session.scope?.blind && session.status === "open" ? null : row.expectedQuantity })),
  };
}

/** Submits physical quantities for a set of lines (partial counts fine). */
export async function submitStockCount(
  businessId: number,
  locationId: number,
  sessionId: number,
  actorUserId: number,
  counts: { variantId: number; countedQuantity: number; batchNumber?: string | undefined;
    presentSerials?: string[] | undefined; recountReason?: string | undefined }[],
  mayRecount = false,
  parent?: CountTx,
) {
  if (counts.length === 0) {
    throw new BadRequestError("No counted quantities submitted.");
  }
  return (parent ?? db).transaction(async (tx) => {
    const [session] = await tx
      .select({ id: stockCountSessions.id, status: stockCountSessions.status, scope: stockCountSessions.scope })
      .from(stockCountSessions)
      .where(
        and(
          eq(stockCountSessions.id, sessionId),
          eq(stockCountSessions.businessId, businessId),
          eq(stockCountSessions.locationId, locationId),
        ),
      )
      .for("update");
    if (!session) throw new NotFoundError("Stock-count session not found.");
    if (session.status !== "open") {
      throw new ConflictError("Only open sessions accept counts.");
    }
    for (const count of counts) {
      if (!Number.isFinite(count.countedQuantity) || count.countedQuantity < 0 ||
        Math.abs(count.countedQuantity - roundQuantity(count.countedQuantity)) > 0.00000001) {
        throw new BadRequestError(
          "Enter a non-negative quantity with up to four decimal places.",
        );
      }
    }
    const ids = counts.map((row) => row.variantId);
    if (new Set(ids).size !== ids.length) throw new BadRequestError("Submit each variant once.");
    const sessionLines = await tx.select().from(stockCountLines).where(and(
      eq(stockCountLines.businessId, businessId), eq(stockCountLines.sessionId, sessionId),
    ));
    const byVariant = new Map(sessionLines.map((line) => [line.variantId, line]));
    if (ids.some((id) => !byVariant.has(id))) throw new BadRequestError("One or more variants are outside this count.");
    if (!session.scope?.submissionBaseline && sessionLines.some((line) => line.countedQuantity !== null && !ids.includes(line.variantId))) {
      throw new ConflictError("Resubmit all previously counted lines to establish a reliable stock baseline.");
    }
    const stocks = await tx.select({ id: inventoryStock.variantId, quantity: inventoryStock.quantity }).from(inventoryStock)
      .where(and(eq(inventoryStock.businessId, businessId), eq(inventoryStock.locationId, locationId), inArray(inventoryStock.variantId, ids)))
      .orderBy(asc(inventoryStock.variantId)).for("update");
    const expectedByVariant = new Map(stocks.map((row) => [row.id, row.quantity ?? 0]));
    const variants = await tx.select({ id: productVariants.id, soldByWeight: productVariants.soldByWeight,
      trackingType: products.trackingType, categoryId: products.categoryId }).from(productVariants)
      .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
      .where(and(eq(productVariants.businessId, businessId), inArray(productVariants.id, ids)));
    const variantById = new Map(variants.map((row) => [row.id, row]));
    const previousObservations = await latestObservations(tx, businessId, sessionId);
    const policy = await readInventoryLossPolicy(businessId, tx);
    const changes = [];
    for (const count of counts) {
      const original = byVariant.get(count.variantId)!;
      const variant = variantById.get(count.variantId);
      if (!variant) throw new ConflictError("A counted variant no longer exists.");
      const quantity = roundQuantity(count.countedQuantity);
      if (!variant.soldByWeight && !Number.isInteger(quantity)) throw new BadRequestError("Only weight variants accept fractional counts.");
      let previous = previousObservations.get(count.variantId);
      if (previous && !count.recountReason && original.countedQuantity === quantity && count.batchNumber === undefined && count.presentSerials === undefined) continue;
      if (previous && (!mayRecount || !count.recountReason)) {
        throw new ForbiddenError("An authorized recount with a reason is required to change this submission.");
      }
      if (!previous && session.scope?.submissionBaseline && original.countedQuantity !== null && original.countedAt && original.countedByUserId) {
        if (!count.recountReason && original.countedQuantity === quantity && count.batchNumber === undefined && count.presentSerials === undefined) continue;
        if (!mayRecount || !count.recountReason) throw new ForbiddenError("An authorized recount with a reason is required to change this submission.");
        [previous] = await tx.insert(stockCountObservations).values({
          businessId, sessionId, variantId: count.variantId, expectedQuantity: original.expectedQuantity,
          countedQuantity: original.countedQuantity, countedAt: original.countedAt, countedBy: original.countedByUserId,
        }).returning();
      }
      if (previous && count.recountReason && previous.countedBy === actorUserId &&
        Math.abs(roundQuantity(previous.countedQuantity - previous.expectedQuantity)) >=
          inventoryLossThreshold(policy, locationId, variant.categoryId, "recountQuantity")) {
        throw new ForbiddenError("A different authorized counter must perform this recount.");
      }
      const onHand = expectedByVariant.get(count.variantId);
      if (onHand === undefined) throw new ConflictError("A stock balance was removed. Start a new count for the remaining variants.");
      let batchId = previous?.batchId ?? null;
      let expectedQuantity = roundQuantity(onHand);
      if (count.batchNumber || batchId !== null) {
        const batches = await tx.select({ id: inventoryBatches.id, quantity: inventoryBatches.quantityRemaining }).from(inventoryBatches)
          .where(and(eq(inventoryBatches.businessId, businessId), eq(inventoryBatches.locationId, locationId),
            eq(inventoryBatches.variantId, count.variantId),
            count.batchNumber ? eq(inventoryBatches.batchNumber, count.batchNumber) : eq(inventoryBatches.id, batchId!)))
          .limit(2).for("update");
        if (batches.length !== 1 || (previous && previous.batchId !== batches[0]!.id)) {
          throw new BadRequestError("Select a unique batch at this location and keep the same batch for a recount.");
        }
        batchId = batches[0]!.id;
        expectedQuantity = roundQuantity(batches[0]!.quantity);
      }
      let missingSerialIds: number[] | null = null;
      if (count.presentSerials !== undefined) {
        if (variant.trackingType !== "serial" || new Set(count.presentSerials).size !== quantity || count.presentSerials.length !== quantity) {
          throw new BadRequestError("Provide one unique present serial for each counted unit of a serial-tracked variant.");
        }
        const serials = await tx.select({ id: serialNumbers.id, number: serialNumbers.serialNumber, status: serialNumbers.status })
          .from(serialNumbers).where(and(eq(serialNumbers.businessId, businessId), eq(serialNumbers.locationId, locationId),
            eq(serialNumbers.variantId, count.variantId), inArray(serialNumbers.status, ["in_stock", "reserved", "quarantined"]),
            batchId !== null ? eq(serialNumbers.batchId, batchId) : undefined)).orderBy(asc(serialNumbers.id)).for("update");
        const present = new Set(count.presentSerials);
        const missing = serials.filter((serial) => !present.has(serial.number));
        if (serials.length !== expectedQuantity || missing.length !== expectedQuantity - quantity || missing.some((row) => row.status !== "in_stock")) {
          throw new ConflictError("The serials do not reconcile with this count and its reservations. Review the serial ledger.");
        }
        missingSerialIds = missing.map(({ id }) => id);
      }
      const [observation] = await tx.insert(stockCountObservations).values({
        businessId, sessionId, variantId: count.variantId, countedBy: actorUserId, batchId,
        previousId: previous?.id ?? null, countedQuantity: quantity, expectedQuantity, missingSerialIds,
        reason: count.recountReason ?? null, countedAt: sql`clock_timestamp()`,
      }).returning({ countedAt: stockCountObservations.countedAt });
      await tx
        .update(stockCountLines)
        .set({
          expectedQuantity,
          countedQuantity: quantity,
          countedByUserId: actorUserId,
          countedAt: observation!.countedAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(stockCountLines.sessionId, sessionId),
            eq(stockCountLines.businessId, businessId),
            eq(stockCountLines.variantId, count.variantId),
          ),
        );
      changes.push({ variantId: count.variantId, previousCount: original.countedQuantity, countedQuantity: count.countedQuantity });
    }
    if (!session.scope?.submissionBaseline) await tx.update(stockCountSessions)
      .set({ scope: { ...session.scope, submissionBaseline: true } }).where(eq(stockCountSessions.id, sessionId));
    await recordAuditInTx(tx, {
      businessId, actorUserId, locationId,
      action: "stock_count.submitted", entityType: "stock_count_session", entityId: sessionId,
      metadata: { countedLines: counts.length, changes },
    });
    return { recorded: counts.length };
  });
}

/**
 * Approval applies the measured variance to live stock under a row lock.
 * Uncounted lines remain unchanged.
 */
export async function approveStockCount(
  businessId: number,
  locationId: number,
  sessionId: number,
  actorUserId: number,
  approvalToken?: string,
  parent?: CountTx,
) {
  return (parent ?? db).transaction(async (tx) => {
    const [session] = await tx
      .select({ id: stockCountSessions.id, status: stockCountSessions.status, scope: stockCountSessions.scope })
      .from(stockCountSessions)
      .where(
        and(
          eq(stockCountSessions.id, sessionId),
          eq(stockCountSessions.businessId, businessId),
          eq(stockCountSessions.locationId, locationId),
        ),
      )
      .for("update");
    if (!session) throw new NotFoundError("Stock-count session not found.");
    if (session.status !== "open") {
      throw new ConflictError("Only open sessions can be approved.");
    }

    const lines = await tx
      .select({
        variantId: stockCountLines.variantId,
        countedQuantity: stockCountLines.countedQuantity,
        expectedQuantity: stockCountLines.expectedQuantity,
        countedAt: stockCountLines.countedAt,
        trackingType: products.trackingType,
        categoryId: products.categoryId,
      })
      .from(stockCountLines)
      .innerJoin(
        productVariants,
        eq(productVariants.id, stockCountLines.variantId),
      )
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(stockCountLines.businessId, businessId), eq(stockCountLines.sessionId, sessionId)))
      .orderBy(asc(stockCountLines.variantId));
    const countedLines = lines.filter((l) => l.countedQuantity !== null);
    if (countedLines.length === 0) {
      throw new ConflictError("Nothing has been counted yet.");
    }
    if (!session.scope?.submissionBaseline) {
      throw new ConflictError("Resubmit the physical counts before approval to record their stock baseline.");
    }
    const policy = await readInventoryLossPolicy(businessId, tx);
    const observations = await latestObservations(tx, businessId, sessionId);
    let needsApproval = false;

    let applied = 0;
    // Finance & Growth ledger inputs: value leaving/entering inventory at
    // batch landed cost (shrinkage consumes FIFO; increases enter at the
    // variant's average landed cost).
    let shrinkageValue = 0;
    let increaseValue = 0;
    const variances: { variantId: number; observationId: number | null; expected: number; counted: number; variance: number; shortageCost: number; increaseCost: number }[] = [];
    for (const line of countedLines) {
      const observation = observations.get(line.variantId);
      const batchId = observation?.batchId ?? null;
      const [stock] = await tx
        .select({ id: inventoryStock.id, quantity: inventoryStock.quantity, reserved: inventoryStock.reservedQuantity })
        .from(inventoryStock)
        .where(
          and(
            eq(inventoryStock.businessId, businessId),
            eq(inventoryStock.locationId, locationId),
            eq(inventoryStock.variantId, line.variantId),
          ),
        )
        .for("update");
      if (!stock) throw new ConflictError("A counted stock record no longer exists.");
      const current = Number(stock.quantity ?? 0);
      const delta = roundQuantity(line.countedQuantity! - line.expectedQuantity);
      if (delta === 0) continue;
      if (Math.abs(delta) >= inventoryLossThreshold(policy, locationId, line.categoryId, "recountQuantity")) {
        const previous = observation?.previousId ? (await tx.select({ countedBy: stockCountObservations.countedBy })
          .from(stockCountObservations).where(and(eq(stockCountObservations.id, observation.previousId),
            eq(stockCountObservations.businessId, businessId), eq(stockCountObservations.sessionId, sessionId),
            eq(stockCountObservations.variantId, line.variantId)))).at(0) : undefined;
        if (!previous || previous.countedBy === observation?.countedBy) {
          throw new ConflictError(`Variant ${line.variantId} requires an independent recount before approval.`, "STOCK_RECOUNT_REQUIRED");
        }
      }
      if (!line.countedAt) throw new ConflictError("Resubmit the count with a recorded observation time.");
      const [superseded] = await tx.select({ id: stockCountSessions.id }).from(inventoryMovements)
        .innerJoin(stockCountSessions, and(eq(stockCountSessions.id, inventoryMovements.referenceId),
          eq(stockCountSessions.businessId, inventoryMovements.businessId), eq(stockCountSessions.locationId, inventoryMovements.locationId)))
        .where(and(
          eq(inventoryMovements.businessId, businessId), eq(inventoryMovements.locationId, locationId),
          eq(inventoryMovements.variantId, line.variantId), eq(inventoryMovements.referenceType, "stock_count_session"),
          gte(stockCountSessions.completedAt, line.countedAt),
        )).limit(1);
      if (superseded) {
        throw new ConflictError("Another stock count already adjusted this variant after your submission. Start a new count.");
      }
      if (line.trackingType === "serial" && (delta > 0 || observation?.missingSerialIds?.length !== -delta)) {
        throw new ConflictError(`Variant ${line.variantId} needs a serial-specific adjustment. A quantity count cannot identify which serials to change.`);
      }
      if (current + delta < Math.max(0, stock.reserved ?? 0)) {
        throw new ConflictError(`Variant ${line.variantId} has insufficient unreserved stock for this variance. Recount before approving.`);
      }

      // Q5 fix: keep batch quantities in step with the stock row so cost
      // truth (batches) never diverges from quantity truth (stock).
      // Decreases consume the location's batches FIFO (shrinkage leaves
      // with their own landed cost); increases enter as a new ADJ batch
      // valued at the variant's average landed cost.
      let shortageCost = 0;
      let increaseCost = 0;
      if (delta < 0) {
        const missing = new Map<number, number>();
        if (observation?.missingSerialIds?.length) {
          const serials = await tx.select({ id: serialNumbers.id, batchId: serialNumbers.batchId }).from(serialNumbers).where(and(
            eq(serialNumbers.businessId, businessId), eq(serialNumbers.locationId, locationId), eq(serialNumbers.variantId, line.variantId),
            eq(serialNumbers.status, "in_stock"), inArray(serialNumbers.id, observation.missingSerialIds),
          )).orderBy(asc(serialNumbers.id)).for("update");
          if (serials.length !== -delta || serials.some((serial) => serial.batchId === null || (batchId !== null && serial.batchId !== batchId))) {
            throw new ConflictError("One or more missing serials changed availability after counting. Recount before approval.");
          }
          for (const serial of serials) missing.set(serial.batchId!, (missing.get(serial.batchId!) ?? 0) + 1);
          await tx.update(serialNumbers).set({ status: "lost" }).where(and(
            eq(serialNumbers.businessId, businessId), inArray(serialNumbers.id, observation.missingSerialIds),
          ));
        }
        const batches = await tx
          .select({
            id: inventoryBatches.id,
            quantityRemaining: inventoryBatches.quantityRemaining,
            quarantined: quarantinedQuantity(businessId, sql`${inventoryBatches.id}`),
            landedCostPerUnit: inventoryBatches.landedCostPerUnit,
          })
          .from(inventoryBatches)
          .where(
            and(
              eq(inventoryBatches.variantId, line.variantId),
              eq(inventoryBatches.businessId, businessId),
              eq(inventoryBatches.locationId, locationId),
              gt(inventoryBatches.quantityRemaining, 0),
              batchId !== null ? eq(inventoryBatches.id, batchId) : undefined,
              missing.size ? inArray(inventoryBatches.id, [...missing.keys()]) : undefined,
            ),
          )
          .orderBy(asc(inventoryBatches.id))
          .for("update");
        let toRemove = -delta;
        for (const batch of batches) {
          if (toRemove <= 0) break;
          const available = Math.max(0, batch.quantityRemaining - batch.quarantined);
          const take = missing.size ? (missing.get(batch.id) ?? 0) : Math.min(available, toRemove);
          if (take > available + 0.00000001) throw new ConflictError("The counted batch has insufficient stock outside quarantine.");
          if (take === 0) continue;
          await tx
            .update(inventoryBatches)
            .set({ quantityRemaining: batch.quantityRemaining - take })
            .where(
              and(
                eq(inventoryBatches.id, batch.id),
                eq(inventoryBatches.businessId, businessId),
              ),
            );
          shortageCost += take * Number(batch.landedCostPerUnit ?? 0);
          toRemove -= take;
        }
        // C1-05: the count can never approve more shrinkage than the batch
        // ledger can cover — silently forcing the stock row (the old
        // behavior) created batch/stock divergence the rest of the system
        // refuses to produce (sales and transfers both refuse). Mirror the
        // transfer guard and refuse with the shortfall named.
        if (toRemove > 0.00000001) {
          throw new ConflictError(
            `Variant ${line.variantId} is short ${toRemove} unit(s) in the batch ledger — the counted shrinkage of ${-delta} exceeds the stock batches can cover. Reconcile the batches (or adjust stock) before approving this count.`,
          );
        }
        shrinkageValue += shortageCost;
      } else {
        // C1-14: the increase prices the new ADJ batch at THIS location's
        // average landed cost — averaging batches across all locations put
        // another location's valuation into this location's stock.
        const [batch] = batchId === null ? [] : await tx.select().from(inventoryBatches).where(and(
          eq(inventoryBatches.businessId, businessId), eq(inventoryBatches.locationId, locationId),
          eq(inventoryBatches.variantId, line.variantId), eq(inventoryBatches.id, batchId),
        )).for("update");
        if (batchId !== null && !batch) throw new ConflictError("The counted batch no longer exists.");
        const [avgRow] = await tx
          .select({
            avgCost: sql<string | null>`SUM(${inventoryBatches.quantityRemaining} * ${inventoryBatches.landedCostPerUnit}) / NULLIF(SUM(${inventoryBatches.quantityRemaining}), 0)`,
          })
          .from(inventoryBatches)
          .where(
            and(
              eq(inventoryBatches.variantId, line.variantId),
              eq(inventoryBatches.businessId, businessId),
              eq(inventoryBatches.locationId, locationId),
            ),
          );
        const unitCost = batch?.landedCostPerUnit ?? Number(avgRow?.avgCost ?? 0);
        increaseCost = delta * unitCost;
        increaseValue += increaseCost;
        await tx.insert(inventoryBatches).values({
          businessId,
          variantId: line.variantId,
          locationId,
          batchNumber: `ADJ-${Date.now()}-${line.variantId}`,
          purchasePrice: unitCost,
          quantityReceived: delta,
          quantityRemaining: delta,
          ...(batch && {
            sourceBatchId: batch.id, manufacturedDate: batch.manufacturedDate, expiryDate: batch.expiryDate,
            manufacturerLotId: batch.manufacturerLotId,
            transferExpiryKnown: batch.transferExpiryKnown, originalAcquiredOn: batch.originalAcquiredOn,
          }),
        });
      }

      await tx
        .update(inventoryStock)
        .set({ quantity: roundQuantity(current + delta) })
        .where(eq(inventoryStock.id, stock.id));
      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: line.variantId,
        locationId,
        batchId,
        movementType: "adjustment",
        quantity: delta,
        referenceType: "stock_count_session",
        referenceId: sessionId,
      });
      applied += 1;
      needsApproval ||= Math.abs(delta) >= inventoryLossThreshold(policy, locationId, line.categoryId, "approvalQuantity") ||
        Math.max(shortageCost, increaseCost) >= inventoryLossThreshold(policy, locationId, line.categoryId, "approvalCost");
      variances.push({ variantId: line.variantId, observationId: observation?.id ?? null, expected: line.expectedQuantity, counted: line.countedQuantity!,
        variance: delta, shortageCost, increaseCost });
    }
    let approvalId: number | null = null;
    if (applied > 0 && (needsApproval || await isApprovalRequired(businessId, "inventory.adjustment", tx))) {
      const reviewKey = createHmac("sha256", env.jwtSecret).update("stock-count-variance:")
        .update(canonicalJsonStringify({ businessId, locationId, sessionId, variances,
          countedAt: countedLines.map((line) => line.countedAt?.toISOString()),
        })).digest("hex");
      if (!approvalToken) {
        throw new ForbiddenError("Manager approval is required for this stock count.", "STOCK_ADJUSTMENT_APPROVAL_REQUIRED", { reviewKey });
      }
      const approval = await consumeApprovalInTx(tx, businessId, {
        token: approvalToken, opType: "inventory.adjustment", actorUserId, locationId, payload: { reviewKey, locationId },
      });
      approvalId = approval.id;
    }

    await tx
      .update(stockCountSessions)
      .set({
        status: "completed",
        approvedByUserId: actorUserId,
        completedAt: sql`clock_timestamp()`,
        updatedAt: new Date(),
      })
      .where(eq(stockCountSessions.id, sessionId));

    // Finance & Growth: post the count variance to the ledger at batch
    // landed cost (DR 5070/CR 1050 for shrinkage, reversed for gains;
    // no-op before activation; idempotent per session).
    await postStockCountLedgerEntry(tx, {
      businessId,
      sessionId,
      shrinkageValue,
      increaseValue,
      locationId,
      actorUserId,
    });

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "stock_count.approved",
      approvalId,
      locationId,
      entityType: "stock_count_session",
      entityId: sessionId,
      metadata: {
        locationId,
        countedLines: countedLines.length,
        adjustmentsApplied: applied,
        variances,
      },
    });

    if (!parent) publishRealtime(businessId, locationId, {
      kind: "stock.changed",
      locationId,
    });

    return {
      sessionId,
      countedLines: countedLines.length,
      adjustmentsApplied: applied,
    };
  });
}

export async function cancelStockCount(
  businessId: number,
  locationId: number,
  sessionId: number,
  actorUserId: number,
) {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({ id: stockCountSessions.id, status: stockCountSessions.status })
      .from(stockCountSessions)
      .where(
        and(
          eq(stockCountSessions.id, sessionId),
          eq(stockCountSessions.businessId, businessId),
          eq(stockCountSessions.locationId, locationId),
        ),
      )
      .for("update");
    if (!session) throw new NotFoundError("Stock-count session not found.");
    if (session.status !== "open") {
      throw new ConflictError("Only open sessions can be cancelled.");
    }
    await tx
      .update(stockCountSessions)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(eq(stockCountSessions.id, sessionId));
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "stock_count.cancelled",
      locationId,
      entityType: "stock_count_session",
      entityId: sessionId,
      metadata: { locationId },
    });
    return { cancelled: true };
  });
}
