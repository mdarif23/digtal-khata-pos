import { containsText } from "./catalogSearch.js";
import { quarantinedQuantity } from "../inventory/batchAvailability.js";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { createHmac } from "node:crypto";
import { env } from "../../config/env.js";
import { canonicalJsonStringify } from "../../utils/canonicalJson.js";
import { consumeApprovalInTx, isApprovalRequired } from "../../services/managerApproval.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { getBusinessTimezone,isLedgerActivatedInTx,postJournalEntry } from "../../services/ledger.js";
import { businessLocalDate } from "../../utils/money.js";
import { inventoryLossThreshold, readInventoryLossPolicy } from "../inventory/inventoryLossPolicy.js";
import { recordAuditInTx } from "../../services/audit.js";
import { products } from "../../db/schema/products.js";
import {loadGalleries,thumbnail} from "../productImages/gallery.js";
import type { ProductsTypes } from "../../types/product-types.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { variantTypes } from "../../db/schema/variantTypes.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { serialNumbers } from "../../db/schema/serialNumbers.js";
import { categories } from "../../db/schema/categories.js";
import { brands } from "../../db/schema/brands.js";
import { units } from "../../db/schema/units.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../utils/handleError.js";
import { buildVariantNameFromLabel } from "../../utils/variantDisplay.js";

// Every function takes the caller's server-verified businessId (from
// requireBusinessContext) and scopes all reads and writes to it.

type StockAdjustment = {
  newQuantity: number;
  reason: "count_correction" | "damaged" | "expired" | "lost" | "found";
  batchNumber?: string | undefined;
  unitCost?: number | undefined;
  serialNumbers?: string[] | undefined;
  notes?: string | undefined;
  approvalToken?: string | undefined;
};

