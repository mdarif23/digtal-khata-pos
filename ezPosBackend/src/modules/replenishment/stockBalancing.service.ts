import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { calendarDay } from "../demandAnalytics/forecastPlanning.calculations.js";
import type { BalanceInput } from "../demandAnalytics/forecastPlanning.schema.js";
import { readAdjustmentScope } from "../demandAnalytics/forecastPlanning.store.js";
import type { DemandWindow, ForecastHorizon } from "../demandAnalytics/demandAnalytics.calculations.js";
import { loadReplenishmentContext, projectForSupplier } from "./replenishment.service.js";
import { dispatchLayers, planStockBalance, transferableSurplus, transferNeed } from "./stockBalancing.calculations.js";
import type { StockLot } from "./replenishment.calculations.js";
import { comparePurchaseAtTransferQuantity } from "../purchasePlanning/purchasePlanning.service.js";
import { roundMoney } from "../../utils/roundMoney.js";

export async function loadStockBalance(
  businessId: number, destinationId: number, variantId: number, window: DemandWindow, horizon: ForecastHorizon,
  allowedIds: number[], input: BalanceInput, purchaseActor: number | null = null, canViewCost = false,
) {
  if (input.sourceIds.includes(destinationId)) throw new BadRequestError("Choose a different source location.");
  if (![destinationId, ...input.sourceIds].every((id) => allowedIds.includes(id))) throw new ForbiddenError("You do not have access to a selected location.");
  return db.transaction(async (tx) => {
    const sources = await tx.execute<{ id: number; name: string; enabled: boolean; minimumQuantity: number; maximumQuantity: number | null;
      leadDays: number | null; fixedCost: number | null; variableCost: number | null }>(sql`
      SELECT loc.id, loc.name, COALESCE(l.enabled, true) AS enabled, l.lead_days AS "leadDays",
        l.fixed_cost::float8 AS "fixedCost", l.variable_cost::float8 AS "variableCost",
        COALESCE(l.minimum_quantity,0)::float8 AS "minimumQuantity", l.maximum_quantity::float8 AS "maximumQuantity"
      FROM locations loc LEFT JOIN stock_transfer_lanes l ON l.business_id = loc.business_id AND l.source_id = loc.id
        AND l.destination_id = ${destinationId}
      WHERE loc.business_id = ${businessId} AND loc.status = 'active' AND loc.id = ANY(${sql.param(input.sourceIds)}::int[])
    `);
    if (sources.rows.length !== input.sourceIds.length) throw new ForbiddenError("A selected location is unavailable.");
    const transitDays = Math.max(input.transitDays, ...sources.rows.filter((source) => source.enabled).map((source) => source.leadDays ?? 0));
    const protectionDays = transitDays + input.reviewDays;
    if (protectionDays > horizon) throw new BadRequestError("Choose a horizon that covers the configured transfer lead time and review period.");
    const catalog = await readAdjustmentScope(tx, businessId, variantId);
    const dest = await loadReplenishmentContext(tx, businessId, destinationId, variantId, { window, horizon });
    const { forecastStart: today } = dest.demand;
    const arrival = calendarDay(today, transitDays);
    const end = calendarDay(today, protectionDays - 1);
    const outstanding = await tx.execute<{ quantity: number }>(sql`
      SELECT COALESCE(SUM(i.quantity - i.quantity_shipped), 0)::float8 AS quantity
      FROM stock_transfers t JOIN stock_transfer_items i ON i.business_id = t.business_id AND i.transfer_id = t.id
      WHERE t.business_id = ${businessId} AND t.status = 'draft' AND i.variant_id = ${variantId}
        AND t.to_location_id = ${destinationId}
    `);
    const projectionOptions = { window, horizon, reviewDays: input.reviewDays, useLaunchReviewDays: false,
      safetyStock: { method: "fixed" as const, units: input.destinationSafetyUnits },
      minimumOrderQuantity: 0, maximumOrderQuantity: null };
    const projection = await projectForSupplier(tx, dest, projectionOptions);
    const plannedIncoming = (outstanding.rows[0]?.quantity ?? 0) +
      projection.inbound.filter((row) => row.kind === "transfer" && row.timing === "undated").reduce((sum, row) => sum + row.quantity, 0);
    const destinationReason = projection.availability.available === null ? "unreconciled_inventory" :
      !projection.forecast.selected ? "insufficient_demand" : null;
    const need = destinationReason ? null : transferNeed(projection.projectedInventory.slice(0, protectionDays),
      transitDays, input.destinationSafetyUnits, 0);
    const candidates = [];
    const sourceLots = new Map<number, StockLot[]>();
    if (need !== null && need > 0) {
      for (const source of sources.rows) {
        if (!source.enabled) {
          candidates.push({ ...source, available: null, surplus: 0, reason: "route_disabled" });
          continue;
        }
        const context = await loadReplenishmentContext(tx, businessId, source.id, variantId, { window, horizon });
        const sourceProjection = await projectForSupplier(tx, context, projectionOptions);
        sourceLots.set(source.id, context.stock.lots);
        const statistical = context.demand.forecast.statistical?.dailyProfile;
        const effective = context.demand.forecast.selected?.dailyProfile;
        const available = sourceProjection.availability.available;
        const serial = catalog.trackingType === "serial" ? await tx.execute<{ reconciled: boolean }>(sql`
          SELECT COALESCE(BOOL_AND(b.quantity_remaining = (SELECT COUNT(*) FROM serial_numbers s
            WHERE s.business_id = b.business_id AND s.variant_id = b.variant_id AND s.location_id = b.location_id
              AND s.batch_id = b.id AND s.status = 'in_stock')), true) AS reconciled
          FROM inventory_batches b WHERE b.business_id = ${businessId} AND b.location_id = ${source.id}
            AND b.variant_id = ${variantId} AND b.quantity_remaining > 0
            AND (b.expiry_date IS NULL OR b.expiry_date >= ${today}::date)
        `) : null;
        const surplus = statistical && available !== null ? transferableSurplus({
          available, draftUnits: 0, today, arrival, protectionEnd: end, lots: context.stock.lots,
          serialReconciled: serial?.rows[0]?.reconciled ?? true,
          sourceDemand: statistical.slice(0, protectionDays).map((units, index) => Math.max(units, effective?.[index] ?? 0)),
          safetyUnits: input.sourceSafetyUnits,
        }) : 0;
        candidates.push({ ...source, available, surplus,
          reason: available === null ? "unreconciled_inventory" : !statistical ? "insufficient_source_demand" :
            serial?.rows[0]?.reconciled === false ? "unreconciled_serials" : surplus === 0 ? "no_safe_surplus" : null });
      }
    }
    const sourceLanes = new Map(candidates.map((source) => [source.id, source]));
    const allocations = new Map(planStockBalance([
      ...candidates.map((source) => ({ id: source.id, excess: source.surplus, shortage: 0 })),
      { id: destinationId, excess: 0, shortage: need ?? 0 },
    ], (from) => sourceLanes.get(from)).map((row) => [row.fromId, row.quantity]));
    let remaining = need ?? 0;
    const recommendations = candidates.sort((a, b) => b.surplus - a.surplus || a.id - b.id).map((source) => {
      const quantity = allocations.get(source.id) ?? 0;
      remaining -= quantity;
      const cost = quantity > 0 ? roundMoney((canViewCost ? source.fixedCost ?? input.transferCost : input.transferCost)
        + (canViewCost ? source.variableCost ?? 0 : 0) * quantity) : 0;
      return { id: source.id, name: source.name, available: source.available, surplus: source.surplus,
        layers: dispatchLayers(sourceLots.get(source.id) ?? [], today, end, quantity),
        reason: source.reason, quantity, availableAfterDispatch: source.available === null ? null : source.available - quantity,
        estimatedCost: cost, costPerUnit: quantity > 0 ? cost / quantity : null };
    });
    const money = await tx.execute<{ currency: string }>(sql`SELECT currency FROM businesses WHERE id = ${businessId}`);
    const suggestedQuantity = (need ?? 0) - remaining;
    const estimatedTransferSpend = roundMoney(recommendations.reduce((sum, row) => sum + row.estimatedCost, 0));
    const purchaseAlternatives = purchaseActor !== null && suggestedQuantity > 0 ? await comparePurchaseAtTransferQuantity(tx,
      { businessId, locationId: destinationId, actorUserId: purchaseActor }, variantId,
      { window, horizon, safetyUnits: input.destinationSafetyUnits }, suggestedQuantity, arrival) : [];
    const comparableCost = purchaseAlternatives.find((offer) => offer.estimatedTotal !== null)?.estimatedTotal ?? null;
    return { currency: money.rows[0]!.currency, arrival, need, plannedIncoming, remaining: need === null ? null : remaining,
      stockout: projection.stockout, destinationReason, transferCost: input.transferCost, recommendations,
      destinationAvailable: projection.availability.available, suggestedQuantity, estimatedTransferSpend,
      purchaseAlternatives, estimatedPurchaseDifference: comparableCost === null ? null : roundMoney(comparableCost - estimatedTransferSpend) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
