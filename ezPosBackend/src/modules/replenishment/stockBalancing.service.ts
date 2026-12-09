import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { calendarDay } from "../demandAnalytics/forecastPlanning.calculations.js";
import type { BalanceInput } from "../demandAnalytics/forecastPlanning.schema.js";
import { readAdjustmentScope } from "../demandAnalytics/forecastPlanning.store.js";
import type { DemandWindow, ForecastHorizon } from "../demandAnalytics/demandAnalytics.calculations.js";
import { loadReplenishmentContext, projectForSupplier } from "./replenishment.service.js";
import { transferableSurplus, transferNeed } from "./stockBalancing.calculations.js";

export async function loadStockBalance(
  businessId: number, destinationId: number, variantId: number, window: DemandWindow, horizon: ForecastHorizon,
  allowedIds: number[], input: BalanceInput,
) {
  const protectionDays = input.transitDays + input.reviewDays;
  if (protectionDays > horizon) throw new BadRequestError("Choose a horizon that covers the transfer lead time and review period.");
  if (input.sourceIds.includes(destinationId)) throw new BadRequestError("Choose a different source location.");
  if (input.sourceIds.some((id) => !allowedIds.includes(id))) throw new ForbiddenError("You do not have access to a selected location.");
  return db.transaction(async (tx) => {
    const sources = await tx.execute<{ id: number; name: string }>(sql`
      SELECT id, name FROM locations WHERE business_id = ${businessId} AND status = 'active'
        AND id = ANY(${sql.param(input.sourceIds)}::int[])
    `);
    if (sources.rows.length !== input.sourceIds.length) throw new ForbiddenError("A selected location is unavailable.");
    const catalog = await readAdjustmentScope(tx, businessId, variantId);
    const dest = await loadReplenishmentContext(tx, businessId, destinationId, variantId, { window, horizon });
    const { forecastStart: today } = dest.demand;
    const arrival = calendarDay(today, input.transitDays);
    const end = calendarDay(today, protectionDays - 1);
    const outstanding = await tx.execute<{ locationId: number; quantity: number; toDestination: boolean }>(sql`
      SELECT t.from_location_id AS "locationId", i.quantity::float8 AS quantity,
        t.to_location_id = ${destinationId} AS "toDestination"
      FROM stock_transfers t JOIN stock_transfer_items i ON i.business_id = t.business_id AND i.transfer_id = t.id
      WHERE t.business_id = ${businessId} AND t.status = 'draft' AND i.variant_id = ${variantId}
        AND (t.to_location_id = ${destinationId} OR t.from_location_id = ANY(${sql.param(input.sourceIds)}::int[]))
    `);
    const projectionOptions = { window, horizon, reviewDays: input.reviewDays, useLaunchReviewDays: false,
      safetyStock: { method: "fixed" as const, units: input.destinationSafetyUnits },
      minimumOrderQuantity: 0, maximumOrderQuantity: null };
    const projection = await projectForSupplier(tx, dest, projectionOptions);
    const plannedIncoming = outstanding.rows.filter((row) => row.toDestination).reduce((sum, row) => sum + row.quantity, 0) +
      projection.inbound.filter((row) => row.kind === "transfer" && row.timing === "undated").reduce((sum, row) => sum + row.quantity, 0);
    const destinationReason = projection.availability.available === null ? "unreconciled_inventory" :
      !projection.forecast.selected ? "insufficient_demand" : null;
    const need = destinationReason ? null : transferNeed(projection.projectedInventory.slice(0, protectionDays),
      input.transitDays, input.destinationSafetyUnits, plannedIncoming);
    const candidates = [];
    if (need !== null && need > 0) {
      for (const source of sources.rows) {
        const context = await loadReplenishmentContext(tx, businessId, source.id, variantId, { window, horizon });
        const sourceProjection = await projectForSupplier(tx, context, projectionOptions);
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
        const draftUnits = outstanding.rows.filter((row) => row.locationId === source.id).reduce((sum, row) => sum + row.quantity, 0);
        const surplus = statistical && available !== null ? transferableSurplus({
          available, draftUnits, today, arrival, protectionEnd: end, lots: context.stock.lots,
          serialReconciled: serial?.rows[0]?.reconciled ?? true,
          sourceDemand: statistical.slice(0, protectionDays).map((units, index) => Math.max(units, effective?.[index] ?? 0)),
          safetyUnits: input.sourceSafetyUnits,
        }) : 0;
        candidates.push({ ...source, available, surplus,
          reason: available === null ? "unreconciled_inventory" : !statistical ? "insufficient_source_demand" :
            serial?.rows[0]?.reconciled === false ? "unreconciled_serials" : surplus === 0 ? "no_safe_surplus" : null });
      }
    }
    let remaining = need ?? 0;
    const recommendations = candidates.sort((a, b) => b.surplus - a.surplus || a.id - b.id).map((source) => {
      const quantity = Math.min(source.surplus, remaining);
      remaining -= quantity;
      return { ...source, quantity, costPerUnit: quantity > 0 ? input.transferCost / quantity : null };
    });
    const money = await tx.execute<{ currency: string }>(sql`SELECT currency FROM businesses WHERE id = ${businessId}`);
    return { currency: money.rows[0]!.currency, arrival, need, plannedIncoming, remaining: need === null ? null : remaining,
      stockout: projection.stockout, destinationReason, transferCost: input.transferCost, recommendations };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