export async function adjustVariantStock(
  businessId: number,
  locationId: number,
  variantId: number,
  adjustment: StockAdjustment,
  actorUserId: number | null = null,
  storeTx?:import("../../services/audit.js").Tx,
  storeDay?:string,
) {
  return (storeTx??db).transaction(async (tx) => {
    const [variant] = await tx
      .select({
        id: productVariants.id,
        productName: products.name,
        categoryId: products.categoryId,
        trackingType: products.trackingType,
        variantOptions: sql<string | null>`(
          SELECT string_agg(vo.value, ', ' ORDER BY vv.option_id)
          FROM variant_values vv
          JOIN variant_options vo ON vo.id = vv.option_id
          WHERE vv.variant_id = ${productVariants.id}
        )`,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          eq(productVariants.id, variantId),
          eq(products.businessId, businessId),
        ),
      )
      .for("update");

    if (!variant) {
      throw new NotFoundError("Product variant not found.");
    }

    // Adjustments are location-scoped: the caller's verified location.
    const [stock] = await tx
      .select()
      .from(inventoryStock)
      .where(
        and(
          eq(inventoryStock.variantId, variantId),
          eq(inventoryStock.businessId, businessId),
          eq(inventoryStock.locationId, locationId),
        ),
      )
      .for("update");

    if (!stock) {
      throw new NotFoundError("Inventory record not found for this variant.");
    }

    const previousQuantity = stock.quantity ?? 0;
    const change = adjustment.newQuantity - previousQuantity;
    if (change === 0) {
      return {
        variantId,
        productName: buildVariantNameFromLabel(variant.productName, variant.variantOptions),
        previousQuantity,
        quantity: previousQuantity,
        change,
      };
    }
    if (
      change > 0 &&
      ["damaged", "expired", "lost"].includes(adjustment.reason)
    ) {
      throw new BadRequestError(
        "Use Found stock or Stock count correction when increasing stock.",
      );
    }
    if (change < 0 && adjustment.reason === "found") {
      throw new BadRequestError(
        "Found stock can only be used when increasing stock.",
      );
    }
    if (adjustment.newQuantity < (stock.reservedQuantity ?? 0)) {
      throw new ConflictError("The adjustment would remove reserved stock.");
    }

    const trackingType = variant.trackingType ?? "none";
    const serialList = adjustment.serialNumbers ?? [];
    if (trackingType !== "serial" && serialList.length > 0) {
      throw new BadRequestError(
        "Serial numbers can only be adjusted for serial-tracked products.",
      );
    }
    if (
      trackingType === "serial" &&
      serialList.length !== Math.abs(change)
    ) {
      throw new BadRequestError(
        `Provide exactly ${Math.abs(change)} serial number(s) for this adjustment.`,
      );
    }
    if (new Set(serialList).size !== serialList.length) {
      throw new BadRequestError("Serial numbers must be unique.");
    }
    if (
      change > 0 &&
      trackingType === "batch" &&
      !adjustment.batchNumber?.trim()
    ) {
      throw new BadRequestError(
        "A batch number is required when adding stock to a batch-tracked product.",
      );
    }

    // Explicit columns: keeps FIFO stable regardless of new batch columns
    // (landed cost) added to the schema.
    // C1-04: batches are LOCATION-scoped — an adjustment at location A must
    // never consume (or average) batches owned by location B; that shrank
    // B's valuation while its stock row stayed untouched and later ops at B
    // hit "Not enough batch stock". Every other consumer (sale, transfer,
    // count) already filters by location.
    const expiredBefore = adjustment.reason === "expired"
      ? businessLocalDate(new Date(), await getBusinessTimezone(tx, businessId)) : null;
    const batches = await tx
      .select({
      id: inventoryBatches.id,
      businessId: inventoryBatches.businessId,
      variantId: inventoryBatches.variantId,
      locationId: inventoryBatches.locationId,
      purchaseItemId: inventoryBatches.purchaseItemId,
      batchNumber: inventoryBatches.batchNumber,
      purchasePrice: inventoryBatches.purchasePrice,
      quantityReceived: inventoryBatches.quantityReceived,
      quantityRemaining: inventoryBatches.quantityRemaining,
        landedCostPerUnit: inventoryBatches.landedCostPerUnit,
      manufacturedDate: inventoryBatches.manufacturedDate,
      expiryDate: inventoryBatches.expiryDate,
    })
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.variantId, variantId),
          eq(inventoryBatches.businessId, businessId),
          eq(inventoryBatches.locationId, locationId),
          gt(inventoryBatches.quantityRemaining, 0),
          change < 0 && adjustment.batchNumber ? eq(inventoryBatches.batchNumber, adjustment.batchNumber) : undefined,
          expiredBefore ? sql`${inventoryBatches.expiryDate} < ${expiredBefore}::date` : undefined,
        ),
      )
      .orderBy(asc(inventoryBatches.id))
      .for("update");

    const removedLots: { batchId: number; quantity: number; unitCost: number }[] = [];
    let increaseCost = 0;
    if (change < 0 && trackingType === "serial") {
      const selectedSerials = await tx
        .select({
          id: serialNumbers.id,
          serialNumber: serialNumbers.serialNumber,
          batchId: serialNumbers.batchId,
        })
        .from(serialNumbers)
        .where(
          and(
            eq(serialNumbers.variantId, variantId),
            eq(serialNumbers.businessId, businessId),
            eq(serialNumbers.locationId, locationId),
            eq(serialNumbers.status, "in_stock"),
            inArray(serialNumbers.serialNumber, serialList),
          ),
        )
        .for("update");

      if (selectedSerials.length !== serialList.length) {
        throw new BadRequestError(
          "Every serial number to remove must belong to this variant and be in stock.",
        );
      }

      const nextSerialStatus =
        adjustment.reason === "damaged" || adjustment.reason === "expired"
          ? "damaged"
          : "lost";
      await tx
        .update(serialNumbers)
        .set({ status: nextSerialStatus })
        .where(
          inArray(
            serialNumbers.id,
            selectedSerials.map((serial) => serial.id),
          ),
        );

      const quantitiesByBatch = new Map<number, number>();
      for (const serial of selectedSerials) {
        if (serial.batchId !== null) {
          quantitiesByBatch.set(
            serial.batchId,
            (quantitiesByBatch.get(serial.batchId) ?? 0) + 1,
          );
        }
      }
      for (const [batchId, quantity] of quantitiesByBatch) {
        const batch = batches.find((item) => item.id === batchId);
        if (!batch || batch.quantityRemaining < quantity) {
          throw new BadRequestError(
            "Serial inventory does not match its batch stock. Reconcile the batch before adjusting.",
          );
        }
        removedLots.push({ batchId, quantity, unitCost: batch.landedCostPerUnit });
        await tx
          .update(inventoryBatches)
          .set({ quantityRemaining: batch.quantityRemaining - quantity })
          .where(
            and(
              eq(inventoryBatches.id, batchId),
              eq(inventoryBatches.businessId, businessId),
            ),
          );
      }
    } else if (change < 0) {
      let remaining = Math.abs(change);
      for (const batch of batches) {
        if (remaining === 0) break;
        const [hold] = (await tx.execute<{ quantity: number }>(sql`
          SELECT ${quarantinedQuantity(businessId, batch.id)} AS quantity
        `)).rows;
        const take = Math.min(Math.max(0, batch.quantityRemaining - (hold?.quantity ?? 0)), remaining);
        if (take === 0) continue;
        removedLots.push({ batchId: batch.id, quantity: take, unitCost: batch.landedCostPerUnit });
        await tx
          .update(inventoryBatches)
          .set({ quantityRemaining: batch.quantityRemaining - take })
          .where(
            and(
              eq(inventoryBatches.id, batch.id),
              eq(inventoryBatches.businessId, businessId),
            ),
          );
        remaining -= take;
      }
      if (remaining > 0) {
        throw new BadRequestError(
          expiredBefore ? "Not enough expired stock is available in the selected batches."
            : "Not enough batch stock is available to fulfill this adjustment.",
        );
      }
    } else {
      let batchNumber =
        adjustment.batchNumber?.trim() ||
        `ADJ-${Date.now()}-${variantId}`;
      if (batchNumber.length > 100) {
        throw new BadRequestError("Batch number must be 100 characters or fewer.");
      }

      const currentCostValue = batches.reduce(
        (total, batch) =>
          total + batch.purchasePrice * batch.quantityRemaining,
        0,
      );
      const currentBatchQuantity = batches.reduce(
        (total, batch) => total + batch.quantityRemaining,
        0,
      );
      const currentAverageCost =
        currentBatchQuantity > 0
          ? currentCostValue / currentBatchQuantity
          : 0;
      const [createdBatch] = await tx
        .insert(inventoryBatches)
        .values({
          businessId,
          variantId,
          locationId: stock.locationId,
          batchNumber,
          purchasePrice: adjustment.unitCost ?? currentAverageCost,
          quantityReceived: change,
          quantityRemaining: change,
        })
        .returning({ id: inventoryBatches.id, unitCost: inventoryBatches.landedCostPerUnit });

      if (!createdBatch) {
        throw new Error("Could not create an inventory batch for the adjustment.");
      }
      increaseCost = createdBatch.unitCost * change;

      if (trackingType === "serial") {
        const existingSerials = await tx
          .select({
            id: serialNumbers.id,
            variantId: serialNumbers.variantId,
            status: serialNumbers.status,
            locationId: serialNumbers.locationId,
            serialNumber: serialNumbers.serialNumber,
          })
          .from(serialNumbers)
          .where(
            and(
              eq(serialNumbers.businessId, businessId),
              inArray(serialNumbers.serialNumber, serialList),
            ),
          )
          .for("update");

        if (existingSerials.length > 0) {
          if (adjustment.reason !== "found") {
            throw new ConflictError(
              "These serial numbers already exist. Use the Found stock reason to restore lost or damaged serials.",
            );
          }
          const restorableSerials = existingSerials.filter(
            (serial) =>
              serial.variantId === variantId &&
              serial.locationId === locationId &&
              (serial.status === "lost" || serial.status === "damaged"),
          );
          if (restorableSerials.length !== existingSerials.length) {
            throw new ConflictError(
              "Existing serial numbers must belong to this variant at this location and be marked lost or damaged before restoration.",
            );
          }
          await tx
            .update(serialNumbers)
            .set({ status: "in_stock", batchId: createdBatch.id })
            .where(
              inArray(
                serialNumbers.id,
                restorableSerials.map((serial) => serial.id),
              ),
            );
        }

        const existingValues = new Set(
          existingSerials.map((serial) => serial.serialNumber),
        );
        const newSerials = serialList.filter(
          (serial) => !existingValues.has(serial),
        );
        if (newSerials.length > 0) {
          await tx.insert(serialNumbers).values(
            newSerials.map((serialNumber) => ({
              businessId,
              variantId,
              locationId,
              batchId: createdBatch.id,
              serialNumber,
            })),
          );
        }
      }
    }

    const removedCost = removedLots.reduce((total, lot) => total + lot.unitCost * lot.quantity, 0);
    const policy = await readInventoryLossPolicy(businessId, tx);
    let approvalId: number | null = null;
    if (Math.abs(change) >= inventoryLossThreshold(policy, locationId, variant.categoryId, "approvalQuantity") ||
      Math.max(removedCost, increaseCost) >= inventoryLossThreshold(policy, locationId, variant.categoryId, "approvalCost") ||
      await isApprovalRequired(businessId, "inventory.adjustment", tx)) {
      const { approvalToken, ...details } = adjustment;
      const reviewKey = createHmac("sha256", env.jwtSecret).update("inventory-adjustment:")
        .update(canonicalJsonStringify({ businessId, locationId, variantId, previousQuantity, removedLots, increaseCost, ...details })).digest("hex");
      if (!approvalToken) {
        throw new ForbiddenError("Manager approval is required for this stock adjustment.", "STOCK_ADJUSTMENT_APPROVAL_REQUIRED", { reviewKey });
      }
      const approved = await consumeApprovalInTx(tx, businessId, {
        token: approvalToken, opType: "inventory.adjustment", actorUserId, locationId, payload: { reviewKey, locationId },
      });
      approvalId = approved.id;
    }

    const [updatedStock] = await tx
      .update(inventoryStock)
      .set({ quantity: adjustment.newQuantity })
      .where(
        and(
          eq(inventoryStock.variantId, variantId),
          eq(inventoryStock.businessId, businessId),
          eq(inventoryStock.locationId, locationId),
        ),
      )
      .returning({ quantity: inventoryStock.quantity });
    if (updatedStock?.quantity === null || updatedStock?.quantity === undefined) {
      throw new Error("Failed to update variant inventory.");
    }

    const [movement] = await tx.insert(inventoryMovements).values({
      businessId,
      variantId,
      locationId: stock.locationId,
      movementType: "adjustment",
      quantity: change,
      referenceType: `stock_adjustment:${adjustment.reason}`,
    }).returning({ id: inventoryMovements.id });
    if (!movement) throw new Error("Stock adjustment movement insert returned no row.");
    // The cloud records the loss using the actual landed cost consumed by
    // this movement, never an amount provided by the store operator.
    const loss=roundMoney(removedCost);
    if(storeTx && storeDay && adjustment.reason==="damaged" && change<0 && loss>0 &&
        await isLedgerActivatedInTx(tx,businessId)){
      await postJournalEntry(tx,{businessId,actorUserId,entryDate:storeDay,
        sourceType:"store_damage",sourceId:movement.id,cashFlowCategory:"operating",
        memo:"Store damage, variant "+variantId,lines:[
          {accountCode:"5070",locationId,debit:loss,description:"Store inventory shrinkage"},
          {accountCode:"1050",locationId,credit:loss,description:"Damaged units removed"},
        ]});
    }
    if(storeTx && storeDay && adjustment.reason==="found" && change>0 && roundMoney(increaseCost)>0 &&
      await isLedgerActivatedInTx(tx,businessId)){
      const gain=roundMoney(increaseCost);
      await postJournalEntry(tx,{businessId,actorUserId,entryDate:storeDay,
        sourceType:"store_found",sourceId:movement.id,cashFlowCategory:"operating",
        memo:"Store count gain, variant "+variantId,lines:[
          {accountCode:"1050",locationId,debit:gain,description:"Counted inventory restored"},
          {accountCode:"5070",locationId,credit:gain,description:"Store shrinkage recovery"},
        ]});
    }
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      locationId,
      action: "stock.adjusted",
      approvalId,
      entityType: "product_variant",
      entityId: variantId,
      beforeState: { quantity: previousQuantity },
      afterState: { quantity: updatedStock.quantity },
      metadata: {
        movementId: movement.id, quantityChange: change, reason: adjustment.reason, notes: adjustment.notes ?? null,
        ...(removedLots.length > 0 && {
          removedLots, removedCost: roundMoney(removedCost),
        }),
      },
    });

    return {
      variantId,
      productName: buildVariantNameFromLabel(variant.productName, variant.variantOptions),
      previousQuantity,
      ...(storeTx && {movementId:movement.id}),
      quantity: updatedStock.quantity,
      change,
    };
  });
}

