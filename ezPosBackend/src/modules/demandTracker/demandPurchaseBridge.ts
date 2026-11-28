import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { purchases } from "../../db/schema/purchases.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { sales } from "../../db/schema/sales.js";
import { supplierLeadTimes } from "../../db/schema/supplierLeadTimes.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { units } from "../../db/schema/units.js";
import { productDemands } from "../../db/schema/productDemands.js";
import {
  productDemandStatusHistory,
  productDemandRequests,
} from "../../db/schema/productDemands.js";
import { createProductInTx, mapVariantUniqueViolation } from "../addProduct/product.service.js";
import type { ProductType } from "../addProduct/schemas/product.schema.js";
import { createPurchaseInTx } from "../purchases/purchases.service.js";
import type { CreatePurchaseInput } from "../purchases/schemas/purchase.schema.js";
import { recordAuditInTx } from "../../services/audit.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { classifyAvailability } from "./demandClassification.js";
import {
  updateDemandStatusInTx,
  type StatusChangeInput,
} from "./demandWorkflow.service.js";

/**
 * Demand → catalog → purchase bridge (Phase 3). Everything here REUSES the
 * existing services — addProduct.createProductInTx and
 * purchases.createPurchaseInTx — the bridge only glues demand state onto
 * them. The duplicate-PO claim is the demand row itself:
 * linked_purchase_id is set in the SAME transaction as the PO (a FOR UPDATE
 * read re-checks the committed row, so a retried POST cannot mint two POs).
 */

type Tx = AuditTx | typeof db;

// ---------------------------------------------------------------------------
// Link an existing product (POST /:id/link-product)
// ---------------------------------------------------------------------------

export async function linkProductToDemand(
  businessId: number,
  demandId: number,
  productId: number,
  variantId: number | undefined,
  actorUserId: number,
): Promise<{ productId: number; variantId: number | null }> {
  const linked = await db.transaction(async (tx) => {
    const [demand] = await tx
      .select()
      .from(productDemands)
      .where(
        and(
          eq(productDemands.id, demandId),
          eq(productDemands.businessId, businessId),
        ),
      )
      .limit(1);
    if (!demand) throw new NotFoundError("Demand not found.");
    if (demand.mergedIntoId) {
      throw new BadRequestError("This demand is already merged.");
    }

    const [product] = await tx
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(
        and(eq(products.id, productId), eq(products.businessId, businessId)),
      )
      .limit(1);
    if (!product) throw new NotFoundError("Product not found in your catalog.");

    let resolvedVariantId: number | null = variantId ?? null;
    if (variantId !== undefined) {
      const [variant] = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(
          and(
            eq(productVariants.id, variantId),
            eq(productVariants.businessId, businessId),
            eq(productVariants.productId, productId),
          ),
        )
        .limit(1);
      if (!variant) {
        throw new BadRequestError(
          "That variant does not belong to the selected product.",
        );
      }
    } else {
      const [defaultVariant] = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(
          and(
            eq(productVariants.productId, productId),
            eq(productVariants.businessId, businessId),
            eq(productVariants.isDefault, true),
          ),
        )
        .limit(1);
      resolvedVariantId = defaultVariant?.id ?? null;
    }

    // Fresh availability snapshot: catalog existence + live stock.
    const availability = await classifyAvailability(
      businessId,
      null,
      demand.name,
    );

    await tx
      .update(productDemands)
      .set({
        productId,
        variantId: resolvedVariantId,
        availabilityClass: availability.class,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(productDemands.id, demandId),
          eq(productDemands.businessId, businessId),
        ),
      );

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "demand.product.linked",
      entityType: "product_demand",
      entityId: demandId,
      metadata: { productId, variantId: resolvedVariantId },
    });
    return { productId, variantId: resolvedVariantId };
  });
  return linked;
}

// ---------------------------------------------------------------------------
// Create a product from the demand (POST /:id/create-product)
// ---------------------------------------------------------------------------

export interface CreateProductFromDemandInput {
  unitId: number;
  sellingPrice?: number | undefined;
  name?: string | undefined;
  categoryId?: number | null | undefined;
  brandId?: number | null | undefined;
  /** Receiving location for the opening stock row set (source "purchase" ⇒ 0). */
  locationId: number | null | undefined;
}

/**
 * Quick catalog creation from a demand — the "guided" path. The approved
 * default UX is the pre-filled Add Product page; this service path exists
 * for programmatic/quick creation and synthesizes the audited defaults:
 * physical, no tracking, one zero-stock default variant (stock arrives via
 * a purchase — exactly the demand case). The demand row is locked FOR
 * UPDATE around the whole thing, so a retried POST hits the 409 instead of
 * creating a duplicate product.
 */
