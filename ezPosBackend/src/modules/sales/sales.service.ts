import { resolvePack } from "../auth/advancedBaskets.js";
import { advancedEnabled, checkInstalledLines, checkPricing, pricingEnabled } from "../auth/registerPricing.js";
import { checkSelectedStock } from "../auth/stockChoices.js";
import { heldBatchUnits, serialNotHeld } from "./verifiedSelections.js";
import { lockCounterMode } from "../businesses/checkoutAccess.js";
import { containsText, matchingVariants } from "../products/catalogSearch.js";
import { runCheckout } from "./checkoutQueue.js";
import type { ReportLocationScope } from "../../utils/reportLocationScope.js";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { layerAvailability, lockLotsAgainstRecall } from "../inventory/batchAvailability.js";
import { batchSaleEligible, businessExpiryDateSql, expiryPolicyField } from "../inventory/batchExpiry.js";
import { db } from "../../db/schema/index.js";
import { products } from "../../db/schema/products.js";
import { categories } from "../../db/schema/categories.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { sales } from "../../db/schema/sales.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import type { saleDataInput } from "../../types/sales-types.js";
import { DELIVERY_FEE_REFUND_METHOD, MANUAL_COD_COLLECTION_NOTE, salePayments } from "../../db/schema/salePayments.js";
import { saleCharges } from "../../db/schema/saleCharges.js";
import {
  BadRequestError,
  ConflictError,
  ExpiredBatchError,
  ForbiddenError,
  NotFoundError,
} from "../../utils/handleError.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { saleItemBatchConsumptions } from "../../db/schema/saleItemBatchConsumptions.js";
import { saleRefundItems } from "../../db/schema/saleRefundItems.js";
import {
  postDeliveryFeeAdjustmentInTx,
  postDueCollectionLedgerEntry,
  postRefundLedgerEntry,
  postSaleLedgerEntry,
} from "./sales.ledger.js";
import {
  type DashboardPeriod,
  getExpensesSummary,
  getInvoiceDues,
  getLowStockSummary,
  getNetProfit,
  getPaymentBreakdown,
  getProductsSummary,
  getProfitByCategory,
  getPurchasesSummary,
  getRecentSalesSummary,
  getReturnSummary,
  getSalesOverview,
  getSalesActivity,
  getSalesSummary,
  getStaleStockSummary,
  getTopCategories,
  getTopItemsByGross,
  getTopSellingProducts,
} from "./dashboardMatrix.service.js";
import type { CancelSaleRequest, CreateSalePayload } from "./schemas/sales.schema.js";
import { createHmac } from "node:crypto";
import { captureSale } from "../../sync/capture.js";
import { checkWriter, useBudget, type Writer } from "../../store/fence.js";
import { env } from "../../config/env.js";
import { guardOfflineSale,recordAcceptedSale,replayPolicy,type Replay,type BrowserQuote } from "../../sync/acceptedSale.js";
const stockUnits = (n:number) => Math.round(n*1000)/1000;
import { applySalePriceLists, normalizeSaleItemsToBase, type BaseSaleItem } from "./sales.uom.js";
import type { SaleRefundRequest } from "./schemas/sales.schema.js";
import { customers } from "../../db/schema/customers.js";
import { getCustomerOutstandingInTx } from "../customers/customers.service.js";
import { financialLossPolicy, requireFinancialApproval } from "../finance/financialLossPolicy.js";
import { assertNoActiveWriteOff } from "../finance/receivableWriteOffs.service.js";
import { recordAuditInTx, recordAudit } from "../../services/audit.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { isFulfillmentOrder } from "../commerce/orderFulfillmentScope.js";
import { steadfastReturnStatus } from "../commerce/steadfast.client.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { posCardCheckouts, type VerifiedCheckoutMethod } from "../../db/schema/posCardCheckouts.js";
import { releaseCardStockInTx } from "./posCardStockHolds.js";
import { receiptShareTokens } from "../../db/schema/receiptShare.js";
import { resolveRefundProvider as resolveIntentProvider } from "./refundProvider.js";
import {
  buildVariantOptionsLabel,
  foldVariantOptionRows,
  variantNameFromMap,
  variantOptionsFromMap,
} from "../../utils/variantDisplay.js";
import {
  consumeStoreCreditInTx,
  grantStoreCreditInTx,
} from "../../services/storeCredit.js";
import { customerCredits } from "../../db/schema/customerCredits.js";
import { promotionUsage } from "../../db/schema/pricing.js";
import { businesses } from "../../db/schema/businesses.js";
import { pricingSettings } from "../../db/schema/pricing.js";
import { listEligibleSalespeople, resolveCommissionAttribution } from "../commission/commission.attribution.js";
import { getBomsForVariants } from "../bom/bom.service.js";
import {
  calculateCommissionsForSaleInTx,
  reverseCommissionsForRefundInTx,
  releaseEligibleInvoiceCommissionInTx,
} from "../commission/commission.service.js";
import {
  computeEligibleEarnBaseInTx,
  earnLoyaltyPointsInTx,
  getEarnRule,
  recordLoyaltySpendInTx,
  redeemLoyaltyPointsInTx,
  restoreRedeemedPointsInTx,
  reverseLoyaltyPointsInTx,
} from "../../services/loyalty.js";
import { redeemGiftCardInTx } from "../../services/giftCards.js";
import { giftCardTransactions } from "../../db/schema/giftCards.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { reverseEntry, reverseSaleDeliveryFeeJournalInTx, postJournalEntry } from "../../services/ledger.js";
import {
  landedCostAdjustments,
  landedCostAllocations,
  landedCosts,
} from "../../db/schema/landedCosts.js";
import { couponRedemptions, coupons } from "../../db/schema/coupons.js";
import {
  evaluateCouponInTx,
  recordCouponRedemptionInTx,
} from "../../services/coupons.js";
import { notifyStockLevel } from "../../services/notifications.js";
import { sendSaleReceiptAfterSale } from "../../services/comms.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { auditDiscountDenial, enforceDiscountPolicy, refundPolicyRequiresApproval } from "./salesPolicies.js";
import { getRefundPayoutStatus, planOriginalTenderRefund, recordRefundAllocations, type RefundLeg } from "./refundAllocations.service.js";
import { saleRefundAllocations } from "../../db/schema/saleRefundAllocations.js";
import {
  customerValidation,
  validatePayments,
  validateStock,
  validateVariants,
  type Items,
} from "./sales.validation.js";
import { roundMoney } from "../../utils/roundMoney.js";
import {
  assertOpenDrawerForCashInTx,
  recordCashRefundInTx,
  recordCashSaleInTx,
  recordDueCollectionInTx,
  recordSaleVoidCashOutInTx,
} from "../cashRegisters/cashRegisters.service.js";
import {
  canonicalJson,
  consumeApprovalInTx,
  isApprovalRequired,
} from "../../services/managerApproval.js";
import {
  getRequireOpenDrawer,
  getStoreCreditExpiryMonths,
} from "../posSettings/posSettings.service.js";
import { units } from "../../db/schema/units.js";
import { alias } from "drizzle-orm/pg-core";
import { productUnitConversions } from "../../db/schema/productUnitConversions.js";

/** The units table aliased for the ENTERED unit join on UOM sale lines. */
const enteredUnits = alias(units, "entered_units");
import { users } from "../../db/schema/users.js";
import {
  getDocumentBranding,
  getDocumentSettings,
} from "../documentSettings/documentSettings.service.js";
import {
  getCartTotals,
  getCartTotalsWithTaxRules,
  getLinePricing,
  lineNetRevenue,
  type DiscountInput,
  type TaxRuleSnapshot,
} from "./utils/cartPricing.js";
import {
  evaluateSaleGroupPricing,
  toCartGroupInput,
} from "../pricing/pricing.salePricing.js";
import {
  evaluateSalePromotions,
  toCartPromotionInput,
} from "../pricing/pricing.salePromotions.js";
import { getPricingSettingsView } from "../pricing/pricing.service.js";
import { applyBatchMarkdowns, rejectMarkdownStack, verifyMarkdownFloors } from "../inventory/batchMarkdown.service.js";
import { evaluateMinimumFloors, searchSafeCartDiscount } from "../pricing/pricing.saleFloors.js";
import { taxRates } from "../../db/schema/taxRates.js";
import { productTaxes } from "../../db/schema/productTaxes.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { pushRefundStatusAfterCommit } from "../../modules/integrations/integrations.service.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import type { DbTransaction } from "../purchases/purchase.types.js";
import { findCounterDeliveryFee, quoteCounterDeliveryFee } from "../commerce/deliveryZones.service.js";
import { syncConflicts } from "../../db/schema/offline.js";
import { inventoryBatches } from "../../db/schema/inventoryBatches.js";
import { serialNumbers } from "../../db/schema/serialNumbers.js";
import {
  applyRefundWarrantyEffects,
  createWarrantiesForSaleItems,
  voidWarrantiesForSale,
  type WarrantyGenerationItem,
} from "../warranty/warrantyEngine.service.js";
import {
  getSerialsForSale,
  getWarrantiesForSale,
} from "../warranty/warranty.service.js";
import {
  formatSaleInvoiceNumber,
  nextDocumentNumber,
} from "../../utils/documentSequence.js";

// Every function takes the caller's server-verified businessId (from
// requireBusinessContext) and scopes all reads and writes to it.

function isDuplicatePaymentReferenceError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const cause = "cause" in error ? error.cause : error;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "23505" &&
    "constraint" in cause &&
    cause.constraint === "sale_payments_business_method_reference_unique"
  );
}

export async function getSalesData(
  businessId: number,
  opts: { page?: import("./historyPage.js").HistoryPage | undefined; accessibleLocationIds?: number[] | null } = {},
) {
  // L1-2: location-restricted staff must not read sales from locations they
  // are not assigned to — the route checked ACCESS but never applied it to
  // the query. Null = unrestricted caller (owner wildcard) sees all
  // locations; an empty assignment list yields no rows, never all rows.
  // `undefined` (not an empty fragment!) — and() skips undefined entries;
  // an empty sql`` emits a dangling "and" and 500s the query.
  const locationScope =
    opts.accessibleLocationIds === undefined || opts.accessibleLocationIds === null
      ? undefined
      : opts.accessibleLocationIds.length === 0
        ? sql`1 = 0`
        : inArray(sales.locationId, opts.accessibleLocationIds);

  return db.transaction(async (tx) => {
    // A newly imported tenant can have thousands of invoices while the
    // planner still estimates one. Avoid a nested scan of all its lines per
    // invoice. Qualify invoices by access first and assemble one snapshot.
    const { page } = opts;
    const search = page?.search.toLowerCase();
    const term = search && containsText(search);
    const matched = term ? sql`${sales.id} IN (
      SELECT h.id FROM sales h WHERE h.business_id = ${businessId}
        AND lower(h.invoice_number) LIKE lower(${term}) ESCAPE '!'
      ${search && /^\d+$/.test(search) ? sql`
        UNION ALL SELECT h.id FROM sales h WHERE h.business_id = ${businessId}
          AND strpos(h.id::text, ${search}) > 0
      ` : sql``}
      UNION ALL
      SELECT i.sale_id FROM sale_items i WHERE i.business_id = ${businessId}
        AND i.variant_id IN (${matchingVariants(businessId, term, { barcode: false, option: true })})
    )` : undefined;
    const returned = sql`${sales.id} IN (SELECT sale_id FROM sale_refunds WHERE business_id = ${businessId})`;
    const refundFilter = page?.refund === "refunded" ? eq(sales.status, "refunded")
      : page?.refund === "partial" ? sql`${sales.status} <> 'refunded' AND ${returned}`
      : page?.refund === "completed" ? sql`${sales.status} <> 'refunded' AND NOT (${returned})` : undefined;
    const invoiceQuery = tx.select({
        saleId: sales.id,
        invoiceNumber: sales.invoiceNumber,
        saleTotal: sales.finalTotal,
        paymentStatus: sales.paymentStatus,
        saleStatus: sales.status,
        customerName: customers.name,
        createdAt: sales.createdAt,
      })
      .from(sales)
      .leftJoin(customers, eq(sales.customerId, customers.id))
      .where(and(
        eq(sales.businessId, businessId),
        inArray(sales.status, ["completed", "refunded", "cancelled"]),
        locationScope, matched, refundFilter,
        page?.from ? sql`${sales.createdAt} >= ${page.from}::timestamptz` : undefined,
        page?.until ? sql`${sales.createdAt} < ${page.until}::timestamptz` : undefined,
      ));
    const invoices = await (page ? invoiceQuery.orderBy(desc(sales.createdAt), desc(sales.id))
      .limit(page.pageSize + 1).offset((page.page - 1) * page.pageSize) : invoiceQuery);
    const hasMore = !!page && invoices.length > page.pageSize;
    if (hasMore) invoices.pop();
    if (!invoices.length) return { items: [], hasMore };
    const byInvoice = new Map(invoices.map(invoice => [invoice.saleId, invoice]));
    const lines = await tx.select({
        saleId: saleItems.saleId,
        saleItemsId: saleItems.id,
        id: products.id,
        variantId: productVariants.id,
        productName: products.name,
        // Returned to the frontend so the partial-return UI can keep serial
        // lines whole (a partial serial return requires a serial selection).
        trackingType: products.trackingType,
        sku: productVariants.sku,
        barcode: productVariants.barcode,
        category: categories.name,
        cost: saleItems.costAtSale,
        price: productVariants.sellingPrice,
        soldQuantity: saleItems.quantity,
        soldPrice: saleItems.sellingPrice,
        lineTotal: saleItems.lineTotal,
        // UOM snapshot (migration 0062): sold-products can show "2 Box"
        // instead of "24 pcs" for packaging-unit lines.
        enteredQuantity: saleItems.enteredQuantity,
        enteredUnitPrice: saleItems.enteredUnitPrice,
        conversionFactor: saleItems.conversionFactor,
        unitAbbreviation: units.abbreviation,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(units, eq(products.unitId, units.id))
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(and(
        eq(saleItems.businessId, businessId),
        sql`${saleItems.saleId} = ANY(${sql.param([...byInvoice.keys()])}::int[])`,
      ));
    const rows = lines.map(line => ({ ...line, ...byInvoice.get(line.saleId)! }));

    if (rows.length === 0) return { items: [], hasMore };

    // Variant option labels (one batched query for every variant on the page —
    // joining variant_values directly would fan the item rows out per option).
    const variantIds = [...new Set(rows.map((row) => row.variantId))];
    const optRows = await tx
      .select({
        variantId: variantValues.variantId,
        value: variantOptions.value,
      })
      .from(variantValues)
      .innerJoin(variantOptions, eq(variantValues.optionId, variantOptions.id))
      .where(sql`${variantValues.variantId} = ANY(${sql.param(variantIds)}::int[])`)
      .orderBy(asc(variantValues.optionId));
    const optionsByVariant = foldVariantOptionRows(optRows);

    const returnedRows = await tx
      .select({
        saleItemId: saleRefundItems.saleItemId,
        quantity: saleRefundItems.quantity,
        reason: saleRefunds.reason,
        disposition: saleRefunds.status,
      })
      .from(saleRefundItems)
      .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
      .where(
        and(
          eq(saleRefundItems.businessId, businessId),
          sql`${saleRefundItems.saleItemId} = ANY(${sql.param(rows.map(row => row.saleItemsId))}::int[])`,
        ),
      );

    const returnsByItem = new Map<
      number,
      { quantity: number; reasons: string[]; dispositions: string[] }
    >();
    for (const returned of returnedRows) {
      if (returned.saleItemId === null) continue;
      const current = returnsByItem.get(returned.saleItemId) ?? {
        quantity: 0,
        reasons: [],
        dispositions: [],
      };
      current.quantity += returned.quantity ?? 0;
      if (returned.reason) current.reasons.push(returned.reason);
      if (returned.disposition) current.dispositions.push(returned.disposition);
      returnsByItem.set(returned.saleItemId, current);
    }

    const items = rows.map((row) => {
      const returned = returnsByItem.get(row.saleItemsId);
      return {
        ...row,
        variantOptions: variantOptionsFromMap(optionsByVariant, row.variantId),
        variantName: variantNameFromMap(optionsByVariant, row.variantId, row.productName),
        returnedQuantity: returned?.quantity ?? 0,
        returnReason: returned?.reasons.join(", ") ?? null,
        returnDisposition: returned?.dispositions.at(-1) ?? null,
        trackingType: row.trackingType,
      };
    });
    return { items, hasMore };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
export async function calculateSubtotals(
  existingVariants: {
    id: number;
    sellingPrice: number;
  }[],
  items: Items[],
) {
  const variantMap = new Map(existingVariants.map((v) => [v.id, v]));

  const subTotal = items.reduce((sum, item) => {
    const variant = variantMap.get(item.variantId);
    if (!variant) {
      throw new Error(`Variant ${item.variantId} not found`);
    }
    return sum + item.quantity * Number(variant.sellingPrice);
  }, 0);
  return roundMoney(subTotal);
}

export type BatchConsumption = { batchId: number; quantity: number; unitCost: number };

/**
 * Persists the per-batch detail of a sale line's FIFO consumption (Q2).
 * The cost snapshot on sale_items stays the blended average — these rows
 * carry WHICH batch each unit came from and its effective unit cost, so a
 * later landed-cost adjustment can split exactly between remaining stock
 * and already-sold units (Part F). Additive only; zero behavior change.
 */
export async function insertSaleItemConsumptions(
  tx: DbTransaction,
  businessId: number,
  saleId: number,
  saleItemId: number,
  variantId: number,
  consumed: BatchConsumption[],
) {
  if (consumed.length === 0) return;
  await tx.insert(saleItemBatchConsumptions).values(
    consumed.map((c) => ({
      businessId,
      saleId,
      saleItemId,
      batchId: c.batchId,
      variantId,
      quantity: c.quantity,
      unitCostAtConsumption: c.unitCost,
    })),
  );
}

export async function consumeStockFifo(
  tx: DbTransaction,
  businessId: number,
  locationId: number,
  variantId: number,
  quantity: number,
  opts: {
    allowShortfall?: boolean;
    /** P3 Phase 2 (F.2): explicit manual batch selection (batch-tracked
     * lines). Takes precedence over FEFO; partial coverage is REJECTED
     * online (D9 — no silent FEFO top-up) and reported as a shortfall only
     * for offline-originated sales, whose physically-happened truth flows
     * through the existing batch_shortfall conflict machinery. */
    manualBatchId?: number;
    batchScan?: string | undefined;
    preview?: Map<number, number>;
    /** Only from validateVariants under the product row lock, never from a request. */
    lockedUntracked?: boolean;
  } = {},
) {
  const { manualBatchId } = opts;
  const today = businessExpiryDateSql(businessId);
  // Expiry policy fields always resolve to NULL for non-batch products.
  // Keep the business-date check even on untracked stock with dated layers.
  const valid = opts.lockedUntracked
    ? sql`(${inventoryBatches.expiryDate} IS NULL OR ${inventoryBatches.expiryDate} >= ${today})`
    : batchSaleEligible(businessId, variantId, sql`${inventoryBatches.expiryDate}`);
  const scope = and(
    eq(inventoryBatches.variantId, variantId),
    eq(inventoryBatches.businessId, businessId),
    eq(inventoryBatches.locationId, locationId),
    manualBatchId === undefined ? undefined : eq(inventoryBatches.id, manualBatchId),
  );
  const eligible = layerAvailability(businessId);
  const freeQuantity = opts.lockedUntracked ? eligible :
    sql<number>`(${eligible}) - ${heldBatchUnits(businessId,locationId,variantId,sql`inventory_batches.id`)}`;
  const candidateWhere = and(scope, gt(inventoryBatches.quantityRemaining, 0), valid, sql`(${freeQuantity}) > 0`);
  const query = tx
    .select({
      id: inventoryBatches.id,
      manufacturerLotId: inventoryBatches.manufacturerLotId,
      available: freeQuantity,
      exactRequired: opts.lockedUntracked ? sql<boolean | null>`NULL::boolean` : sql<boolean | null>`${expiryPolicyField(businessId, variantId, "require_exact_batch")}`,
      scanCode: inventoryBatches.scanCode,
      batchNumber: inventoryBatches.batchNumber,
      purchasePrice: inventoryBatches.purchasePrice,
      landedCostPerUnit: inventoryBatches.landedCostPerUnit,
      quantityRemaining: inventoryBatches.quantityRemaining,
    })
    .from(inventoryBatches)
    .where(candidateWhere)
    .orderBy(
      manualBatchId
        ? asc(inventoryBatches.id)
        : sql`inventory_batches.expiry_date ASC NULLS LAST`,
      asc(inventoryBatches.id),
    );
  const batches = await (opts.preview ? query : query.for("update"));
  if (!opts.preview) {
    if (batches[0]?.exactRequired && manualBatchId === undefined) {
      throw new ConflictError("Select the physical batch before completing this sale.", "EXACT_BATCH_REQUIRED");
    }
    if (batches[0]?.exactRequired && opts.batchScan !== batches[0].scanCode) {
      throw new ConflictError("Scan the ezPos label for this exact batch.", "BATCH_SCAN_REQUIRED");
    }
    await lockLotsAgainstRecall(tx, businessId, batches.map((batch) => batch.manufacturerLotId));
  }

  if (manualBatchId !== undefined && batches.length === 0 && !opts.preview) {
    const [expired] = await tx.select({ batchNumber: inventoryBatches.batchNumber })
      .from(inventoryBatches)
      .where(and(scope, sql`${inventoryBatches.expiryDate} < ${today}`))
      .limit(1);
    if (expired) throw new ExpiredBatchError(`Expired batch ${expired.batchNumber} cannot be sold.`);
    throw new ConflictError(`Batch ${manualBatchId} is not available for variant ${variantId} at this location.`);
  }

  let remaining = quantity;
  let totalCost = 0;
  const consumed: { batchId: number; quantity: number; unitCost: number }[] = [];

  // 2. Take from each batch until the quantity is covered
  for (const batch of batches) {
    if (remaining <= 1e-8) break;
    const available = opts.preview?.get(batch.id) ?? batch.available;
    const take = Math.min(available, remaining);
    if (take <= 0) continue;

    if (opts.preview) {
      opts.preview.set(batch.id, available - take);
    } else {
      const [updated] = await tx.update(inventoryBatches)
        .set({ quantityRemaining: batch.quantityRemaining - take })
        .where(and(eq(inventoryBatches.id, batch.id), eq(inventoryBatches.businessId, businessId), valid,
          sql`(${freeQuantity}) + 1e-8 >= ${take}`))
        .returning({ id: inventoryBatches.id });
      if (!updated) throw new ConflictError(`Batch ${batch.batchNumber} is no longer eligible. Refresh batch availability.`);
    }

    // Effective cost = original purchase + landed additions (equal to
    // purchase_price while no landed cost has been allocated — zero-diff).
    const unitCost = Number(batch.landedCostPerUnit ?? batch.purchasePrice);
    totalCost += take * unitCost;
    consumed.push({ batchId: batch.id, quantity: take, unitCost });
    remaining -= take;
  }
  if (remaining <= 1e-8) remaining = 0;

  // 3. Not enough stock: throwing rolls back the whole sale transaction.
  //    ConflictError (409), not a bare 500 — offline terminals must be able
  //    to distinguish "no stock" from "server bug" when they replay.
  //    Offline-originated sales are different: the sale PHYSICALLY happened,
  //    so with allowShortfall the batches are consumed as far as possible and
  //    the gap is returned for a sync_conflicts row (never silently lost).
  //    Manual selection online is REJECTED, never silently topped up from
  //    other batches (D9) — the message names the batch so the cashier can
  //    re-pick.
  const selectedRestrictedLayer = manualBatchId !== undefined &&
    batches.some((batch) => batch.available + 1e-8 < batch.quantityRemaining);
  if (remaining > 0 && (!opts.allowShortfall || selectedRestrictedLayer)) {
    // Name-aware failure: "variant 31" forces the cashier to guess which
    // product the error is about — resolve the product name + SKU instead.
    const [info] = await tx
      .select({ name: products.name, sku: productVariants.sku })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(eq(productVariants.id, variantId));
    const label = info
      ? `${info.name}${info.sku ? ` (${info.sku})` : ""}`
      : `variant #${variantId}`;
    if (manualBatchId) {
      const batchNumber = batches[0]?.batchNumber ?? `#${manualBatchId}`;
      throw new ConflictError(
        `Batch ${batchNumber} has ${quantity - remaining} of the ${quantity} unit(s) requested for ${label}.`,
      );
    }
    throw new ConflictError(
      `Insufficient stock for ${label}: short by ${remaining}`,
    );
  }

  return {
    unroundedCost: totalCost,
    totalCost: roundMoney(totalCost),
    costAtSale: roundMoney(totalCost / quantity), // average cost per unit
    consumed,
    ...(remaining > 0 ? { shortfall: remaining } : {}),
  };
}
export async function consumeSerials(
  tx: DbTransaction,
  businessId: number,
  variantId: number,
  serials: string[],
  options: { locationId?: number; preview?: Map<number, number> } = {},
) {
  if (serials.length === 0)
    throw new BadRequestError("Select at least one serial number");
  if (new Set(serials).size !== serials.length)
    throw new BadRequestError("Duplicate serial number");

  // 1. Find and lock the serials (must be in stock, for this variant and business)
  const serialQuery = tx
    .select()
    .from(serialNumbers)
    .where(
      and(
        eq(serialNumbers.variantId, variantId),
        eq(serialNumbers.businessId, businessId),
        inArray(serialNumbers.serialNumber, serials),
        serialNotHeld(businessId,options.locationId ?? sql`serial_numbers.location_id`,variantId,sql`serial_numbers.serial_number`),
        eq(serialNumbers.status, "in_stock"),
        options.locationId === undefined ? undefined : eq(serialNumbers.locationId, options.locationId),
      ),
    );
  const rows = await (options.preview ? serialQuery : serialQuery.for("update"));

  if (rows.length !== serials.length) {
    // 409, not 500: an already-sold/unknown serial is a client-facing
    // conflict (offline replay safety — see consumeStockFifo above).
    throw new ConflictError("One or more serial numbers are not available");
  }
  if (rows.some((r) => r.batchId == null)) {
    throw new ConflictError("A selected serial has no inventory batch.");
  }

  // 2. Count how many units come from each batch
  const perBatch = new Map<number, number>();
  for (const r of rows) {
    perBatch.set(r.batchId!, (perBatch.get(r.batchId!) ?? 0) + 1);
  }

  // 3. Lock those batches, reduce stock, add up the cost
  const valid = batchSaleEligible(businessId, variantId, sql`${inventoryBatches.expiryDate}`);
  const freeQuantity = layerAvailability(businessId);
  const batchQuery = tx
    .select({
      id: inventoryBatches.id,
      businessId: inventoryBatches.businessId,
      variantId: inventoryBatches.variantId,
      locationId: inventoryBatches.locationId,
      purchaseItemId: inventoryBatches.purchaseItemId,
      manufacturerLotId: inventoryBatches.manufacturerLotId,
      available: freeQuantity,
      batchNumber: inventoryBatches.batchNumber,
      purchasePrice: inventoryBatches.purchasePrice,
      landedCostPerUnit: inventoryBatches.landedCostPerUnit,
      quantityReceived: inventoryBatches.quantityReceived,
      quantityRemaining: inventoryBatches.quantityRemaining,
      manufacturedDate: inventoryBatches.manufacturedDate,
      expiryDate: inventoryBatches.expiryDate,
    })
    .from(inventoryBatches)
    .where(
      and(
        inArray(inventoryBatches.id, [...perBatch.keys()]),
        eq(inventoryBatches.businessId, businessId),
        eq(inventoryBatches.variantId, variantId),
        options.locationId === undefined ? undefined : eq(inventoryBatches.locationId, options.locationId),
        valid,
      ),
    );
  const batches = await (options.preview ? batchQuery : batchQuery.for("update"));
  if (!options.preview) await lockLotsAgainstRecall(tx, businessId, batches.map((batch) => batch.manufacturerLotId));
  if (batches.length !== perBatch.size) throw new ConflictError("A selected serial's batch is unavailable at this location.");

  let totalCost = 0;
  const used: { batchId: number; quantity: number; unitCost: number }[] = [];

  for (const batch of batches) {
    const take = perBatch.get(batch.id)!;
    const available = options.preview?.get(batch.id) ?? batch.available;
    if (available < take) {
      throw new ConflictError("A selected serial's batch has insufficient stock.");
    }

    if (options.preview) {
      options.preview.set(batch.id, available - take);
    } else {
      const [updated] = await tx.update(inventoryBatches)
        .set({ quantityRemaining: batch.quantityRemaining - take })
        .where(and(eq(inventoryBatches.id, batch.id), eq(inventoryBatches.businessId, businessId), valid,
          sql`(${freeQuantity}) >= ${take}`))
        .returning({ id: inventoryBatches.id });
      if (!updated) throw new ConflictError("A selected serial's batch no longer meets the expiry policy.");
    }

    const unitCost = Number(batch.landedCostPerUnit ?? batch.purchasePrice);
    totalCost += take * unitCost;
    used.push({
      batchId: batch.id,
      quantity: take,
      unitCost,
    });
  }

  // 4. Mark as sold now. saleItemId is linked after the sale_items insert.
  const serialIds = rows.map((r) => r.id);
  if (!options.preview) {
    await tx.update(serialNumbers)
      .set({ status: "sold", soldAt: new Date() })
      .where(inArray(serialNumbers.id, serialIds));
  }

  return {
    unroundedCost: totalCost,
    totalCost: roundMoney(totalCost),
    costAtSale: roundMoney(totalCost / serials.length),
    used,
    serialIds,
  };
}
async function linkSoldSerials(tx: DbTransaction, businessId: number, variantId: number, saleItemId: number, serialIds: number[]) {
  const linkedSerials = await tx
    .update(serialNumbers)
    .set({ saleItemId: saleItemId })
    .where(
      and(
        inArray(serialNumbers.id, serialIds),
        eq(serialNumbers.businessId, businessId),
        eq(serialNumbers.variantId, variantId),
        eq(serialNumbers.status, "sold"),
      ),
    )
    .returning({ id: serialNumbers.id });
  if (linkedSerials.length !== serialIds.length) {
    throw new Error(
      `Failed to link serial numbers for variant ${variantId}.`,
    );
  }
}

function getPaymentStatus(paid: number, due: number): "paid" | "partial" | "unpaid" {
  if (due <= 0) return "paid";
  if (paid > 0) return "partial";
  return "unpaid";
}

/**
 * P3 Phase 1 (F2): customer credit-limit gate. Runs inside the sale
 * transaction with the customer row FOR UPDATE so concurrent due purchases
 * serialize — two cashiers cannot collectively push a customer past the
 * limit. The outstanding figure is the due-management recomputation
 * (final_total − payments − refunds over completed sales), the authoritative
 * number the business sees on the due screens; the denormalized
 * sales.due_amount is a dual truth, never the credit authority.
 * NULL limit = unlimited (pre-existing customers — no behavior change);
 * limit 0 blocks any due; the check is backend-only (frontend balances are
 * display context, never trusted).
 */
async function assertCustomerCreditWithinLimit(
  tx: DbTransaction,
  businessId: number,
  customerId: number | null,
  dueAmount: number,
  event?: { locationId: number; actorId: number | null; requestHash: string; token: string | undefined },
) {
  if (customerId === null || dueAmount <= 0) return null;
  const [customer] = await tx
    .select({ creditLimit: customers.creditLimit, name: customers.name })
    .from(customers)
    .where(
      and(eq(customers.id, customerId), eq(customers.businessId, businessId)),
    )
    .for("update");
  if (!customer) return null;
  const policy = await financialLossPolicy(businessId, tx);
  if (customer.creditLimit == null && !policy?.creditOverdueDays) return null;
  const limit = customer.creditLimit;
  const outstanding = await getCustomerOutstandingInTx(
    tx,
    businessId,
    customerId,
  );
  const [overdue] = !policy?.creditOverdueDays ? [] : await tx.select({ id: sales.id }).from(sales).where(and(
    eq(sales.businessId, businessId), eq(sales.customerId, customerId), eq(sales.status, "completed"),
    sql`${sales.dueAmount} > 0 AND ${sales.saleDate} < (now() AT TIME ZONE 'UTC') - ${policy.creditOverdueDays} * interval '1 day'`,
  )).limit(1);
  const exceedsLimit = limit !== null && outstanding + dueAmount > limit + 0.005;
  if ((exceedsLimit || overdue) && event && policy?.creditOverrideEnabled) {
    return requireFinancialApproval(tx, { businessId, actorId: event.actorId, locationId: event.locationId },
      "sale.credit_override", { customerId, limit, outstanding, dueAmount, overdue: Boolean(overdue), requestHash: event.requestHash }, event.token);
  }
  if (exceedsLimit && limit !== null) {
    throw new ConflictError(
      `Credit limit exceeded for ${customer.name}: limit ৳${limit.toFixed(2)}, already outstanding ৳${outstanding.toFixed(2)}, this sale would add ৳${roundMoney(dueAmount).toFixed(2)}. Collect a due or raise the limit.`,
    );
  }
  if (overdue) throw new ConflictError("The customer has an overdue balance. Collect the overdue balance before extending more credit.", "CUSTOMER_BALANCE_OVERDUE");
  return null;
}

export type DeliveryFeeSettlement = { kind: "none" | "cash_refund" | "cash_collection"; amount: number };

export async function reviewOfflineDeliveryFeeInTx(
  tx: DbTransaction,
  input: {
    businessId: number; locationId: number; saleId: number; actorUserId: number; terminalId: number | null;
    recordedFee: number; approvedFee?: number; settlement?: DeliveryFeeSettlement; previewOnly?: boolean;
  },
) {
  const { businessId, locationId, saleId, actorUserId, recordedFee, approvedFee, terminalId, settlement } = input;
  const scope = and(eq(sales.id, saleId), eq(sales.businessId, businessId));
  const [sale] = await tx.select({
    locationId: sales.locationId,
    customerId: sales.customerId,
    channel: sales.channel,
    counterDelivery: sales.counterDelivery,
    status: sales.status,
    fulfillmentStatus: sales.fulfillmentStatus,
    paymentStatus: sales.paymentStatus,
    deliveryFee: sales.deliveryFee,
    finalTotal: sales.finalTotal,
    dueAmount: sales.dueAmount,
  }).from(sales).where(scope).for("update");
  if (!sale || !sale.counterDelivery || sale.channel !== "offline") {
    throw new NotFoundError("Offline delivery sale not found.");
  }
  const before = {
    deliveryFee: Number(sale.deliveryFee),
    finalTotal: Number(sale.finalTotal),
    dueAmount: Number(sale.dueAmount),
    paymentStatus: sale.paymentStatus,
  };
  if (before.deliveryFee !== recordedFee) throw new ConflictError("The recorded delivery fee has already changed.");
  if (approvedFee === undefined) return { locationId: sale.locationId, before, after: before, journalEntryId: null };
  if (sale.locationId !== locationId) throw new ForbiddenError("Switch to the sale's location to approve an adjustment.");
  if (sale.status !== "completed" || !["confirmed", "processing", "packed", "ready_to_ship", "shipped", "delivered"].some((status) => status === sale.fulfillmentStatus)) {
    throw new ConflictError("Only active deliveries can be adjusted.");
  }
  const [shipment] = await tx.select({
    booking: saleShipments.courierBookingState,
    dispatched: saleShipments.shipmentDate,
    bookedCod: saleShipments.courierCodAmount,
    consignmentId: saleShipments.courierConsignmentId,
    courierStatus: saleShipments.courierStatus,
    courierReturnStatus: saleShipments.courierReturnStatus,
  }).from(saleShipments)
    .where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, saleId))).for("update");
  if (shipment?.courierStatus?.startsWith("cancelled") || shipment?.courierStatus?.startsWith("partial_delivered")
    || shipment?.courierReturnStatus) {
    throw new ConflictError("Use the returns workflow for a cancelled or returned consignment.");
  }
  if ((shipment?.dispatched || sale.fulfillmentStatus === "shipped" || sale.fulfillmentStatus === "delivered")
    && shipment?.booking !== "booked") {
    throw new ConflictError("Dispatched deliveries need a confirmed Steadfast booking for a fee adjustment.");
  }
  const [refund] = await tx.select({ id: saleRefunds.id }).from(saleRefunds)
    .where(and(eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId))).limit(1);
  if (refund) throw new ConflictError("The delivery fee cannot be adjusted after a refund.");
  const [intent] = await tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents)
    .where(and(eq(salePaymentIntents.businessId, businessId), eq(salePaymentIntents.saleId, saleId),
      eq(salePaymentIntents.status, "pending"))).limit(1);
  if (intent) throw new ConflictError("Resolve the pending payment before adjusting the delivery fee.");
  const delta = roundMoney(approvedFee - recordedFee);
  if (delta === 0) throw new BadRequestError("Choose Keep original fee to retain the recorded amount.");
  const finalTotal = roundMoney(before.finalTotal + delta);
  if (finalTotal > 99_999_999.99) throw new BadRequestError("The adjusted sale total is too large.");
  let waitingFor: string | null = null;
  if (shipment?.booking === "booking" || shipment?.booking === "review") {
    waitingFor = "Confirm the Steadfast booking before settling the fee adjustment.";
  } else if (shipment?.booking === "booked") {
    const [recordedCod] = await tx.select({
      amount: sql<string>`COALESCE(SUM(${salePayments.amount}), 0)`,
    }).from(salePayments).where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, saleId), or(
      eq(salePayments.notes, MANUAL_COD_COLLECTION_NOTE),
      shipment.consignmentId === null ? undefined : and(
        eq(salePayments.paymentMethod, "steadfast"), eq(salePayments.reference, shipment.consignmentId),
      ),
    )));
    if (shipment.bookedCod === null || before.dueAmount !== 0
      || (shipment.bookedCod > 0 && sale.fulfillmentStatus !== "delivered")
      || roundMoney(Number(recordedCod?.amount)) !== shipment.bookedCod) {
      waitingFor = "Record the original Steadfast COD collection or post its remittance before settling the adjustment.";
    }
  }
  const balanceWithFee = roundMoney(before.dueAmount + delta);
  const payment: DeliveryFeeSettlement = balanceWithFee < 0
    ? { kind: "cash_refund", amount: -balanceWithFee }
    : before.dueAmount === 0 && delta > 0
      ? { kind: "cash_collection", amount: delta }
      : { kind: "none", amount: 0 };
  const plan = { waitingFor, ...(waitingFor ? { kind: "none" as const, amount: 0 } : payment) };
  if (input.previewOnly || (!settlement && (waitingFor || payment.kind !== "none"))) {
    return { locationId, before, after: before, journalEntryId: null, plan, pending: true };
  }
  if (waitingFor) throw new ConflictError(waitingFor);
  if (settlement && (settlement.kind !== payment.kind || settlement.amount !== payment.amount)) {
    throw new ConflictError("The settlement amount changed. Refresh the review before recording cash.");
  }
  const cashRefund = payment.kind === "cash_refund" ? payment.amount : 0;
  const cashCollection = payment.kind === "cash_collection" ? payment.amount : 0;
  const dueAmount = roundMoney(balanceWithFee + cashRefund - cashCollection);
  const paid = roundMoney(before.finalTotal - before.dueAmount + cashCollection - cashRefund);
  if (dueAmount > 0 && sale.customerId === null) {
    throw new ConflictError("The sale needs a customer before an adjustment can create a balance due.");
  }
  await assertCustomerCreditWithinLimit(tx, businessId, sale.customerId, dueAmount - before.dueAmount);
  await assertNoActiveWriteOff(tx, businessId, saleId);
  let paymentId: number | undefined;
  if (payment.kind !== "none") {
    if (await getRequireOpenDrawer(businessId, tx)) await assertOpenDrawerForCashInTx(tx, businessId, actorUserId, locationId, terminalId);
    const [row] = await tx.insert(salePayments).values({
      businessId, saleId, customerId: sale.customerId,
      amount: cashCollection || -cashRefund,
      paymentMethod: cashRefund ? DELIVERY_FEE_REFUND_METHOD : "cash",
      notes: cashRefund ? "Delivery fee cash refund" : "Delivery fee cash collection",
    }).returning({ id: salePayments.id });
    paymentId = row!.id;
    if (cashRefund) {
      await recordCashRefundInTx(tx, businessId, actorUserId, locationId, cashRefund, paymentId, terminalId, "sale_delivery_fee_refund");
    } else {
      await recordDueCollectionInTx(tx, businessId, actorUserId, locationId, cashCollection, paymentId, terminalId);
      await postDueCollectionLedgerEntry(tx, { businessId, paymentId, locationId, actorUserId, amount: cashCollection, method: "cash" });
    }
  }
  const paymentStatus = getPaymentStatus(paid, dueAmount);
  const after = { deliveryFee: approvedFee, finalTotal, dueAmount, paymentStatus };
  await tx.update(sales).set(after).where(scope);
  const journalEntryId = await postDeliveryFeeAdjustmentInTx(tx, {
    businessId, locationId, saleId, delta, actorUserId,
    ...(cashRefund && paymentId !== undefined ? { refund: { paymentId, amount: cashRefund } } : {}),
  });
  return { locationId, before, after, journalEntryId, paymentId, payment };
}