// Same weighted landed cost as getAllProducts. Only stock at the active
// location contributes to inventory value. Keep variant and product counts distinct.
export async function getCatalogOverview(businessId: number, locationId: number, includeCosts: boolean) {
  const result = await db.execute(sql`
    WITH per_product AS (
      SELECT p.id, count(v.id) AS variants,
        count(v.id) FILTER (WHERE coalesce(s.quantity,0)=0) AS empty_variants,
        count(v.id) FILTER (WHERE s.quantity<>0 AND s.quantity<=coalesce(v.alert_quantity,5)) AS low_variants,
        bool_or(coalesce(s.quantity,0)>0) AS stocked,
        bool_or(s.quantity>0 AND s.quantity<=coalesce(v.alert_quantity,5)) AS low,
        sum(s.quantity*v.selling_price) AS retail,
        ${includeCosts ? sql`sum(s.quantity*c.cost)` : sql`NULL::numeric`} AS cost
      FROM products p
      LEFT JOIN product_variants v ON v.product_id=p.id AND v.business_id=p.business_id
      LEFT JOIN inventory_stock s ON s.variant_id=v.id AND s.business_id=p.business_id AND s.location_id=${locationId}
      ${includeCosts ? sql`LEFT JOIN (
        SELECT variant_id, sum(landed_cost_per_unit*quantity_remaining)/nullif(sum(quantity_remaining),0) AS cost
        FROM inventory_batches WHERE business_id=${businessId} AND quantity_remaining>0 GROUP BY variant_id
      ) c ON c.variant_id=v.id` : sql``}
      WHERE p.business_id=${businessId} GROUP BY p.id
    )
    SELECT count(*)::int AS "totalProducts", coalesce(sum(variants),0)::int AS "totalVariants",
      coalesce(sum(empty_variants),0)::int AS "outOfStockCount", coalesce(sum(low_variants),0)::int AS "lowStockCount",
      coalesce(sum(retail),0)::float8 AS "retailValue",
      ${includeCosts ? sql`coalesce(sum(cost),0)::float8 AS "inventoryValue",
        (coalesce(sum(retail),0)-coalesce(sum(cost),0))::float8 AS "potentialMargin",` : sql``}
      json_build_object('all',count(*),'in-stock',count(*) FILTER (WHERE stocked AND NOT low),
        'low-stock',count(*) FILTER (WHERE low),'out-of-stock',count(*) FILTER (WHERE NOT stocked)) AS "stockCounts"
    FROM per_product
  `);
  return result.rows[0];
}