export async function createProductFromDemand(
  businessId: number,
  demandId: number,
  input: CreateProductFromDemandInput,
  actorUserId: number,
): Promise<{ productId: number; variantId: number | null }> {
  try {
    const result = await db.transaction(async (tx) => {
      const [demand] = await tx
        .select()
        .from(productDemands)
        .where(
          and(
            eq(productDemands.id, demandId),
            eq(productDemands.businessId, businessId),
          ),
        )
        .for("update")
        .limit(1);
      if (!demand) throw new NotFoundError("Demand not found.");
      if (demand.mergedIntoId) {
        throw new BadRequestError("This demand is already merged.");
      }
      if (demand.productId) {
        throw new ConflictError(
          "This demand is already linked to a product. Use link-product to change it.",
        );
      }

      const productData = {
        name: (input.name ?? demand.name).slice(0, 100),
        unitId: input.unitId,
        description: (demand.modelSpec ?? "").slice(0, 120),
        categoryId: input.categoryId ?? demand.categoryId ?? null,
        brandId: input.brandId ?? demand.brandId ?? null,
        supplierId: null,
        productType: "physical",
        hasVariants: false,
        trackingType: "none",
        status: "active",
        imageUrl: null,
        imageFile: null,
        // source "purchase": registered for future purchase, zero stock —
        // availability updates only when goods are actually received.
        source: "purchase",
        variants: [
          {
            sku: "",
            barcode: null,
            sellingPrice: input.sellingPrice ?? 0,
            alertQuantity: 0,
            isDefault: true,
            status: "active",
            imageUrl: null,
            imageFile: null,
            batchNumber: "",
            purchasePrice: 0,
            quantity: 0,
            expiryDate: null,
          },
        ],
      } as unknown as ProductType;

      const created = await createProductInTx(
        tx,
        businessId,
        input.locationId ?? 0,
        productData,
      );

      const [defaultVariant] = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(
          and(
            eq(productVariants.productId, created.productId),
            eq(productVariants.businessId, businessId),
            eq(productVariants.isDefault, true),
          ),
        )
        .limit(1);

      await tx
        .update(productDemands)
        .set({
          productId: created.productId,
          variantId: defaultVariant?.id ?? null,
          availabilityClass: "out_of_stock_here",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(productDemands.id, demandId),
            eq(productDemands.businessId, businessId),
          ),
        );

      await recordAuditInTx(tx, {
        businessId,
        actorUserId,
        action: "demand.product.created",
        entityType: "product_demand",
        entityId: demandId,
        metadata: { productId: created.productId },
      });
      return { productId: created.productId, variantId: defaultVariant?.id ?? null };
    });
    return result;
  } catch (err) {
    throw mapVariantUniqueViolation(err);
  }
}

// ---------------------------------------------------------------------------
// Create a purchase order from an approved demand (POST …/create-purchase-order)
// ---------------------------------------------------------------------------

export interface CreatePurchaseOrderFromDemandInput {
  variantId: number;
  supplierId?: number | null | undefined;
  quantity: number;
  purchasePrice: number;
  notes?: string | undefined;
}