/** Per-line warranty summary embedded in the receipt payload. */
export interface WarrantyReceiptSummary {
  warrantyNumber: string;
  provider: string;
  warrantyType: string;
  duration: number;
  durationUnit: string;
  startDate: Date;
  validUntil: Date;
}

export async function getSaleReceipt(businessId: number, saleId: number, allowedLocationIds?: number[] | null,
  options: { includeCouponInDiscount?: boolean } = {}) {
  const [sale] = await db
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,
      counterDelivery: sales.counterDelivery,
      locationId: sales.locationId,
      deliveryFee: sales.deliveryFee,
      saleDate: sales.saleDate,
      createdAt: sales.createdAt,
      subtotal: sales.subtotal,
      // Installed receipts show one savings total. The sale ledger stores coupons separately.
      discount: options.includeCouponInDiscount
        ? sql<number>`coalesce(${sales.discount},0) + coalesce((
            SELECT cr.discount_amount FROM coupon_redemptions cr
            WHERE cr.business_id=${sales.businessId} AND cr.sale_id=${sales.id}
          ),0)`
        : sales.discount,
      vat: sales.vat,
      finalTotal: sales.finalTotal,
      dueAmount: sales.dueAmount,
      paymentStatus: sales.paymentStatus,
      note: sales.note,
      customerId: sales.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      customerAddress: customers.address,
      cashierName: users.fullName,
      charges: sql<{ id: number; label: string; amount: number }[]>`COALESCE((
        SELECT json_agg(json_build_object('id', sc.id, 'label', sc.label, 'amount', sc.amount)
                        ORDER BY sc.sort_order, sc.id)
        FROM sale_charges sc WHERE sc.business_id = ${sales.businessId} AND sc.sale_id = ${sales.id}
      ), '[]'::json)`,
    })
    .from(sales)
    .leftJoin(customers, eq(sales.customerId, customers.id))
    .leftJoin(users, eq(sales.cashierUserId, users.id))
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .limit(1);

  if (!sale) {
    throw new NotFoundError(`Sale #${saleId} not found`);
  }

  assertLocationInScope(sale.locationId, allowedLocationIds);

  // Scope checks precede both independent receipt reads. Limit the fan-out to two.
  const [items, payments] = await Promise.all([
    db
      .select({
        id: saleItems.id,
        variantId: saleItems.variantId,
        productName: products.name,
        sku: productVariants.sku,
        optionValues: sql<string[]>`ARRAY(
          SELECT coalesce(vo.value, '') FROM variant_values vv
          JOIN variant_options vo ON vo.id = vv.option_id AND vo.business_id = vv.business_id
          WHERE vv.variant_id = ${saleItems.variantId} AND vv.business_id = ${saleItems.businessId}
          ORDER BY vv.option_id
        )`,
        barcode: productVariants.barcode,
        quantity: saleItems.quantity,
        unitPrice: saleItems.sellingPrice,
        discount: saleItems.discount,
        lineTotal: saleItems.lineTotal,
        taxAmount: saleItems.taxAmount,
        taxDetail: saleItems.taxDetail,
        // Discount attribution snapshots (Phases 4-6): the receipt/invoice
        // renders the automatic group + promotion lines and override notes.
        priceAdjustments: saleItems.priceAdjustments,
        unitName: units.abbreviation,
        // UOM snapshot (migration 0062): receipts can show "1 Box" instead of
        // "12 pcs" when the line was sold in a packaging unit.
        enteredQuantity: saleItems.enteredQuantity,
        enteredUnitPrice: saleItems.enteredUnitPrice,
        conversionFactor: saleItems.conversionFactor,
        enteredUnitAbbreviation: enteredUnits.abbreviation,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(units, eq(products.unitId, units.id))
      .leftJoin(
        productUnitConversions,
        and(
          eq(productUnitConversions.id, saleItems.uomConversionId),
          eq(productUnitConversions.businessId, saleItems.businessId),
        ),
      )
      .leftJoin(
        enteredUnits,
        eq(enteredUnits.id, productUnitConversions.unitId),
      )
      .where(
        and(
          eq(saleItems.saleId, saleId),
          eq(saleItems.businessId, businessId),
        ),
      )
      .orderBy(asc(saleItems.id)),
    db
      .select({
        id: salePayments.id,
        method: salePayments.paymentMethod,
        amount: salePayments.amount,
        tendered: salePayments.tendered,
        reference: salePayments.reference,
        paymentDate: salePayments.paymentDate,
      })
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, saleId),
          eq(salePayments.businessId, businessId),
        ),
      )
      .orderBy(asc(salePayments.id)),
  ]);

  const totalPaid = payments.reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  const change = payments.reduce((max, p) => {
    if (p.method === 'cash' && p.tendered != null) {
      const diff = Number(p.tendered) - Number(p.amount);
      return diff > 0 ? diff : max;
    }
    return max;
  }, 0);

  // P3 Phase 1 (F1): named sale-level charges ride along for the receipt /
  // invoice renderers and the CFD paid screen.
  const chargeRows = sale.charges;
  const chargesTotal = roundMoney(
    chargeRows.reduce((sum, c) => sum + Number(c.amount), 0),
  );

  // Document branding + active templates ride along with every receipt, so
  // the printed output always matches the business's saved customization.
  // Financial values above stay sourced from the immutable sale rows.
  const [branding, documentSettings] = await Promise.all([
    getDocumentBranding(businessId),
    getDocumentSettings(businessId),
  ]);

  // Warranty enrichment (migration 0064): per-line serial texts + warranty
  // snapshots so receipts/invoices can print warranty sub-lines. Additive —
  // consumers that don't know the fields ignore them.
  const [serialRows, warrantyRows] = await Promise.all([
    getSerialsForSale(businessId, saleId),
    getWarrantiesForSale(businessId, saleId),
  ]);
  const serialsByItem = new Map<number, string[]>();
  for (const row of serialRows) {
    if (row.saleItemId == null) continue;
    const list = serialsByItem.get(row.saleItemId) ?? [];
    list.push(row.serialNumber);
    serialsByItem.set(row.saleItemId, list);
  }
  const warrantyByItem = new Map<number, WarrantyReceiptSummary>();
  for (const row of warrantyRows) {
    // First warranty per line is the display row (quantity lines have one;
    // serial lines share the same terms per unit).
    if (!warrantyByItem.has(row.saleItemId)) {
      warrantyByItem.set(row.saleItemId, {
        warrantyNumber: row.warrantyNumber,
        provider: row.provider,
        warrantyType: row.warrantyType,
        duration: row.duration,
        durationUnit: row.durationUnit,
        startDate: row.startDate,
        validUntil: row.expiryDate,
      });
    }
  }

  return {
    saleId: sale.id,
    ...(sale.counterDelivery && { counterDelivery: true }),
    invoiceNumber: sale.invoiceNumber,
    saleDate: sale.saleDate,
    createdAt: sale.createdAt,
    cashierName: sale.cashierName ?? null,
    customer: sale.customerId
      ? {
          id: sale.customerId,
          name: sale.customerName ?? 'Customer',
          phone: sale.customerPhone ?? null,
          address: sale.customerAddress ?? null,
        }
      : null,
    business: branding,
    documentSettings,
    items: items.map((item) => {
      const optLabel = buildVariantOptionsLabel(item.optionValues);
      const variantName = optLabel !== "" ? optLabel : (item.sku || null);
      return {
        id: item.id,
        variantId: item.variantId,
        productName: item.productName,
        variantName,
        sku: item.sku,
        barcode: item.barcode,
        unitName: item.unitName ?? null,
        quantity: Number(item.quantity),
        unitPrice: Number(item.unitPrice),
        discount: Number(item.discount),
        lineTotal: Number(item.lineTotal),
        taxAmount: Number(item.taxAmount),
        taxDetail: item.taxDetail,
        // Attribution snapshots for the receipt breakdown (Phases 4-6).
        priceAdjustments: item.priceAdjustments ?? [],
        // UOM snapshot (migration 0062): receipts can show "1 Box" instead
        // of "12 pcs" when the line was sold in a packaging unit.
        enteredQuantity: item.enteredQuantity == null ? null : Number(item.enteredQuantity),
        enteredUnitPrice: item.enteredUnitPrice == null ? null : Number(item.enteredUnitPrice),
        conversionFactor: item.conversionFactor == null ? null : Number(item.conversionFactor),
        enteredUnitAbbreviation: item.enteredUnitAbbreviation ?? null,
        serialNumbers: serialsByItem.get(item.id) ?? undefined,
        warranty: warrantyByItem.get(item.id) ?? undefined,
      };
    }),
    subtotal: Number(sale.subtotal ?? 0),
    discount: Number(sale.discount ?? 0),
    vat: Number(sale.vat ?? 0),
    ...(sale.counterDelivery || Number(sale.deliveryFee) > 0
      ? { deliveryFee: Number(sale.deliveryFee ?? 0) }
      : {}),
    charges: chargeRows.map((c) => ({
      id: c.id,
      label: c.label,
      amount: Number(c.amount),
    })),
    chargesTotal,
    finalTotal: Number(sale.finalTotal ?? 0),
    dueAmount: Number(sale.dueAmount ?? 0),
    paidAmount: Number(totalPaid),
    change: Number(change),
    paymentStatus: sale.paymentStatus,
    note: sale.note,
    payments: payments.map((p) => ({
      id: p.id,
      method: p.method,
      amount: Number(p.amount),
      tendered: p.tendered != null ? Number(p.tendered) : null,
      reference: p.reference,
      paymentDate: p.paymentDate,
    })),
  };
}

/**
 * Resolves an idempotent checkout replay: rebuilds the same response shape
 * as a fresh createSale from the already-committed sale. `paidAmount` and
 * `change` are re-derived from the stored payment rows so the response is
 * truthful about what was actually recorded.
 */