export async function getAllProducts(businessId: number, locationId: number, includeCosts = true, page?: {
  afterId: number; limit: number; search?: string | undefined;
  categoryId?: number | undefined; brandId?: number | undefined; variantId?: number | undefined;
  stock?: "low-stock" | "in-stock" | "out-of-stock" | undefined;
  status?: "all" | "active" | "inactive" | "draft" | undefined;
}) {
  // Keep a consistent snapshot without joining whole-tenant result sets.
  // Independent reads and keyed assembly keep the work proportional to the
  // tenant's rows even when stock statistics lag a bulk catalog change.
  return db.transaction(async (tx) => {
    const status = page?.status ?? (page?.search ? "active" : "all");
    // Escape SQL wildcards while preserving literal barcode and SKU searches.
    const term = page?.search && containsText(page.search);
    const query = tx.select().from(products).where(and(
      eq(products.businessId, businessId),
      page ? gt(products.id, page.afterId) : undefined,
      status !== "all" ? eq(products.status, status) : undefined,
      page?.categoryId ? eq(products.categoryId, page.categoryId) : undefined,
      page?.brandId ? eq(products.brandId, page.brandId) : undefined,
      page?.variantId ? sql`${products.id} IN (
        SELECT v.product_id FROM product_variants v WHERE v.business_id=${businessId} AND v.id=${page.variantId}
      )` : undefined,
      term ? sql`${products.id} IN (
        SELECT p.id FROM products p WHERE p.business_id=${businessId}
          AND lower(p.name) LIKE lower(${term}) ESCAPE '!'
        UNION ALL
        SELECT v.product_id FROM product_variants v WHERE v.business_id=${businessId}
          AND (lower(v.sku) LIKE lower(${term}) ESCAPE '!' OR lower(v.barcode) LIKE lower(${term}) ESCAPE '!')
      )` : undefined,
      page?.stock ? sql`${products.id} ${page.stock === "out-of-stock" ? sql`NOT IN` : sql`IN`} (
        SELECT v.product_id FROM product_variants v
        JOIN inventory_stock s ON s.variant_id=v.id AND s.business_id=v.business_id
        WHERE v.business_id=${businessId} AND s.location_id=${locationId} AND s.quantity > 0
        GROUP BY v.product_id
        ${page.stock === "out-of-stock" ? sql`` : sql`HAVING bool_or(s.quantity <= coalesce(v.alert_quantity, 5)) = ${page.stock === "low-stock"}`}
      )` : undefined,
    )).orderBy(asc(products.id));
    const catalog = await (page ? query.limit(page.limit) : query);
    const productIds = page ? catalog.map(row => row.id) : undefined;
    if (catalog.length === 0) return [];

    const variants = await tx.select({
      id: productVariants.id,
      productId: productVariants.productId,
      sku: productVariants.sku,
      barcode: productVariants.barcode,
      weight: productVariants.weight,
      weightUnit: productVariants.weightUnit,
      soldByWeight: productVariants.soldByWeight,
      sellingPrice: productVariants.sellingPrice,
      alertQuantity: productVariants.alertQuantity,
      isDefault: productVariants.isDefault,
      status: productVariants.status,
    }).from(productVariants).where(and(
      eq(productVariants.businessId, businessId),
      productIds && inArray(productVariants.productId, productIds),
    )).orderBy(asc(productVariants.id));
    const idsOnPage = page ? variants.map(row => row.id) : undefined;

    const stock = await tx.select({
      variantId: inventoryStock.variantId,
      quantity: inventoryStock.quantity,
    }).from(inventoryStock).where(and(
      eq(inventoryStock.businessId, businessId),
      eq(inventoryStock.locationId, locationId),
      idsOnPage && inArray(inventoryStock.variantId, idsOnPage),
    ));
    const quantityByVariant = new Map(stock.map(({ variantId, quantity }) => [variantId, quantity]));

    const galleries=await loadGalleries(tx,businessId,productIds,false,true);
    const options = await tx.select({
      optionId:variantOptions.id,
      variantId: variantValues.variantId,
      typeName: variantTypes.name,
      value: variantOptions.value,
    }).from(variantValues)
      .innerJoin(variantOptions, eq(variantOptions.id, variantValues.optionId))
      .innerJoin(variantTypes, eq(variantTypes.id, variantOptions.variantTypeId))
      .where(and(eq(variantValues.businessId, businessId),
        idsOnPage && inArray(variantValues.variantId, idsOnPage))).orderBy(asc(variantOptions.id));
    const optionsByVariant = new Map<number, { typeName: string; value: string }[]>();
    const ids=new Map<number,number[]>();
    for (const { variantId, optionId,typeName, value } of options) {
      ids.set(variantId,[...(ids.get(variantId)??[]),optionId]);
      const current = optionsByVariant.get(variantId);
      if (current) current.push({ typeName, value });
      else optionsByVariant.set(variantId, [{ typeName, value }]);
    }

    const prices = includeCosts ? await tx.selectDistinctOn([inventoryBatches.variantId], {
      variantId: inventoryBatches.variantId,
      price: inventoryBatches.purchasePrice,
    }).from(inventoryBatches).where(and(
      eq(inventoryBatches.businessId, businessId),
      idsOnPage && inArray(inventoryBatches.variantId, idsOnPage),
      isNotNull(inventoryBatches.purchaseItemId),
      isNull(inventoryBatches.sourceBatchId),
      gt(inventoryBatches.quantityReceived, 0),
    )).orderBy(inventoryBatches.variantId, desc(inventoryBatches.id)) : [];
    const priceByVariant = new Map(prices.map(({ variantId, price }) => [variantId, price]));

    const costs = includeCosts ? await tx.select({
      variantId: inventoryBatches.variantId,
      cost: sql<number>`SUM(${inventoryBatches.landedCostPerUnit} * ${inventoryBatches.quantityRemaining}) / NULLIF(SUM(${inventoryBatches.quantityRemaining}), 0)`.mapWith(Number),
    }).from(inventoryBatches).where(and(
      eq(inventoryBatches.businessId, businessId),
      idsOnPage && inArray(inventoryBatches.variantId, idsOnPage),
      gt(inventoryBatches.quantityRemaining, 0),
    )).groupBy(inventoryBatches.variantId) : [];
    const costByVariant = new Map(costs.map(({ variantId, cost }) => [variantId, cost]));

    const catalogVariants = variants.map((variant) => ({
      ...variant,
      imageUrl:thumbnail(galleries.get(variant.productId),businessId,variant.id,ids.get(variant.id)),
      quantity: quantityByVariant.get(variant.id) ?? null,
      options: optionsByVariant.get(variant.id) ?? null,
      ...(includeCosts ? {
        lastPurchasePrice: priceByVariant.get(variant.id) ?? null,
        purchaseCost: costByVariant.get(variant.id) ?? null,
      } : {}),
    }));
    const variantsByProduct = new Map<number, typeof catalogVariants>();
    for (const variant of catalogVariants) {
      const current = variantsByProduct.get(variant.productId);
      if (current) current.push(variant);
      else variantsByProduct.set(variant.productId, [variant]);
    }

    return catalog.map((product) => ({
      ...product,
      imageUrl: thumbnail(galleries.get(product.id),businessId),
      variants: variantsByProduct.get(product.id) ?? [],
    }));
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function createProduct(businessId: number, product: ProductsTypes) {
  const [created] = await db
    .insert(products)
    .values({ ...product, businessId })
    .returning();
  return created;
}
async function setQuantity(_id: number, _quantity: number) {
  return;
}
export async function decrementQuantity(id: number, currentQuantity: number) {
  return setQuantity(id, currentQuantity - 1);
}
export async function incrementQuantity(id: number, currentQuantity: number) {
  return setQuantity(id, currentQuantity + 1);
}
export async function restoreQuantity(
  id: number,
  currentQuantity: number,
  soldQuantity: number,
) {
  return setQuantity(id, currentQuantity + soldQuantity);
}
export async function restoreAllQuantity(
  id: number,
  productsQuantity: number,
  soldQuantity: number,
) {
  return setQuantity(id, productsQuantity + soldQuantity);
}
export async function adjustCustomQuantity(
  id: number,
  newQuantity: number,
  prevQuantity: number,
  productsQuantity: number,
) {
  return setQuantity(id, productsQuantity - (newQuantity - prevQuantity));
}
export async function updateStock(
  businessId: number,
  id: number,
  newStock: number,
  status: string,
) {
  return db
    .update(products)
    .set({ status: status })
    .where(and(eq(products.id, id), eq(products.businessId, businessId)));
}
async function getProductById(businessId: number, id: number) {
  const [product] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, id), eq(products.businessId, businessId)));
  return product;
}
export async function duplicateProduct(businessId: number, id: number) {
  const product = await getProductById(businessId, id);
  if (!product) return null;
  const { id: _, ...productData } = product;
  const duplicateProduct = {
    ...productData,
    businessId,
    name: `${productData.name} (copy)`,
  };
  const [created] = await db
    .insert(products)
    .values(duplicateProduct)
    .returning();
  return created;
}
// Columns a PATCH payload may set. Everything else (id, businessId,
// timestamps, and any non-column keys the client sends) is dropped.
const PATCHABLE_PRODUCT_FIELDS = [
  "name",
  "categoryId",
  "brandId",
  "unitId",
  "description",
  "productType",
  "hasVariants",
  "trackingType",
  "status",
] as const;

