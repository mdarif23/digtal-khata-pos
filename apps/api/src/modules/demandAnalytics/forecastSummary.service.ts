import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { buildReplenishmentProjection, type ProjectionOptions } from "../replenishment/replenishment.service.js";
import { readLeadTimeSuppliers, readProjectionInventoryBatch } from "../replenishment/replenishment.query.js";
import type { DemandWindow, ForecastHorizon } from "./demandAnalytics.calculations.js";
import { loadStatisticalForecasts, resolveForecastBatch } from "./demandAnalytics.service.js";

export async function loadForecastSummary(
  businessId: number, locationId: number, variantIds: number[], window: DemandWindow, horizon: ForecastHorizon,
  includePurchasing: boolean,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '12s'`);
    const statistical = await loadStatisticalForecasts(businessId, locationId, variantIds, window, horizon, tx, true);
    const forecasts = await resolveForecastBatch(businessId, locationId, statistical, horizon, tx);
    const first = forecasts[0];
    if (!first) return [];
    const options = { window, horizon, reviewDays: 14, safetyStock: { method: "unconfigured" },
      minimumOrderQuantity: 0, maximumOrderQuantity: null } satisfies ProjectionOptions;
    const stockByVariant = includePurchasing ? await readProjectionInventoryBatch(tx, businessId, locationId,
      forecasts.map(({ variantId }) => variantId), first.asOf, first.forecastStart) : null;
    const suppliers = includePurchasing ? await readLeadTimeSuppliers(tx, businessId, locationId,
      forecasts.map(({ variantId }) => variantId), first.asOf) : null;
    const result = [];
    for (const demand of forecasts) {
      const { variantId } = demand;
      const { selected, confidence } = demand.forecast;
      const estimate = selected ? { model: { method: selected.model.method }, dailyUnits: selected.dailyUnits,
        horizonUnits: selected.horizonUnits } : null;
      const forecast = { horizon, selected: estimate, confidence };
      const stock = stockByVariant?.get(variantId);
      const { projection } = stock
        ? await buildReplenishmentProjection(tx, { demand, stock, businessId, locationId, variantId }, options,
          stock.soldByWeight ? 0.001 : 1, suppliers?.get(variantId))
        : { projection: null };
      const plan = projection ? { availability: projection.availability, stockout: projection.stockout,
        scheduledIncomingUnits: projection.inbound.reduce((total, supply) =>
          total + (supply.timing === "scheduled" ? supply.quantity : 0), 0),
        coverageDays: projection.coverageDays, hasProjection: projection.projectedInventory.length > 0,
        recommendation: { quantity: projection.recommendation.quantity, orderBy: projection.recommendation.orderBy,
          status: projection.recommendation.status } } : null;
      result.push({ variantId, forecast, plan, forecastRefreshedAt: demand.forecastRefreshedAt });
    }
    return result;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
