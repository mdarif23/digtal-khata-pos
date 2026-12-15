import { db } from "../../db/schema/index.js";
import type { DbLike } from "../../services/audit.js";
import { NotFoundError } from "../../utils/handleError.js";
import { eligibleDemand } from "../demandAnalytics/demandAnalytics.calculations.js";
import type { DemandWindow, ForecastHorizon } from "../demandAnalytics/demandAnalytics.calculations.js";
import { loadDemandForecast } from "../demandAnalytics/demandAnalytics.service.js";
import { listPurchaseUnitsForVariant } from "../uom/uom.service.js";
import { calculateLeadTime } from "./leadTime.calculations.js";
import { calculateReplenishment, type SafetyStockPolicy } from "./replenishment.calculations.js";
import { readLeadTimeObservations, readLeadTimeSupplier, readProjectionInventory } from "./replenishment.query.js";

export interface ProjectionOptions {
  window: DemandWindow;
  horizon: ForecastHorizon;
  reviewDays: number;
  safetyStock: SafetyStockPolicy;
  supplierId?: number | undefined;
  packConversionId?: number | undefined;
  minimumOrderQuantity: number;
  maximumOrderQuantity: number | null;
  useLaunchReviewDays?: boolean | undefined;
}

export async function loadReplenishment(businessId: number, locationId: number, variantId: number, options: ProjectionOptions) {
  return db.transaction(async (tx) => {
    const context = await loadReplenishmentContext(tx, businessId, locationId, variantId, options, true);
    const supplier = await readLeadTimeSupplier(tx, businessId, locationId, variantId, context.demand.asOf, options.supplierId);
    if (!supplier && options.supplierId !== undefined) throw new NotFoundError("Active supplier not found.");
    return projectForSupplier(tx, context, options, supplier);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function loadReplenishmentContext(
  tx: DbLike, businessId: number, locationId: number, variantId: number, options: Pick<ProjectionOptions, "window" | "horizon">,
  allowScheduled = false,
) {
  const demand = await loadDemandForecast(businessId, locationId, variantId, options.window, options.horizon, tx, allowScheduled);
  if (!demand) throw new NotFoundError("Variant not found.");
  const stock = await readProjectionInventory(tx, businessId, locationId, variantId, demand.asOf, demand.forecastStart);
  if (!stock) throw new NotFoundError("Variant not found.");
  const purchaseUnits = await listPurchaseUnitsForVariant(tx, businessId, variantId);
  return { demand, stock, purchaseUnits, businessId, locationId, variantId };
}

export async function projectForSupplier(
  tx: DbLike, context: Awaited<ReturnType<typeof loadReplenishmentContext>>, options: ProjectionOptions,
  supplier?: { supplierId: number; configuredDays: number | null },
) {
  const { demand, stock, purchaseUnits, businessId, locationId, variantId } = context;
  const conversionId = options.packConversionId ?? null;
  const purchaseUnit = purchaseUnits.units.find(({ uomConversionId }) => uomConversionId === conversionId);
  if (!purchaseUnit) throw new NotFoundError("Active purchase unit not found for this variant.");
  const orderMultiple = conversionId === null && stock.soldByWeight ? 0.001 : purchaseUnit.conversionFactor;
  const { leadTime, projection, minimumOrderQuantity } = await buildReplenishmentProjection(tx, context, options, orderMultiple, supplier);
  const { packages, ...recommendation } = projection.recommendation;
  return {
    variantId,
    locationId,
    timezone: demand.timezone,
    asOf: demand.asOf,
    forecastRefreshedAt: demand.forecastRefreshedAt,
    projectionStart: demand.forecastStart,
    forecast: {
      horizon: options.horizon,
      selected: demand.forecast.selected,
      confidence: demand.forecast.confidence,
    },
    leadTime,
    ...projection,
    recommendation: {
      ...recommendation,
      purchaseUnits: conversionId === null ? recommendation.quantity : packages,
      purchaseUnit: {
        conversionId,
        label: purchaseUnit.unitName,
        baseUnitsPerUnit: purchaseUnit.conversionFactor,
        minimumOrderQuantity,
        maximumOrderQuantity: options.maximumOrderQuantity,
      },
    },
  };
}

export async function buildReplenishmentProjection(
  tx: DbLike, context: Omit<Awaited<ReturnType<typeof loadReplenishmentContext>>, "purchaseUnits">,
  options: ProjectionOptions, orderMultiple: number, supplier?: { supplierId: number; configuredDays: number | null },
) {
  const { demand, stock, businessId, locationId, variantId } = context;
  const observations = supplier
    ? await readLeadTimeObservations(tx, businessId, locationId, variantId, supplier.supplierId, demand.asOf, demand.timezone)
    : [];
  const leadTime = calculateLeadTime(supplier?.supplierId ?? null, supplier?.configuredDays ?? null, observations);
  const launch = demand.forecast.selected?.model.method === "launch_assumption" ? demand.forecast.planning?.launch : null;
  const minimumOrderQuantity = options.minimumOrderQuantity || launch?.initialPurchase || 0;
  const projection = calculateReplenishment({
    ...stock,
    today: demand.forecastStart,
    horizon: options.horizon,
    dailyDemand: demand.forecast.selected?.dailyUnits ?? null,
    dailyProfile: demand.forecast.selected?.dailyProfile ?? undefined,
    targetFloor: launch?.minimumUnits,
    confidence: demand.forecast.confidence.level,
    eligibleDemand: demand.days.map(eligibleDemand).filter((units) => units !== null),
    reviewDays: options.useLaunchReviewDays === false ? options.reviewDays : launch?.reviewDays ?? options.reviewDays,
    safetyStock: launch && options.safetyStock.method === "unconfigured"
      ? { method: "fixed", units: launch.safetyUnits } : options.safetyStock,
    leadTime,
    orderMultiple,
    minimumOrderQuantity,
    maximumOrderQuantity: options.maximumOrderQuantity,
  });
  return { leadTime, projection, minimumOrderQuantity };
}
