import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { priceAlertSettings } from "../../db/schema/priceAlertSettings.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { buildVariantNameFromLabel } from "../../utils/variantDisplay.js";
import type { DbTransaction } from "../purchases/purchase.types.js";
import { notifyInTx } from "../../services/notifications.js";
import { readSupplierCostChanges, costChange } from "../pricing/pricing.supplierCosts.js";
import { grossMarginAt } from "../pricing/pricing.scenario.js";
import { getPricingSettingsView } from "../pricing/pricing.service.js";
import { resolveTaxRulesForSale } from "../sales/sales.service.js";
import { readReceiptPriceChanges } from "./receiptPriceChanges.js";

export interface AlertSettings {
  enabled: boolean;
  increaseThresholdPercent: number;
}

export async function getAlertSettings(
  businessId: number,
): Promise<AlertSettings> {
  const [row] = await db
    .select({
      enabled: priceAlertSettings.enabled,
      increaseThresholdPercent: priceAlertSettings.increaseThresholdPercent,
    })
    .from(priceAlertSettings)
    .where(eq(priceAlertSettings.businessId, businessId))
    .limit(1);
  if (!row) {
    return { enabled: false, increaseThresholdPercent: 10 };
  }
  return {
    enabled: row.enabled,
    increaseThresholdPercent: Number(row.increaseThresholdPercent),
  };
}

export async function updateAlertSettings(
  businessId: number,
  input: AlertSettings,
): Promise<AlertSettings> {
  await db
    .insert(priceAlertSettings)
    .values({
      businessId,
      enabled: input.enabled,
      increaseThresholdPercent: input.increaseThresholdPercent,
    })
    .onConflictDoUpdate({
      target: priceAlertSettings.businessId,
      set: {
        enabled: input.enabled,
        increaseThresholdPercent: input.increaseThresholdPercent,
        updatedAt: new Date(),
      },
    });
  return getAlertSettings(businessId);
}

/**
 * Called after receiving and posted landed-cost allocations, in a savepoint.
 * Only accepted batch costs can trigger alerts or change the margin outlook.
 */
export async function checkPriceIncreasesInTx(
  tx: DbTransaction,
  scope: { businessId: number; purchaseId: number; supplierId: number | null; locationId: number; batchIds: number[] },
): Promise<void> {
  const { businessId, purchaseId, supplierId, locationId, batchIds } = scope;
  if (!supplierId || batchIds.length === 0) return;

  const [settings] = await tx.select().from(priceAlertSettings)
    .where(eq(priceAlertSettings.businessId, businessId)).limit(1);
  if (!settings?.enabled) return;
  const threshold = Number(settings.increaseThresholdPercent);
  const receiptChanges = await readReceiptPriceChanges(tx, { businessId, purchaseId, supplierId, locationId, batchIds });
  // Older batch-only callers have no receipt IDs to compare.
  const changes = receiptChanges.length ? receiptChanges : (await readSupplierCostChanges(tx, {
    businessId, purchaseId, supplierId, locationId, batchIds,
  })).map((change) => ({ ...change, receiptId: null, previousReceiptId: null, currency: null }));
  if (changes.length === 0) return;

  const variantIds = [...new Set(changes.map((item) => item.variantId))];
  const nameRows = await tx.select({
      id: productVariants.id, sellingPrice: productVariants.sellingPrice, productName: products.name,
      variantOptions: sql<string | null>`(
        SELECT string_agg(vo.value, ', ' ORDER BY vv.option_id)
        FROM variant_values vv JOIN variant_options vo ON vo.id = vv.option_id
        WHERE vv.variant_id = ${productVariants.id}
      )`,
    }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(productVariants.businessId, businessId), inArray(productVariants.id, variantIds)));
  const pricing = await getPricingSettingsView(businessId, tx);
  const taxes = await resolveTaxRulesForSale(tx, businessId, locationId, new Date(), variantIds);
  const variants = new Map(nameRows.map((row) => [row.id, row]));

  for (const change of changes) {
    if (change.previousPurchaseCost == null || !Number.isFinite(change.previousPurchaseCost) || !Number.isFinite(change.purchaseCost)) continue;
    const variant = variants.get(change.variantId);
    if (!variant) continue;
    const price = Number(variant.sellingPrice);
    const embeddedVat = (taxes.get(change.variantId) ?? []).reduce((sum, tax) => sum + (tax.isInclusive ? tax.rate : 0), 0);
    const netPrice = price / (1 + embeddedVat / 100);
    const purchase = costChange(change.previousPurchaseCost, change.purchaseCost);
    const landed = change.previousLandedCost !== null && change.landedCost !== null &&
      Number.isFinite(change.previousLandedCost) && Number.isFinite(change.landedCost)
      ? costChange(change.previousLandedCost, change.landedCost) : null;
    const previousMargin = change.previousLandedCost === null ? null : grossMarginAt(netPrice, change.previousLandedCost);
    const replacementMargin = change.landedCost === null ? null : grossMarginAt(netPrice, change.landedCost);
    const floor = pricing.minMarginPercent ?? 0;
    const brokeMargin = previousMargin != null && replacementMargin != null &&
      previousMargin >= floor && replacementMargin < floor;
    const significant = (delta: typeof purchase) => delta.amount !== 0 &&
      (delta.percent == null || Math.abs(delta.percent) >= threshold);
    const landedSignal = landed !== null && (significant(landed) || brokeMargin);
    if (!significant(purchase) && !landedSignal) continue;
    // An increase on one basis should not be hidden by a decrease on the other.
    const basis = landedSignal && !(significant(purchase) && purchase.amount > 0 && landed.amount < 0) ? "landed" : "purchase";
    const delta = basis === "landed" ? landed! : purchase;
    const increased = delta.amount > 0;
    const kind = increased ? "price_increase" : "price_decrease";
    const oldCost = basis === "landed" ? change.previousLandedCost! : change.previousPurchaseCost;
    const newCost = basis === "landed" ? change.landedCost! : change.purchaseCost;
    const percentChange = delta.percent == null ? null : Number(delta.percent.toFixed(2));
    const productName = buildVariantNameFromLabel(variant.productName, variant.variantOptions);
    const evidenceKey = change.receiptId === null
      ? `${purchaseId}:${change.purchaseCost}:${change.landedCost}` : `receipt:${change.receiptId}`;
    const dedupeKey = `${kind}:${businessId}:${change.variantId}:${supplierId}:${evidenceKey}`;
    await notifyInTx(tx, {
      businessId, kind, severity: increased ? "warning" : "info",
      title: `${increased ? "Price increase" : "Price decrease"}: ${productName}`.slice(0, 120),
      body: `${change.currency ? `${change.currency} ` : ""}${oldCost.toFixed(2)} → ${newCost.toFixed(2)}${percentChange == null ? "" : ` (${delta.amount > 0 ? "+" : ""}${percentChange}%)`} ${basis} cost from ${change.supplierName}.` +
        (replacementMargin == null ? "" : ` Replacement gross margin: ${replacementMargin.toFixed(2)}%.`),
      payload: {
        ...change, locationId, basis, currentSellingPrice: price,
        previousPrice: change.previousPurchaseCost, currentPrice: change.purchaseCost,
        amountChange: delta.amount, percentChange,
        previousMargin, replacementMargin,
      },
      dedupeKey, dedupeWindow: "exact",
    });
  }
}