export async function createPurchaseOrderFromDemand(
  businessId: number,
  demandId: number,
  input: CreatePurchaseOrderFromDemandInput,
  actorUserId: number,
): Promise<{ purchaseId: number; purchaseOrderNumber: string }> {
  return db.transaction(async (tx) => {
    // FOR UPDATE is the duplicate-PO claim: a concurrent retried POST
    // blocks here and re-reads the committed row (with linked_purchase_id
    // set) → 409 instead of a second PO.
    const [demand] = await tx
      .select()
      .from(productDemands)
      .where(
        and(
          eq(productDemands.id, demandId),
          eq(productDemands.businessId, businessId),
        ),
      )
      .for("update")
      .limit(1);
    if (!demand) throw new NotFoundError("Demand not found.");
    if (demand.mergedIntoId) {
      throw new BadRequestError("This demand is already merged.");
    }
    if (demand.linkedPurchaseId) {
      throw new ConflictError(
        "A purchase order was already created for this demand.",
      );
    }
    if (demand.status !== "approved") {
      throw new BadRequestError(
        "Only approved demands can create a purchase order.",
      );
    }
    if (!demand.productId) {
      throw new BadRequestError(
        "Link or create the product first — purchase orders are variant-keyed.",
      );
    }

    const [variant] = await tx
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
      })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.id, input.variantId),
          eq(productVariants.businessId, businessId),
        ),
      )
      .limit(1);
    if (!variant || variant.productId !== demand.productId) {
      throw new BadRequestError(
        "That variant does not belong to this demand's product.",
      );
    }

    const poData = {
      items: [
        {
          variantId: input.variantId,
          quantity: input.quantity,
          purchasePrice: input.purchasePrice,
          discount: 0,
          tax: 0,
          uomConversionId: null,
        },
      ],
      supplierId: input.supplierId ?? null,
      purchaseDate: new Date(),
      discount: 0,
      discountBasis: "fixed",
      tax: 0,
      shippingCost: 0,
      notes: (input.notes ?? `Created from demand #${demandId}: ${demand.name}`)
        .slice(0, 300),
    } as unknown as CreatePurchaseInput;

    const purchase = await createPurchaseInTx(tx, businessId, poData);

    const statusChange: Omit<StatusChangeInput, "businessId" | "demandId"> = {
      toStatus: "ordered",
      changedBy: actorUserId,
      reason: `Purchase order ${purchase.purchaseOrderNumber} created`,
      relatedPurchaseId: purchase.id,
    };
    await updateDemandStatusInTx(
      tx,
      { id: demand.id, businessId, status: demand.status },
      statusChange,
    );
    await tx
      .update(productDemands)
      .set({ linkedPurchaseId: purchase.id, updatedAt: new Date() })
      .where(
        and(
          eq(productDemands.id, demand.id),
          eq(productDemands.businessId, businessId),
        ),
      );

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "demand.purchase_order.created",
      entityType: "product_demand",
      entityId: demand.id,
      metadata: {
        purchaseId: purchase.id,
        purchaseOrderNumber: purchase.purchaseOrderNumber,
        variantId: input.variantId,
        quantity: input.quantity,
        purchasePrice: input.purchasePrice,
        supplierId: input.supplierId ?? null,
      },
    });

    return {
      purchaseId: purchase.id,
      purchaseOrderNumber: purchase.purchaseOrderNumber,
    };
  });
}

// ---------------------------------------------------------------------------
// Detail helpers: advisory purchase suggestion + supplier hints + linked PO
// ---------------------------------------------------------------------------

export interface PurchaseSuggestion {
  potentialQuantity: number;
  stockNow: number;
  outstandingOnOrder: number;
  soldLast30Days: number;
  suggestedQuantity: number;
}

/**
 * ADVISORY ONLY — the owner chooses the final quantity. suggested = what
 * customers asked for, minus what is already on order and already on the
 * shelf, floored at 0 (never auto-orders).
 */
export async function buildPurchaseSuggestion(
  businessId: number,
  demandId: number,
  variantId: number,
): Promise<PurchaseSuggestion> {
  const [requested] = await db
    .select({
      potential: sql<number>`COALESCE(SUM(${productDemandRequests.quantity}), 0)`,
    })
    .from(productDemandRequests)
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.demandId, demandId),
      ),
    );

  const [stock] = await db
    .select({
      total: sql<number>`COALESCE(SUM(${inventoryStock.quantity}), 0)`,
    })
    .from(inventoryStock)
    .where(
      and(
        eq(inventoryStock.businessId, businessId),
        eq(inventoryStock.variantId, variantId),
      ),
    );

  const [onOrder] = await db
    .select({
      outstanding: sql<number>`COALESCE(SUM(GREATEST(${purchaseItems.quantity} - ${purchaseItems.receivedQuantity} - ${purchaseItems.cancelledQuantity}, 0)), 0)`,
    })
    .from(purchaseItems)
    .innerJoin(
      purchases,
      and(
        eq(purchases.id, purchaseItems.purchaseId),
        eq(purchases.businessId, businessId),
      ),
    )
    .where(
      and(
        eq(purchaseItems.businessId, businessId),
        eq(purchaseItems.variantId, variantId),
        ne(purchases.status, "received"),
      ),
    );

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [sold] = await db
    .select({
      units: sql<number>`COALESCE(SUM(${saleItems.quantity}), 0)`,
    })
    .from(saleItems)
    .innerJoin(
      sales,
      and(
        eq(sales.id, saleItems.saleId),
        eq(sales.businessId, businessId),
      ),
    )
    .where(
      and(
        eq(saleItems.businessId, businessId),
        eq(saleItems.variantId, variantId),
        eq(sales.status, "completed"),
        gte(sales.createdAt, thirtyDaysAgo),
      ),
    );

  const potentialQuantity = Number(requested?.potential ?? 0);
  const stockNow = Number(stock?.total ?? 0);
  const outstandingOnOrder = Number(onOrder?.outstanding ?? 0);
  const soldLast30Days = Number(sold?.units ?? 0);
  return {
    potentialQuantity,
    stockNow,
    outstandingOnOrder,
    soldLast30Days,
    suggestedQuantity: Math.max(
      potentialQuantity - outstandingOnOrder - stockNow,
      0,
    ),
  };
}