async function findSaleByIdempotencyKey(
  tx: DbTransaction,
  businessId: number,
  idempotencyKey: string,
  expectedPayloadHash: string | null,
  locationId: number,
  exchangeOfSaleId: number | null = null,
) {
  const [sale] = await tx
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,
      subtotal: sales.subtotal,
      discount: sales.discount,
      vat: sales.vat,
      finalTotal: sales.finalTotal,
      dueAmount: sales.dueAmount,
      paymentStatus: sales.paymentStatus,
      idempotencyPayloadHash: sales.idempotencyPayloadHash,
      locationId: sales.locationId,
      exchangeOfSaleId: sales.exchangeOfSaleId,
    })
    .from(sales)
    .where(
      and(
        eq(sales.businessId, businessId),
        eq(sales.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  if (!sale) return null;
  if (sale.locationId !== locationId || sale.exchangeOfSaleId !== exchangeOfSaleId) {
    throw new ConflictError("This idempotency key was already used for a different operation.");
  }
  // Payload binding: a key reused with DIFFERENT sale data is a client bug
  // (or tampering) — never silently hand back the first sale. Legacy rows
  // (hash NULL) keep the old replay behavior.
  if (
    expectedPayloadHash &&
    sale.idempotencyPayloadHash &&
    sale.idempotencyPayloadHash !== expectedPayloadHash
  ) {
    throw new ConflictError(
      "This idempotency key was already used with different sale data. Refusing to replay it.",
    );
  }
  const payments = await tx
    .select({ amount: salePayments.amount })
    .from(salePayments)
    .where(
      and(
        eq(salePayments.saleId, sale.id),
        eq(salePayments.businessId, businessId),
      ),
    );
  const paidAmount = payments.reduce(
    (sum, p) => sum + Number(p.amount ?? 0),
    0,
  );
  return {
    sale,
    change: roundMoney(Math.max(0, paidAmount - Number(sale.finalTotal))),
    paidAmount: roundMoney(paidAmount),
    dueAmount: Number(sale.dueAmount),
  };
}

/**
 * Resolves the tax rules in effect for each variant at transaction time:
 * product assignments → active rates whose location scope and effective
 * dates (matched against saleDate) qualify. The result drives server-side
 * tax computation AND the per-line historical snapshot — the live
 * tax_rates rows are never consulted for money math after this point.
 */
export async function resolveTaxRulesForSale(
  tx: DbTransaction,
  businessId: number,
  locationId: number | null,
  saleDate: Date,
  variantIds: number[],
): Promise<Map<number, TaxRuleSnapshot[]>> {
  const map = new Map<number, TaxRuleSnapshot[]>();
  if (variantIds.length === 0) return map;
  // Effective dates and the accepted receipt use the same business day.
  const saleDateStr = sql`(SELECT (${saleDate.toISOString()}::timestamptz AT TIME ZONE b.timezone)::date
    FROM businesses b WHERE b.id=${businessId})`;
  const rows = await tx
    .select({
      variantId: productVariants.id,
      taxRateId: taxRates.id,
      name: taxRates.name,
      rate: taxRates.rate,
      isInclusive: taxRates.isInclusive,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .innerJoin(productTaxes, eq(productTaxes.productId, products.id))
    .innerJoin(taxRates, eq(taxRates.id, productTaxes.taxRateId))
    .where(
      and(
        eq(productVariants.businessId, businessId),
        inArray(productVariants.id, variantIds),
        eq(taxRates.businessId, businessId),
        eq(taxRates.isActive, true),
        or(isNull(taxRates.locationId), locationId == null ? undefined : eq(taxRates.locationId, locationId)),
        or(isNull(taxRates.validFrom), lte(taxRates.validFrom, saleDateStr)),
        or(isNull(taxRates.validTo), gte(taxRates.validTo, saleDateStr)),
      ),
    );
  for (const row of rows) {
    const list = map.get(row.variantId) ?? [];
    list.push({
      taxRateId: row.taxRateId,
      name: row.name,
      rate: Number(row.rate),
      isInclusive: row.isInclusive,
    });
    map.set(row.variantId, list);
  }
  return map;
}

/** CreateSaleOptions: extra context for non-POS invocations of the engine. */
type ProtectionItem = {
  variantId: number;
  quantity: number;
  unitPrice: number;
  discount: DiscountInput;
  trackingType: string | null;
  listUnitPrice?: number | null | undefined;
  overrideSnapshot?: BaseSaleItem["overrideSnapshot"];
  priceListSource?: BaseSaleItem["priceListSource"];
  batchId?: number | null | undefined;
  serialNumbers?: string[] | undefined;
  uomSnapshot?: { conversionId: number | null } | null | undefined;
};

export async function previewAllocatedCosts(
  tx: DbTransaction,
  businessId: number,
  locationId: number,
  items: ProtectionItem[],
  boms: Awaited<ReturnType<typeof getBomsForVariants>>,
) {
  const quantities = new Map<number, number>();
  const selectedSerials = new Set<string>();
  const costs: (number | null)[] = [];
  for (const item of items) {
    if (item.trackingType === "serial") {
      const serials = item.serialNumbers ?? [];
      const keys = serials.map((serial) => `${item.variantId}:${serial}`);
      if (serials.length !== item.quantity || keys.some((key) => selectedSerials.has(key))) {
        costs.push(null);
        continue;
      }
      try {
        const cost = await consumeSerials(tx, businessId, item.variantId, serials, { locationId, preview: quantities });
        costs.push(cost.unroundedCost);
        keys.forEach((key) => selectedSerials.add(key));
      } catch (err) {
        if (!(err instanceof ConflictError || err instanceof BadRequestError)) throw err;
        costs.push(null);
      }
      continue;
    }
    const components = boms.get(item.variantId);
    const demand = components
      ? components.map((component) => ({
          variantId: component.componentVariantId,
          quantity: stockUnits(item.quantity * component.quantity * (1 + component.wastePercent / 100)),
          batchId: null,
        }))
      : [item];
    let cost = 0;
    let missing = false;
    for (const line of demand) {
      const allocation = await consumeStockFifo(tx, businessId, locationId, line.variantId, line.quantity, {
        preview: quantities,
        allowShortfall: true,
        ...(line.batchId == null ? {} : { manualBatchId: line.batchId }),
      });
      cost += allocation.unroundedCost;
      missing ||= (allocation.shortfall ?? 0) > 0;
    }
    costs.push(missing ? null : cost);
  }
  return costs;
}

function assessSaleMargin(
  scope: {
    businessId: number;
    locationId: number;
    customerId: number | null;
    coupon: string | null;
    discount: DiscountInput;
    couponDiscount: number;
    vat: number;
  },
  items: ProtectionItem[],
  minimums: ReadonlyMap<number, number | null>,
  costs: (number | null)[],
  revenue: number[],
  margin: number | null,
  finalTotal: number,
) {
  const lines = items.map((item, index) => ({
    variantId: item.variantId,
    quantity: item.quantity,
    minSellingPrice: minimums.get(item.variantId) ?? null,
    cost: costs[index] ?? null,
  }));
  const violations = evaluateMinimumFloors(lines, revenue, margin);
  // Keyed to prevent guessing confidential costs from a public review key.
  const reviewKey = violations.length === 0 ? null : createHmac("sha256", env.jwtSecret)
    .update("pos-margin-review:")
    .update(canonicalJson({
      scope, margin, finalTotal, revenue,
      lines: items.map((item, index) => ({
        ...lines[index],
        cost: costs[index] == null ? null : Math.round(costs[index]! * 1_000_000),
        price: item.unitPrice,
        listUnitPrice: item.listUnitPrice ?? item.unitPrice,
        priceListSource: item.priceListSource ?? null,
        ...(item.overrideSnapshot?.clearance ? { clearance: true } : {}),
        discount: item.discount ?? null,
        batchId: item.batchId ?? null,
        unitId: item.uomSnapshot?.conversionId ?? null,
        serials: [...(item.serialNumbers ?? [])].sort(),
      })),
    }))
    .digest("hex");
  const clearanceRequiresApproval = violations.some(({ index }) => items[index]?.overrideSnapshot?.clearance);
  return { violations, lines, reviewKey, locationId: scope.locationId, clearanceRequiresApproval };
}

async function authorizeMarginException(
  tx: DbTransaction,
  businessId: number,
  cashierUserId: number | null,
  data: CreateSalePayload,
  options: CreateSaleOptions,
  assessment: ReturnType<typeof assessSaleMargin>,
) {
  if (options.channel === "offline" && data.items.some((item) => item.priceOverride?.clearance)) {
    throw new BadRequestError("Clearance pricing requires online checkout.");
  }
  if (!assessment.reviewKey || options.channel === "offline") return null;
  const singleViolation = assessment.violations.length === 1 ? assessment.violations[0] : undefined;
  const matchingLines = singleViolation ? data.items.filter((item) => item.variantId === singleViolation.variantId) : [];
  const reason = data.belowMinimumReason?.trim() ||
    (matchingLines.length === 1 ? matchingLines[0]?.priceOverride?.reason?.trim() : undefined);
  if (!data.pricingApprovalToken && !options.allowBelowMinimum) {
    throw new BadRequestError(`Sale blocked below the minimum: ${assessment.violations.map((v) => v.message).join(" ")}`);
  }
  if (!reason) throw new BadRequestError("A reason is required for a sale below the minimum.");
  if (data.pricingApprovalToken) {
    const approval = await consumeApprovalInTx(tx, businessId, {
      token: data.pricingApprovalToken,
      opType: "pricing.below_minimum",
      payload: { reviewKey: assessment.reviewKey, reason, locationId: assessment.locationId },
      actorUserId: cashierUserId,
      locationId: assessment.locationId,
    });
    return { reason, userId: approval.approverUserId };
  }
  if (assessment.clearanceRequiresApproval || await isApprovalRequired(businessId, "pricing.below_minimum", tx)) {
    throw new ForbiddenError("A manager approval is required for below-minimum pricing.", "PRICING_APPROVAL_REQUIRED");
  }
  return { reason, userId: cashierUserId };
}

// Installed operations attach their ownership check and receipt to the same
// transaction as the stock, payment and drawer writes. Never read from JSON.
export interface TradeOperation {
  /** Internal read-only exchange pricing path. Never populated from a request payload. */
  previewExchange?: true;
  lock(tx: DbTransaction): Promise<void>;
  commit(tx: DbTransaction, result: Record<string, unknown>): Promise<void>;
}
export interface CreateSaleOptions {
  /** Server-only comparison with the installed review before posting. */
  installedReview?: ((prices?: ReservedPricing, vat?: number, net?: number[]) => void) | undefined;
  nativeCredit?: TradeOperation;
  /** Original installed register shift, shared by Windows and Android. */
  desktopShift?: number;
  windowsTracking?: boolean;
  quotationTracking?: boolean;
  trackedCustomerPayment?: boolean;
  verifiedTracking?: boolean;
  quotationPacks?: import("../../db/schema/posCardCheckouts.js").QuotedPack[] | undefined;
  installedOverride?: boolean;
  androidQuote?: { expiresAt: number; lines: string; tracking?: boolean; canOverride?: boolean; canDiscount?: boolean };
  counterBasket?: (tx:DbTransaction,saleId:number)=>Promise<void>;
  androidAllowance?: {
    pricing?: ReservedPricing;
    debit(tx:DbTransaction):Promise<void>;
    posted(tx:DbTransaction,saleId:number):Promise<void>;
  };
  /** 'offline' marks a LAN-server replica applied through /api/sync/ops. */
  channel?: "pos" | "offline";
  /** A paired LAN terminal sends the attribution already selected at its checkout. */
  replayCommissionAttribution?: boolean;
  writer?: Writer;
  event?: {
    /** Only an authorized quotation conversion can specify an exact due balance here. */
    quotationDue?: number;
    lock(tx: DbTransaction): Promise<void>;
    commit(tx: DbTransaction, sale: {id:number; invoiceNumber:string; finalTotal:unknown}): Promise<void>;
  };
  /**
   * Offline-originated sales (Phase 3) may exceed stock: the sale PHYSICALLY
   * happened, so it must never be dropped at sync time — inventory is
   * allowed to go negative and a sync_conflicts row flags it for manager
   * review. Oversell prevention itself happens at sale time via the
   * allocation gates, not here.
   */
  allowNegativeStock?: boolean;
  offlineOpId?: string;
  deviceReceipt?: import("../offline/operationReceipt.js").OperationReceipt;
  sourceSaleUuid?: string;
  acceptedReplay?: Replay;
  browserQuote?: BrowserQuote;
  /**
   * Authority to record a reasoned exception directly when the business
   * does not require a one-time PIN approval.
   */
  allowBelowMinimum?: boolean;
  hostedCard?: {
    cash?: number;
    checkoutId: string;
    amount: number;
    bankReference: string;
    transactionId: string;
    paymentMethod: VerifiedCheckoutMethod;
    providerInvoiceId: string | null;
    deliveryFee?: number | undefined;
    reviewActorId?: number;
  };
  checkCardTotal?: (total: number, stockDemand: ReadonlyMap<number, number>, deliveryFee: number) => never;
}

export async function createSale(
  businessId: number,
  locationId: number,
  cashierUserId: number | null,
  data: CreateSalePayload,
  terminalId: number | null = null,
  options: CreateSaleOptions = {},
) {
  const { customerId, items, discount, vatPercent, payments, saleDate, delivery } = data;
  const requestedAttribution = data.commissionSplit ?? (data.salespersonUserId == null
    ? [] : [{ userId: data.salespersonUserId, shareBps: 10_000 }]);
  const couponCode = data.couponCode?.trim() || null;
  // P3 Phase 1 (F1): named sale-level charges. The server re-derives the
  // total from the labels/amounts; nothing money-shaped is trusted from the
  // client beyond the declared charge rows themselves.
  const chargesInput = (data.charges ?? []).map((c, idx) => ({
    label: c.label,
    amount: roundMoney(c.amount),
    sortOrder: idx,
  }));
  const chargesTotal = roundMoney(
    chargesInput.reduce((sum, c) => sum + c.amount, 0),
  );
  const idempotencyKey = data.idempotencyKey?.trim() || null;
  // Binds the idempotency key to THIS payload so a replay with different
  // sale data cannot masquerade as a retry (see findSaleByIdempotencyKey).
  // The approval token is excluded: a retry after a timeout may legitimately
  // carry a freshly minted token — that must still resolve to the SAME sale,
  // not a duplicate.
  const { approvalToken: _approvalToken, discountApprovalToken: _discountToken, creditApprovalToken, ...idempotencyPayload } = data;
  void _approvalToken;
  const payloadHash = idempotencyKey ? sha256OfJson(idempotencyPayload) : null;
  const batchShortfalls: { variantId: number; qty: number }[] = [];

  const result = await runCheckout(businessId, items.map(item => item.variantId), () => db.transaction(async (tx) => {
    if (env.syncEnabled) await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(244,1)`);
    if (options.writer) await checkWriter(tx, businessId, locationId, options.writer);
    await options.event?.lock(tx);
    await options.deviceReceipt?.lock(tx);
    await options.nativeCredit?.lock(tx);
    const browserKey = options.offlineOpId ?? options.acceptedReplay?.accepted.browserKey;
    const previousDeviceSale = browserKey ? await guardOfflineSale(tx, businessId, locationId, cashierUserId,
      terminalId, browserKey, data, !!options.acceptedReplay) : undefined;
    // 0. Idempotent checkout: a retried submission with the same key returns
    // the original sale instead of creating a duplicate. The composite
    // (business_id, idempotency_key) unique constraint backstops the race
    // the pre-check cannot cover — a losing concurrent insert conflicts,
    // and the caller below refetches and replays the winner.
    if (idempotencyKey) {
      // Serialize the replay lookup across API instances before validating stock.
      // A retry of the last unit must see the committed receipt, even at zero stock.
      const lockKey = "sale:" + businessId + ":" + idempotencyKey;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const replay = await findSaleByIdempotencyKey(
        tx,
        businessId,
        idempotencyKey,
        payloadHash,
        locationId,
      );
      if (replay) {
        if (options.checkCardTotal || options.event || options.nativeCredit) throw new ConflictError("This checkout already produced a sale.");
        if (options.offlineOpId && previousDeviceSale !== replay.sale.id) {
          throw new ConflictError("Review the original sale. Its operation identity differs or is missing.");
        }
        return { ...replay, replayed: true as const };
      }
    }

    // Always recover a committed installed receipt, even when new deliveries are paused.
    // Verify the live cashier before accepting a new installed order. Hosted
    // completion uses the already authorized payload and fee from preflight.
    if(options.desktopShift !== undefined && !options.hostedCard)
      checkInstalledLines(items,options.androidQuote?.canOverride===true || options.installedOverride===true, !!options.nativeCredit);
    if (options.desktopShift !== undefined && delivery && !options.hostedCard &&
        (!env.nativeDelivery || env.syncEnabled || !delivery.zoneId || delivery.quotedFee == null || data.reviewedTotal == null))
      throw new ConflictError("Review delivery on the connected register.");
    if (options.androidQuote && data.charges?.length && (!env.nativeDelivery || env.syncEnabled))
      throw new ConflictError("Review the sale charges on the connected register.");

    // The operation lock above rules out an in-flight winner. An expired
    // quote without a sale can be safely released on the original phone.
    // Resolve committed replays before enforcing current discount access on new sales.
    if (options.androidQuote && !options.androidAllowance)
      checkPricing(data,options.androidQuote.canDiscount===true);
    if (options.androidQuote && !options.androidAllowance && Date.now() >= options.androidQuote.expiresAt)
      throw new ConflictError("Quote expired without a sale. Review cash and request a new quote.", "ANDROID_QUOTE_EXPIRED");

    const replay=options.acceptedReplay;
    if(env.syncEnabled && couponCode) throw new ConflictError("Verify this coupon on connected cloud checkout first.");
    if (env.syncEnabled && payments.some(p=>p.method!=="cash" && p.method!=="due"))
      throw new ConflictError("Use cash at the store or verify the payment on cloud checkout.", "STORE_TENDER");
    if (options.writer && payments.some(p=>p.method!=="cash"))
      throw new ConflictError("This tender requires connected checkout. Preserve the original payment.", "STORE_TENDER");
    if (!options.hostedCard && !options.checkCardTotal && payments.some(p=>p.method==="card" || p.method==="bangla_qr")) {
      const managed=await tx.execute(sql`SELECT 1 FROM pos_terminals WHERE business_id=${businessId} AND location_id=${locationId}
        AND is_sync_agent AND server_generation IS NOT NULL LIMIT 1`);
      if (managed.rowCount) throw new ConflictError("Use verified card or QR checkout at this branch.", "PROVIDER_CONFIRMATION_REQUIRED");
    }
    const policy=replay ? await replayPolicy(tx,businessId,locationId,cashierUserId,data,replay) : null;
    if (options.channel !== 'offline' && !options.hostedCard) await lockCounterMode(tx,businessId);
    if (options.hostedCard) {
      const [checkout] = await tx.select({
        reference: posCardCheckouts.providerReference,
        method: posCardCheckouts.paymentMethod,
        expired: sql<boolean>`coalesce(${posCardCheckouts.holdExpiresAt} <= clock_timestamp(), false)`,
        reviewReason: posCardCheckouts.reviewReason,
      })
        .from(posCardCheckouts)
        .where(and(
          eq(posCardCheckouts.businessId, businessId),
          eq(posCardCheckouts.checkoutId, options.hostedCard.checkoutId),
          eq(posCardCheckouts.status, "review"),
        ))
        .for("update");
      if (checkout?.reference !== options.hostedCard.bankReference || checkout.method !== options.hostedCard.paymentMethod) {
        throw new ConflictError("The verified checkout is no longer available.");
      }
      if (!options.hostedCard.reviewActorId && (checkout.expired || checkout.reviewReason)) {
        throw new ConflictError("The payment needs finance review.", "POS_CARD_HOLD_EXPIRED");
      }
      // The sale consumes its own hold in the same transaction that deducts
      // stock. A failed sale rolls the release back with the stock changes.
      await releaseCardStockInTx(tx, businessId, options.hostedCard.checkoutId);
    } else if (idempotencyKey && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(idempotencyKey)) {
      const [activeCard] = await tx.select({ id: posCardCheckouts.checkoutId })
        .from(posCardCheckouts)
        .where(and(
          eq(posCardCheckouts.businessId, businessId),
          eq(posCardCheckouts.checkoutId, idempotencyKey),
          inArray(posCardCheckouts.status, ["pending", "review", "completed", "refunded"]),
        ));
      if (activeCard) throw new ConflictError("Check the existing card payment before charging this cart again.");
    }

    if (options.allowNegativeStock) {
      // The offline sale already happened physically. Replay it truthfully
      // and let a conflicting hosted capture go through finance review.
      await tx.execute(sql`select set_config('ezpos.offline_sale_replay', 'on', true)`);
    }

    // 1. Validate customer (same business only).
    await customerValidation(tx, businessId, customerId);

    // 2. Validate variants and lock their rows (same business only).
    const { variantIds, existingVariants } = await validateVariants(
      tx,
      businessId,
      items,
    );

    // UOM boundary (migration 0062): convert entered selling units to
    // base-unit lines ONCE. quantity/unitPrice on every line below are
    // BASE figures; the entered unit is preserved as an immutable
    // snapshot. Identity payloads pass through untouched.
    const normalizedItems = await normalizeSaleItemsToBase(
      tx,
      businessId,
      policy ? existingVariants.map(v=>({...v,sellingPrice:policy.prices.get(v.id)!})) : existingVariants,
      items,
    );
    const listed=replay?.accepted.facts.lines.some(l=>Array.isArray(l.price_adjustments) &&
      l.price_adjustments.some(a=>a.kind==="price_list"));
    const frozen = options.androidAllowance?.pricing;
    const baseItems = frozen ? normalizedItems.map(item => {
      const line = frozen.lines.find(l=>l.variantId===item.variantId);
      if(!line || line.quantity!==item.quantity || item.uomSnapshot?.conversionId != null)
        throw new ConflictError("Check the original reservation.");
      return {...item, unitPrice:line.unitPrice, priceListSource:line.priceListSource,
        uomSnapshot:line.uomSnapshot, listUnitPrice:line.listUnitPrice ?? null};
    }) : options.channel === "offline" && !listed ? normalizedItems : await applySalePriceLists(
      tx, { businessId, customerId, locationId }, normalizedItems,
    );

    // 3. Lock inventory rows and validate stock (aggregated base demand).
    // Phase 4 (Feature 9): composite variants consume their BOM components
    // (assemble-on-sale) — their OWN stock is not validated here; component
    // availability is enforced in the consumption loop.
    const bomByVariant = await getBomsForVariants(
      businessId,
      baseItems.map((i) => i.variantId),
      tx,
    );

    const checkedQuotationPacks = new Set<number>();
    if (options.desktopShift !== undefined) {
      const seen = new Set<number>();
      for (const [index,item] of items.entries()) {
        const kind=existingVariants.find(v=>v.id===item.variantId)?.trackingType ?? "none";
        if (!Number.isInteger(item.quantity) && kind!=="none")
          throw new BadRequestError("Use whole units for tracked stock.");
        if (kind==="none" && !item.batchId && !item.serialNumbers?.length) continue;
        // A verified payment uses the fees already approved at initiation.
        // Fresh tracked cash sales also need the delivery switch for standalone charges.
        if (!options.hostedCard && data.charges?.length && (!env.nativeDelivery || data.reviewedTotal == null))
          throw new ConflictError("Review the sale charges on the connected register.");
        const checkSelection = options.quotationTracking || options.verifiedTracking ||
          (options.nativeCredit && options.trackedCustomerPayment) ||
          (options.windowsTracking && env.windowsPilot && env.windowsTracking);
        const stockLine=normalizedItems[index]!;
        if (item.uomConversionId) {
          if ((!advancedEnabled() && !options.hostedCard) || !item.trackedPackSize ||
              stockLine.uomSnapshot?.conversionFactor!==item.trackedPackSize)
            throw new ConflictError("Check the current tracked package size.");
          await resolvePack(tx,businessId,{variantId:item.variantId,uomConversionId:item.uomConversionId,
            conversionFactor:item.trackedPackSize});
        } else if(item.trackedPackSize) throw new BadRequestError("Choose a selling package.");
        if (!(checkSelection || options.androidQuote?.tracking) || options.androidAllowance || env.syncEnabled ||
            seen.has(item.variantId) || (item.serialNumbers?.length ?? 0)>100 ||
            !(kind==="batch" && item.batchId && !item.serialNumbers?.length ||
              kind==="serial" && !item.batchId && item.serialNumbers?.length===stockLine.quantity &&
              new Set(item.serialNumbers).size===stockLine.quantity))
          throw new BadRequestError("Review tracked stock on a connected register.");
        seen.add(item.variantId);
        if (checkSelection || item.uomConversionId) {
          if (data.reviewedTotal == null || bomByVariant.has(item.variantId))
            throw new BadRequestError("Review a standard tracked item before payment.");
          await checkSelectedStock(tx,businessId,locationId,{...stockLine,batchScan:item.batchScan});
          // The installed path permits one tracked line per variant. Only
          // accept its quotation pack after checking the exact pieces.
          if (options.quotationTracking && item.uomConversionId)
            checkedQuotationPacks.add(item.variantId);
        }
      }
    }
    if ((env.syncEnabled || options.writer?.generation) && existingVariants.some(v=>v.trackingType==="serial"))
      throw new ConflictError("Reconnect to cloud checkout to verify this serial number.");
    const stockDemand=baseItems.flatMap(item=>{
      const parts=bomByVariant.get(item.variantId);
      return parts?parts.map(part=>({...item,variantId:part.componentVariantId,quantity:stockUnits(item.quantity*part.quantity*(1+part.wastePercent/100))})):[item];
    });
    if (!options.checkCardTotal) await useBudget(tx, businessId, locationId, options.writer, stockDemand);
    // Release only the replaying browser's units, under the same ordered
    // stock locks used to issue grants. A failed sale rolls this back too.
    const allowanceIssues: {variantId:number; quantity:number}[] = [];
    if (options.androidAllowance) {
      if(bomByVariant.size || existingVariants.some(v=>v.soldByWeight || v.offlinePolicy==="blocked"))
        throw new ConflictError("Product eligibility changed. Review the original receipt.");
      await options.androidAllowance.debit(tx);
    }
    if (options.offlineOpId && terminalId !== null) {
      const demand = new Map<number,number>();
      for (const line of stockDemand) demand.set(line.variantId,(demand.get(line.variantId) ?? 0)+line.quantity);
      await tx.execute(sql`SELECT id FROM inventory_stock WHERE business_id=${businessId} AND location_id=${locationId}
        AND variant_id=ANY(${sql.param([...demand.keys()])}::int[]) ORDER BY id FOR UPDATE`);
      for (const [variantId,quantity] of demand) {
        const result = await tx.execute(sql`UPDATE offline_allocations SET consumed_qty=consumed_qty+${quantity},updated_at=now()
          WHERE business_id=${businessId} AND location_id=${locationId} AND terminal_id=${terminalId}
            AND variant_id=${variantId} AND status='active'
            AND (${!!options.allowNegativeStock} OR (consumed_qty+${quantity}<=allocated_qty+1e-8
              AND expires_at>${data.saleDate.toISOString()}::timestamptz))
          RETURNING expires_at>clock_timestamp() AND consumed_qty<=allocated_qty+1e-8 AS covered`);
        // A delayed browser upload may consume held units sold before expiry.
        // Legacy physical receipts retain their explicit overage review path.
        if (!result.rowCount && !options.allowNegativeStock) {
          throw new ConflictError("Reconcile the original offline allowance before posting this receipt.","OFFLINE_GRANT_REQUIRED");
        }
        if (!result.rows[0]?.covered && existingVariants.some(v=>v.id===variantId && v.offlinePolicy==="allocated"))
          allowanceIssues.push({variantId,quantity});
      }
    }
    await validateStock(tx, businessId, locationId, [...new Set(stockDemand.map(i=>i.variantId))], stockDemand, {
      ...(options.allowNegativeStock ? { allowNegative: true } : {}),
      components: new Map([...bomByVariant.values()].flatMap(parts =>
        parts.map(part=>[part.componentVariantId,part.componentName] as const))),
    });

    await applyBatchMarkdowns(tx, businessId, locationId, baseItems, items,
      options.channel === "offline" || !!options.hostedCard || !!options.checkCardTotal ||
      !!couponCode || (discount?.value ?? 0) > 0, true);
    // 2. Trusted prices and tracking types come from the database
    const variantMap = new Map(existingVariants.map((v) => [v.id, v]));

    const trustedItems = baseItems
      .map((item, inputIndex) => {
        const variant = variantMap.get(item.variantId);
        const unitPrice = item.unitPrice;
        if (!variant || !Number.isFinite(unitPrice) || unitPrice < 0) {
          throw new NotFoundError(
            `Valid selling price not found for variant ${item.variantId}.`,
          );
        }
        return {
          ...item,
          unitPrice,
          trackingType: variant.trackingType,
          productId: variant.productId,
          salespersonUserId: items[inputIndex]?.salespersonUserId,
          batchScan: items[inputIndex]?.batchScan,
        };
      })
      .sort((a, b) => a.variantId - b.variantId); // same lock order for every cashier

    // Phase 4 (Feature 10): identity (base-unit) lines must be whole
    // numbers UNLESS the variant is sold by weight (scale/PLU selling).
    for (const item of trustedItems) {
      const variant = variantMap.get(item.variantId);
      if (
        !variant?.soldByWeight &&
        item.uomSnapshot?.conversionId == null &&
        !Number.isInteger(item.quantity)
      ) {
        throw new BadRequestError(
          `Quantity must be a whole number for variant ${item.variantId} (not sold by weight).`,
        );
      }
    }

    if (env.syncEnabled && trustedItems.some(item=>variantMap.get(item.variantId)?.trackingType==="batch" && item.batchId==null)) {
      throw new ConflictError("Select a batch before completing this store sale.", "OFFLINE_BATCH_REQUIRED");
    }
    if (options.channel === "offline") {
      const [requiresOnline] = await tx.select({ id: productVariants.id })
        .from(productVariants)
        .where(and(eq(productVariants.businessId, businessId),
          inArray(productVariants.id, trustedItems.map((item) => item.variantId)),
          sql`${expiryPolicyField(businessId, sql`product_variants.id`, "require_exact_batch")} IS TRUE`)).limit(1);
      if (requiresOnline) throw new ConflictError("This product requires live checkout with an exact batch.", "EXACT_BATCH_ONLINE_REQUIRED");
      if (trustedItems.some((item) => variantMap.get(item.variantId)?.trackingType === "batch" && item.batchId == null)) {
        throw new ConflictError("An offline batch sale must identify the physical batch.", "OFFLINE_BATCH_REQUIRED");
      }
    }
    // A total alone cannot detect a pack resized at the same selling price.
    for(const pack of options.quotationPacks??[]) {
      const line=trustedItems[pack.index], unit=line?.uomSnapshot;
      if(!line || !unit || line.variantId!==pack.variantId ||
        ((line.trackingType??"none")!=="none" && !checkedQuotationPacks.has(line.variantId)) ||
        unit.conversionId!==pack.uomConversionId || unit.conversionFactor!==pack.conversionFactor ||
        unit.enteredQuantity!==pack.quantity || unit.enteredUnitPrice!==pack.unitPrice ||
        line.quantity!==pack.quantity*pack.conversionFactor)
        throw new ConflictError("Quotation package changed. Check the original package, price and quantity.");
    }
    if (options.androidQuote && installedQuoteLines(trustedItems) !== options.androidQuote.lines)
      throw new ConflictError("Review the updated prices and units.", "POS_TOTAL_CHANGED");
    const unsupportedBatchSelection = trustedItems.find((item) =>
      item.batchId != null && (bomByVariant.has(item.variantId) ||
        variantMap.get(item.variantId)?.trackingType === "serial"),
    );
    if (unsupportedBatchSelection) {
      throw new BadRequestError("Batch selection is not supported for composite or serial-tracked lines.");
    }

    // 5. Calculate every total from the same trusted items. When any line's
    // product carries tax rules, VAT comes from those rules (server-side,
    // snapshotted per line) and the legacy cart-wide vatPercent is not
    // applied at all — mixing the two semantics would double-tax.
    const taxRulesByVariant = frozen ? new Map(frozen.taxes) : policy?.taxes ?? await resolveTaxRulesForSale(
      tx,
      businessId,
      locationId,
      new Date(saleDate),
      trustedItems.map((i) => i.variantId),
    );
    for (const rates of taxRulesByVariant.values()) rates.sort((a,b)=>a.taxRateId-b.taxRateId);
    const usesTaxRules = [...taxRulesByVariant.values()].some(
      (rules) => rules.length > 0,
    );
    // Customer-group layer (Phase 4): automatic, computed BEFORE the manual
    // cart discount (stacking policy — approved report §6). Empty for
    // walk-ins and customers without an active group → zero behavior change.
    const groupPricing = await evaluateSaleGroupPricing(
      tx,
      businessId,
      customerId,
      trustedItems,
    );
    const groupInput = toCartGroupInput(groupPricing);
    // Promotion layer (Phase 5): auto-applied, priced on the POST-GROUP
    // bases; a coupon in the cart suppresses non-stacking promotions.
    const promoEvaluation = frozen?.promotions ?? await evaluateSalePromotions(
      tx,
      businessId,
      trustedItems,
      groupPricing,
      Boolean(couponCode),
      { locationId, customerId },
    );
    rejectMarkdownStack(trustedItems, groupPricing.total, promoEvaluation.total);
    const promoInput = toCartPromotionInput(promoEvaluation);
    const totals = usesTaxRules
      ? getCartTotalsWithTaxRules(trustedItems, discount, taxRulesByVariant, groupInput, promoInput, chargesTotal)
      : getCartTotals(trustedItems, discount, Number(vatPercent ?? 0), groupInput, promoInput, chargesTotal);
    // Older hosted checkouts and offline outbox entries may have been created
    // before zone pricing. Their recorded payment amounts must remain valid.
    if (delivery && !delivery.zoneId && options.channel !== "offline" && !options.hostedCard) {
      throw new BadRequestError("Choose an active delivery zone.");
    }
    const offlineQuotedFee = replay ? replay.accepted.facts.deliveryFee : options.offlineOpId && delivery?.zoneId !== undefined
      ? delivery.quotedFee
      : undefined;
    let currentDeliveryFee: number | null = options.hostedCard?.deliveryFee ?? 0;
    if (!replay && delivery?.zoneId !== undefined && options.hostedCard?.deliveryFee === undefined) {
      currentDeliveryFee = offlineQuotedFee === undefined
        ? await quoteCounterDeliveryFee(tx, businessId, delivery.zoneId, totals.itemsBase)
        : await findCounterDeliveryFee(tx, businessId, delivery.zoneId, totals.itemsBase);
    }
    if (offlineQuotedFee === undefined && !options.hostedCard && delivery?.quotedFee !== undefined
      && delivery.quotedFee !== currentDeliveryFee) {
      throw new ConflictError("The delivery fee changed. Review the new total before paying.");
    }
    const deliveryFee = offlineQuotedFee ?? currentDeliveryFee ?? 0;
    const lineTaxes = "perLine" in totals ? totals.perLine : null;
    // Self-describing snapshots: promotion names by id for price_adjustments.
    const promoNameById = new Map(
      promoEvaluation.applied.map((p) => [p.id, p.name] as const),
    );

    // Snapshot entries for overridden lines,
    // appended AFTER the group/promotion entries (application order).
    const manualAdjustmentsByLine = new Map<
      number,
      { kind: "manual"; refId: null; name: string; amount: number; reason: string | null }[]
    >();
    trustedItems.forEach((item, idx) => {
      const entries: {
        kind: "manual";
        refId: null;
        name: string;
        amount: number;
        reason: string | null;
      }[] = [];
      if (item.overrideSnapshot != null) {
        const list = item.listUnitPrice;
        entries.push({
          kind: "manual",
          refId: null,
          name: "Price override",
          amount: roundMoney(
            ((list ?? item.unitPrice) - item.unitPrice) * item.quantity,
          ),
          reason: item.overrideSnapshot.reason,
        });
      }
      if (entries.length > 0) manualAdjustmentsByLine.set(idx, entries);
    });
    // Coupons (Module 6): server-validated; v1 stacking rule — a coupon
    // replaces the MANUAL cart-level discount (both is rejected) but stacks
    // with the automatic customer-group discount. The discount reduces the
    // final charge; recorded on the sale via coupon_redemptions.
    let couponEvaluation: Awaited<
      ReturnType<typeof evaluateCouponInTx>
    > | null = null;
    if (couponCode) {
      if (discount !== null && (discount.value ?? 0) > 0) {
        throw new BadRequestError(
          "Use either a cart discount or a coupon — not both.",
        );
      }
      couponEvaluation = await evaluateCouponInTx(tx, {
        businessId,
        code: couponCode,
        afterDiscountTotal: totals.afterDiscount,
        customerId,
      });
    }
    const couponDiscount = couponEvaluation?.discountAmount ?? 0;
    // Charges are coupon-immune (D1): the coupon reduces the product portion
    // only; the charge total rides on top unchanged, so quote and checkout
    // agree bit for bit.
    const finalTotalWithCoupon = roundMoney(
      Math.max(0, roundMoney(totals.finalTotal - chargesTotal) - couponDiscount) +
        chargesTotal + deliveryFee,
    );
    await enforceDiscountPolicy(tx, {
      businessId, locationId, actorUserId: cashierUserId, customerId, items: trustedItems,
      cartDiscount: totals.cartDiscountAmount, finalTotal: finalTotalWithCoupon, operation: "sale",
      token: data.discountApprovalToken, reason: data.discountApprovalReason,
    });
    if (options.hostedCard && roundMoney(options.hostedCard.amount + (options.hostedCard.cash ?? 0)) !== finalTotalWithCoupon) {
      throw new ConflictError("The cart total changed after the card payment.", "POS_CARD_TOTAL_CHANGED");
    }
    if (options.channel !== "offline" && data.reviewedTotal != null && data.reviewedTotal !== finalTotalWithCoupon) {
      throw new ConflictError("The cart total changed. Review the new total before paying.", "POS_TOTAL_CHANGED");
    }
    const minimums = new Map(existingVariants.map((variant) => [
      variant.id, variant.minSellingPrice == null ? null : Number(variant.minSellingPrice),
    ]));
    // Read checkout settings in one transaction-local snapshot. Do not cache
    // permissions or business rules across requests.
    const [rules] = await tx.select({
      mode: businesses.commissionAttributionMode,
      margin: pricingSettings.minMarginPercent,
    }).from(businesses)
      .leftJoin(pricingSettings, eq(pricingSettings.businessId, businesses.id))
      .where(eq(businesses.id, businessId));
    const minMarginPercent = rules?.margin == null ? null : Number(rules.margin);
    const revenue = lineNetRevenue(trustedItems, totals, couponDiscount);
    options.installedReview?.({
      lines: trustedItems.map(({variantId,quantity,unitPrice,priceListSource,listUnitPrice,uomSnapshot}) =>
        ({variantId,quantity,unitPrice,priceListSource,listUnitPrice:listUnitPrice ?? null,uomSnapshot})),
      taxes: [...taxRulesByVariant],
      promotions: {...promoEvaluation,nearMisses:[]},
    },totals.vat,revenue);
    const marginScope = { businessId, locationId, customerId, coupon: couponCode, discount, couponDiscount, vat: totals.vat };
    const assess = (costs: (number | null)[]) =>
      assessSaleMargin(marginScope, trustedItems, minimums, costs, revenue, minMarginPercent, finalTotalWithCoupon);

    if (options.checkCardTotal) {
      const costs = await previewAllocatedCosts(tx, businessId, locationId, trustedItems, bomByVariant);
      if (costs.some((cost) => cost == null)) {
        throw new ConflictError("The card checkout stock cost could not be verified. Review the selected stock.");
      }
      await authorizeMarginException(tx, businessId, cashierUserId, data, options, assess(costs));
      const demand = new Map<number, number>();
      const addDemand = (variantId: number, quantity: number) => {
        if (quantity > 0) demand.set(variantId, (demand.get(variantId) ?? 0) + quantity);
      };
      for (const item of trustedItems) {
        const components = bomByVariant.get(item.variantId);
        if (!components) {
          addDemand(item.variantId, item.quantity);
          continue;
        }
        for (const component of components) {
          addDemand(component.componentVariantId, stockUnits(item.quantity * component.quantity * (1 + component.wastePercent / 100)));
        }
      }
      options.checkCardTotal(finalTotalWithCoupon, demand, deliveryFee);
    }

    // Header discount keeps its conflated meaning (line + manual cart) and
    // now also carries the automatic group + promotion layers; per-line
    // attribution lives in sale_items.price_adjustments (kind 'group' then
    // kind 'promotion', in application order).
    const totalDiscount = roundMoney(
      totals.itemDiscount +
        totals.cartDiscountAmount +
        totals.groupCartAmount +
        totals.lineGroupTotal +
        totals.promoCartAmount +
        totals.promoLineTotal,
    );

    // 6. Validate payment amounts against the final total (coupon applied).
    const { change, dueAmount, paidAmount } = validatePayments(
      payments,
      finalTotalWithCoupon,
      customerId,
    );

    if (options.desktopShift !== undefined) {
      if (!Number.isSafeInteger(options.desktopShift) || options.desktopShift < 1 || options.desktopShift > 2147483647)
        throw new BadRequestError("Verify the original shift.");
      if ((!options.nativeCredit && dueAmount !== (options.event?.quotationDue ?? 0)) || !terminalId || !cashierUserId) throw new BadRequestError("Collect the entire balance in cash.");
      const shift = await tx.execute(sql`SELECT s.id FROM register_sessions s
        JOIN registers r ON r.id=s.register_id AND r.business_id=s.business_id
        WHERE s.business_id=${businessId} AND r.location_id=${locationId} AND s.terminal_id=${terminalId}
          AND s.id=${options.desktopShift} AND s.status='open' AND s.user_id=${cashierUserId} FOR UPDATE OF s`);
      if (!shift.rowCount) throw new ConflictError("Open your register on this terminal before accepting cash.");
    }
    if (env.syncEnabled && dueAmount > 0) {
      throw new ConflictError("Credit sales are paused on the LAN server. Collect full payment.");
    }
    const paymentStatus = getPaymentStatus(paidAmount, dueAmount);

    // P3 Phase 1 (F2): credit-limit gate on the due this sale would create.
    // Runs BEFORE the invoice number is drawn and before any insert, inside
    // the same transaction (customer row locked → concurrent purchases
    // serialize on it).
    const creditApproval = await assertCustomerCreditWithinLimit(tx, businessId, customerId, dueAmount, {
      locationId, actorId: cashierUserId, requestHash: payloadHash ?? sha256OfJson(idempotencyPayload), token: creditApprovalToken,
    });

    // Resolve commission eligibility before locking the invoice sequence.
    const attributionMode = rules?.mode ?? "selected_optional";
    const usesSelection = options.replayCommissionAttribution || attributionMode === "selected_optional" || attributionMode === "selected_required";
    if (options.desktopShift !== undefined && !usesSelection &&
        (requestedAttribution.length || items.some(item => item.salespersonUserId != null)))
      throw new ConflictError("Commission settings changed. Review the salesperson selection.");
    const cashier = !usesSelection && attributionMode === "cashier" && cashierUserId !== null
      ? (await listEligibleSalespeople(tx, businessId, locationId, [cashierUserId]))[0] : undefined;
    const commissionAttribution = usesSelection
      ? await resolveCommissionAttribution(tx, businessId, locationId, requestedAttribution)
      : cashier ? [{ userId: cashier.userId, membershipId: cashier.membershipId, shareBps: 10_000 }] : [];
    if (!options.replayCommissionAttribution && attributionMode === "selected_required" && commissionAttribution.length === 0
      && items.some((item) => item.salespersonUserId == null)) {
      throw new BadRequestError("Select a salesperson for this sale or assign each item.");
    }
    const lineUserIds = usesSelection
      ? [...new Set(items.flatMap((item) => item.salespersonUserId == null ? [] : [item.salespersonUserId]))] : [];
    const lineMembers = lineUserIds.length
      ? await listEligibleSalespeople(tx, businessId, locationId, lineUserIds) : [];
    if (lineMembers.length !== lineUserIds.length) {
      throw new BadRequestError("Select a commission-eligible salesperson for each assigned item.");
    }
    const lineAttribution = new Map(lineMembers.map((member) => [member.userId, member.membershipId]));
    const salespersonUserId = commissionAttribution[0]?.userId ?? lineUserIds[0] ?? null;
    // 7. Per-business invoice number from the business's own
    // document_sequences counter inside this transaction (rollback-safe).
    // The year in the prefix is the issue year from the document date.
    const invoiceNumber = formatSaleInvoiceNumber(
      new Date(saleDate).getFullYear(),
      await nextDocumentNumber(tx, businessId, "sale_invoice"),
    );

    // 8. The unique constraint still backstops concurrent inserts.
    const [newSale] = await tx
      .insert(sales)
      .values({
        businessId,
        locationId,
        invoiceNumber,
        saleDate,
        customerId,
        subtotal: totals.itemsBase,
        discount: totalDiscount,
        vat: totals.vat,
        finalTotal: finalTotalWithCoupon,
        dueAmount,
        paymentStatus,
        status: "completed",
        channel: options.channel ?? undefined,
        ...(delivery && {
          counterDelivery: true, fulfillmentStatus: "confirmed" as const,
          shippingName: delivery.name, shippingPhone: delivery.phone, shippingAddress: delivery.address,
          deliveryInstructions: delivery.instructions || null,
          deliveryFee,
        }),
        // Customer group AT SALE TIME (Phase 4 snapshot, no FK by design).
        customerGroupId: groupPricing.groupId,
        idempotencyKey,
        idempotencyPayloadHash: payloadHash,
        terminalId,
        cashierUserId,
        commissionAttribution: commissionAttribution.length || lineUserIds.length ? commissionAttribution : null,
        ...(salespersonUserId !== null
          ? {
              salespersonUserId,
              salespersonAssignedAt: new Date(),
              salespersonAssignedBy: cashierUserId,
            }
          : {}),
      })
      .onConflictDoNothing({
        target: [sales.businessId, sales.idempotencyKey],
      })
      .returning({
        id: sales.id,
        syncUuid: sales.syncUuid,
        invoiceNumber: sales.invoiceNumber,
        subtotal: sales.subtotal,
        discount: sales.discount,
        vat: sales.vat,
        finalTotal: sales.finalTotal,
        dueAmount: sales.dueAmount,
        paymentStatus: sales.paymentStatus,
      });

    if (!newSale) {
      if (!idempotencyKey || options.event) {
        throw new ConflictError("Sale insert returned no row.");
      }
      const replay = await findSaleByIdempotencyKey(
        tx,
        businessId,
        idempotencyKey,
        payloadHash,
        locationId,
      );
      if (!replay) {
        throw new ConflictError("Sale insert returned no row.");
      }
      if (options.offlineOpId && previousDeviceSale !== replay.sale.id) {
        throw new ConflictError("Review the original sale. Its operation identity differs or is missing.");
      }
      return { ...replay, replayed: true as const };
    }

    const saleId = newSale.id;
    await tx.execute(sql`SELECT set_config('ezpos.sale_uuid',${options.sourceSaleUuid ?? newSale.syncUuid},true)`);
    if (creditApproval) await recordAuditInTx(tx, { businessId, actorUserId: cashierUserId, locationId,
      action: "sale.credit_exception_approved", entityType: "sale", entityId: saleId,
      approvalId: creditApproval.id, metadata: { customerId, dueAmount } });
    if (delivery) await recordOrderEventInTx(tx, {
      businessId, saleId, actorUserId: cashierUserId, eventType: "counter_delivery_created",
      newStatus: "confirmed", note: "Delivery recorded at counter checkout",
    });
    if (options.offlineOpId && offlineQuotedFee !== undefined && offlineQuotedFee !== currentDeliveryFee) {
      const recorded = `Offline sale ${invoiceNumber} recorded a delivery fee of ৳${offlineQuotedFee.toFixed(2)}.`;
      await tx.insert(syncConflicts).values({
        businessId,
        terminalId,
        opId: options.offlineOpId,
        opType: "sale.create",
        reason: "delivery_fee_mismatch",
        message: currentDeliveryFee === null
          ? `${recorded} The delivery zone is no longer available.`
          : `${recorded} The current delivery fee is ৳${currentDeliveryFee.toFixed(2)}.`,
        payload: { saleId, zoneId: delivery?.zoneId, recordedFee: offlineQuotedFee, currentFee: currentDeliveryFee },
      });
    }

    // P3 Phase 1 (F1): persist the named charges as first-class child rows —
    // receipt rendering, refund pro-rata context and audit all read them.
    if (chargesInput.length > 0) {
      await tx.insert(saleCharges).values(
        chargesInput.map((c) => ({
          businessId,
          saleId,
          label: c.label,
          amount: c.amount,
          sortOrder: c.sortOrder,
        })),
      );
    }

    // 9. Insert sale items with price, cost, and tax snapshots. perLine is
    // index-aligned with trustedItems (both derive from the same list; unit
    // prices are pre-validated so no line is skipped in the totals pass).
    const warrantyItems: WarrantyGenerationItem[] = [];
    const allocatedCosts: (number | null)[] = [];
    for (const [itemIndex, item] of trustedItems.entries()) {
      const line = getLinePricing(item.unitPrice, item.quantity, item.discount);
      const lineTax = lineTaxes?.[itemIndex];

      const shortfallsBeforeLine = batchShortfalls.length;
      let cost: {
        unroundedCost: number;
        totalCost: number;
        costAtSale: number;
        serialIds?: number[];
        used?: { batchId: number; quantity: number; unitCost: number }[];
        consumed?: BatchConsumption[];
      };

      if (item.trackingType === "serial") {
        // read from the DB, never from the request
        const serials = item.serialNumbers ?? [];
        if (serials.length !== item.quantity) {
          throw new BadRequestError(
            `Select exactly ${item.quantity} serial number(s) for variant ${item.variantId}.`,
          );
        }
        cost = await consumeSerials(tx, businessId, item.variantId, serials, { locationId });
        cost.consumed = (cost.used ?? []).map((u) => ({
          batchId: u.batchId,
          quantity: u.quantity,
          unitCost: u.unitCost,
        }));
      } else if (bomByVariant.has(item.variantId)) {
        // Phase 4 (Feature 9): assemble-on-sale composite — the PARENT is
        // not stocked; its COMPONENTS are consumed through the same FIFO
        // machinery (waste-inclusive). Refunds restock the components via
        // the persisted consumptions. Serial-tracked composites rejected.
        const components = bomByVariant.get(item.variantId)!;
        if (item.trackingType === "serial") {
          throw new BadRequestError(
            "Serial-tracked composite products are not supported.",
          );
        }
        const consumedAll: BatchConsumption[] = [];
        let componentTotalCost = 0;
        let unroundedComponentCost = 0;
        for (const component of components) {
          const required = stockUnits(
            item.quantity * component.quantity * (1 + component.wastePercent / 100),
          );
          if (!options.allowNegativeStock) {
            const [stock] = await tx
              .select({ quantity: inventoryStock.quantity })
              .from(inventoryStock)
              .where(
                and(
                  eq(inventoryStock.businessId, businessId),
                  eq(inventoryStock.variantId, component.componentVariantId),
                  eq(inventoryStock.locationId, locationId),
                ),
              )
              .for("update");
            if (Number(stock?.quantity ?? 0) + 1e-8 < required) {
              throw new BadRequestError(
                `Insufficient stock for component ${component.componentName}: need ${required}, have ${Number(stock?.quantity ?? 0)}.`,
              );
            }
          }
          const componentCost = await consumeStockFifo(
            tx,
            businessId,
            locationId,
            component.componentVariantId,
            required,
            { ...(options.allowNegativeStock ? { allowShortfall: true } : {}) },
          );
          if (
            "shortfall" in componentCost &&
            Number(componentCost.shortfall) > 0
          ) {
            batchShortfalls.push({
              variantId: component.componentVariantId,
              qty: Number(componentCost.shortfall),
            });
          }
          componentTotalCost += componentCost.totalCost;
          unroundedComponentCost += componentCost.unroundedCost;
          consumedAll.push(
            ...componentCost.consumed.map((c) => ({
              batchId: c.batchId,
              quantity: c.quantity,
              unitCost: c.unitCost,
            })),
          );
          // Component movement (the parent itself is not stocked).
          await tx.insert(inventoryMovements).values({
            businessId,
            variantId: component.componentVariantId,
            locationId,
            movementType: "sale",
            quantity: -required,
            referenceType: "bom_sale",
            referenceId: saleId,
          });
        }
        cost = {
          unroundedCost: unroundedComponentCost,
          totalCost: roundMoney(componentTotalCost),
          costAtSale: roundMoney(componentTotalCost / item.quantity),
          consumed: consumedAll,
        };
      } else {
        cost = await consumeStockFifo(
          tx,
          businessId,
          locationId,
          item.variantId,
          item.quantity,
          {
            ...(options.allowNegativeStock ? { allowShortfall: true } : {}),
            lockedUntracked: variantMap.get(item.variantId)?.trackingType === "none",
            // P3 Phase 2 (F.2): manual batch selection takes precedence over
            // FEFO; validated + policy-gated above. Online partial coverage
            // is rejected (D9); offline shortfall flows to batch_shortfall.
            ...(item.batchId != null ? { manualBatchId: item.batchId } : {}),
            batchScan: item.batchScan,
          },
        );
        if ("shortfall" in cost && Number(cost.shortfall) > 0) {
          batchShortfalls.push({
            variantId: item.variantId,
            qty: Number(cost.shortfall),
          });
        }
      }

      if (!Number.isFinite(cost.costAtSale) || cost.costAtSale < 0) {
        throw new Error(
          `Invalid inventory cost for variant ${item.variantId}.`,
        );
      }

      const historicalCost = batchShortfalls.length > shortfallsBeforeLine
        ? null : cost.unroundedCost;
      allocatedCosts.push(batchShortfalls.length > shortfallsBeforeLine ? null : cost.unroundedCost);

      const [saleItem] = await tx
        .insert(saleItems)
        .values({
          businessId,
          saleId,
          variantId: item.variantId,
          quantity: item.quantity,
          sellingPrice: item.unitPrice,
          costAtSale: cost.costAtSale,
          lineTotal: line.total,
          discount: line.discountAmount,
          taxAmount: lineTax?.taxAmount ?? 0,
          taxDetail: lineTax?.detail ?? [],
          commissionRevenue: (revenue[itemIndex] ?? 0).toFixed(2),
          commissionCost: historicalCost?.toFixed(2) ?? null,
          commissionUserId: usesSelection ? item.salespersonUserId ?? null : null,
          commissionMembershipId: lineAttribution.get(item.salespersonUserId ?? 0) ?? null,
          // UOM snapshot: the selling unit the cashier selected (null =
          // base unit, every legacy line).
          uomConversionId: item.uomSnapshot?.conversionId ?? null,
          enteredQuantity: item.uomSnapshot?.enteredQuantity ?? null,
          enteredUnitPrice: item.uomSnapshot?.enteredUnitPrice ?? null,
          conversionFactor: item.uomSnapshot?.conversionFactor ?? null,
          // Discount attribution (Phases 4-5): index-aligned with
          // trustedItems via the totals pass; names added here so the
          // snapshot is self-describing. Order = application order: group
          // entries first, then promotions.
          priceAdjustments: [
            ...(item.priceListSource ? [{
              kind: "price_list" as const,
              refId: item.priceListSource.ruleId,
              name: item.priceListSource.name,
              listId: item.priceListSource.listId,
              listRevision: item.priceListSource.revision,
              amount: 0,
            }] : []),
            ...(
              "perLine" in totals
                ? (lineTaxes?.[itemIndex]?.groupAdjustments ?? [])
                : (totals.groupLineAdjustments[itemIndex] ?? [])
            ).map((a) => ({
              kind: "group" as const,
              refId: a.refId,
              name: groupPricing.groupName,
              amount: a.amount,
            })),
            ...(
              "perLine" in totals
                ? (lineTaxes?.[itemIndex]?.promotionAdjustments ?? [])
                : (totals.promoLineAdjustments[itemIndex] ?? [])
            ).map((a) => ({
              kind: "promotion" as const,
              refId: a.refId,
              name:
                (a.refId != null
                  ? promoNameById.get(a.refId)
                  : null) ?? null,
              amount: a.amount,
            })),
            ...(manualAdjustmentsByLine.get(itemIndex) ?? []),
          ],
        })
        .returning({ id: saleItems.id });
      if (!saleItem) throw new Error("Failed to create sale item.");

      if (item.markdownId) {
        const exact = cost.consumed?.[0];
        if (!exact || cost.consumed?.length !== 1 || exact.batchId !== item.batchId ||
            Math.abs(exact.quantity - item.quantity) > 1e-8) {
          throw new ConflictError("A batch offer requires a single exact allocation.");
        }
        await tx.execute(sql`INSERT INTO batch_markdown_allocations
          (business_id, markdown_id, sale_item_id, quantity, net_revenue, unit_cost)
          VALUES (${businessId}, ${item.markdownId}, ${saleItem.id}, ${exact.quantity}, ${revenue[itemIndex]}, ${exact.unitCost})`);
      }

      if (cost.consumed?.length) {
        await insertSaleItemConsumptions(
          tx,
          businessId,
          saleId,
          saleItem.id,
          item.variantId,
          cost.consumed,
        );
      }

      // Link the serials consumed for this line to the sale item. Refunds
      // key off serial_numbers.sale_item_id, so leaving it NULL would make
      // serial-tracked stock unsellable after the first sale. The WHERE
      // guards re-assert the business/variant ownership of the rows; a row
      // count mismatch aborts the transaction (full rollback).
      if (item.trackingType === "serial" && cost.serialIds?.length) {
        await linkSoldSerials(tx, businessId, item.variantId, saleItem.id, cost.serialIds);
      }

      // Phase 4 (Feature 9): composite lines do NOT decrement the parent —
      // their components were consumed in the BOM branch above; their stock
      // rows are decremented here (atomic with the sale).
      let updatedRows: { variantId: number; quantity: number | null }[] = [];
      if (bomByVariant.has(item.variantId)) {
        const components = bomByVariant.get(item.variantId)!;
        for (const component of components) {
          const required = stockUnits(
            item.quantity * component.quantity * (1 + component.wastePercent / 100),
          );
          await tx
            .update(inventoryStock)
            .set({
              quantity: sql`${inventoryStock.quantity} - ${required}`,
            })
            .where(
              and(
                eq(inventoryStock.variantId, component.componentVariantId),
                eq(inventoryStock.businessId, businessId),
                eq(inventoryStock.locationId, locationId),
              ),
            );
        }
      } else {
      // Online sales: the row was locked+validated, so a plain decrement
      // is safe. Offline-originated sales may reference a variant with NO
      // stock row at this location — the atomic upsert creates it at the
      // negative delta.
      updatedRows = options.allowNegativeStock
        ? await tx
            .insert(inventoryStock)
            .values({
              businessId,
              variantId: item.variantId,
              locationId,
              quantity: -item.quantity,
            })
            .onConflictDoUpdate({
              target: [
                inventoryStock.businessId,
                inventoryStock.variantId,
                inventoryStock.locationId,
              ],
              set: {
                quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
              },
            })
            .returning({
              variantId: inventoryStock.variantId,
              quantity: inventoryStock.quantity,
            })
        : await tx
            .update(inventoryStock)
            .set({
              quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
            })
            .where(
              and(
                eq(inventoryStock.variantId, item.variantId),
                eq(inventoryStock.businessId, businessId),
                eq(inventoryStock.locationId, locationId),
              ),
            )
            .returning({
              variantId: inventoryStock.variantId,
              quantity: inventoryStock.quantity,
            });

      if (updatedRows.length !== 1) {
        throw new Error(
          `Failed to update stock for variant ${item.variantId}.`,
        );
      }
      } // end non-composite decrement

      // Stock alerts (Module 14): deduped per variant+location per day.
      // Phase 4: composite lines alert on the PARENT's stock (unchanged by
      // the sale — components were consumed instead).
      {
        // Validation already locked these exact tenant variant and product rows.
        const variantInfo = variantMap.get(item.variantId);
        if (variantInfo) {
          const alertQuantity = bomByVariant.has(item.variantId)
            ? Number(
                (
                  await tx
                    .select({ quantity: inventoryStock.quantity })
                    .from(inventoryStock)
                    .where(
                      and(
                        eq(inventoryStock.variantId, item.variantId),
                        eq(inventoryStock.businessId, businessId),
                        eq(inventoryStock.locationId, locationId),
                      ),
                    )
                    .limit(1)
                ).at(0)?.quantity ?? 0,
              )
            : Number(updatedRows[0]?.quantity ?? 0);
          await notifyStockLevel(tx, {
            businessId,
            variantId: item.variantId,
            productName: variantInfo.productName,
            newQuantity: alertQuantity,
            alertQuantity: Number(variantInfo.alertQuantity ?? 0),
            locationId,
          });
        }
      }
      if (!bomByVariant.has(item.variantId)) {
        await tx.insert(inventoryMovements).values({
          businessId,
          variantId: item.variantId,
          locationId,
          movementType: "sale",
          quantity: item.quantity,
          referenceType: "sale",
          referenceId: saleId,
        });
      }

      // Warranty generation input: the sale item id and the concrete sold
      // serials exist by this point. Products without an active warranty
      // config are filtered inside the engine (D2/D4 — quantity rows for
      // ordinary products, per-serial rows for trackingType='serial').
      warrantyItems.push({
        saleItemId: saleItem.id,
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        serialIds: item.trackingType === "serial" ? (cost.serialIds ?? []) : [],
      });
    }

    // These are the lots consumed in this transaction. Any rejection rolls
    // back the invoice, inventory, coupon, and manager token together.
    const assessment = assess(allocatedCosts);
    verifyMarkdownFloors(trustedItems, allocatedCosts, assessment.violations);
    const approved = await authorizeMarginException(tx, businessId, cashierUserId, data, options, assessment);
    const belowMinimumApprovedBy = approved?.userId ?? null;
    if (options.channel === "offline" && options.offlineOpId && assessment.violations.length > 0) {
      await tx.insert(syncConflicts).values({
        businessId, terminalId, opId: options.offlineOpId, opType: "sale.create",
        reason: "pricing_margin_review",
        message: `Offline sale ${invoiceNumber} was below the minimum and needs a pricing review.`,
        payload: { saleId, variants: assessment.violations.map((violation) => violation.variantId) },
      });
    }
    for (const violation of assessment.violations) {
      const entry = {
        kind: "manual", refId: null,
        name: approved ? "Below-minimum approval" : "Offline pricing review",
        amount: 0, reason: approved?.reason ?? violation.message,
        ...(approved ? { approvedBy:approved.userId } : {}),
      };
      const saleItemId = warrantyItems[violation.index]!.saleItemId;
      await tx.update(saleItems)
        .set({ priceAdjustments: sql`${saleItems.priceAdjustments} || ${JSON.stringify([entry])}::jsonb` })
        .where(and(eq(saleItems.businessId, businessId), eq(saleItems.id, saleItemId)));
    }
    if (manualAdjustmentsByLine.size > 0 || assessment.violations.length > 0) {
      await recordAuditInTx(tx, {
        businessId, actorUserId: cashierUserId, action: "pricing.price_override",
        entityType: "sale", entityId: saleId, locationId,
        metadata: {
          overrides: [...manualAdjustmentsByLine.entries()].map(([idx, entries]) => ({
            variantId: trustedItems[idx]!.variantId, entries,
          })),
          belowMinimum: assessment.violations.map(({ index, variantId, effectiveUnitPrice, minPrice, floorMarginPercent, message }) => ({
            variantId, effectiveUnitPrice, minPrice, floorMarginPercent, message,
            listedUnitPrice: trustedItems[index]!.listUnitPrice ?? trustedItems[index]!.unitPrice,
          })),
          approval: approved,
          offlineReview: options.channel === "offline" && assessment.violations.length > 0,
        },
      });
    }

    // 8b. Issue customer warranties inside the same transaction — the sale
    // and its warranties commit or roll back together. Idempotency: the
    // replay path above returns before this point, and the partial unique
    // indexes make duplicate rows impossible regardless.
    if (warrantyItems.length > 0) {
      await createWarrantiesForSaleItems(tx, {
        businessId,
        locationId,
        saleId,
        saleDate,
        customerId: customerId ?? null,
        items: warrantyItems,
      });
    }

    // 9. Insert actual received payments.
    const receivedPayments = payments.filter(
      (payment) => payment.method !== "due" && (payment.amount ?? 0) > 0,
    );

    if (receivedPayments.length > 0) {
      try {
        const paymentInsert = tx.insert(salePayments).values(
          receivedPayments.map((payment) => {
            if (payment.amount === undefined) {
              throw new NotFoundError("payment amount not found");
            }
            return {
              businessId,
              saleId,
              customerId,
              amount: payment.amount,
              paymentMethod: payment.method,
              reference:
                payment.method === "cash" || payment.method === "gift_card"
                  ? null
                  : payment.reference?.trim() || null,
              tendered:
                payment.method === "cash" ? (payment.tendered ?? null) : null,
            };
          }),
        );

        if (options.hostedCard) {
          const card = options.hostedCard;
          const inserted = await paymentInsert.returning({ id: salePayments.id, method: salePayments.paymentMethod });
          const payment = inserted.find(row => row.method === card.paymentMethod);
          if (!payment) throw new ConflictError("The verified card payment could not be recorded.");
          await tx.insert(salePaymentIntents).values({
            businessId,
            saleId,
            provider: "sslcommerz",
            method: card.paymentMethod,
            amount: card.amount,
            status: "captured",
            idempotencyKey: card.transactionId,
            providerTxnId: card.bankReference,
            providerSessionId: card.providerInvoiceId,
            capturedSalePaymentId: payment.id,
          });
          await tx.update(posCardCheckouts)
            .set({
              saleId, status: "completed", gatewayUrl: null, qrPayload: null,
              ...(card.reviewActorId ? { reviewedBy: card.reviewActorId, reviewedAt: new Date() } : {}),
            })
            .where(and(
              eq(posCardCheckouts.businessId, businessId),
              eq(posCardCheckouts.checkoutId, card.checkoutId),
            ));
          await recordAuditInTx(tx, {
            businessId,
            actorUserId: card.reviewActorId ?? cashierUserId,
            action: card.reviewActorId ? "sale.card_checkout_review_completed" : "sale.card_checkout_completed",
            entityType: "sale",
            entityId: saleId,
            metadata: { checkoutId: card.checkoutId, transactionId: card.transactionId, amount: card.amount },
          });
        } else {
          await paymentInsert;
        }

        // Store credit spends: locked against the customer's ledger inside
        // this transaction — insufficient balance aborts the whole sale.
        for (const payment of receivedPayments) {
          if (payment.method !== "store_credit") continue;
          if (customerId === null) {
            throw new BadRequestError(
              "Store credit payments require a customer on the sale.",
            );
          }
          await consumeStoreCreditInTx(tx, {
            businessId,
            customerId,
            amount: Number(payment.amount),
            sourceType: "sale_payment",
            sourceId: saleId,
            actorUserId: cashierUserId,
            note: `Sale ${invoiceNumber}`,
          });
        }

        // Loyalty redemption: same ledger-lock pattern (Module 7).
        for (const payment of receivedPayments) {
          if (payment.method !== "loyalty_points") continue;
          if (customerId === null) {
            throw new BadRequestError(
              "Loyalty payments require a customer on the sale.",
            );
          }
          await redeemLoyaltyPointsInTx(tx, {
            businessId,
            customerId,
            amount: Number(payment.amount),
            sourceId: saleId,
            actorUserId: cashierUserId,
          });
        }

        // Gift card redemption: code resolved + ledger locked inside this
        // transaction — concurrent double-redemption is impossible (M7).
        for (const payment of receivedPayments) {
          if (payment.method !== "gift_card") continue;
          const code = payment.reference?.trim() ?? "";
          if (code.length < 8) {
            throw new BadRequestError(
              "Gift card payments require the full card code as the reference.",
            );
          }
          await redeemGiftCardInTx(tx, {
            businessId,
            code,
            amount: Number(payment.amount),
            saleId,
            actorUserId: cashierUserId,
          });
        }

        // Cash drawer attribution: the cash portion lands in the seller's
        // open register session (same transaction; no-op without a session).
        const cashAmount = receivedPayments
          .filter((payment) => payment.method === "cash")
          .reduce((sum, payment) => sum + (payment.amount ?? 0), 0);
        // A sale without a cashier (LAN replicas of legacy rows) records no
        // drawer movement — register_transactions.userId is NOT NULL.
        if (cashierUserId !== null && !replay) {
          // Phase 1 gate: when require_open_drawer is on, cash cannot change
          // hands without a drawer to land in (offline replays included).
          if (
            cashAmount > 0 &&
            (await getRequireOpenDrawer(businessId, tx))
          ) {
            await assertOpenDrawerForCashInTx(
              tx,
              businessId,
              cashierUserId,
              locationId,
              terminalId,
            );
          }
          await recordCashSaleInTx(
            tx,
            businessId,
            cashierUserId,
            locationId,
            cashAmount,
            saleId,
            terminalId,
          );
        }
      } catch (error: unknown) {
        if (isDuplicatePaymentReferenceError(error)) {
          throw new ConflictError(
            "This transaction reference has already been used for this payment method.",
          );
        }
        throw error;
      }
    }
    if (options.offlineOpId && terminalId !== null) {
      for (const issue of allowanceIssues) await tx.insert(syncConflicts).values({
        businessId, terminalId, opId: options.offlineOpId, opType: "sale.create",
        reason: "allocation_exceeded",
        message: "Offline allowance missing, expired or exceeded for variant " + issue.variantId + ".",
        payload: { saleId, ...issue },
      });
    }
    // 11. Audit the sale transactionally, then return receipt data.
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: cashierUserId,
      action: "sale.create",
      entityType: "sale",
      entityId: saleId,
      locationId,
      metadata: {
        invoiceNumber: newSale.invoiceNumber,
        finalTotal: Number(newSale.finalTotal),
        manualItemDiscount: totals.itemDiscount,
        manualCartDiscount: totals.cartDiscountAmount,
        manualPriceOverrides: data.items.filter((item) => item.priceOverride != null).length,
        couponDiscount,
        dueAmount: Number(newSale.dueAmount),
        paymentStatus: newSale.paymentStatus,
        itemCount: items.length,
        ...(chargesInput.length > 0 ? { chargesTotal } : {}),
        ...(delivery?.zoneId && { deliveryZoneId: delivery.zoneId, deliveryFee }),
        ...(belowMinimumApprovedBy !== null ? { belowMinimumApprovedBy } : {}),
      },
    });

    // Phase 3: record promotion usage — idempotent per (sale, promotion) via
    // the unique constraint; powers usage_limit / per_customer_limit.
    const appliedPromoIds = [
      ...new Set(
        [
          ...promoEvaluation.cartAmounts.map((a) => a.refId),
          ...promoEvaluation.lineAdjustments.flatMap((a) =>
            a && a.refId != null ? [a.refId] : [],
          ),
        ].filter((id): id is number => typeof id === "number"),
      ),
    ];
    if (appliedPromoIds.length > 0) {
      await tx
        .insert(promotionUsage)
        .values(
          appliedPromoIds.map((promotionId) => ({
            businessId,
            promotionId,
            saleId,
            ...(customerId !== null ? { customerId } : {}),
          })),
        )
        .onConflictDoNothing();
    }

    // Coupon redemption recorded atomically with the sale (Module 6).
    if (couponEvaluation) {
      await recordCouponRedemptionInTx(tx, {
        businessId,
        couponId: couponEvaluation.couponId,
        saleId,
        customerId,
        discountAmount: couponDiscount,
      });
    }

    // Loyalty earn (Phase 2A engine): dues earn nothing, points/store-
    // credit/gift-card-funded portions do not earn on themselves, and the
    // earning rule's excluded products/categories never earn. The base is
    // capped by the amount actually paid, so dues still earn nothing.
    if (customerId !== null && paidAmount > 0) {
      const fundedByAccount = receivedPayments
        .filter(
          (payment) =>
            payment.method === "loyalty_points" ||
            payment.method === "store_credit" ||
            payment.method === "gift_card",
        )
        .reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0);
      const rule = await getEarnRule(businessId, tx);
      const eligibleLines = await computeEligibleEarnBaseInTx(tx, {
        businessId,
        saleId,
        excludedProductIds: rule.excludedProductIds,
        excludedCategoryIds: rule.excludedCategoryIds,
      });
      const earnBase = roundMoney(
        Math.max(0, Math.min(eligibleLines, paidAmount) - fundedByAccount),
      );
      if (earnBase > 0) {
        await earnLoyaltyPointsInTx(tx, {
          businessId,
          customerId,
          eligibleBase: earnBase,
          sourceId: saleId,
          actorUserId: cashierUserId,
          meetsMinimum: earnBase >= rule.minTransactionAmount,
        });
      }
    }

    // Phase 2A: every customer sale counts toward tier-qualifying spend
    // (independent of whether points were earned on it).
    if (customerId !== null) {
      await recordLoyaltySpendInTx(tx, {
        businessId,
        customerId,
        amount: Number(newSale.finalTotal ?? 0),
      });
    }

    if (commissionAttribution.length || lineAttribution.size) {
      await calculateCommissionsForSaleInTx(tx, { businessId, saleId, commissionAttribution });
    }

    // Finance & Growth: post the sale to the double-entry ledger (no-op
    // before activation; idempotent per sale; atomic with the sale).
    await postSaleLedgerEntry(tx, {
      saleId: newSale.id,
      businessId,
      locationId,
      payments: receivedPayments.map((payment) => ({
        method: payment.method,
        amount: Number(payment.amount ?? 0),
        sslcommerzClearing: options.hostedCard?.paymentMethod === payment.method,
      })),
      actorUserId: cashierUserId,
    });

    const accepted=await recordAcceptedSale(tx,businessId,locationId,saleId,change,options.offlineOpId ?? null,replay,options.browserQuote);
    if (env.syncEnabled) await captureSale(tx, saleId, data,false,accepted);
    await options.counterBasket?.(tx,saleId);
    await options.androidAllowance?.posted(tx,saleId);
    await options.event?.commit(tx,newSale);
    if (options.deviceReceipt && options.offlineOpId) {
      const [review] = await tx.select({ conflictId: syncConflicts.id, conflictMessage: syncConflicts.message })
        .from(syncConflicts).where(and(eq(syncConflicts.businessId, businessId),
          eq(syncConflicts.opId, options.offlineOpId),
          sql`${syncConflicts.payload}->>'saleId' = ${String(saleId)}`))
        .orderBy(desc(syncConflicts.id)).limit(1);
      await options.deviceReceipt.commit(tx, { ...review, opId: options.offlineOpId, status: "applied",
        saleId, invoiceNumber: newSale.invoiceNumber });
    }
    options.installedReview?.();
    await options.nativeCredit?.commit(tx, { saleId, invoice: newSale.invoiceNumber, due: dueAmount });
    return {
      sale: newSale,
      change,
      paidAmount,
      dueAmount,
      ...(batchShortfalls.length > 0 ? { batchShortfalls } : {}),
    };
  })).catch(auditDiscountDenial);

  if (options.desktopShift !== undefined && "replayed" in result) {
    const [original] = await db.select({terminal:sales.terminalId,cashier:sales.cashierUserId})
      .from(sales).where(and(eq(sales.businessId,businessId),eq(sales.id,result.sale.id)));
    if (original?.terminal !== terminalId || original?.cashier !== cashierUserId)
      throw new ConflictError("Check the original cashier and terminal.");
  }
  const receipt = await getSaleReceipt(businessId, result.sale.id, null, {
    includeCouponInDiscount: options.desktopShift !== undefined && !!couponCode,
  });
  if ("replayed" in result) return { ...result, receipt };
  // Real-time register updates (Module 11): other registers at this
  // location refresh their stock views. Signal only — they refetch through
  // the normal APIs and the backend re-validates everything.
  publishRealtime(businessId, locationId, {
    kind: "sale.created",
    locationId,
    saleId: result.sale.id,
  });
  // Phase 2C auto-receipt: when the business enabled it, the customer gets
  // the e-receipt (WhatsApp/SMS/email via the configured provider). Fire-
  // and-forget AFTER the commit — a delivery problem never touches the
  // completed sale. The idempotent replay short-circuits INSIDE the
  // transaction above, so this fires exactly once per sale; the comms
  // service additionally dedupes on (sale, receipt) and enforces consent.
  if (!env.syncEnabled && !options.writer) void sendSaleReceiptAfterSale(businessId, result.sale.id).catch(
    () => undefined,
  );
  return {
    ...result,
    receipt,
  };
}
type SteadfastReturnContext = {
  requestKey: string;
  locationId: number;
  actorUserId: number;
};
type ReceivedSteadfastReturn = SteadfastReturnContext & { payloadHash: string; consignmentId: string };

type RefundRequestIdentity = { requestKey: string; payloadHash: string };

function refundRequestIdentity(options: SaleRefundRequest, saleItemId?: number): RefundRequestIdentity | undefined {
  const { idempotencyKey, approvalToken: _approval, ...payload } = options;
  return idempotencyKey ? { requestKey: idempotencyKey, payloadHash: sha256OfJson({ saleItemId, payload }) } : undefined;
}

async function findRefundReplay(tx: DbTransaction, businessId: number, saleId: number, request?: RefundRequestIdentity) {
  if (!request) return null;
  const [prior] = await tx.select().from(saleRefunds).where(and(
    eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId),
    eq(saleRefunds.returnRequestKey, request.requestKey),
  ));
  if (!prior) return null;
  if (prior.returnPayloadHash !== request.payloadHash) {
    throw new ConflictError("This return request was already used with different details.");
  }
  const refundTotal = Number(prior.refundTotal);
  const payoutAmount = roundMoney(refundTotal - prior.receivableReduction);
  return {
    message: "Return already recorded",
    refundId: prior.id,
    refundTotal,
    receivableReduction: prior.receivableReduction,
    payoutAmount,
    replayed: true as const,
    providerRefundId: prior.providerRefundId,
    providerPayout: prior.refundMethod === "original_payment" && payoutAmount > 0
      ? recordedProviderRefund(prior.providerRefundId) : null,
  };
}

function recordedProviderRefund(providerRefundId: string | null) {
  return {
    paid: false,
    providerRefundId,
    status: "PROVIDER_REFUND_REVIEW",
    reason: "Verify the original provider refund before sending another payout.",
  };
}

async function authorizeRefund(
  tx: DbTransaction, businessId: number, saleId: number, locationId: number | null,
  actorUserId: number | null, approvalToken?: string, payload?: Record<string, unknown>, required = false,
  refundReviewKey?: string,
) {
  if (!required && !await isApprovalRequired(businessId, "sale.refund", tx)) return null;
  const approvalRequired = () => new ForbiddenError(
    "A manager approval is required to refund this sale.", "REFUND_APPROVAL_REQUIRED",
    refundReviewKey ? { refundReviewKey } : undefined,
  );
  if (!approvalToken) throw approvalRequired();
  try {
    const approval = await consumeApprovalInTx(tx, businessId, {
      token: approvalToken, opType: "sale.refund", entityType: "sale", entityId: saleId, actorUserId, locationId, payload,
    });
    return approval.id;
  } catch (error) {
    if (refundReviewKey && error instanceof ForbiddenError) throw approvalRequired();
    throw error;
  }
}

async function requireRefundCapture(tx: DbTransaction, businessId: number, saleId: number, payoutAmount: number) {
  const captures = await tx.select({
    id: salePaymentIntents.id,
    amount: salePaymentIntents.amount,
    provider: salePaymentIntents.provider,
    paymentMethod: salePaymentIntents.method,
    sourcePaymentId: salePaymentIntents.capturedSalePaymentId,
    providerTxnId: salePaymentIntents.providerTxnId,
  }).from(salePaymentIntents).where(and(
    eq(salePaymentIntents.businessId, businessId),
    eq(salePaymentIntents.saleId, saleId),
    eq(salePaymentIntents.status, "captured"),
  )).limit(2);
  const capture = captures[0];
  if (captures.length !== 1 || !capture?.providerTxnId) {
    throw new ConflictError("An automatic refund needs one verified original payment. Review the original tenders before choosing a payout.");
  }
  const resolved = await resolveIntentProvider(businessId, capture.provider);
  if ("error" in resolved || !resolved.provider.supportsRefund || !resolved.provider.refundPayment) {
    throw new ConflictError("The original provider cannot accept this refund. Choose another refund method.");
  }
  const [previous] = await tx.select({ payout: sql<string>`COALESCE(SUM(${saleRefundAllocations.amount}), 0)` }).from(saleRefundAllocations)
      .where(and(eq(saleRefundAllocations.businessId, businessId), eq(saleRefundAllocations.paymentIntentId, capture.id)));
  const [legacy] = await tx.select({
      payout: sql<string>`COALESCE(SUM(${saleRefunds.refundTotal} - ${saleRefunds.receivableReduction}), 0)`,
    }).from(saleRefunds).where(and(
    eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId),
    eq(saleRefunds.refundMethod, "original_payment"),
    sql`NOT EXISTS (SELECT 1 FROM ${saleRefundAllocations}
      WHERE ${saleRefundAllocations.businessId} = ${businessId}
        AND ${saleRefundAllocations.refundId} = ${saleRefunds.id})`,
  ));
  if (roundMoney(Number(previous?.payout ?? 0) + Number(legacy?.payout ?? 0) + payoutAmount) > Number(capture.amount)) {
    throw new ConflictError("The payout exceeds the remaining verified payment.");
  }
  return { kind: "electronic", amount: payoutAmount, paymentIntentId: capture.id,
    provider: capture.provider, paymentMethod: capture.paymentMethod, sourcePaymentId: capture.sourcePaymentId } satisfies RefundLeg;
}

async function assertCashTenderAvailable(tx: DbTransaction, businessId: number, saleId: number, cashOut: number) {
  const [verified] = await tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents).where(and(
    eq(salePaymentIntents.businessId, businessId), eq(salePaymentIntents.saleId, saleId),
    eq(salePaymentIntents.status, "captured"),
  )).limit(1);
  // Verified electronic value must not be converted to counter cash.
  // Manual tenders retain their existing authorized settlement workflow.
  if (!verified) return;
  const [cash] = await tx.select({ total: sql<number>`COALESCE(SUM(${salePayments.amount}), 0)::float8` })
    .from(salePayments).where(and(
      eq(salePayments.businessId, businessId), eq(salePayments.saleId, saleId),
      inArray(salePayments.paymentMethod, ["cash", DELIVERY_FEE_REFUND_METHOD]),
    ));
  const [prior] = await tx.select({
    total: sql<number>`COALESCE(SUM(CASE WHEN ${saleRefundAllocations.id} IS NOT NULL THEN
      CASE WHEN ${saleRefundAllocations.kind} = 'cash' THEN ${saleRefundAllocations.amount} ELSE 0 END
      WHEN ${saleRefunds.refundMethod} = 'cash' THEN ${saleRefunds.refundTotal} - ${saleRefunds.receivableReduction}
      ELSE 0 END), 0)::float8`,
  }).from(saleRefunds).leftJoin(saleRefundAllocations, and(
    eq(saleRefundAllocations.refundId, saleRefunds.id), eq(saleRefundAllocations.businessId, businessId),
  )).where(and(
    eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId),
  ));
  if (roundMoney((prior?.total ?? 0) + cashOut) > roundMoney(cash?.total ?? 0)) {
    throw new ConflictError("The cash payout exceeds the original cash remaining. Review the original tenders.");
  }
}

async function checkCashReservation(tx:DbTransaction,businessId:number,saleId:number) {
  const held=await tx.execute(sql`SELECT 1 FROM cash_holds h LEFT JOIN cash_outcomes o USING(origin)
    WHERE h.business_id=${businessId} AND h.sale_id=${saleId} AND o.origin IS NULL
    AND h.origin::text IS DISTINCT FROM current_setting('ezpos.cash_origin',true)`);
  if(held.rowCount) throw new ConflictError("The store controls this receipt. Release it there and sync before making a correction.");
}

async function calculateSaleRefund(
  tx: DbTransaction,
  businessId: number,
  saleId: number,
  items: (typeof saleItems.$inferSelect)[],
  options: SaleRefundRequest,
  context: { actorUserId?: number | null; steadfast?: ReceivedSteadfastReturn; request?: RefundRequestIdentity; nativeApproval?: boolean; exchange?: boolean; storePaidAt?: Date } = {},
) {
  await checkCashReservation(tx,businessId,saleId);
  const { steadfast } = context;
  const reason = options.notes
    ? `${options.reason}: ${options.notes}`
    : options.reason;

  // Money correctness: sale_items.line_total is price minus item discount —
  // it carries neither the cart-level discount nor the VAT, so refunding raw
  // line totals over-refunds discounted sales. The sale's final total differs
  // from the sum of line totals by a single sale-level delta (vat − cart
  // discount); allocate that delta across all of the sale's items pro rata so
  // the effective refund value of a line is its true share of what the
  // customer actually paid or owes.
  const [sale] = await tx
    .select({
      finalTotal: sales.finalTotal,
      deliveryFee: sales.deliveryFee,
      refundDeliveryOnFullReturn: sales.refundDeliveryOnFullReturn,
      dueAmount: sales.dueAmount,
      paymentStatus: sales.paymentStatus,
      locationId: sales.locationId,
      customerId: sales.customerId,
      createdAt: sales.createdAt,
    })
    .from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .for("update");
  if (!sale) throw new NotFoundError("Sale not found");
  await assertNoActiveWriteOff(tx, businessId, saleId);
  if (!steadfast) {
    const [shipment] = await tx.select({ returnStatus: saleShipments.courierReturnStatus })
      .from(saleShipments).where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, saleId),
        eq(saleShipments.courierProvider, "steadfast"))).limit(1);
    if (steadfastReturnStatus(shipment?.returnStatus)) {
      throw new ConflictError("Record this courier return from Orders & Delivery after Steadfast confirms receipt.");
    }
  }

  const allItems = await tx
    .select({ id: saleItems.id, lineTotal: saleItems.lineTotal, quantity: saleItems.quantity })
    .from(saleItems)
    .where(and(eq(saleItems.saleId, saleId), eq(saleItems.businessId, businessId)))
    .orderBy(asc(saleItems.id));
  const totalLineBase = allItems.reduce(
    (sum, row) => sum + Number(row.lineTotal),
    0,
  );
  const saleTotal = Number(sale.finalTotal);
  // Keep shipping out of partial line values when the accepted order
  // defers it. The last returned unit clears shipping and rounding together.
  const itemPool = sale.refundDeliveryOnFullReturn
    ? Math.max(0, roundMoney(saleTotal - Number(sale.deliveryFee ?? 0)))
    : saleTotal;
  const effectiveByItemId = new Map<number, number>();
  for (const item of allItems) {
    const value = totalLineBase > 0 ? roundMoney(itemPool * Number(item.lineTotal) / totalLineBase) : 0;
    effectiveByItemId.set(item.id, value);
  }
  // F1 fix (Bundle & Combo Phase 5): composite lines consumed their
  // COMPONENTS' stock rows at sale time (the parent is unstocked) — the
  // BOM map drives symmetric component restores on refund/void below.
  const bomByVariant = await getBomsForVariants(
    businessId,
    items.map((i) => i.variantId),
  );
  // Per-line partial returns (UOM Phase 5): a ledger of previously
  // returned quantities per sale item replaces the once-only guard.
  const priorReturnedRows = await tx
    .select({
      saleItemId: saleRefundItems.saleItemId,
      returned: sql<string>`COALESCE(SUM(${saleRefundItems.quantity}), 0)`,
      value: sql<number>`COALESCE(SUM(${saleRefundItems.refundTotal}), 0)::float8`,
    })
    .from(saleRefundItems)
    .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
    .where(
      and(eq(saleRefunds.saleId, saleId), eq(saleRefunds.businessId, businessId)),
    )
    .groupBy(saleRefundItems.saleItemId);
  const returnedByItem = new Map<number, number>(
    priorReturnedRows.flatMap((row) =>
      row.saleItemId === null ? [] : [[row.saleItemId, Number(row.returned)] as const],
    ),
  );
  const refundedByItem = new Map(priorReturnedRows.map((row) => [row.saleItemId, row.value]));
  const requestedQuantityByItemId = new Map<number, number>();
  if (options.quantities) {
    const wantedIds = new Set(items.map((i) => i.id));
    for (const entry of options.quantities) {
      if (!effectiveByItemId.has(entry.saleItemId) || (entry.quantity > 0 && !wantedIds.has(entry.saleItemId))) {
        throw new BadRequestError("A requested item is not returnable on this sale.");
      }
      if (requestedQuantityByItemId.has(entry.saleItemId)) {
        throw new BadRequestError(
          "Duplicate quantity entries for the same sale item are not allowed.",
        );
      }
      requestedQuantityByItemId.set(entry.saleItemId, entry.quantity);
    }
  }
  const requestedByItem = new Map<number, number>();
  for (const item of items) {
    const remaining = Math.max(0, item.quantity - (returnedByItem.get(item.id) ?? 0));
    const requested = options.quantities ? requestedQuantityByItemId.get(item.id) ?? 0 : remaining;
    // Fractional returns are legal for sold-by-weight lines (P0 fix): the
    // sale schema caps inputs at 3 decimals; here only positivity and the
    // remaining-quantity guard apply. Serial lines stay effectively whole —
    // the partial-serial selection below demands exactly one serial per
    // returned unit.
    if (!Number.isFinite(requested) || requested < 0) {
      throw new BadRequestError(
        `Invalid return quantity for sale item ${item.id}.`,
      );
    }
    // E3-010: 0 = explicitly SKIP this line — the FE's partial multi-line
    // selection sends one atomic refunds_all request with a quantity for
    // EVERY refundable line (chosen qty, or 0 to leave it). Absent entries
    // still default to the full remaining.
    if (requested === 0) continue;
    if (requested > remaining + 1e-9) {
      throw new ConflictError(
        `Cannot return ${requested} of sale item ${item.id}; only ${Math.max(remaining, 0)} unit(s) remain returnable.`,
      );
    }
    requestedByItem.set(item.id, requested);
  }
  if (requestedByItem.size === 0) {
    throw new BadRequestError("Select at least one line to return.");
  }
  const serialsByItem = new Map<number, number[]>();
  for (const selection of options.serialIds ?? []) {
    if (!requestedByItem.has(selection.saleItemId) || serialsByItem.has(selection.saleItemId) ||
        new Set(selection.serialIds).size !== selection.serialIds.length) {
      throw new BadRequestError("Serial selections must refer to a selected return line and cannot contain duplicates.");
    }
    serialsByItem.set(selection.saleItemId, selection.serialIds);
  }

  // Never refund more than the sale is worth in total (defense in depth —
  // the per-item double-refund guard already blocks the common path).
  const [priorRefunds] = await tx
    .select({
      total: sql<string>`COALESCE(SUM(${saleRefunds.refundTotal}), 0)`,
    })
    .from(saleRefunds)
    .where(
      and(eq(saleRefunds.saleId, saleId), eq(saleRefunds.businessId, businessId)),
    );
  const dueBack = Math.max(0, roundMoney(saleTotal - Number(priorRefunds?.total ?? 0)));
  let remainingValue = Math.max(0, roundMoney(itemPool - Number(priorRefunds?.total ?? 0)));
  const refundByItem = new Map<number, number>();
  let refundTotal = 0;
  for (const item of items) {
    const requested = requestedByItem.get(item.id);
    if (!requested) continue;
    const returnedAfter = (returnedByItem.get(item.id) ?? 0) + requested;
    const cumulativeValue = roundMoney((effectiveByItemId.get(item.id) ?? 0) * returnedAfter / item.quantity);
    const amount = Math.min(remainingValue, Math.max(0, roundMoney(cumulativeValue - (refundedByItem.get(item.id) ?? 0))));
    remainingValue = roundMoney(remainingValue - amount);
    refundTotal = roundMoney(refundTotal + amount);
    refundByItem.set(item.id, amount);
  }
  // Preserve established line pricing for partial returns. The final full
  // return clears any invoice rounding remainder on a returned priced line.
  remainingValue = roundMoney(dueBack - refundTotal);
  if (remainingValue > 0 && allItems.every(({ id, quantity }) =>
    (returnedByItem.get(id) ?? 0) + (requestedByItem.get(id) ?? 0) + 1e-9 >= quantity)) {
    const pricedLine = items.find(({ id }) => refundByItem.has(id) && (effectiveByItemId.get(id) ?? 0) > 0) ?? items.find(item => refundByItem.has(item.id));
    if (pricedLine) {
      refundByItem.set(pricedLine.id, roundMoney((refundByItem.get(pricedLine.id) ?? 0) + remainingValue));
      refundTotal = roundMoney(refundTotal + remainingValue);
    }
  }
  const receivableReduction = roundMoney(Math.min(Math.max(0, Number(sale.dueAmount ?? 0)), refundTotal));
  const payoutAmount = roundMoney(refundTotal - receivableReduction);
  if (payoutAmount > 0 && options.refundMethod === "store_credit" && sale.customerId === null) {
    throw new BadRequestError("Store credit refunds require the sale to have a customer.");
  }
  return { sale, reason, bomByVariant, requestedByItem, serialsByItem, returnedByItem,
    priorRefunds, refundByItem, refundTotal, receivableReduction, payoutAmount };
}

async function applySaleRefund(
  tx: DbTransaction,
  businessId: number,
  saleId: number,
  items: (typeof saleItems.$inferSelect)[],
  options: SaleRefundRequest,
  context: Parameters<typeof calculateSaleRefund>[5] = {},
) {
  const { steadfast, request, exchange } = context;
  const { sale, reason, bomByVariant, requestedByItem, serialsByItem, returnedByItem,
    priorRefunds, refundByItem, refundTotal, receivableReduction, payoutAmount } =
    await calculateSaleRefund(tx, businessId, saleId, items, options, context);
  const method = !exchange && payoutAmount > 0 ? options.refundMethod ?? "cash" : null;
  let approvalId: number | null = null;
  if (!exchange) {
    const policyRequiresApproval = await refundPolicyRequiresApproval(tx, {
      businessId, saleId, createdAt: sale.createdAt, refundTotal, payoutAmount, method, notes: options.notes,
    });
    const refundReviewKey = policyRequiresApproval
      ? createHmac("sha256", env.jwtSecret).update("sales-refund-policy:").update(canonicalJson({
        businessId, saleId, locationId: sale.locationId, method, refundTotal, payoutAmount, receivableReduction,
        items: [...requestedByItem].sort(([a], [b]) => a - b), serials: [...serialsByItem].sort(([a], [b]) => a - b),
        disposition: options.disposition, reason, requestKey: request?.requestKey, consignmentId: steadfast?.consignmentId,
      })).digest("hex")
      : undefined;
    approvalId = await authorizeRefund(
      tx, businessId, saleId, sale.locationId, context.actorUserId ?? null, options.approvalToken,
      context.nativeApproval ? undefined : refundReviewKey ? { refundReviewKey } : undefined,
      !!context.nativeApproval || policyRequiresApproval, refundReviewKey,
    );
  }
  if (method === "cash") await assertCashTenderAvailable(tx, businessId, saleId, payoutAmount);
  const payoutLegs: RefundLeg[] = method === "original_tenders"
    ? await planOriginalTenderRefund(tx, businessId, saleId, payoutAmount)
    : method === "original_payment"
      ? [await requireRefundCapture(tx, businessId, saleId, payoutAmount)]
      : method ? [{ kind: method, amount: payoutAmount }] : [];
  const storeCredit = roundMoney(payoutLegs.filter((leg) => leg.kind === "store_credit").reduce((sum, leg) => sum + leg.amount, 0));
  if (storeCredit > 0 && sale.customerId === null) throw new BadRequestError("Store credit refunds require a customer.");

  const [refund] = await tx
    .insert(saleRefunds)
    .values({
      businessId,
      // The refund belongs to the sale's location — it must show up in
      // that location's ledgers, comparison and Z-report.
      locationId: sale.locationId,
      saleId,
      reason,
      status: options.disposition,
      ...(context.storePaidAt && {createdAt:context.storePaidAt}),
      refundTotal,
      refundMethod: method,
      receivableReduction,
      ...(request && {
        returnRequestKey: request.requestKey,
        returnPayloadHash: request.payloadHash,
      }),
      // provider_refund_id is filled after commit when the provider payout
      // succeeds; NULL until then (retryable — see the callers).
    })
    .returning({ id: saleRefunds.id });
  if (!refund) throw new NotFoundError("Could not create refund record");
  if (!exchange) {
    await recordRefundAllocations(tx, {
      businessId, refundId: refund.id, locationId: sale.locationId, actorUserId: context.actorUserId ?? null,
    }, [
      ...(receivableReduction > 0 ? [{ kind: "receivable" as const, amount: receivableReduction }] : []),
      ...payoutLegs,
    ]);
  }

  // Store credit settlement: the refund value becomes spendable customer
  // balance, recorded transactionally in the ledger (balances reconcile by
  // construction). Exchanges net out against replacement value upstream.
  // P3 Phase 1 (F4): refund-granted credit follows the business's expiry
  // policy — months from the pos_settings policy stamped on the grant row
  // (NULL policy = never expires, today's behavior).
  if (storeCredit > 0) {
    const expiryMonths = await getStoreCreditExpiryMonths(businessId);
    const expiresAt =
      expiryMonths != null
        ? (() => {
            const d = new Date();
            d.setMonth(d.getMonth() + expiryMonths);
            return d;
          })()
        : null;
    await grantStoreCreditInTx(tx, {
      businessId,
      customerId: sale.customerId!,
      amount: storeCredit,
      sourceType: "refund",
      sourceId: refund.id,
      note: `Refund credit (sale #${saleId})`,
      expiresAt,
    });
  }

  // Loyalty clawback: points earned on refunded value are reversed
  // transactionally (Module 7). The balance may go negative when points
  // were already spent — recorded honestly; redemption cannot overdraw.
  if (sale.customerId !== null) {
    await reverseLoyaltyPointsInTx(tx, {
      businessId,
      customerId: sale.customerId,
      refundedAmount: refundTotal,
      sourceId: saleId,
    });
    // Phase 2A: points REDEEMED on the refunded sale come back
    // proportionally (never expiring) — each refund restores at most once
    // because the sourceId is the refund id.
    await restoreRedeemedPointsInTx(tx, {
      businessId,
      customerId: sale.customerId,
      saleId,
      refundId: refund.id,
      refundTotal,
      saleFinalTotal: Number(sale.finalTotal ?? 0),
    });
  }

  const cumulativeReturned = new Map(returnedByItem);
  for (const [itemId, quantity] of requestedByItem) {
    cumulativeReturned.set(itemId, (returnedByItem.get(itemId) ?? 0) + quantity);
  }
  await reverseCommissionsForRefundInTx(tx, {
    businessId, saleId, refundId: refund.id,
    cumulativeRefundTotal: Number(priorRefunds?.total ?? 0) + refundTotal,
    saleFinalTotal: Number(sale.finalTotal ?? 0), returnedQuantities: cumulativeReturned,
  });

  // Value returned to inventory (Finance & Growth ledger hook input):
  // restocked units re-enter at their original blended cost_at_sale.
  let restockedCost = 0;
  for (const item of items) {
    const returnedQuantity = requestedByItem.get(item.id);
    if (!returnedQuantity) continue;
    const [variant] = await tx
      .select({
        productId: productVariants.productId,
        trackingType: products.trackingType,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          eq(productVariants.id, item.variantId),
          eq(productVariants.businessId, businessId),
        ),
      )
      .limit(1);
    if (!variant) {
      throw new NotFoundError(`Variant ${item.variantId} not found`);
    }

    const effectiveShare = refundByItem.get(item.id) ?? 0;
    await tx.insert(saleRefundItems).values({
      businessId,
      refundId: refund.id,
      saleItemId: item.id,
      productId: variant.productId,
      quantity: returnedQuantity,
      refundPrice: effectiveShare / returnedQuantity,
      refundTotal: effectiveShare,
    });

    const serialStatus =
      options.disposition === "restock"
        ? "in_stock"
        : options.disposition === "damaged"
          ? "damaged"
          : "returned";
    const partialReturn = returnedQuantity < Number(item.quantity);
    if (variant.trackingType !== "serial") {
      // Non-serial lines: the disposition applies to the returned units.
      await tx
        .update(serialNumbers)
        .set({ status: serialStatus })
        .where(
          and(
            eq(serialNumbers.saleItemId, item.id),
            eq(serialNumbers.businessId, businessId),
          ),
        );
    } else {
      const wanted = serialsByItem.get(item.id);
      if ((partialReturn || wanted !== undefined) && wanted?.length !== returnedQuantity) {
        throw new BadRequestError(
          `Select exactly ${returnedQuantity} serial number(s) for the return of sale item ${item.id}.`,
        );
      }
      const updated = await tx
        .update(serialNumbers)
        .set({ status: serialStatus })
        .where(
          and(
            wanted ? inArray(serialNumbers.id, wanted) : undefined,
            eq(serialNumbers.saleItemId, item.id),
            eq(serialNumbers.businessId, businessId),
            eq(serialNumbers.status, "sold"),
          ),
        )
        .returning({ id: serialNumbers.id });
      if (updated.length !== returnedQuantity) {
        throw new BadRequestError(
          `One or more serials were already returned or do not belong to sale item ${item.id}.`,
        );
      }
    }

    // Warranty coverage follows the return, unit-exactly (D2): serial
    // warranties void only for the serials that came back; quantity
    // warranties track returned units and void when exhausted.
    if (variant.trackingType === "serial") {
      const serialIdsForWarranty = partialReturn
        ? (options.serialIds
            ?.find((entry) => entry.saleItemId === item.id)
            ?.serialIds ?? [])
        : (
            await tx
              .select({ id: serialNumbers.id })
              .from(serialNumbers)
              .where(
                and(
                  eq(serialNumbers.saleItemId, item.id),
                  eq(serialNumbers.businessId, businessId),
                ),
              )
          ).map((row) => row.id);
      if (serialIdsForWarranty.length > 0) {
        await applyRefundWarrantyEffects(tx, {
          businessId,
          saleItemId: item.id,
          returnedQuantity,
          serialIds: serialIdsForWarranty,
          refundId: refund.id,
        });
      }
    } else {
      await applyRefundWarrantyEffects(tx, {
        businessId,
        saleItemId: item.id,
        returnedQuantity,
        serialIds: [],
        refundId: refund.id,
      });
    }

    if (options.disposition !== "restock") continue;
    restockedCost += Number(item.costAtSale) * returnedQuantity;

    // F1 fix: composite lines never decremented the parent — restoring the
    // parent's stock row here used to fabricate parent stock (and crash on
    // assemble-on-sale parents with no row) while component rows drifted.
    // Components are restored via the BOM below; the RETURN- fallback batch
    // on the parent variant stays value-only.
    const isComposite = bomByVariant.has(item.variantId);
    // Location the restock lands at: the found stock row's own location for
    // regular lines (the sale's own location — never another store's), the
    // sale's location for composites (no parent row to look up).
    let restockLocationId = sale.locationId;
    if (isComposite) {
      const components = bomByVariant.get(item.variantId)!;
      const share =
        Number(item.quantity) > 0
          ? returnedQuantity / Number(item.quantity)
          : 0;
      for (const component of components) {
        const required = roundMoney(
          Number(item.quantity) * component.quantity * (1 + component.wastePercent / 100),
        );
        const restoreQty = roundMoney(required * share);
        if (restoreQty <= 0) continue;
        await tx
          .update(inventoryStock)
          .set({
            quantity: sql`coalesce(${inventoryStock.quantity}, 0) + ${restoreQty}`,
          })
          .where(
            and(
              eq(inventoryStock.variantId, component.componentVariantId),
              eq(inventoryStock.businessId, businessId),
              // Restock the sale's own location — never another store's.
              ...(sale.locationId !== null
                ? [eq(inventoryStock.locationId, sale.locationId)]
                : []),
            ),
          );
      }
    } else {
      const [stock] = await tx
        .select()
        .from(inventoryStock)
        .where(
          and(
            eq(inventoryStock.variantId, item.variantId),
            eq(inventoryStock.businessId, businessId),
            // Returns restock the sale's own location — never another store's.
            ...(sale.locationId !== null
              ? [eq(inventoryStock.locationId, sale.locationId)]
              : []),
          ),
        )
        .for("update");
      if (!stock) {
        throw new NotFoundError(
          `No inventory record exists for variant ${item.variantId}`,
        );
      }
      restockLocationId = stock.locationId;

      await tx
        .update(inventoryStock)
        .set({
          quantity: sql`coalesce(${inventoryStock.quantity}, 0) + ${returnedQuantity}`,
        })
        .where(
          and(
            eq(inventoryStock.id, stock.id),
            eq(inventoryStock.businessId, businessId),
          ),
        );
    }

    // P3 Phase 2 (F.6): restore the ORIGINAL batches the sale consumed
    // (sale_item_batch_consumptions provenance; serials carry their own
    // original batchId) instead of fabricating a RETURN- batch. A partial
    // return must put stock back where it came from, and Phase 3 void will
    // replay the same provenance. The RETURN- batch survives ONLY as the
    // fallback when provenance is incomplete (legacy rows, a batch row that
    // no longer exists) — the refund never fails on incomplete provenance.
    //
    // Across MULTIPLE partial refunds the allocation must respect what
    // earlier refunds already restored per batch (prior 'return' movements
    // of this sale), otherwise the largest lot would absorb every refund.
    const restoredBatches: { batchId: number; quantity: number }[] = [];
    let fallbackQuantity = 0;
    let fallbackBatchId: number | null = null;
    let orphanSerialIds: number[] = [];

    const consumptionRows = await tx
      .select({
        batchId: saleItemBatchConsumptions.batchId,
        quantity: saleItemBatchConsumptions.quantity,
      })
      .from(saleItemBatchConsumptions)
      .where(eq(saleItemBatchConsumptions.saleItemId, item.id));
    const thisSaleRefundIds = (
      await tx
        .select({ id: saleRefunds.id })
        .from(saleRefunds)
        .where(and(eq(saleRefunds.saleId, saleId), eq(saleRefunds.businessId, businessId)))
    ).map((r) => r.id);
    const priorRestored = new Map<number, number>();
    if (thisSaleRefundIds.length > 0 && consumptionRows.length > 0) {
      const rows = await tx
        .select({
          batchId: inventoryMovements.batchId,
          qty: sql<string>`COALESCE(SUM(${inventoryMovements.quantity}), 0)`,
        })
        .from(inventoryMovements)
        .where(
          and(
            eq(inventoryMovements.businessId, businessId),
            eq(inventoryMovements.movementType, "return"),
            eq(inventoryMovements.referenceType, "sale_refund"),
            inArray(inventoryMovements.referenceId, thisSaleRefundIds),
            inArray(
              inventoryMovements.batchId,
              consumptionRows.map((r) => r.batchId),
            ),
          ),
        )
        .groupBy(inventoryMovements.batchId);
      for (const row of rows) {
        if (row.batchId != null) priorRestored.set(row.batchId, Number(row.qty));
      }
    }
    // Units of each consumed lot still out with the customer.
    const remainingOut = new Map<number, number>();
    for (const row of consumptionRows) {
      const prior = priorRestored.get(row.batchId) ?? 0;
      remainingOut.set(
        row.batchId,
        Math.max(0, roundMoney(Number(row.quantity) - prior)),
      );
    }

    if (variant.trackingType === "serial") {
      // Serial rows keep the batch they were sold from (consumeSerials never
      // clears batchId) — group the RETURNED serials by it and give each
      // batch its units back, capped by what is still out per batch (an
      // already-returned serial of this line must not restore twice). No
      // RETURN- re-pointing for healthy provenance.
      const returnedSerials = await tx
        .select({ id: serialNumbers.id, batchId: serialNumbers.batchId })
        .from(serialNumbers)
        .where(
          and(
            eq(serialNumbers.saleItemId, item.id),
            eq(serialNumbers.businessId, businessId),
            partialReturn && options.serialIds
              ? inArray(
                  serialNumbers.id,
                  options.serialIds.find((e) => e.saleItemId === item.id)
                    ?.serialIds ?? [],
                )
              : undefined,
          ),
        );
      const perBatch = new Map<number, number>();
      for (const serial of returnedSerials) {
        if (serial.batchId == null) {
          orphanSerialIds.push(serial.id);
          continue;
        }
        perBatch.set(serial.batchId, (perBatch.get(serial.batchId) ?? 0) + 1);
      }
      for (const [batchId, rawQty] of perBatch) {
        const capped = Math.min(
          rawQty,
          remainingOut.get(batchId) ?? 0,
        );
        if (capped <= 0) continue;
        await tx
          .update(inventoryBatches)
          .set({
            quantityRemaining: sql`${inventoryBatches.quantityRemaining} + ${capped}`,
          })
          .where(
            and(
              eq(inventoryBatches.id, batchId),
              eq(inventoryBatches.businessId, businessId),
            ),
          );
        restoredBatches.push({ batchId, quantity: capped });
        fallbackQuantity = roundMoney(fallbackQuantity + (rawQty - capped));
      }
      fallbackQuantity = roundMoney(fallbackQuantity + orphanSerialIds.length);
    } else {
      // Allocate across the lots with the most units still out first
      // (deterministic, history-aware). Batches that no longer exist fall
      // back to the RETURN- batch.
      const orderedRows = [...consumptionRows]
        .map((r) => ({ ...r, out: remainingOut.get(r.batchId) ?? 0 }))
        .sort((a, b) => b.out - a.out || a.batchId - b.batchId);
      let unallocated = returnedQuantity;
      const allocations: { batchId: number; quantity: number }[] = [];
      for (const row of orderedRows) {
        if (unallocated <= 0) break;
        if (row.out <= 0) continue;
        const take = Math.min(row.out, unallocated);
        allocations.push({ batchId: row.batchId, quantity: take });
        unallocated = roundMoney(unallocated - take);
      }
      const existingBatches =
        allocations.length > 0
          ? await tx
              .select({ id: inventoryBatches.id })
              .from(inventoryBatches)
              .where(
                and(
                  eq(inventoryBatches.businessId, businessId),
                  inArray(
                    inventoryBatches.id,
                    allocations.map((a) => a.batchId),
                  ),
                ),
              )
              .for("update")
          : [];
      for (const alloc of allocations) {
        const batch = existingBatches.find((b) => b.id === alloc.batchId);
        if (!batch) {
          fallbackQuantity = roundMoney(fallbackQuantity + alloc.quantity);
          continue;
        }
        await tx
          .update(inventoryBatches)
          .set({
            quantityRemaining: sql`${inventoryBatches.quantityRemaining} + ${alloc.quantity}`,
          })
          .where(
            and(
              eq(inventoryBatches.id, alloc.batchId),
              eq(inventoryBatches.businessId, businessId),
            ),
          );
        restoredBatches.push(alloc);
      }
      fallbackQuantity = roundMoney(fallbackQuantity + unallocated);
    }

    if (fallbackQuantity > 0.0000001) {
      const [returnBatch] = await tx
        .insert(inventoryBatches)
        .values({
          businessId,
          variantId: item.variantId,
          locationId: restockLocationId,
          batchNumber: `RETURN-${refund.id}-${item.id}`,
          purchasePrice: item.costAtSale,
          quantityReceived: fallbackQuantity,
          quantityRemaining: fallbackQuantity,
        })
        .returning({ id: inventoryBatches.id });
      fallbackBatchId = returnBatch?.id ?? null;
      if (fallbackBatchId !== null) {
        restoredBatches.push({ batchId: fallbackBatchId, quantity: fallbackQuantity });
      }
      if (variant.trackingType === "serial" && fallbackBatchId !== null) {
        // Fallback only: orphaned serials (null batchId provenance) re-point
        // to the RETURN- batch. Healthy serials keep their original batch.
        if (orphanSerialIds.length > 0) {
          await tx
            .update(serialNumbers)
            .set({ batchId: fallbackBatchId })
            .where(inArray(serialNumbers.id, orphanSerialIds));
        }
      }
    }

    // Movements ledger: one row per restored batch (reconciliation reads
    // per-batch quantities; the ACTUAL restored amount — a partial return
    // of 2 of 12 must not log a 12-unit movement).
    for (const restored of restoredBatches) {
      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: item.variantId,
        locationId: restockLocationId,
        batchId: restored.batchId,
        movementType: "return",
        quantity: restored.quantity,
        referenceType: "sale_refund",
        referenceId: refund.id,
      });
    }
  }

  if (receivableReduction > 0) {
    const newDue = roundMoney(Number(sale.dueAmount) - receivableReduction);
    await tx
      .update(sales)
      .set({
        dueAmount: newDue,
        paymentStatus: newDue === 0 ? "paid" : sale.paymentStatus,
      })
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
  }

  const allSaleItems = await tx
    .select({ id: saleItems.id, quantity: saleItems.quantity })
    .from(saleItems)
    .where(
      and(
        eq(saleItems.saleId, saleId),
        eq(saleItems.businessId, businessId),
      ),
    )
    .for("update");
  const returnedAgg = await tx
    .select({
      saleItemId: saleRefundItems.saleItemId,
      returned: sql<string>`COALESCE(SUM(${saleRefundItems.quantity}), 0)`,
    })
    .from(saleRefundItems)
    .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
    .where(
      and(
        eq(saleRefunds.saleId, saleId),
        eq(saleRefunds.businessId, businessId),
      ),
    )
    .groupBy(saleRefundItems.saleItemId);
  const returnedByItemAll = new Map<number, number>(
    returnedAgg.flatMap((row) =>
      row.saleItemId === null ? [] : [[row.saleItemId, Number(row.returned)] as const],
    ),
  );
  const quantitiesByItem = new Map(
    allSaleItems.map((row) => [row.id, Number(row.quantity)]),
  );
  if (
    allSaleItems.length > 0 &&
    allSaleItems.every(
      (saleItem) =>
        (returnedByItemAll.get(saleItem.id) ?? 0) + 1e-9 >=
        (quantitiesByItem.get(saleItem.id) ?? 0),
    )
  ) {
    await tx
      .update(sales)
      .set({ status: "refunded" })
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
    // Full return = every unit came back → void every remaining warranty of
    // the sale (D2). History (claims/events) is preserved; only coverage
    // ends.
    await voidWarrantiesForSale(tx, { businessId, saleId, refundId: refund.id });
  }
  await releaseEligibleInvoiceCommissionInTx(tx, businessId, saleId);

  // Online orders: mirror the return on the fulfillment workflow (module
  // two §6.8). Money-side truth stays in sale_refunds; POS sales keep their
  // fulfillment state untouched. Forward-only — a returned order can never
  // regress, so an order cannot be returned again in full.
  const [refundSale] = await tx
    .select({
      channel: sales.channel,
      counterDelivery: sales.counterDelivery,
      fulfillmentStatus: sales.fulfillmentStatus,
    })
    .from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .limit(1);
  if (refundSale && (refundSale.channel !== "pos" || refundSale.counterDelivery)) {
    const current = refundSale.fulfillmentStatus;
    if (current !== "returned") {
      const fullyReturned =
        allSaleItems.length > 0 &&
        allSaleItems.every(
          (saleItem) =>
            (returnedByItemAll.get(saleItem.id) ?? 0) + 1e-9 >=
            (quantitiesByItem.get(saleItem.id) ?? 0),
        );
      const nextReturnState = fullyReturned
        ? "returned"
        : "partially_returned";
      await tx
        .update(sales)
        .set({ fulfillmentStatus: nextReturnState })
        .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
      await recordOrderEventInTx(tx, {
        businessId,
        saleId,
        eventType: nextReturnState,
        previousStatus: current,
        newStatus: nextReturnState,
        actorType: "user",
        ...(steadfast && { actorUserId: steadfast.actorUserId }),
        note: steadfast ? "Inspected Steadfast return recorded" : `Refund recorded — ${refundTotal.toFixed(2)}`,
        metadata: { refundId: refund.id, refundTotal,
          ...(steadfast && { provider: "steadfast", consignmentId: steadfast.consignmentId, receivableReduction, payoutAmount }) },
      });
    }
  }

  return {
    refundId: refund.id,
    refundTotal,
    recordedRefundTotal: roundMoney(Number(priorRefunds?.total ?? 0) + refundTotal),
    receivableReduction,
    payoutAmount,
    method,
    payoutLegs,
    approvalId,
    restockedCost,
    locationId: sale.locationId,
  };
}

// The checkout was a debit under its sale UUID. A void is a separate
// credit under its event UUID, including when both reach one stock revision.
export async function voidHeldCashInTx(tx:DbTransaction,business:number,location:number,generation:number,
  sale:number,actor:number,origin:string,event:string,amount:number,shift:number,terminal:number|null,
  at:string,reason:string){
  const cloud=terminal===null;
  const ok=await tx.execute(sql`SELECT to_char(${at}::timestamptz AT TIME ZONE b.timezone,'YYYY-MM-DD') AS day
    FROM sales s JOIN businesses b ON b.id=s.business_id
    WHERE s.id=${sale} AND s.business_id=${business} AND s.location_id=${location}
      AND s.channel=${cloud?"offline":"pos"} AND s.customer_id IS NULL AND s.due_amount=0 AND s.final_total=${amount}
      AND (SELECT sum(amount) FROM sale_payments WHERE business_id=s.business_id AND sale_id=s.id
        AND payment_method='cash')=s.final_total FOR UPDATE OF s`);
  if(!ok.rowCount) throw new ConflictError("Check the cash receipt before voiding.");
  await tx.execute(sql`SELECT set_config('ezpos.cash_origin',${origin},true),set_config('ezpos.sale_uuid',${event},true)`);
  await cancelInTx(tx,business,sale,location,actor,{reason},terminal,{cloud,origin,event,at,day:String(ok.rows[0]!.day)});
  if(!cloud){
    const result=await tx.execute(sql`SELECT FROM register_transactions WHERE business_id=${business}
      AND session_id=${shift} AND user_id=${actor} AND reference_type='sale_cancel'
      AND reference_id=${sale} AND type='cash_out' AND amount=${amount}`);
    if(result.rowCount!==1) throw new ConflictError("Check the original drawer before voiding.");
  }
  const effects=await tx.execute(sql`WITH expected AS (
      SELECT (i->>'variant')::int variant,-sum((i->>'delta')::numeric) qty
      FROM accepted_receipts r CROSS JOIN LATERAL jsonb_array_elements(r.facts->'inventory') i
      WHERE r.business_id=${business} AND r.origin_uuid=${origin} GROUP BY 1),
    restored AS (SELECT variant_id variant,sum(delta) actual FROM stock_effects
      WHERE business_id=${business} AND location_id=${location} AND sale_uuid=${event} GROUP BY 1)
    SELECT variant,qty,actual FROM expected FULL JOIN restored USING(variant) ORDER BY variant`);
  for(const row of effects.rows){
    if(!(Number(row.qty)>0) || Number(row.qty)!==Number(row.actual))
      throw new ConflictError("The void does not match the original stock movements.");
    const budget=await tx.execute(sql`UPDATE store_budget SET remaining=remaining+${row.qty}::numeric
      WHERE business_id=${business} AND location_id=${location} AND generation=${generation} AND variant_id=${row.variant}`);
    if(budget.rowCount!==1) throw new ConflictError("Store stock authority changed.");
    if(cloud){
      const reserved=await tx.execute(sql`UPDATE inventory_stock SET reserved_quantity=coalesce(reserved_quantity,0)+${row.qty}::numeric
        WHERE business_id=${business} AND location_id=${location} AND variant_id=${row.variant}`);
      if(reserved.rowCount!==1) throw new ConflictError("Check the restored stock reservation.");
    }
  }
}

// Both receipts use the normal return engine. Only the store can debit
// a drawer. The cloud records the financial effect of that same payout.
export async function postHeldCashInTx(tx:DbTransaction,businessId:number,locationId:number,
  saleId:number,actorUserId:number,origin:string,eventId:string,reason:"damaged"|"wrong_item"|"customer_request",
  amount:number,shift:number,terminal:number|null,paidAt:string,original=amount,
  detail?:{line:number;quantity:number}) {
  const ok=await tx.execute(sql`SELECT 1 FROM sales s WHERE s.business_id=${businessId} AND s.id=${saleId}
    AND s.location_id=${locationId} AND s.status='completed' AND s.customer_id IS NULL
    AND s.final_total=${original} AND s.due_amount=0 AND s.channel=${terminal===null ? "offline" : "pos"}
    AND NOT EXISTS(SELECT FROM sale_refunds WHERE business_id=s.business_id AND sale_id=s.id) FOR UPDATE`);
  if(!ok.rowCount) throw new ConflictError("Only an unchanged paid cash receipt can be returned here.");
  const items=await tx.select().from(saleItems).where(and(eq(saleItems.businessId,businessId),
    eq(saleItems.saleId,saleId))).orderBy(saleItems.id).for("update");
  const options:SaleRefundRequest={reason,disposition:"inspection",refundMethod:"cash",idempotencyKey:eventId};
  if(detail){
    const item=items[detail.line-1];
    if(!item || detail.quantity>item.quantity || amount>=original)
      throw new ConflictError("Check the line, quantity and partial amount.");
    options.quantities=items.map(i=>({saleItemId:i.id,quantity:i.id===item.id ? detail.quantity : 0}));
  }
  await tx.execute(sql`SELECT set_config('ezpos.cash_origin',${origin},true)`);
  const result=await applySaleRefund(tx,businessId,saleId,items,options,
    {actorUserId,request:refundRequestIdentity(options)!,storePaidAt:new Date(paidAt)});
  const {refundId,refundTotal,payoutAmount,receivableReduction,method,payoutLegs,restockedCost}=result;
  if(refundTotal!==amount || payoutAmount!==amount || receivableReduction!==0 || method!=="cash" ||
      payoutLegs.length!==1 || payoutLegs[0]?.kind!=="cash" || payoutLegs[0].amount!==amount || restockedCost!==0)
    throw new ConflictError("Cash return does not balance. Check the receipt.");
  if(terminal!==null) {
    await recordCashRefundInTx(tx,businessId,actorUserId,locationId,amount,refundId,terminal);
    const drawer=await tx.execute(sql`SELECT 1 FROM register_transactions WHERE business_id=${businessId}
      AND session_id=${shift} AND user_id=${actorUserId} AND type='cash_refund' AND reference_type='sale_refund'
      AND reference_id=${refundId} AND amount=${amount}`);
    if(drawer.rowCount!==1) throw new ConflictError("Check the original drawer and open shift.");
  }
  const postedDay=await tx.execute(sql`SELECT to_char(${paidAt}::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS day
    FROM businesses WHERE id=${businessId}`);
  await postRefundLedgerEntry(tx,{businessId,saleId,refundId,refundTotal,cashOut:amount,receivableReduction,
    entryDate:String(postedDay.rows[0]!.day),
    nonCashMethod:method,payoutLegs,restockedCost,locationId,actorUserId});
  await recordAuditInTx(tx,{businessId,locationId,actorUserId,action:"sale.store_cash_return",
    entityType:"sale",entityId:saleId,metadata:{origin,eventId,shift,terminal,refundId,amount,reason,disposition:"inspection"}});
  return refundId;
}

export async function createSingleRefund(
  businessId: number,
  id: number,
  options: SaleRefundRequest,
  actorUserId: number | null = null,
  allowedLocationIds?: number[] | null,
  terminalId: number | null = null,
) {
  const result = await db.transaction(async (tx) => {
    const [saleItem] = await tx
      .select()
      .from(saleItems)
      .where(
        and(eq(saleItems.id, id), eq(saleItems.businessId, businessId)),
      )
      .limit(1);
    if (!saleItem) throw new NotFoundError("Sale item not found");

    const [sale] = await tx
      .select({ id: sales.id, status: sales.status, locationId: sales.locationId })
      .from(sales)
      .where(
        and(eq(sales.id, saleItem.saleId), eq(sales.businessId, businessId)),
      )
      .for("update");
    if (!sale) throw new NotFoundError("Sale not found");
    assertLocationInScope(sale.locationId, allowedLocationIds);
    const request = refundRequestIdentity(options, id);
    const replay = await findRefundReplay(tx, businessId, sale.id, request);
    if (replay) return { ...replay, saleItemSaleId: sale.id };
    if (sale.status !== "completed") {
      throw new ConflictError("Only completed sales can be returned");
    }
    // Fully-returned lines are rejected inside applySaleRefund's returned
    // ledger (partial returns may still refund the remainder).
    const { refundId, refundTotal, recordedRefundTotal, restockedCost, locationId: refundLocationId, payoutAmount, receivableReduction, method, payoutLegs, approvalId } =
      await applySaleRefund(tx, businessId, saleItem.saleId, [saleItem], options, { actorUserId, ...(request && { request }) });
    const cashOut = roundMoney(payoutLegs.filter((leg) => leg.kind === "cash").reduce((sum, leg) => sum + leg.amount, 0));
    if (cashOut > 0) {
      if (actorUserId !== null && refundLocationId !== null && await getRequireOpenDrawer(businessId, tx)) {
        await assertOpenDrawerForCashInTx(tx, businessId, actorUserId, refundLocationId, terminalId);
      }
      await recordCashRefundInTx(
        tx,
        businessId,
        actorUserId,
        refundLocationId,
        cashOut,
        refundId,
        terminalId,
      );
    }
    // Finance & Growth: post the refund to the ledger (no-op before
    // activation; idempotent per refund).
    await postRefundLedgerEntry(tx, {
      businessId,
      saleId: saleItem.saleId,
      refundId,
      refundTotal,
      cashOut,
      receivableReduction,
      nonCashMethod: method,
      payoutLegs,
      restockedCost,
      locationId: refundLocationId,
      actorUserId,
    });
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.refund_item",
      approvalId,
      entityType: "sale",
      entityId: saleItem.saleId,
      locationId: refundLocationId,
      metadata: {
        refundId,
        refundTotal,
        saleItemId: saleItem.id,
        reason: options.reason,
        disposition: options.disposition,
        refundMethod: method,
        receivableReduction,
        payoutAmount,
      },
    });
    return {
      message: "Refund created successfully",
      refundId,
      refundTotal,
      recordedRefundTotal,
      payoutAmount,
      receivableReduction,
      saleItemSaleId: saleItem.saleId,
    };
  });

  if ("replayed" in result) return { ...result, providerPayout: await getRefundPayoutStatus(businessId, result.refundId) ?? result.providerPayout };
  const providerPayout = await getRefundPayoutStatus(businessId, result.refundId, true);
  await pushRefundStatusAfterCommit(businessId, result.saleItemSaleId, result.recordedRefundTotal);
  return { ...result, providerPayout };
}

export async function createMultipleRefunds(
  businessId: number,
  id: number,
  options: SaleRefundRequest,
  actorUserId: number | null = null,
  steadfast?: SteadfastReturnContext,
  allowedLocationIds?: number[] | null,
  terminalId: number | null = null,
  offline?: { lock(tx: DbTransaction): Promise<void>; commit(tx: DbTransaction, refundId: number): Promise<void> },
  native?: TradeOperation,
) {
  const result = await db.transaction(async (tx) => {
    await native?.lock(tx);
    await offline?.lock(tx);
    const [sale] = await tx
      .select({
        id: sales.id, status: sales.status, channel: sales.channel,
        counterDelivery: sales.counterDelivery, locationId: sales.locationId,
      })
      .from(sales)
      .where(and(eq(sales.id, id), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError("Sale not found");
    assertLocationInScope(sale.locationId, allowedLocationIds);
    let request = refundRequestIdentity(options);
    let receivedReturn: ReceivedSteadfastReturn | undefined;
    if (steadfast) {
      if (!isFulfillmentOrder(sale)) throw new NotFoundError("Delivery order not found.");
      if (sale.locationId !== steadfast.locationId) throw new ForbiddenError("Switch to the order's location to record the return.");
      const { approvalToken: _approval, ...returnPayload } = options;
      const payloadHash = sha256OfJson(returnPayload);
      request = { requestKey: steadfast.requestKey, payloadHash };
      const replay = await findRefundReplay(tx, businessId, id, request);
      if (replay) return replay;
      const [shipment] = await tx.select({
        provider: saleShipments.courierProvider, booking: saleShipments.courierBookingState,
        consignmentId: saleShipments.courierConsignmentId, returnStatus: saleShipments.courierReturnStatus,
      }).from(saleShipments).where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, id))).for("update");
      if (shipment?.provider !== "steadfast" || shipment.booking !== "booked" || !shipment.consignmentId
        || !steadfastReturnStatus(shipment.returnStatus)?.endsWith("_received")) {
        throw new ConflictError("Wait for Steadfast to confirm the parcel was returned before recording the inspection.");
      }
      receivedReturn = { ...steadfast, payloadHash, consignmentId: shipment.consignmentId };
    } else {
      const replay = await findRefundReplay(tx, businessId, id, request);
      if (replay) return replay;
    }
    if (sale.status !== "completed") {
      throw new ConflictError("Only completed sales can be returned");
    }

    const items = await tx
      .select()
      .from(saleItems)
      .where(
        and(eq(saleItems.saleId, id), eq(saleItems.businessId, businessId)),
      )
      .for("update");
    if (items.length === 0) throw new NotFoundError("Sale items not found");

    // Returnable = received − previously returned (per line). Fully
    // returned lines drop out; partially returned lines refund the rest.
    const alreadyReturned = await tx
      .select({
        saleItemId: saleRefundItems.saleItemId,
        returned: sql<string>`COALESCE(SUM(${saleRefundItems.quantity}), 0)`,
      })
      .from(saleRefundItems)
      .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
      .where(
        and(
          eq(saleRefundItems.businessId, businessId),
          eq(saleRefunds.saleId, id),
          inArray(
            saleRefundItems.saleItemId,
            items.map((item) => item.id),
          ),
        ),
      )
      .groupBy(saleRefundItems.saleItemId);
    const returnedBy = new Map<number, number>(
      alreadyReturned.flatMap((row) =>
        row.saleItemId === null ? [] : [[row.saleItemId, Number(row.returned)] as const],
      ),
    );
    let refundableItems = items.filter(
      (item) => item.quantity - (returnedBy.get(item.id) ?? 0) > 0,
    );
    if (refundableItems.length === 0) {
      throw new ConflictError("All items in this sale have already been returned");
    }
    if (receivedReturn) {
      const chosen = options.quantities?.filter(({ quantity }) => quantity > 0) ?? [];
      const ids = new Set(chosen.map(({ saleItemId }) => saleItemId));
      if (ids.size === 0 || ids.size !== chosen.length) {
        throw new BadRequestError("Enter the inspected quantity for each item being returned.");
      }
      refundableItems = refundableItems.filter(({ id: itemId }) => ids.has(itemId));
      if (refundableItems.length !== ids.size) throw new ConflictError("One or more inspected items are no longer returnable.");
    }

    const { refundId, refundTotal, recordedRefundTotal, restockedCost, locationId: refundLocationId, payoutAmount, receivableReduction, method, payoutLegs, approvalId } =
      await applySaleRefund(tx, businessId, id, refundableItems, options, {
        actorUserId,
        ...(request && { request }),
        ...(receivedReturn && { steadfast: receivedReturn }),
        nativeApproval: !!native,
      });
    const cashOut = roundMoney(payoutLegs.filter((leg) => leg.kind === "cash").reduce((sum, leg) => sum + leg.amount, 0));
    // Counter payout (see createSingleRefund): cash refunds leave the
    // drawer transactionally; original_payment/store_credit never do.
    if (cashOut > 0) {
      if (actorUserId !== null && refundLocationId !== null && await getRequireOpenDrawer(businessId, tx)) {
        await assertOpenDrawerForCashInTx(tx, businessId, actorUserId, refundLocationId, terminalId);
      }
      await recordCashRefundInTx(
        tx,
        businessId,
        actorUserId,
        refundLocationId,
        cashOut,
        refundId,
        terminalId,
      );
    }
    // Finance & Growth: post the refund to the ledger (see createSingleRefund).
    await postRefundLedgerEntry(tx, {
      businessId,
      saleId: id,
      refundId,
      refundTotal,
      cashOut,
      receivableReduction,
      nonCashMethod: method,
      payoutLegs,
      restockedCost,
      locationId: refundLocationId,
      actorUserId,
    });
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: receivedReturn ? "order.steadfast_return_recorded" : "sale.refund_sale",
      approvalId,
      entityType: "sale",
      entityId: id,
      locationId: refundLocationId,
      metadata: {
        refundId,
        refundTotal,
        itemCount: refundableItems.length,
        reason: options.reason,
        disposition: options.disposition,
        refundMethod: method,
        receivableReduction,
        payoutAmount,
        ...(receivedReturn && { consignmentId: receivedReturn.consignmentId, quantities: options.quantities }),
      },
    });
    await offline?.commit(tx, refundId);
    if (native) {
      const amountFor = (kind: RefundLeg["kind"]) => roundMoney(payoutLegs.filter(leg => leg.kind === kind)
        .reduce((sum, leg) => sum + leg.amount, 0));
      const storeCredit = amountFor("store_credit");
      await native.commit(tx, { refundId, refundTotal, cashOut, receivableReduction,
        electronic: amountFor("electronic"), ...(storeCredit > 0 && { storeCredit }) });
    }
    return { message: "Refund created successfully", refundId, refundTotal, payoutAmount, receivableReduction, recordedRefundTotal };
  });

  if ("replayed" in result) return { ...result, providerPayout: await getRefundPayoutStatus(businessId, result.refundId) ?? result.providerPayout };
  const providerPayout = await getRefundPayoutStatus(businessId, result.refundId, true);
  await pushRefundStatusAfterCommit(businessId, id, result.recordedRefundTotal);
  if (steadfast) {
    publishRealtime(businessId, steadfast.locationId, { kind: "order.updated", saleId: id });
  }
  return { ...result, replayed: false as const, providerPayout };
}
export async function getDashboardSummary(
  businessId: number,
  period: DashboardPeriod = "today",
  staleDays = 60,
  staleLimit = 10,
  locationId?: ReportLocationScope,
) {
  const [
    salesOverview,
    top_sold_products_by_category,
    profitByCategory,
    topItemsByGross,
    productsSummary,
    salesSummary,
    salesActivity,
    paymentBreakdown,
    netProfit,
    invoiceDue,
    expensesSummary,
    purchasesSummary,
    return_summary,
    recentSalesSummary,
    lowStockSummary,
    staleStockSummary,
    topSellingProducts,
  ] = await Promise.all([
    getSalesOverview(businessId, period, locationId),
    getTopCategories(businessId, period, locationId),
    getProfitByCategory(businessId, period, locationId),
    getTopItemsByGross(businessId, period, locationId),
    getProductsSummary(businessId, locationId),
    getSalesSummary(businessId, period, locationId),
    getSalesActivity(businessId, period, locationId),
    getPaymentBreakdown(businessId, period, locationId),
    getNetProfit(businessId, period, locationId),
    getInvoiceDues(businessId, locationId),
    getExpensesSummary(businessId, period, locationId),
    getPurchasesSummary(businessId, period, locationId),
    getReturnSummary(businessId, period, locationId),
    getRecentSalesSummary(businessId, period, locationId),
    getLowStockSummary(businessId, locationId),
    getStaleStockSummary(businessId, staleDays, staleLimit, locationId),
    getTopSellingProducts(businessId, period, locationId),
  ]);
  return {
    salesOverview: salesOverview.rows,
    top_sold_products_by_category: top_sold_products_by_category.rows,
    profitByCategory: profitByCategory.rows,
    topItemsByGross: topItemsByGross.rows,
    productsSummary: productsSummary.rows,
    salesSummary: salesSummary.rows,
    salesActivity: salesActivity.rows,
    paymentBreakdown: paymentBreakdown.rows,
    netProfit: netProfit.rows,
    invoiceDue: invoiceDue.rows,
    expensesSummary: expensesSummary.rows,
    purchasesSummary: purchasesSummary.rows,
    return_summary: return_summary.rows,
    recentSalesSummary: recentSalesSummary.rows,
    lowStockSummary: lowStockSummary.rows,
    staleStockSummary: staleStockSummary.rows,
    topSellingProducts: topSellingProducts.rows,
  };
}
// GET /variants/:variantId/serials
export async function getAvailableSerials(
  businessId: number,
  variantId: number,
) {
  const rows = await db
    .select({ serialNumber: serialNumbers.serialNumber })
    .from(serialNumbers)
    .where(
      and(
        eq(serialNumbers.variantId, variantId),
        eq(serialNumbers.businessId, businessId),
        eq(serialNumbers.status, "in_stock"),
      ),
    )
    .orderBy(asc(serialNumbers.id));
  return rows.map((r) => r.serialNumber);
}