export async function patchProduct(
  businessId: number,
  id: number,
  updates: Partial<ProductsTypes>,
) {
  const safeUpdates: Record<string, unknown> = {};
  for (const field of PATCHABLE_PRODUCT_FIELDS) {
    if (field in updates) {
      safeUpdates[field] = updates[field];
    }
  }
  if (Object.keys(safeUpdates).length === 0) {
    throw new BadRequestError("No updatable fields were provided.");
  }
  // Reference columns are plain FKs (no composite tenant constraint), so each
  // supplied reference must be verified against the caller's business here —
  // otherwise a patch could point this product at another business's rows.
  if (safeUpdates.categoryId != null) {
    const [category] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(
          eq(categories.id, safeUpdates.categoryId as number),
          eq(categories.businessId, businessId),
        ),
      )
      .limit(1);
    if (!category) throw new NotFoundError("Category does not exist");
  }
  if (safeUpdates.brandId != null) {
    const [brand] = await db
      .select({ id: brands.id })
      .from(brands)
      .where(
        and(
          eq(brands.id, safeUpdates.brandId as number),
          eq(brands.businessId, businessId),
        ),
      )
      .limit(1);
    if (!brand) throw new NotFoundError("Brand does not exist");
  }
  if (safeUpdates.unitId != null) {
    const [unit] = await db
      .select({ id: units.id })
      .from(units)
      .where(
        and(
          eq(units.id, safeUpdates.unitId as number),
          eq(units.businessId, businessId),
        ),
      )
      .limit(1);
    if (!unit) throw new NotFoundError("Unit does not exist");
  }
  return db
    .update(products)
    .set(safeUpdates as Partial<ProductsTypes>)
    .where(and(eq(products.id, id), eq(products.businessId, businessId)));
}
// router.delete("/api/products/remove_product/:id", async (req, res) => {
//   try {
//     const { id } = req.params;
//     const deleteProduct = await pool.query(
//       "DELETE FROM products WHERE id = $1",
//       [id],
//     );
//   } catch (err) {
//     console.error(err);
//   }
// });