export interface SupplierHint {
  supplierId: number | null;
  supplierName: string | null;
  lastPurchasePrice: number;
  lastPurchaseDate: string | null;
  totalReceived: number;
  leadTimeDays: number | null;
  /** Phase 6: last received unit costs for this supplier, oldest → newest
   *  (max 5) — a mini trend the owner can eyeball when comparing suppliers. */
  priceHistory: number[];
}

/**
 * Derived purchase history for the linked variant (same read-time approach
 * as the procurement price history — no supplier_products table exists and
 * none is introduced). Received lines only; assembled in JS from one
 * bounded query so each supplier also gets its recent price series.
 */
export async function fetchSupplierHints(
  businessId: number,
  variantId: number,
): Promise<SupplierHint[]> {
  const lines = await db
    .select({
      supplierId: purchases.supplierId,
      supplierName: suppliers.name,
      // The per-SESSION received cost lives on the batch (the PO line keeps
      // the order cost); multi-partial receives create one batch per session.
      sessionCost: inventoryBatches.purchasePrice,
      landedCost: inventoryBatches.landedCostPerUnit,
      receivedQuantity: inventoryBatches.quantityReceived,
      purchaseDate: purchases.purchaseDate,
      batchId: inventoryBatches.id,
      leadTimeDays: supplierLeadTimes.leadTimeDays,
    })
    .from(inventoryBatches)
    .innerJoin(
      purchaseItems,
      eq(purchaseItems.id, inventoryBatches.purchaseItemId),
    )
    .innerJoin(
      purchases,
      and(
        eq(purchases.id, purchaseItems.purchaseId),
        eq(purchases.businessId, businessId),
      ),
    )
    .leftJoin(
      suppliers,
      and(
        eq(suppliers.id, purchases.supplierId),
        eq(suppliers.businessId, businessId),
      ),
    )
    .leftJoin(
      supplierLeadTimes,
      and(
        eq(supplierLeadTimes.supplierId, purchases.supplierId),
        eq(supplierLeadTimes.variantId, variantId),
        eq(supplierLeadTimes.businessId, businessId),
      ),
    )
    .where(
      and(
        eq(inventoryBatches.businessId, businessId),
        eq(inventoryBatches.variantId, variantId),
        sql`${inventoryBatches.quantityRemaining} + ${inventoryBatches.quantityReceived} > 0`,
      ),
    )
    .orderBy(desc(inventoryBatches.id))
    .limit(60);

  const bySupplier = new Map<
    number,
    {
      supplierName: string | null;
      lastPurchasePrice: number;
      lastPurchaseDate: string | null;
      totalReceived: number;
      leadTimeDays: number | null;
      prices: number[];
    }
  >();
  for (const line of lines) {
    if (line.supplierId === null) continue;
    const entry = bySupplier.get(line.supplierId) ?? {
      supplierName: line.supplierName,
      lastPurchasePrice: Number(line.landedCost ?? line.sessionCost),
      lastPurchaseDate: line.purchaseDate ? String(line.purchaseDate) : null,
      totalReceived: 0,
      leadTimeDays: line.leadTimeDays === null ? null : Number(line.leadTimeDays),
      prices: [] as number[],
    };
    entry.totalReceived += Number(line.receivedQuantity);
    if (entry.prices.length < 5) entry.prices.push(Number(line.sessionCost));
    bySupplier.set(line.supplierId, entry);
  }

  return [...bySupplier.entries()]
    .slice(0, 5)
    .map(([supplierId, entry]) => ({
      supplierId,
      supplierName: entry.supplierName,
      lastPurchasePrice: entry.lastPurchasePrice,
      lastPurchaseDate: entry.lastPurchaseDate,
      totalReceived: entry.totalReceived,
      leadTimeDays: entry.leadTimeDays,
      // Lines arrive newest-first; flip so history reads oldest → newest.
      priceHistory: [...entry.prices].reverse(),
    }));
}

export async function fetchLinkedPurchase(
  businessId: number,
  purchaseId: number,
): Promise<{
  id: number;
  purchaseOrderNumber: string;
  status: string;
  supplierName: string | null;
} | null> {
  const [row] = await db
    .select({
      id: purchases.id,
      purchaseOrderNumber: purchases.purchaseOrderNumber,
      status: purchases.status,
      supplierName: suppliers.name,
    })
    .from(purchases)
    .leftJoin(
      suppliers,
      and(
        eq(suppliers.id, purchases.supplierId),
        eq(suppliers.businessId, businessId),
      ),
    )
    .where(
      and(eq(purchases.id, purchaseId), eq(purchases.businessId, businessId)),
    )
    .limit(1);
  return row ?? null;
}