/** Location-scoped, eligible layers in checkout allocation order. */
export async function getAvailableBatches(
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
  const rows = await getBatchSnapshots(businessId, locationId, [variantId]);
  return rows.map(({ variantId: _variant, ...row }) => row);
}

export async function getBatchSnapshots(businessId: number, locationId: number, variantIds: number[]) {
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

export async function updateAvailableSerial(
  businessId: number,
  variantId: number,
  currentSerial: string,
  serialNumber: string,
) {
  try {
    const [updated] = await db
      .update(serialNumbers)
      .set({ serialNumber })
      .where(
        and(
          eq(serialNumbers.variantId, variantId),
          eq(serialNumbers.businessId, businessId),
          eq(serialNumbers.serialNumber, currentSerial),
          eq(serialNumbers.status, "in_stock"),
        ),
      )
      .returning({ serialNumber: serialNumbers.serialNumber });

    if (!updated) {
      throw new NotFoundError("Available serial number not found");
    }

    return updated.serialNumber;
  } catch (err: unknown) {
    throw new ConflictError("Serial number is already in use");
  }
}

// ---------------------------------------------------------------------------
// Exchanges (Module 5). An exchange = refund of the returned items + a new
// replacement sale linked via sales.exchange_of_sale_id + settlement of the
// difference — all in ONE transaction, so stock, financials and the refund
// ledger can never drift apart.
// ---------------------------------------------------------------------------

export interface ExchangePayload {
  /** Installed exchanges bind the quoted basket to the original customer. */
  reviewedTotal?: number;
  customerId?: number | null;
  discount?: DiscountInput;
  couponCode?: string;
  websiteExchangeId?:string|undefined;
  /** Installed registers can specify stock units. Omitted quantities require an untouched line. */
  returns: { saleItemId: number; quantity?: number; serialIds?: number[] }[];
  charges?: {label:string;amount:number}[];
  replacements: {
    variantId: number;
    quantity: number;
    trackedPackSize?: number | undefined;
    priceOverride?: {unitPrice:number;reason:string} | undefined;
    batchId?: number | undefined;
    serialNumbers?: string[] | undefined;
    discount?: { type: "percentage" | "fixed"; value: number } | null | undefined;
    uomConversionId?: number | null | undefined;
  }[];
  /** Required when the replacement is worth more than the returned value. */
  additionalPayments?: {
    method: "cash" | "bangla_qr" | "card";
    amount: number;
    reference?: string | null | undefined;
    tendered?: number | null | undefined;
  }[] | undefined;
  /** How a surplus (returned value > replacement) goes back to the customer. */
  refundMethod?: "cash" | "original_payment" | undefined;
  reason: "customer_request" | "wrong_item" | "damaged" | "quality_issue" | "other";
  notes?: string | undefined;
  disposition: "restock" | "inspection" | "damaged";
  idempotencyKey?: string | undefined;
  approvalToken?: string | undefined;
  discountApprovalToken?: string | undefined;
  discountApprovalReason?: string | undefined;
}

export class ExchangeSettlementError extends BadRequestError {
  constructor(message: string, readonly difference: number) {
    super(message);
  }
}

// Like ExchangeSettlementError, unwind the transaction before any post-commit
// hooks. The read-only preview never mints or consumes a manager approval.
export class ExchangePreview {
  constructor(readonly result: {difference:number; returnTotal:number; replacementTotal:number}) {}
}

export async function createSaleExchange(
  businessId: number,
  saleId: number,
  actorUserId: number | null,
  payload: ExchangePayload,
  terminalId: number | null = null,
  allowedLocationIds?: number[] | null,
  native?: TradeOperation,
) {
  const idempotencyKey = payload.idempotencyKey?.trim() || null;
  const { approvalToken: _approval, discountApprovalToken: _discountToken, discountApprovalReason: _discountReason, ...exchangePayload } = payload;
  const payloadHash = idempotencyKey ? sha256OfJson(exchangePayload) : null;
  if (payload.returns.length === 0) {
    throw new BadRequestError("An exchange requires at least one returned item.");
  }
  if (payload.replacements.length === 0) {
    throw new BadRequestError("An exchange requires at least one replacement item.");
  }

  const result = await db.transaction(async (tx) => {
    await native?.lock(tx);
    // 1. The original sale: completed only (refunded sales have nothing
    // left to return; pending sales are not refundable either).
    const [original] = await tx
      .select({
        id: sales.id,
        customerId: sales.customerId,
        locationId: sales.locationId,
        paymentStatus: sales.paymentStatus,
        dueAmount: sales.dueAmount,
        createdAt: sales.createdAt,
        status: sales.status,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!original) throw new NotFoundError("Sale not found.");
    const exchangeLocationId = original.locationId;
    assertLocationInScope(exchangeLocationId, allowedLocationIds);
    if (exchangeLocationId === null) {
      throw new ConflictError("The original sale has no location recorded.");
    }
    // Check after locking the original so a concurrent retry sees the
    // completed exchange before testing sale status or recording a refund.
    if (idempotencyKey) {
      const replay = await findSaleByIdempotencyKey(tx, businessId, idempotencyKey, payloadHash, exchangeLocationId, saleId);
      if (replay) {
        // Native retries already resolved by native.lock have their exact receipt.
        // Never guess which of several partial refunds belongs to an orphaned key.
        if (native) throw new ConflictError("Check the original exchange receipt.");
        const [recorded] = await tx.select({
          id: saleRefunds.id, total: saleRefunds.refundTotal, method: saleRefunds.refundMethod,
          providerRefundId: saleRefunds.providerRefundId,
        }).from(saleRefundItems).innerJoin(saleRefunds, and(
          eq(saleRefundItems.refundId, saleRefunds.id), eq(saleRefundItems.businessId, saleRefunds.businessId),
        )).where(and(
          eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId),
          eq(saleRefundItems.saleItemId, payload.returns[0]!.saleItemId),
        )).limit(1);
        if (!recorded) throw new ConflictError("The exchange refund could not be verified.");
        const refundTotal = Number(recorded.total);
        const replacementTotal = Number(replay.sale.finalTotal);
        const difference = roundMoney(replacementTotal - refundTotal);
        return {
          ...replay, replayed: true as const, refundId: recorded.id, refundTotal, replacementTotal, difference,
          paidAmount: Math.max(0, difference),
          providerPayout: difference < 0 && recorded.method === "original_payment"
            ? recordedProviderRefund(recorded.providerRefundId) : null,
        };
      }
    }
    if (original.status !== "completed") {
      throw new ConflictError(
        `Only completed sales can be exchanged (this one is ${original.status}).`,
      );
    }
    if (Number(original.dueAmount) > 0) {
      throw new ConflictError("Settle the original sale's outstanding balance or record a return before exchanging items.");
    }
    await assertNoActiveWriteOff(tx, businessId, saleId);
    let approvalId = native?.previewExchange ? null : await authorizeRefund(
      tx, businessId, saleId, exchangeLocationId, actorUserId, payload.approvalToken, { exchange: exchangePayload }, !!native,
    );

    if(payload.websiteExchangeId){
       if(!actorUserId||!idempotencyKey||payload.replacements.some(item=>item.uomConversionId||item.discount))
         throw new BadRequestError("Use a staff identity, checkout reference and unchanged replacement lines.");
       const valid=await tx.execute(sql`SELECT 1 FROM channel_exchange_requests
         WHERE id=${payload.websiteExchangeId} AND business_id=${businessId} AND sale_id=${saleId} AND status='requested'
           AND reason=${payload.reason} AND items=${JSON.stringify(payload.returns)}::jsonb
           AND replacements=${JSON.stringify(payload.replacements.map(({variantId,quantity})=>({variantId,quantity})))}::jsonb FOR UPDATE`);
       if(!valid.rowCount)throw new ConflictError("Exchange request changed, closed or does not match the submitted items.");
       if(payload.reason==="damaged"&&payload.disposition==="restock")throw new BadRequestError("Send damaged goods to inspection or damaged inventory.");
    }
    // 2. Only explicitly sized native lines may follow a prior partial return.
    const partial = payload.returns.some(r => r.quantity !== undefined);
    if (partial && (!native || payload.returns.some(r => r.quantity !== undefined &&
      (!Number.isFinite(r.quantity) || r.quantity <= 0)))) {
      throw new BadRequestError("Invalid exchange quantities.");
    }
    const returnIds = payload.returns.map((r) => r.saleItemId);
    const returnable = await tx
      .select()
      .from(saleItems)
      .where(
        and(
          eq(saleItems.saleId, saleId),
          eq(saleItems.businessId, businessId),
          inArray(saleItems.id, returnIds),
        ),
      );
    if (new Set(returnIds).size !== returnIds.length)
      throw new BadRequestError("Select each exchange line only once.");
    if (returnable.length !== returnIds.length) {
      throw new NotFoundError(
        "One or more returned items do not belong to this sale.",
      );
    }
    const alreadyRefunded = await tx
      .select({ saleItemId: saleRefundItems.saleItemId })
      .from(saleRefundItems)
      .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
      .where(
        and(
          eq(saleRefunds.saleId, saleId),
          eq(saleRefunds.businessId, businessId),
          inArray(saleRefundItems.saleItemId, returnIds),
        ),
      );
    const whole = new Set(payload.returns.filter(r => r.quantity === undefined).map(r => r.saleItemId));
    if (alreadyRefunded.some(r => r.saleItemId !== null && whole.has(r.saleItemId))) {
      throw new ConflictError(
        "One or more returned items have already been refunded.",
      );
    }

    // 3. Refund side: the SAME allocation, ceiling, restock and serial
    // machinery as normal returns — one code path, no drift.
    const estimateOrPost = native?.previewExchange ? calculateSaleRefund : applySaleRefund;
    const refund = await estimateOrPost(
      tx,
      businessId,
      saleId,
      returnable,
      {
        reason: payload.reason,
        notes: payload.notes,
        disposition: payload.disposition,
        refundMethod: payload.refundMethod,
        ...(native && partial && {serialIds:payload.returns.flatMap(r=>
          r.serialIds?[{saleItemId:r.saleItemId,serialIds:r.serialIds}]:[])}),
        ...(partial && { quantities: returnable.map(item => ({
          saleItemId: item.id,
          quantity: payload.returns.find(r => r.saleItemId === item.id)?.quantity ?? item.quantity,
        })) }),
      },
      { exchange: true },
    );

    const { refundTotal } = refund;
    // 4. Recheck tracking mode and use the reviewed stock on installed registers.
    const replacementItems = payload.replacements.map((r) => ({
      variantId: r.variantId,
      quantity: r.quantity,
      unitPrice: 0, // replaced by the DB price below
      discount: r.discount ?? null,
      uomConversionId: r.uomConversionId ?? null,
      ...(native && r.priceOverride && { priceOverride:r.priceOverride }),
      ...(native && r.batchId && { batchId: r.batchId }),
      ...(native && r.serialNumbers && { serialNumbers: r.serialNumbers }),
    }));
    const { variantIds, existingVariants } = await validateVariants(
      tx,
      businessId,
      replacementItems,
    );
    const variantMap = new Map(existingVariants.map((v) => [v.id, v]));
    if (native && replacementItems.some(item =>
      !Number.isInteger(item.quantity) && !variantMap.get(item.variantId)?.soldByWeight
    )) {
      throw new BadRequestError("Fractional replacements require a weighed product.");
    }
    for (const [index,item] of replacementItems.entries()) {
      const kind = variantMap.get(item.variantId)?.trackingType ?? "none";
      if (!native) {
        if (kind === "serial")
          throw new BadRequestError("Serial-tracked products cannot be exchanged automatically yet — sell the replacement as a normal sale.");
        continue;
      }
      if (kind === "none" && !item.batchId && !item.serialNumbers) continue;
      const reviewedLine=payload.replacements[index]!;
      const pieces=item.quantity*(reviewedLine.trackedPackSize??1);
      if (env.syncEnabled || !payload.reviewedTotal || !Number.isInteger(item.quantity) ||
          !!item.uomConversionId!==!!reviewedLine.trackedPackSize ||
          !(kind === "batch" && item.batchId && !item.serialNumbers ||
            kind === "serial" && !item.batchId && item.serialNumbers?.length === pieces &&
            new Set(item.serialNumbers).size === pieces)) {
        throw new BadRequestError("Review the exact batch or serial numbers for the replacement.");
      }
    }
    if (native && replacementItems.some(i => i.batchId || i.serialNumbers)) {
      const boms = await getBomsForVariants(businessId,
        replacementItems.filter(i => i.batchId || i.serialNumbers).map(i => i.variantId), tx);
      if (boms.size) throw new BadRequestError("Use standard tracked replacement products.");
    }
    // UOM boundary: identical conversion to createSale (base quantities +
    // per-base prices; entered units preserved as snapshots).
    const normalizedReplacements = await normalizeSaleItemsToBase(
      tx,
      businessId,
      existingVariants,
      replacementItems,
    );
    if (native) for (const [index,line] of normalizedReplacements.entries()) {
      if ((line.batchId || line.serialNumbers) &&
          line.uomSnapshot?.conversionFactor!==payload.replacements[index]?.trackedPackSize)
        throw new ConflictError("Review the replacement package size.");
    }
    const baseReplacements = await applySalePriceLists(
      tx, { businessId, customerId: original.customerId, locationId: exchangeLocationId }, normalizedReplacements,
    );
    const trustedReplacements = baseReplacements
      .map((item) => {
        const variant = variantMap.get(item.variantId);
        const unitPrice = item.unitPrice;
        if (!variant || !Number.isFinite(unitPrice) || unitPrice < 0) {
          throw new NotFoundError(
            `Valid selling price not found for variant ${item.variantId}.`,
          );
        }
        return {
          ...item,
          unitPrice,
          trackingType: variant.trackingType,
          productId: variant.productId,
        };
      })
      .sort((a, b) => a.variantId - b.variantId);

    await validateStock(tx, businessId, exchangeLocationId, variantIds, trustedReplacements);

    // 5. Totals with the tax engine (same rules resolution as createSale).
    const taxRulesByVariant = await resolveTaxRulesForSale(
      tx,
      businessId,
      exchangeLocationId,
      new Date(),
      trustedReplacements.map((i) => i.variantId),
    );
    const usesTaxRules = [...taxRulesByVariant.values()].some(
      (rules) => rules.length > 0,
    );
    // Reprice installed replacement baskets inside the refund transaction.
    // Legacy web exchanges keep their existing line-only calculation.
    const reviewed = !!native && payload.reviewedTotal != null;
    if (reviewed && payload.customerId !== original.customerId)
      throw new ConflictError("Choose the customer from the original invoice before exchanging.");
    const discount = reviewed ? payload.discount ?? null : null;
    const couponCode = reviewed ? payload.couponCode : undefined;
    // A bundle can qualify without a manual discount or coupon. The installed
    // operation also checks the exact difference before committing the refund.
    const group = native && pricingEnabled()
      ? await evaluateSaleGroupPricing(tx,businessId,original.customerId,trustedReplacements)
      : null;
    const promo = group && await evaluateSalePromotions(tx,businessId,trustedReplacements,
      group,!!couponCode,{locationId:exchangeLocationId,customerId:original.customerId});
    const groupInput = group ? toCartGroupInput(group) : undefined;
    const promoInput = promo ? toCartPromotionInput(promo) : undefined;
    const totals = usesTaxRules
      ? getCartTotalsWithTaxRules(trustedReplacements,discount,taxRulesByVariant,groupInput,promoInput)
      : getCartTotals(trustedReplacements,discount,0,groupInput,promoInput);
    const lineTaxes = "perLine" in totals ? totals.perLine : null;

    // 6. Difference settlement. Both directions must be fully settled:
    // exchanges never create dues.
    const coupon = couponCode ? await evaluateCouponInTx(tx,{
      businessId,code:couponCode,afterDiscountTotal:totals.afterDiscount,customerId:original.customerId,
    }) : null;
    const couponAmount = coupon?.discountAmount ?? 0;
    // A named exchange fee is added after tax and coupons, outside the
    // product revenue used for margin checks. Only installed tills submit it.
    const charges=native && reviewed ? payload.charges??[] : [];
    const chargesTotal=roundMoney(charges.reduce((sum,c)=>sum+c.amount,0));
    const replacementTotal = roundMoney(Math.max(0,totals.finalTotal-couponAmount)+chargesTotal);
    if (reviewed && payload.reviewedTotal !== replacementTotal)
      throw new ConflictError("Replacement prices changed. Review the basket before exchanging.");
    const difference = roundMoney(replacementTotal - refundTotal);
    if (!("refundId" in refund)) {
      throw new ExchangePreview({difference, returnTotal:refundTotal, replacementTotal});
    }
    const {refundId, restockedCost} = refund;
    await enforceDiscountPolicy(tx, {
      businessId, locationId: exchangeLocationId, actorUserId, customerId: original.customerId, items: trustedReplacements,
      cartDiscount: totals.cartDiscountAmount, finalTotal: replacementTotal, operation: `exchange:${saleId}`,
      token: payload.discountApprovalToken, reason: payload.discountApprovalReason,
    });
    if (await refundPolicyRequiresApproval(tx, {
      businessId, saleId, createdAt: original.createdAt, refundTotal,
      payoutAmount: Math.max(0, -difference), method: payload.refundMethod ?? null, notes: payload.notes,
    }) && approvalId === null) {
      approvalId = await authorizeRefund(
        tx, businessId, saleId, exchangeLocationId, actorUserId, payload.approvalToken, { exchange: exchangePayload }, true,
      );
    }
    const additionalPayments = payload.additionalPayments ?? [];
    let cashAmount = 0;
    if (difference > 0) {
      const paidSum = roundMoney(
        additionalPayments.reduce((sum, p) => sum + Number(p.amount ?? 0), 0),
      );
      if (additionalPayments.length === 0 || paidSum !== difference) {
        throw new ExchangeSettlementError(
          `The replacement costs ${difference.toFixed(2)} more than the returned value — collect exactly that amount.`,
          difference,
        );
      }
      for (const payment of additionalPayments) {
        if (!["cash", "bangla_qr", "card"].includes(payment.method)) {
          throw new BadRequestError("Exchanges settle immediately — due is not allowed.");
        }
        if (payment.method === "cash") {
          cashAmount = roundMoney(cashAmount + Number(payment.amount ?? 0));
        }
      }
    } else if (difference < 0 && !payload.refundMethod) {
      throw new ExchangeSettlementError(
        `The returned value exceeds the replacement by ${(-difference).toFixed(2)} — choose how to refund the difference.`,
        difference,
      );
    } else if (additionalPayments.length > 0) {
      throw new ExchangeSettlementError("This exchange does not require an additional payment.", difference);
    }
    const providerAmount = difference < 0 && payload.refundMethod === "original_payment" ? -difference : 0;
    const payoutLegs = providerAmount > 0 ? [await requireRefundCapture(tx, businessId, saleId, providerAmount)] : [];
    if (difference < 0) {
      if (payload.refundMethod === "cash") {
        await assertCashTenderAvailable(tx, businessId, saleId, -difference);
      }
      await tx.update(saleRefunds).set({ refundMethod: payload.refundMethod ?? null })
        .where(and(eq(saleRefunds.id, refundId), eq(saleRefunds.businessId, businessId)));
    }

    // 7. The replacement sale.
    const invoiceNumber = formatSaleInvoiceNumber(
      new Date().getFullYear(),
      await nextDocumentNumber(tx, businessId, "sale_invoice"),
    );
    const [exchangeSale] = await tx
      .insert(sales)
      .values({
        businessId,
        locationId: exchangeLocationId,
        invoiceNumber,
        saleDate: new Date(),
        customerId: original.customerId,
        subtotal: totals.itemsBase,
        discount: roundMoney(totals.itemsBase - totals.afterDiscount),
        customerGroupId: group?.groupId ?? null,
        vat: totals.vat,
        finalTotal: replacementTotal,
        dueAmount: 0,
        paymentStatus: "paid",
        status: "completed",
        exchangeOfSaleId: saleId,
        idempotencyKey,
        idempotencyPayloadHash: payloadHash,
        terminalId,
        cashierUserId: actorUserId,
        note: payload.notes ?? null,
      })
      .onConflictDoNothing({
        target: [sales.businessId, sales.idempotencyKey],
      })
      .returning({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        subtotal: sales.subtotal,
        discount: sales.discount,
        vat: sales.vat,
        finalTotal: sales.finalTotal,
        dueAmount: sales.dueAmount,
        paymentStatus: sales.paymentStatus,
      });
    if (!exchangeSale) {
      // A competing operation used the key after the replay check. Roll
      // back the refund and every inventory change made for this exchange.
      throw new ConflictError("Exchange could not be recorded because its sale key is already in use.");
    }

    // Items: stock consumption + tax snapshots (same machinery as createSale).
    // The replacement is a real sale: batches AND the per-location stock row
    // must both move, plus the sale movement row — omitting the stock
    // decrement desynchronized batches from inventory_stock (audit R1).
    if(charges.length) await tx.insert(saleCharges).values(charges.map((c,sortOrder)=>({
      businessId,saleId:exchangeSale.id,label:c.label,amount:c.amount,sortOrder,
    })));
    const exchangeWarrantyItems: WarrantyGenerationItem[] = [];
    if (coupon) await recordCouponRedemptionInTx(tx,{
      businessId,couponId:coupon.couponId,saleId:exchangeSale.id,customerId:original.customerId,
      discountAmount:couponAmount,
    });
    const promotions = new Map(promo?.applied.map(p=>[p.id,p.name] as const));
    if (promotions.size) await tx.insert(promotionUsage).values([...promotions.keys()].map(promotionId=>({
      businessId,promotionId,saleId:exchangeSale.id,customerId:original.customerId,
    })));
    const exchangeRevenue = lineNetRevenue(trustedReplacements, totals, couponAmount);
    const adjustments=trustedReplacements.map(item=>item.overrideSnapshot ? {
      variantId:item.variantId,entries:[{
        kind:"manual" as const,refId:null,name:"Price override",reason:item.overrideSnapshot.reason,
        amount:roundMoney(((item.listUnitPrice??item.unitPrice)-item.unitPrice)*item.quantity),
      }],
    } : null);
    const overrides=adjustments.filter(o=>o!==null);
    if(overrides.length) await recordAuditInTx(tx,{
      businessId,actorUserId,locationId:exchangeLocationId,action:"pricing.price_override",
      entityType:"sale",entityId:exchangeSale.id,metadata:{overrides,exchangeOf:saleId},
    });
    const { minMarginPercent } = await getPricingSettingsView(businessId, tx);
    for (const [itemIndex, item] of trustedReplacements.entries()) {
      const line = getLinePricing(item.unitPrice, item.quantity, item.discount);
      const serialCost = item.serialNumbers
        ? await consumeSerials(tx, businessId, item.variantId, item.serialNumbers, {locationId: exchangeLocationId})
        : undefined;
      const cost = serialCost ? {...serialCost, consumed: serialCost.used} : await consumeStockFifo(
        tx, businessId, exchangeLocationId, item.variantId, item.quantity,
        item.batchId ? { manualBatchId: item.batchId } : {},
      );
      const floor = variantMap.get(item.variantId)?.minSellingPrice;
      const violations = evaluateMinimumFloors([{
        variantId: item.variantId,
        quantity: item.quantity,
        minSellingPrice: floor == null ? null : Number(floor),
        cost: cost.unroundedCost,
      }], [exchangeRevenue[itemIndex]!], minMarginPercent);
      if (violations.length > 0) {
        throw new BadRequestError("The replacement is below the minimum. Use regular POS checkout if a manager must approve the price.");
      }
      if (!Number.isFinite(cost.costAtSale) || cost.costAtSale < 0) {
        throw new Error(`Invalid inventory cost for variant ${item.variantId}.`);
      }
      const lineTax = lineTaxes?.[itemIndex];
      const [saleItem] = await tx
        .insert(saleItems)
        .values({
          businessId,
          saleId: exchangeSale.id,
          variantId: item.variantId,
          quantity: item.quantity,
          uomConversionId: item.uomSnapshot?.conversionId ?? null,
          enteredQuantity: item.uomSnapshot?.enteredQuantity ?? null,
          enteredUnitPrice: item.uomSnapshot?.enteredUnitPrice ?? null,
          conversionFactor: item.uomSnapshot?.conversionFactor ?? null,
          sellingPrice: item.unitPrice,
          costAtSale: cost.costAtSale,
          lineTotal: line.total,
          discount: line.discountAmount,
          taxAmount: lineTax?.taxAmount ?? 0,
          taxDetail: lineTax?.detail ?? [],
          priceAdjustments: [
            ...(item.priceListSource ? [{
              kind: "price_list" as const, refId: item.priceListSource.ruleId, name: item.priceListSource.name,
              listId: item.priceListSource.listId, listRevision: item.priceListSource.revision, amount: 0,
            }] : []),
            ...(("perLine" in totals ? lineTax?.groupAdjustments : totals.groupLineAdjustments[itemIndex]) ?? [])
              .map(a=>({kind:"group" as const,refId:a.refId,name:group?.groupName ?? null,amount:a.amount})),
            ...(("perLine" in totals ? lineTax?.promotionAdjustments : totals.promoLineAdjustments[itemIndex]) ?? [])
              .map(a=>({kind:"promotion" as const,refId:a.refId,name:promotions.get(a.refId ?? -1) ?? null,amount:a.amount})),
            ...(adjustments[itemIndex]?.entries ?? []),
          ],
        })
        .returning({ id: saleItems.id });
      if (!saleItem) throw new Error("Failed to create exchange sale item.");
      if (serialCost) await linkSoldSerials(tx, businessId, item.variantId, saleItem.id, serialCost.serialIds);
      if (cost.consumed?.length) {
        await insertSaleItemConsumptions(
          tx,
          businessId,
          exchangeSale.id,
          saleItem.id,
          item.variantId,
          cost.consumed,
        );
      }
      // validateStock already locked this row and verified availability —
      // the decrement itself is unconditional, exactly like createSale.
      const updatedRows = await tx
        .update(inventoryStock)
        .set({
          quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
        })
        .where(
          and(
            eq(inventoryStock.variantId, item.variantId),
            eq(inventoryStock.businessId, businessId),
            eq(inventoryStock.locationId, exchangeLocationId),
          ),
        )
        .returning({
          variantId: inventoryStock.variantId,
        });
      if (updatedRows.length !== 1) {
        throw new Error(
          `Failed to update stock for variant ${item.variantId}.`,
        );
      }
      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: item.variantId,
        locationId: exchangeLocationId,
        movementType: "sale",
        quantity: item.quantity,
        referenceType: "sale",
        referenceId: exchangeSale.id,
      });

      // Serial warranties follow the replacement sale item just as in checkout.
      exchangeWarrantyItems.push({
        saleItemId: saleItem.id,
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        serialIds: serialCost?.serialIds ?? [],
      });
    }

    if (exchangeWarrantyItems.length > 0) {
      await createWarrantiesForSaleItems(tx, {
        businessId,
        locationId: exchangeLocationId,
        saleId: exchangeSale.id,
        saleDate: new Date(),
        customerId: original.customerId ?? null,
        items: exchangeWarrantyItems,
      });
    }

    // Additional payments land as normal payment rows on the replacement
    // sale; the cash portion is attributed to the open register session.
    if (difference > 0 && additionalPayments.length > 0) {
      try {
        await tx.insert(salePayments).values(
          additionalPayments.map((payment) => ({
            businessId,
            saleId: exchangeSale.id,
            customerId: original.customerId,
            amount: roundMoney(Number(payment.amount)),
            paymentMethod: payment.method,
            reference:
              payment.method === "cash"
                ? null
                : payment.reference?.trim() || null,
            tendered:
              payment.method === "cash" ? (payment.tendered ?? null) : null,
          })),
        );
      } catch (error: unknown) {
        if (isDuplicatePaymentReferenceError(error)) {
          throw new ConflictError(
            "This transaction reference has already been used for this payment method.",
          );
        }
        throw error;
      }
      if (cashAmount > 0) {
        await recordCashSaleInTx(
          tx,
          businessId,
          actorUserId ?? 0,
          exchangeLocationId,
          cashAmount,
          exchangeSale.id,
          terminalId,
        );
      }
    }

    // Surplus payout in cash: when the returned value exceeds the
    // replacement and the customer takes the difference as counter cash,
    // that payout leaves the drawer. The returned value itself is NOT a
    // cash movement — it nets against the replacement sale. A payout to
    // the original instrument (gateway) never touches drawer cash.
    const cashSurplusPayout =
      difference < 0 &&
      (payload.refundMethod === undefined || payload.refundMethod === "cash")
        ? roundMoney(-difference)
        : 0;
    if (cashSurplusPayout > 0) {
      if (actorUserId !== null && await getRequireOpenDrawer(businessId, tx)) {
        await assertOpenDrawerForCashInTx(tx, businessId, actorUserId, exchangeLocationId, terminalId);
      }
      await recordCashRefundInTx(
        tx,
        businessId,
        actorUserId,
        exchangeLocationId,
        cashSurplusPayout,
        refundId,
        terminalId,
      );
    }
    const exchangeCredit = roundMoney(refundTotal - cashSurplusPayout - providerAmount);
    await recordRefundAllocations(tx, { businessId, refundId, locationId: exchangeLocationId, actorUserId }, [
      ...payoutLegs,
      ...(cashSurplusPayout > 0 ? [{ kind: "cash" as const, amount: cashSurplusPayout }] : []),
      ...(exchangeCredit > 0 ? [{ kind: "exchange_credit" as const, amount: exchangeCredit }] : []),
    ]);

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.exchange",
      approvalId,
      entityType: "sale",
      entityId: saleId,
      locationId: exchangeLocationId,
      metadata: {
        exchangeSaleId: exchangeSale.id,
        exchangeInvoiceNumber: exchangeSale.invoiceNumber,
        refundId,
        refundTotal,
        replacementTotal,
        manualReplacementDiscount: totals.itemDiscount,
        ...(charges.length && {charges,chargesTotal}),
        difference,
        refundMethod: difference < 0 ? payload.refundMethod : null,
        disposition: payload.disposition,
      },
    });

    // Finance & Growth: post both sides of the exchange to the ledger.
    // The refund's non-cash value lands on 1040 (customer credit) and is
    // consumed by the replacement sale's own 1040 residual line — the two
    // entries net the receivable to zero. Only the surplus payout moves cash.
    await postRefundLedgerEntry(tx, {
      businessId,
      saleId,
      refundId,
      refundTotal,
      cashOut: cashSurplusPayout,
      originalPaymentOut: providerAmount,
      payoutLegs,
      nonCashMethod: payload.refundMethod ?? null,
      restockedCost,
      locationId: exchangeLocationId,
      actorUserId,
    });
    await postSaleLedgerEntry(tx, {
      saleId: exchangeSale.id,
      businessId,
      locationId: exchangeLocationId,
      payments:
        difference > 0
          ? additionalPayments.map((payment) => ({
              method: payment.method,
              amount: Number(payment.amount ?? 0),
            }))
          : [],
      actorUserId,
    });

    if(payload.websiteExchangeId){
      await tx.execute(sql`UPDATE channel_exchange_requests SET status='exchanged',reviewed_by=${actorUserId},reviewed_at=now(),replacement_sale_id=${exchangeSale.id}
        WHERE id=${payload.websiteExchangeId} AND business_id=${businessId} AND sale_id=${saleId}`);
      await recordOrderEventInTx(tx,{businessId,saleId,eventType:"website_exchange_completed",actorType:"user",actorUserId,
        metadata:{requestId:payload.websiteExchangeId,replacementSaleId:exchangeSale.id,refundId,difference,disposition:payload.disposition}});
    }
    await native?.commit(tx, {
      refundId, refundTotal, difference, replacementId: exchangeSale.id, replacement: invoiceNumber,
      ...(difference > 0 && {collectionMethod: additionalPayments[0]?.method, cashIn: cashAmount,
        externalIn: roundMoney(difference - cashAmount)}),
      ...(difference < 0 && {cashOut: cashSurplusPayout, electronic: providerAmount}),
    });
    return {
      replayed: false as const,
      sale: exchangeSale,
      exchangeLocationId,
      refundId,
      refundTotal,
      replacementTotal,
      difference,
      change: 0,
      paidAmount: difference > 0 ? difference : 0,
      dueAmount: 0,
    };
  }).catch(auditDiscountDenial);

  if (result.replayed) {
    const receipt = await getSaleReceipt(businessId, result.sale.id);
    return { ...result, receipt, providerPayout: await getRefundPayoutStatus(businessId, result.refundId) ?? result.providerPayout };
  }

  const providerPayout = await getRefundPayoutStatus(businessId, result.refundId, true);

  const receipt = await getSaleReceipt(businessId, result.sale.id);
  if (!result.replayed) {
    publishRealtime(businessId, result.exchangeLocationId, {
      kind: "sale.created",
      locationId: result.exchangeLocationId,
      saleId: result.sale.id,
    });
  }
  return { ...result, receipt, providerPayout };
}

