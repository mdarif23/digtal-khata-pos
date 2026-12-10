import { sql } from "drizzle-orm";
import { loadForecastSummary } from "../demandAnalytics/forecastSummary.service.js";
import { db } from "../../db/schema/index.js";
import { resolveTaxRulesForSale } from "../sales/sales.service.js";
import { getPricingSettingsView } from "./pricing.service.js";
import { costChange, readSupplierCostChanges, type SupplierCostChange } from "./pricing.supplierCosts.js";
import { grossMarginAt, suggestMarginPrice } from "./pricing.scenario.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { applyFinalRounding, microsToMoney, moneyToMicros } from "./pricing.money.js";

interface CatalogCost extends Record<string, unknown> {
  variantId: number;
  name: string;
  sku: string;
  price: number;
  minimum: number | null;
  onHandCost: number | null;
}

export async function getPricingRecommendations(businessId: number, locationId: number, target?: number,
  access: { forecasts: boolean; purchasing: boolean } = { forecasts: false, purchasing: false },
) {
  const result = await db.transaction(async (tx) => {
    const changes = await readSupplierCostChanges(tx, { businessId, locationId, includeFirstReceipt: true });
    const latest = new Map<number, SupplierCostChange>();
    for (const change of changes) if (!latest.has(change.variantId) && Number.isFinite(change.landedCost) && change.landedCost >= 0) latest.set(change.variantId, change);

    const catalog = await tx.execute<CatalogCost>(sql`
      WITH inventory AS (
        SELECT variant_id, CASE WHEN bool_and(landed_cost_per_unit IS NOT NULL
          AND landed_cost_per_unit >= 0 AND landed_cost_per_unit < 'Infinity'::numeric)
          THEN (sum(quantity_remaining::numeric * landed_cost_per_unit)
          / nullif(sum(quantity_remaining::numeric), 0))::float8 END AS cost
        FROM inventory_batches
        WHERE business_id = ${businessId} AND location_id = ${locationId}
          AND quantity_remaining > 0 AND quantity_remaining < 'Infinity'::float8
          AND (expiry_date IS NULL OR expiry_date >= current_date)
        GROUP BY variant_id
      )
      SELECT pv.id AS "variantId", p.name, pv.sku, pv.selling_price::float8 AS price,
        pv.min_selling_price::float8 AS minimum, inventory.cost AS "onHandCost"
      FROM product_variants pv JOIN products p ON p.id = pv.product_id AND p.business_id = pv.business_id
      LEFT JOIN inventory ON inventory.variant_id = pv.id
      WHERE pv.business_id = ${businessId} AND pv.status = 'active' AND p.status = 'active'
    `);
    const available = catalog.rows.filter(({ variantId, onHandCost }) => onHandCost != null || latest.has(variantId));
    const taxes = await resolveTaxRulesForSale(tx, businessId, locationId, new Date(), available.map((row) => row.variantId));
    const settings = await getPricingSettingsView(businessId, tx);
    const targetMargin = Math.max(target ?? settings.minMarginPercent ?? 20, settings.minMarginPercent ?? 0);
    const rows = available.flatMap((variant) => {
      const change = latest.get(variant.variantId);
      const cost = change?.landedCost ?? variant.onHandCost;
      if (cost == null || !Number.isFinite(cost) || cost < 0) return [];
      const delta = change?.previousLandedCost == null ? null : costChange(change.previousLandedCost, change.landedCost);
      const purchaseDelta = change?.previousPurchaseCost == null ? null : costChange(change.previousPurchaseCost, change.purchaseCost);
      const costDirection = delta?.amount || purchaseDelta?.amount || 0;
      const inclusiveVat = (taxes.get(variant.variantId) ?? []).reduce((sum, tax) => sum + (tax.isInclusive ? tax.rate : 0), 0);
      const taxFactor = 1 + inclusiveVat / 100;
      const netPrice = variant.price / taxFactor;
      const margin = grossMarginAt(netPrice, cost);
      const belowCost = netPrice < cost;
      const belowTarget = margin != null && margin < targetMargin;
      const reason: "below_cost" | "below_target" | "supplier_increase" | "supplier_decrease" | null =
        belowCost ? "below_cost" : belowTarget ? "below_target"
          : costDirection > 0 ? "supplier_increase"
            : costDirection < 0 ? "supplier_decrease" : null;
      if (!reason) return [];
      const targetPrice = suggestMarginPrice(cost, targetMargin, inclusiveVat, settings.roundingIncrement);
      const minimum = variant.minimum == null ? 0 : microsToMoney(applyFinalRounding(
        moneyToMicros(variant.minimum), settings.roundingIncrement, "up",
      ));
      // A cost decrease is a review opportunity. Recommendations never
      // silently propose a price cut on the assumption that demand will rise.
      const suggestedPrice = targetPrice == null ? null : Math.max(variant.price, minimum, targetPrice);
      return [{
        variantId: variant.variantId, name: variant.name, sku: variant.sku, currentPrice: variant.price,
        locationId, cost, costBasis: change ? "supplier_landed" : "sellable_on_hand", inclusiveVat,
        previousMargin: change?.previousLandedCost == null ? null : grossMarginAt(netPrice, change.previousLandedCost),
        onHandMargin: variant.onHandCost == null ? null : grossMarginAt(netPrice, variant.onHandCost),
        replacementMargin: change ? grossMarginAt(netPrice, change.landedCost) : null,
        margin, suggestedPrice, expectedMargin: suggestedPrice == null ? null : grossMarginAt(suggestedPrice / taxFactor, cost),
        priceChangePercent: suggestedPrice != null && variant.price > 0
          ? (suggestedPrice - variant.price) / variant.price * 100 : null,
        impactPerUnit: suggestedPrice == null ? null : roundMoney((suggestedPrice - variant.price) / taxFactor),
        reason, status: "review" as const, supplierChange: access.purchasing ? change ?? null : null,
        costChangePercent: delta?.percent ?? null,
        purchaseCostChangePercent: purchaseDelta?.percent ?? null,
        supplierCostIncreased: costDirection > 0,
      }];
    });
    const priority = { below_cost: 0, below_target: 1, supplier_increase: 2, supplier_decrease: 3 } as const;
    rows.sort((a, b) => priority[a.reason] - priority[b.reason] || (a.margin ?? -Infinity) - (b.margin ?? -Infinity)
      || (b.costChangePercent ?? 0) - (a.costChangePercent ?? 0) || a.variantId - b.variantId);
    return {
      targetMargin,
      total: rows.length,
      belowCost: rows.filter((row) => row.reason === "below_cost").length,
      supplierIncreases: rows.filter((row) => row.supplierCostIncreased).length,
      missingCost: catalog.rows.length - available.length,
      rows: rows.slice(0, 30),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  const forecasts = access.forecasts && result.rows.length
    ? await loadForecastSummary(businessId, locationId, result.rows.map(({ variantId }) => variantId),
      90, 30, access.purchasing)
    : [];
  const byVariant = new Map(forecasts.map((entry) => [entry.variantId, entry]));
  return { ...result, rows: result.rows.map((row) => {
    const forecast = byVariant.get(row.variantId);
    return { ...row, forecastAssumptions: forecast ? {
      horizonDays: forecast.forecast.horizon,
      units: forecast.forecast.selected?.horizonUnits ?? null,
      confidence: forecast.forecast.confidence.level,
      stockout: forecast.plan?.stockout ?? null,
      scheduledIncomingUnits: forecast.plan?.scheduledIncomingUnits ?? null,
      inventoryReview: forecast.plan?.stockout ? "Review incoming supply before running a discount." : null,
    } : null };
  }) };
}