// ---------------------------------------------------------------------------
// Server-authoritative cart quote (checkout consistency). The POS displays
// totals from this endpoint so the cashier always sees what createSale will
// charge — including rules-based taxes that the client cannot compute.
// ---------------------------------------------------------------------------

function installedQuoteLines(items: readonly {variantId:number; quantity:number; unitPrice:number}[]) {
  return JSON.stringify(items.map(i => [i.variantId, i.quantity, i.unitPrice]));
}

export interface SaleQuotePayload {
  items: {
    markdownId?: number | null | undefined;
    variantId: number;
    /** ENTERED quantity — in the line's selling unit (base when no UOM). */
    quantity: number;
    discount?: DiscountInput | null | undefined;
    uomConversionId?: number | null | undefined;
    batchId?: number | null | undefined;
    serialNumbers?: string[] | undefined;
    priceOverride?: { unitPrice: number; reason?: string | undefined; clearance?: boolean | undefined } | null | undefined;
  }[];
  cartDiscount?: DiscountInput | null | undefined;
  vatPercent?: number | null | undefined;
  couponCode?: string | null | undefined;
  customerId?: number | null | undefined;
  deliveryZoneId?: number | undefined;
  /** P3 Phase 1 (F1): sale-level charges priced identically to checkout. */
  charges?: { label: string; amount: number }[] | null | undefined;
}

// Only the server may supply these facts for an exact, reserved basket.
export type ReservedPricing = {
  lines: Pick<BaseSaleItem,"variantId"|"quantity"|"unitPrice"|"priceListSource"|"listUnitPrice"|"uomSnapshot">[];
  taxes: [number, TaxRuleSnapshot[]][];
  promotions: Awaited<ReturnType<typeof evaluateSalePromotions>>;
};

export async function quoteSaleTotals(
  businessId: number,
  locationId: number,
  payload: SaleQuotePayload,
  canViewCost = false,
  profitPreview?: { sellingCosts: { fixedTotal: number; feePercent: number } | undefined },
  installed = false,
  capture?: (pricing: ReservedPricing) => void,
) {
  if (payload.items.length === 0) {
    throw new BadRequestError("A quote requires at least one item.");
  }
  // P3 Phase 1 (F1): sale-level charges — normalized exactly like createSale
  // so the quoted total matches the checkout total bit for bit.
  const chargesInput = (payload.charges ?? []).map((c, idx) => ({
    label: c.label,
    amount: roundMoney(c.amount),
    sortOrder: idx,
  }));
  const chargesTotal = roundMoney(
    chargesInput.reduce((sum, c) => sum + c.amount, 0),
  );
  return db.transaction(async (tx) => {
    const variantIds = [...new Set(payload.items.map((i) => i.variantId))];
    const variants = await tx
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
        trackingType: products.trackingType,
        soldByWeight: productVariants.soldByWeight,
        sellingPrice: productVariants.sellingPrice,
        minSellingPrice: productVariants.minSellingPrice,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          eq(productVariants.businessId, businessId),
          inArray(productVariants.id, variantIds),
        ),
      );
    const priceById = new Map(
      variants.map((v) => [v.id, Number(v.sellingPrice)]),
    );
    // Existence guard (same contract as createSale's validateVariants): a
    // quote for a variant outside this business must 404, never price at 0.
    const missingVariants = variantIds.filter((id) => !priceById.has(id));
    if (missingVariants.length > 0) {
      throw new NotFoundError(
        `Variants not found in this business: ${missingVariants.join(", ")}.`,
      );
    }
    // UOM boundary: identical conversion to createSale, so a quoted total
    // always matches the checkout total for the same cart.
    const normalizedItems = await normalizeSaleItemsToBase(
      tx,
      businessId,
      variants,
      payload.items.map((item) => ({
        variantId: item.variantId,
        quantity: item.quantity,
        discount: item.discount ?? null,
        uomConversionId: item.uomConversionId ?? null,
        priceOverride: item.priceOverride ?? null,
        batchId: item.batchId,
        serialNumbers: item.serialNumbers,
      })),
    );
    const baseItems = await applySalePriceLists(
      tx, { businessId, customerId: payload.customerId ?? null, locationId }, normalizedItems,
    );
    await applyBatchMarkdowns(tx, businessId, locationId, baseItems, payload.items,
      !!payload.couponCode?.trim() || (payload.cartDiscount?.value ?? 0) > 0, false);
    const variantsById = new Map(variants.map((variant) => [variant.id, variant]));
    const trustedItems = baseItems.map((item) => {
      const unitPrice = item.unitPrice;
      if (unitPrice === undefined || !Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new NotFoundError(
          `Valid selling price not found for variant ${item.variantId}.`,
        );
      }
      const variant = variantsById.get(item.variantId)!;
      if (!variant.soldByWeight && item.uomSnapshot?.conversionId == null && !Number.isInteger(item.quantity)) {
        throw new BadRequestError(`Quantity must be a whole number for variant ${item.variantId} (not sold by weight).`);
      }
      return {
        ...item,
        trackingType: variant.trackingType,
        unitPrice,
        discount: item.discount,
      };
    }).sort((a, b) => a.variantId - b.variantId);

    const taxRulesByVariant = await resolveTaxRulesForSale(
      tx,
      businessId,
      locationId,
      new Date(),
      variantIds,
    );
    const usesTaxRules = [...taxRulesByVariant.values()].some(
      (rules) => rules.length > 0,
    );
    // Customer-group layer (Phase 4): identical evaluation to createSale so
    // the quoted total always equals the checkout total.
    const groupPricing = await evaluateSaleGroupPricing(
      tx,
      businessId,
      payload.customerId ?? null,
      trustedItems,
    );
    const groupInput = toCartGroupInput(groupPricing);
    // Promotion layer (Phase 5): same evaluation as createSale — a coupon in
    // the request suppresses promotions that don't stack with coupons.
    const promoEvaluation = await evaluateSalePromotions(
      tx,
      businessId,
      trustedItems,
      groupPricing,
      Boolean(payload.couponCode?.trim()),
      { locationId, customerId: payload.customerId ?? null },
    );
    rejectMarkdownStack(trustedItems, groupPricing.total, promoEvaluation.total);
    const promoInput = toCartPromotionInput(promoEvaluation);
    const groupBlock =
      groupPricing.groupId != null && groupPricing.total > 0
        ? {
            group: {
              id: groupPricing.groupId,
              name: groupPricing.groupName ?? "",
              discountAmount: groupPricing.total,
            },
          }
        : {};
    const promotionsBlock = {
      ...(promoEvaluation.applied.length > 0
        ? {
            promotions: {
              applied: promoEvaluation.applied,
              total: promoEvaluation.total,
            },
          }
        : {}),
      // Phase 3 offer discovery: promotions the cart almost qualifies for.
      ...(promoEvaluation.nearMisses.length > 0
        ? { nearMisses: promoEvaluation.nearMisses }
        : {}),
    };
    const calculate = (manual: DiscountInput) => usesTaxRules
      ? getCartTotalsWithTaxRules(trustedItems, manual, taxRulesByVariant, groupInput, promoInput, chargesTotal)
      : getCartTotals(trustedItems, manual, Number(payload.vatPercent ?? 0), groupInput, promoInput, chargesTotal);
    const totals = calculate(payload.cartDiscount ?? null);

    // Coupon preview: same evaluation rules as createSale (no lock), same
    // v1 stacking rule — a coupon excludes the MANUAL cart-level discount
    // but stacks with the automatic customer-group discount.
    const deliveryFee = payload.deliveryZoneId === undefined
      ? undefined
      : await quoteCounterDeliveryFee(tx, businessId, payload.deliveryZoneId, totals.itemsBase);
    let coupon: { code: string; discountAmount: number; description: string | null } | null = null;
    let couponError: string | undefined;
    const couponCode = payload.couponCode?.trim();
    if (couponCode && (payload.cartDiscount?.value ?? 0) > 0) {
      couponError = "Use either a cart discount or a coupon — not both.";
    } else if (couponCode) {
      try {
        const evaluation = await evaluateCouponInTx(tx, {
          businessId,
          code: couponCode,
          afterDiscountTotal: totals.afterDiscount,
          customerId: payload.customerId ?? null,
        });
        coupon = {
          code: evaluation.code,
          discountAmount: evaluation.discountAmount,
          description: evaluation.description,
        };
      } catch (err) {
        couponError = err instanceof Error ? err.message : "Coupon is not valid.";
      }
    }
    const couponDiscount = coupon?.discountAmount ?? 0;
    const finalTotal = roundMoney(
      Math.max(0, roundMoney(totals.finalTotal - chargesTotal) - couponDiscount) + chargesTotal + (deliveryFee ?? 0),
    );
    const boms = await getBomsForVariants(businessId, variantIds, tx);
    const costs = await previewAllocatedCosts(tx, businessId, locationId, trustedItems, boms);
    const { minMarginPercent } = await getPricingSettingsView(businessId, tx);
    const minimums = new Map(variants.map((v) => [v.id, v.minSellingPrice == null ? null : Number(v.minSellingPrice)]));
    const revenue = lineNetRevenue(trustedItems, totals, couponDiscount);
    const assessment = assessSaleMargin({
      businessId, locationId, customerId: payload.customerId ?? null,
      coupon: couponCode ?? null, discount: payload.cartDiscount ?? null, couponDiscount, vat: totals.vat,
    }, trustedItems, minimums, costs, revenue, minMarginPercent, finalTotal);
    verifyMarkdownFloors(trustedItems, costs, assessment.violations);
    const warnings = assessment.violations.map(({ index, marginPercent, ...warning }) => ({
      ...warning,
      code: "below_minimum" as const,
      marginPercent: canViewCost ? marginPercent : null,
      ...(canViewCost && costs[index] != null && {
        unitCost: roundMoney(costs[index]! / trustedItems[index]!.quantity),
        grossProfit: roundMoney(revenue[index]! - costs[index]!),
      }),
    }));
    const costsKnown = costs.every((cost) => cost != null);
    const maxAdditionalCartDiscount = canViewCost && costsKnown && !couponCode
      ? searchSafeCartDiscount(
          calculate({ type: "fixed", value: totals.itemsTotal }).cartDiscountAmount - totals.cartDiscountAmount,
          (extra) => evaluateMinimumFloors(
            assessment.lines,
            lineNetRevenue(trustedItems, calculate({ type: "fixed", value: roundMoney(totals.cartDiscountAmount + extra) }), 0),
            minMarginPercent,
          ).length === 0,
        )
      : null;
    const perLine = "perLine" in totals ? totals.perLine : [];
    const profitability = canViewCost && profitPreview ? (() => {
      const netRevenue = roundMoney(revenue.reduce((sum, amount) => sum + amount, 0));
      const estimatedCost = costsKnown ? roundMoney(costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0)) : null;
      const grossProfit = estimatedCost == null ? null : roundMoney(netRevenue - estimatedCost);
      const grossMargin = grossProfit == null || netRevenue <= 0 ? null : roundMoney(grossProfit / netRevenue * 100);
      const fees = profitPreview.sellingCosts;
      const contribution = grossProfit == null || !fees ? null
        : roundMoney(grossProfit - fees.fixedTotal - netRevenue * fees.feePercent / 100);
      return { netRevenue, estimatedCost, grossProfit, grossMargin, contribution };
    })() : undefined;
    capture?.({
      lines: trustedItems.map(({variantId,quantity,unitPrice,priceListSource,listUnitPrice,uomSnapshot}) =>
        ({variantId,quantity,unitPrice,priceListSource,listUnitPrice:listUnitPrice ?? null,uomSnapshot})),
      taxes: [...taxRulesByVariant],
      promotions: {...promoEvaluation,nearMisses:[]},
    });
    return {
      itemsBase: totals.itemsBase,
      itemDiscount: totals.itemDiscount,
      itemsTotal: totals.itemsTotal,
      cartDiscountAmount: totals.cartDiscountAmount,
      afterDiscount: totals.afterDiscount,
      vatPercent: "vatPercent" in totals ? totals.vatPercent : 0,
      vat: totals.vat,
      charges: chargesInput,
      chargesTotal,
      ...(deliveryFee === undefined ? {} : { deliveryFee }),
      finalTotal,
      ...(installed ? { installedLines: installedQuoteLines(trustedItems), installedNet: revenue } : {}),
      usesTaxRules,
      perLine,
      ...(trustedItems.some((item) => item.priceListSource || item.markdownId) ? {
        prices: trustedItems.map((item) => ({
          variantId: item.variantId,
          unitId: item.uomConversionId ?? null,
          enteredUnitPrice: item.uomSnapshot?.enteredUnitPrice ?? item.unitPrice,
          source: item.priceListSource ?? null,
        })),
      } : {}),
      ...groupBlock,
      ...promotionsBlock,
      ...(profitability ? { profitability } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      marginProtection: {
        stockCostVerified: costsKnown,
        approvalRequired: assessment.clearanceRequiresApproval ||
          (warnings.length > 0 && await isApprovalRequired(businessId, "pricing.below_minimum", tx)),
        reviewKey: assessment.reviewKey,
        maxAdditionalCartDiscount,
      },
      ...(coupon ? { coupon } : {}),
      ...(couponError ? { couponError } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// P3 Phase 3 (E1-003): sale void — atomic, batch-aware full reversal (D11).
// Only completed sales with ZERO prior refunds may be voided; the reason is
// mandatory and permanent; the invoice number is never released. Every
// reversal happens exactly once inside one transaction: original batches
// (provenance replay), serials, drawer cash-out, loyalty earn/redeem,
// gift-card + store-credit instrument ledgers (positive void_restore rows —
// never deletions), commissions (100%), coupon + promotion usage release,
// warranties, and the finance journal via the tested reverseEntry primitive.
// Reports already exclude 'cancelled' (verified enumeration in the plan) —
// only the sales LIST gains cancelled visibility, not the metrics.
// ---------------------------------------------------------------------------
export async function cancelSale(
  businessId: number,
  saleId: number,
  locationId: number,
  actorUserId: number | null,
  request: CancelSaleRequest,
  terminalId: number | null = null,
  native?: TradeOperation,
): Promise<{ saleId: number; invoiceNumber: string; status: string }> {
  return db.transaction(async tx => {
    await native?.lock(tx);
    const result = await cancelInTx(tx,businessId,saleId,locationId,actorUserId,request,terminalId,undefined,!!native);
    await native?.commit(tx, {saleId});
    return result;
  });
}

async function cancelInTx(tx:DbTransaction,businessId:number,saleId:number,locationId:number,
  actorUserId:number|null,request:CancelSaleRequest,terminalId:number|null,
  storeVoid?:{cloud:boolean;at:string;origin:string;event:string;day:string}, nativeApproval=false) {
    const reason=request.reason.trim();
    // 1. Lock the sale row — simultaneous duplicate voids serialize here and
    //    the status check makes the loser a conflict, never a double void.
    const [sale] = await tx
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        status: sales.status,
        locationId: sales.locationId,
        customerId: sales.customerId,
        finalTotal: sales.finalTotal,
        dueAmount: sales.dueAmount,
        paymentStatus: sales.paymentStatus,
        counterDelivery: sales.counterDelivery,
        hosted:sales.originStorefrontId,
        // D2-001: landed-cost documents posted after this sale expensed its
        // units' landed share — the void must reverse exactly those.
        createdAt: sales.createdAt,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError(`Sale #${saleId} not found`);
    if (sale.locationId !== locationId) {
      throw new ForbiddenError("This sale belongs to another location.");
    }
    await checkCashReservation(tx,businessId,saleId);
    if(sale.hosted) throw new ConflictError("Use the online order return workflow and record a stock disposition.");
    const [priorRefund] = await tx
      .select({ id: saleRefunds.id })
      .from(saleRefunds)
      .where(
        and(eq(saleRefunds.saleId, saleId), eq(saleRefunds.businessId, businessId)),
      )
      .limit(1);
    if (priorRefund) {
      throw new ConflictError(
        "This sale has refunds and can no longer be voided — use returns instead.",
      );
    }
    if (sale.status !== "completed") {
      throw new ConflictError(
        `Only completed sales can be voided (this sale is ${sale.status}).`,
      );
    }
    await assertNoActiveWriteOff(tx, businessId, saleId);
    if (sale.counterDelivery) {
      const [feeRefund] = await tx.select({ id: salePayments.id }).from(salePayments)
        .where(and(eq(salePayments.businessId, businessId), eq(salePayments.saleId, saleId),
          eq(salePayments.paymentMethod, DELIVERY_FEE_REFUND_METHOD))).limit(1);
      if (feeRefund) throw new ConflictError("A delivery fee refund has been paid. Use returns to refund the remaining sale value.");
      const [shipment] = await tx.select({
        dispatched: saleShipments.shipmentDate,
        booking: saleShipments.courierBookingState,
        courierStatus: saleShipments.courierStatus,
      }).from(saleShipments).where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, saleId)));
      if (shipment?.dispatched || (shipment?.booking && shipment.booking !== "rejected" && shipment.courierStatus !== "cancelled")) {
        throw new ConflictError("Resolve the courier booking before voiding this sale. For dispatched orders, use the returns workflow.");
      }
    }
    let approvalId: number | null = null;
    if (nativeApproval || await isApprovalRequired(businessId, "sale.cancel", tx)) {
      if (!request.approvalToken) {
        throw new ForbiddenError(
          "A manager approval is required to void a sale.",
        );
      }
      const approval = await consumeApprovalInTx(tx, businessId, {
        token: request.approvalToken,
        opType: "sale.cancel",
        entityType: "sale",
        entityId: saleId,
        actorUserId,
        locationId,
      });
      approvalId = approval.id;
    }

    // 2. Inventory restoration from provenance — the SAME machinery refunds
    //    use (Phase 2). A void has zero prior refunds, so every consumed lot
    //    is still outstanding and gets restored in full.
    const items = await tx
      .select({ id: saleItems.id, variantId: saleItems.variantId, quantity: saleItems.quantity })
      .from(saleItems)
      .where(and(eq(saleItems.saleId, saleId), eq(saleItems.businessId, businessId)))
      .for("update");
    const variantRestores = new Map<number, number>();
    // D3-002: track the owning variant per restored lot — the movement rows
    // used to stamp every restore with the FIRST sale item's variantId,
    // pairing batchIds with variants that never belonged together.
    const lotRestores: { batchId: number; quantity: number; variantId: number }[] = [];
    let fallbackQuantity = 0;
    // F1 fix (Bundle & Combo Phase 5): composite lines consumed their
    // COMPONENTS' stock rows at sale time — voiding used to fabricate
    // parent stock and cap component-batch restores at the parent's unit
    // count. Components restore via the BOM (symmetric with sale time);
    // provenance batches restore in full.
    const voidBomByVariant = await getBomsForVariants(
      businessId,
      items.map((i) => i.variantId),
    );
    let voidFallbackVariantId: number | null = null;
    for (const item of items) {
      const consumptionRows = await tx
        .select({
          batchId: saleItemBatchConsumptions.batchId,
          quantity: saleItemBatchConsumptions.quantity,
        })
        .from(saleItemBatchConsumptions)
        .where(eq(saleItemBatchConsumptions.saleItemId, item.id))
        .orderBy(desc(saleItemBatchConsumptions.quantity));
      if (voidBomByVariant.has(item.variantId)) {
        const components = voidBomByVariant.get(item.variantId)!;
        for (const component of components) {
          const required = roundMoney(
            Number(item.quantity) * component.quantity * (1 + component.wastePercent / 100),
          );
          if (required <= 0) continue;
          variantRestores.set(
            component.componentVariantId,
            (variantRestores.get(component.componentVariantId) ?? 0) + required,
          );
        }
        // The provenance rows ARE the component consumption — restore every
        // lot fully; nothing belongs in the VOID fallback batch.
        for (const row of consumptionRows) {
          lotRestores.push({
            batchId: row.batchId,
            quantity: Number(row.quantity),
            variantId: item.variantId,
          });
        }
        continue;
      }
      voidFallbackVariantId = item.variantId;
      variantRestores.set(
        item.variantId,
        (variantRestores.get(item.variantId) ?? 0) + Number(item.quantity),
      );
      let unallocated = Number(item.quantity);
      for (const row of consumptionRows) {
        if (unallocated <= 0) break;
        const take = Math.min(Number(row.quantity), unallocated);
        lotRestores.push({ batchId: row.batchId, quantity: take, variantId: item.variantId });
        unallocated = roundMoney(unallocated - take);
      }
      fallbackQuantity = roundMoney(fallbackQuantity + unallocated);
    }
    const existingBatches =
      lotRestores.length > 0
        ? await tx
            .select({ id: inventoryBatches.id })
            .from(inventoryBatches)
            .where(
              and(
                eq(inventoryBatches.businessId, businessId),
                inArray(inventoryBatches.id, lotRestores.map((r) => r.batchId)),
              ),
            )
            .for("update")
        : [];
    let fallbackBatchId: number | null = null;
    if (fallbackQuantity > 0.0000001) {
      const [voidBatch] = await tx
        .insert(inventoryBatches)
        .values({
          businessId,
          variantId: voidFallbackVariantId ?? items[0]?.variantId ?? 0,
          locationId,
          batchNumber: `VOID-${saleId}`,
          purchasePrice: 0,
          quantityReceived: fallbackQuantity,
          quantityRemaining: fallbackQuantity,
        })
        .returning({ id: inventoryBatches.id });
      fallbackBatchId = voidBatch?.id ?? null;
    }
    const restoredBatches: { batchId: number; quantity: number; variantId: number }[] = [];
    for (const lot of lotRestores) {
      const batch = existingBatches.find((b) => b.id === lot.batchId);
      if (!batch) {
        // Missing batch rows land in the VOID batch (movement still truthful).
        if (fallbackBatchId !== null) {
          restoredBatches.push({
            batchId: fallbackBatchId,
            quantity: lot.quantity,
            variantId: lot.variantId,
          });
        }
        continue;
      }
      await tx
        .update(inventoryBatches)
        .set({
          quantityRemaining: sql`${inventoryBatches.quantityRemaining} + ${lot.quantity}`,
        })
        .where(
          and(
            eq(inventoryBatches.id, lot.batchId),
            eq(inventoryBatches.businessId, businessId),
          ),
        );
      restoredBatches.push(lot);
    }
    // Variant-level stock + movements (one row per restored batch).
    for (const [variantId, qty] of variantRestores) {
      await tx
        .update(inventoryStock)
        .set({ quantity: sql`${inventoryStock.quantity} + ${qty}` })
        .where(
          and(
            eq(inventoryStock.variantId, variantId),
            eq(inventoryStock.businessId, businessId),
            eq(inventoryStock.locationId, locationId),
          ),
        );
    }
    for (const restored of restoredBatches) {
      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: restored.variantId,
        locationId,
        batchId: restored.batchId,
        movementType: "return",
        quantity: restored.quantity,
        referenceType: "sale_cancel",
        referenceId: saleId,
      });
    }

    // 3. Serials return to in_stock at their sale-time batch.
    const saleItemIds = items.map((i) => i.id);
    if (saleItemIds.length > 0) {
      await tx
        .update(serialNumbers)
        .set({ status: "in_stock" })
        .where(
          and(
            eq(serialNumbers.businessId, businessId),
            inArray(serialNumbers.saleItemId, saleItemIds),
            eq(serialNumbers.status, "sold"),
          ),
        );
    }

    // 4. Gift-card redemptions on this sale — positive void_restore rows
    //    (append-only reversal, never deletion).
    const giftRedemptions = await tx
      .select({ amount: giftCardTransactions.amount, giftCardId: giftCardTransactions.giftCardId })
      .from(giftCardTransactions)
      .where(
        and(
          eq(giftCardTransactions.businessId, businessId),
          eq(giftCardTransactions.sourceType, "redeem"),
          eq(giftCardTransactions.sourceId, saleId),
        ),
      );
    for (const redemption of giftRedemptions) {
      await tx.insert(giftCardTransactions).values({
        businessId,
        giftCardId: redemption.giftCardId,
        amount: roundMoney(Math.abs(Number(redemption.amount))),
        sourceType: "void_restore",
        sourceId: saleId,
        actorUserId,
        note: `Sale ${sale.invoiceNumber} voided — restored`,
      });
    }

    // 5. Store-credit spends on this sale — same append-only reversal.
    const creditSpends = await tx
      .select({ amount: customerCredits.amount, customerId: customerCredits.customerId })
      .from(customerCredits)
      .where(
        and(
          eq(customerCredits.businessId, businessId),
          eq(customerCredits.sourceType, "sale_payment"),
          eq(customerCredits.sourceId, saleId),
        ),
      );
    for (const spend of creditSpends) {
      await tx.insert(customerCredits).values({
        businessId,
        customerId: spend.customerId,
        amount: roundMoney(Math.abs(Number(spend.amount))),
        sourceType: "void_restore",
        sourceId: saleId,
        actorUserId,
        note: `Sale ${sale.invoiceNumber} voided — restored`,
      });
    }

    // 6. Loyalty: earned points reversed on the PAID portion (the earn base
    //    never exceeded it); redeemed points restored in full — exactly once
    //    because the void itself is once-only.
    if (sale.customerId !== null) {
      const paidAmount = roundMoney(
        Number(sale.finalTotal) - Number(sale.dueAmount),
      );
      if (paidAmount > 0) {
        await reverseLoyaltyPointsInTx(tx, {
          businessId,
          customerId: sale.customerId,
          refundedAmount: paidAmount,
          sourceId: saleId,
        });
      }
      await restoreRedeemedPointsInTx(tx, {
        businessId,
        customerId: sale.customerId,
        saleId,
        refundId: saleId,
        refundTotal: Number(sale.finalTotal),
        saleFinalTotal: Number(sale.finalTotal),
      });
    }

    await reverseCommissionsForRefundInTx(tx, {
      businessId, saleId, refundId: null, cumulativeRefundTotal: 0,
      saleFinalTotal: Number(sale.finalTotal ?? 0),
    });

    // 8. Coupon + promotion usage counters — the voided sale never happened,
    //    so its usage is released (counter tables, not financial history).
    //    The coupon's denormalized used_count is decremented alongside the
    //    redemption-row delete — evaluateCouponInTx limits on usedCount.
    const voidedRedemptions = await tx
      .select({ couponId: couponRedemptions.couponId })
      .from(couponRedemptions)
      .where(
        and(
          eq(couponRedemptions.saleId, saleId),
          eq(couponRedemptions.businessId, businessId),
        ),
      );
    for (const redemption of voidedRedemptions) {
      await tx
        .update(coupons)
        .set({
          usedCount: sql`greatest(0, ${coupons.usedCount} - 1)`,
          updatedAt: new Date(),
        })
        .where(and(eq(coupons.id, redemption.couponId), eq(coupons.businessId, businessId)));
    }
    await tx.delete(couponRedemptions).where(
      and(
        eq(couponRedemptions.saleId, saleId),
        eq(couponRedemptions.businessId, businessId),
      ),
    );
    await tx.delete(promotionUsage).where(
      and(eq(promotionUsage.saleId, saleId), eq(promotionUsage.businessId, businessId)),
    );

    // 9. Drawer: the cash portion leaves the open session (idempotent by the
    //    reference-unique index; no session = GL-only reversal, honest).
    const cashPayments = await tx
      .select({ amount: salePayments.amount })
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, saleId),
          eq(salePayments.businessId, businessId),
          eq(salePayments.paymentMethod, "cash"),
        ),
      );
    const cashTotal = roundMoney(
      cashPayments.reduce((sum, p) => sum + Number(p.amount ?? 0), 0),
    );
    if (cashTotal > 0 && actorUserId !== null && !storeVoid?.cloud) {
      await recordSaleVoidCashOutInTx(
        tx,
        businessId,
        actorUserId,
        locationId,
        cashTotal,
        saleId,
        terminalId,
      );
    }

    // 10. Warranties of the voided sale end (coverage never existed).
    await voidWarrantiesForSale(tx, {
      businessId,
      saleId,
      refundId: saleId,
      reason: `sale_void:${saleId}`,
    });

    // 11. Mark voided — the invoice number stays reserved forever.
    await tx
      .update(sales)
      .set({
        status: "cancelled",
        cancelReason: reason,
        cancelledByUserId: actorUserId,
        cancelledAt: storeVoid ? new Date(storeVoid.at) : new Date(),
      })
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
    await releaseEligibleInvoiceCommissionInTx(tx, businessId, saleId);

    const [unconfirmed] = await tx.select({id:salePaymentIntents.id}).from(salePaymentIntents).where(and(
      eq(salePaymentIntents.businessId,businessId),eq(salePaymentIntents.saleId,saleId),
      eq(salePaymentIntents.status,"pending"),
      sql`(${salePaymentIntents.provider}='sslcommerz' OR ${salePaymentIntents.providerTxnId} IS NOT NULL)`,
    )).limit(1);
    if (unconfirmed) throw new ConflictError("Verify outstanding electronic payments before voiding this invoice.");
    // 11b. E3-005: pending payment intents die with the sale — a gateway
    // verify racing the void is refused by saleIntents (E3-003), and any
    // intent still pending is cancelled here so it can never capture on a
    // cancelled invoice.
    await tx
      .update(salePaymentIntents)
      .set({
        status: "cancelled",
        lastError: `Sale voided: ${reason}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(salePaymentIntents.saleId, saleId),
          eq(salePaymentIntents.businessId, businessId),
          eq(salePaymentIntents.status, "pending"),
        ),
      );

    // 12. Finance journal: exact mirrored reversal via the tested primitive
    //     (original marked reversed; duplicates blocked). No silent deletion.
    const saleEntries = await tx
      .select({ id: journalEntries.id, sourceType: journalEntries.sourceType })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.businessId, businessId),
          inArray(journalEntries.sourceType, ["sale", "sale_delivery_fee_adjustment"]),
          eq(journalEntries.sourceId, saleId),
          eq(journalEntries.status, "posted"),
        ),
      );
    for (const saleEntry of saleEntries) {
      const reverse = saleEntry.sourceType === "sale" ? reverseEntry : reverseSaleDeliveryFeeJournalInTx;
      await reverse(tx, {
        businessId,
        entryId: saleEntry.id,
        reason: `Sale ${sale.invoiceNumber} voided: ${reason}`,
        ...(storeVoid && {entryDate:storeVoid.day}),
        actorUserId,
      });
    }

    // 12b. F2-002: due collections posted AFTER the sale (due-management
    // receipts / intent captures) are their own journal entries keyed on
    // the payment row — the sale-entry reversal does not touch them. Void
    // must reverse each one or GL cash stays overstated and 1040 goes
    // negative for an invoice that no longer exists.
    const salePaymentRows = await tx
      .select({ id: salePayments.id })
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, saleId),
          eq(salePayments.businessId, businessId),
        ),
      );
    for (const payment of salePaymentRows) {
      const [collectionEntry] = await tx
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.businessId, businessId),
            eq(journalEntries.sourceType, "sale_due_collection"),
            eq(journalEntries.sourceId, payment.id),
            eq(journalEntries.status, "posted"),
          ),
        )
        .limit(1);
      if (collectionEntry) {
        await reverseEntry(tx, {
          businessId,
          entryId: collectionEntry.id,
          reason: `Due collection reversed: sale ${sale.invoiceNumber} voided`,
          actorUserId,
        });
      }
    }

    // 12c. Q3-001: receipt-share links die with the sale — a live public
    // token would otherwise keep serving the cancelled invoice's receipt
    // (totals, customer name/phone/address) until its TTL expired. The
    // public fetch also refuses non-completed sales (defense in depth).
    await tx
      .update(receiptShareTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(receiptShareTokens.businessId, businessId),
          eq(receiptShareTokens.saleId, saleId),
          isNull(receiptShareTokens.revokedAt),
        ),
      );

    // 12d. D2-001: landed-cost share of the RESTORED units. A landed-cost
    // document posted AFTER this sale expensed the then-sold units' share
    // ("Landed cost on already-sold units", DR 5010). Voiding returns those
    // units to batches whose per-unit value already includes the share —
    // the next sale would expense it AGAIN while the original debit never
    // reversed (GL: 1050 rises with no offset, COGS double-counted). Every
    // document posted after the sale, per restored batch, has a persisted
    // per-unit allocation row — move that share back to inventory
    // (DR 1050 / CR 5010) and record it as landedCostAdjustments.
    // (landedCostAdjustments.createdBy is NOT NULL — the adjustment only
    // happens for user-driven voids.)
    if (
      sale.createdAt &&
      restoredBatches.length > 0 &&
      actorUserId != null
    ) {
      const restoredBatchIds = [
        ...new Set(restoredBatches.map((r) => r.batchId)),
      ];
      const postSaleRows = await tx
        .select({
          landedCostId: landedCostAllocations.landedCostId,
          inventoryBatchId: landedCostAllocations.inventoryBatchId,
          allocatedPerUnit: landedCostAllocations.allocatedPerUnit,
        })
        .from(landedCostAllocations)
        .innerJoin(
          landedCosts,
          eq(landedCosts.id, landedCostAllocations.landedCostId),
        )
        .where(
          and(
            eq(landedCostAllocations.businessId, businessId),
            inArray(landedCostAllocations.inventoryBatchId, restoredBatchIds),
            gt(landedCosts.postedAt, sale.createdAt),
            // Only posted (or later adjusted) documents carry expensed share.
            inArray(landedCosts.status, ["posted", "adjusted"]),
          ),
        );
      const reversalByDoc = new Map<number, number>();
      for (const row of postSaleRows) {
        const lot = restoredBatches.find(
          (r) => r.batchId === row.inventoryBatchId,
        );
        if (!lot) continue;
        const share = roundMoney(Number(row.allocatedPerUnit) * lot.quantity);
        if (share <= 0.005) continue;
        reversalByDoc.set(
          row.landedCostId,
          roundMoney((reversalByDoc.get(row.landedCostId) ?? 0) + share),
        );
      }
      let totalReversal = 0;
      for (const [docId, amount] of reversalByDoc) {
        if (amount <= 0.005) continue;
        totalReversal = roundMoney(totalReversal + amount);
        await tx.insert(landedCostAdjustments).values({
          businessId,
          landedCostId: docId,
          adjustmentType: "reversal",
          previousAllocatedAmount: 0,
          newAllocatedAmount: 0,
          // The document's total allocation does not change — the SPLIT
          // does: expensed COGS moves back to inventory.
          adjustmentAmount: 0,
          inventoryAmount: amount,
          cogsAmount: -amount,
          reason: `Sale ${sale.invoiceNumber} voided — ${amount.toFixed(2)} of landed cost moved from expensed COGS back to inventory (restored units)`,
          referenceType: "sale_void",
          referenceId: saleId,
          createdBy: actorUserId,
        });
      }
      if (totalReversal > 0.005) {
        await postJournalEntry(tx, {
          businessId,
          memo: `Landed-cost share of voided sale ${sale.invoiceNumber} returned to inventory`,
          sourceType: "sale_void_landed_cost",
          sourceId: saleId,
          cashFlowCategory: "operating",
          lines: [
            {
              accountCode: "1050",
              debit: totalReversal,
              locationId,
              description: "Landed cost returned to inventory (sale void)",
            },
            {
              accountCode: "5010",
              credit: totalReversal,
              locationId,
              description: "Landed cost COGS reversal (sale void)",
            },
          ],
          actorUserId,
        });
      }
    }

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.void",
      approvalId,
      entityType: "sale",
      entityId: saleId,
      locationId,
      metadata: {
        invoiceNumber: sale.invoiceNumber,
        reason,
        ...(storeVoid && {origin:storeVoid.origin,event:storeVoid.event,recordedAt:storeVoid.at}),
        finalTotal: Number(sale.finalTotal),
        itemCount: items.length,
      },
    });

    publishRealtime(businessId, locationId, { kind: "stock.changed", locationId });
    return {
      saleId,
      invoiceNumber: sale.invoiceNumber,
      status: "cancelled",
    };
}
