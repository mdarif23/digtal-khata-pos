import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { businessLocalDate } from "../../utils/money.js";
import { resolveTaxRulesForSale } from "../sales/sales.service.js";
import { evaluateMinimumFloors } from "../pricing/pricing.saleFloors.js";
import { getPricingSettingsView } from "../pricing/pricing.service.js";
import { calculateHealth, calendarDaysBetween, classifyMovement, healthCalendar } from "./inventoryHealth.calculations.js";
import { clearanceAmounts, type ClearanceLayer } from "./inventoryHealth.clearanceCalc.js";
import { readHealthFacts } from "./inventoryHealth.query.js";
import { readHealthScope } from "./inventoryHealth.service.js";
import type { ClearanceInput } from "./inventoryHealth.actionValidation.js";

export async function simulateClearance(businessId: number, input: ClearanceInput) {
  const { variantId, locationId } = input;
  const asOf = new Date();
  const scope = await readHealthScope(businessId, [locationId], asOf);
  const today = businessLocalDate(asOf, scope.timezone);
  return db.transaction(async (tx) => {
    const [fact] = await readHealthFacts(businessId, [locationId], asOf, scope.timezone, undefined, tx, variantId);
    if (!fact) throw new NotFoundError("Variant inventory not found at this location.");
    if (fact.assembledOnSale || (fact.productType !== null && fact.productType !== "physical") ||
        fact.productStatus === "inactive" || fact.variantStatus === "inactive") {
      throw new BadRequestError("Clearance simulation requires an active variant with its own physical stock.");
    }
    if ((!fact.soldByWeight || fact.trackingType === "serial") && !Number.isInteger(input.quantity)) {
      throw new BadRequestError("Enter a whole number of units for this variant.");
    }
    const metrics = calculateHealth(fact, fact, healthCalendar(asOf, scope.timezone));
    if (metrics.mismatched) throw new ConflictError("Reconcile this variant's on-hand stock, batches, and holds before simulating clearance.");
    if (input.quantity > metrics.available + 1e-8) throw new BadRequestError("The quantity exceeds available sellable stock.");

    const [catalog] = await tx.select({ price: productVariants.sellingPrice, floor: productVariants.minSellingPrice })
      .from(productVariants).where(and(eq(productVariants.businessId, businessId), eq(productVariants.id, variantId)));
    if (!catalog || !Number.isFinite(catalog.price) || catalog.price < 0) throw new BadRequestError("The variant has no valid list price.");

    const stock = await tx.execute<ClearanceLayer & { expiryDate: string | null; acquiredOn: string | null } & Record<string, unknown>>(sql`
      SELECT b.id, CASE WHEN ${fact.trackingType === "serial"} THEN LEAST(b.quantity_remaining, s.in_stock)
             ELSE b.quantity_remaining END AS quantity, b.expiry_date::text AS "expiryDate",
             b.original_acquired_on::text AS "acquiredOn",
             CASE WHEN b.landed_cost_per_unit >= 0 AND b.landed_cost_per_unit < 'Infinity'::numeric
               THEN ROUND(b.landed_cost_per_unit * 1000000)::text END AS "costMicros"
      FROM inventory_batches b
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::float8 AS in_stock FROM serial_numbers n
        WHERE ${fact.trackingType === "serial"} AND n.business_id = b.business_id AND n.batch_id = b.id
          AND n.variant_id = b.variant_id AND n.location_id = b.location_id AND n.status = 'in_stock'
      ) s ON TRUE
      WHERE b.business_id = ${businessId} AND b.location_id = ${locationId} AND b.variant_id = ${variantId}
        AND b.quantity_remaining > 0 AND b.quantity_remaining < 'Infinity'::float8
        AND (b.expiry_date IS NULL OR b.expiry_date >= GREATEST(CURRENT_DATE, ${today}::date))
      ORDER BY b.expiry_date ASC NULLS LAST, b.id ASC
    `);
    const rules = await resolveTaxRulesForSale(tx, businessId, locationId, asOf, [variantId]);
    const result = clearanceAmounts(input, catalog.price, catalog.floor, rules.get(variantId) ?? [], stock.rows, metrics.reserved);
    const pricing = await getPricingSettingsView(businessId, tx);
    const approvalRequired = evaluateMinimumFloors([{
      variantId, quantity: input.quantity, minSellingPrice: catalog.floor, cost: result.costReleased,
    }], [result.revenue], pricing.minMarginPercent).length > 0;
    const byBatch = new Map(stock.rows.map((row) => [row.id, row]));
    const selected = result.selected.map(({ batchId }) => byBatch.get(batchId)!);
    const nextExpiry = selected.flatMap(({ expiryDate }) => expiryDate ?? []).sort()[0] ?? null;
    const oldestAcquisition = selected.flatMap(({ acquiredOn }) => acquiredOn ?? []).sort()[0] ?? null;
    return { ...scope, variantId, variantName: fact.variantName, locationName: fact.locationName, unitLabel: fact.unitLabel,
      available: metrics.available, serialEstimate: fact.trackingType === "serial",
      stockAgeDays: metrics.firstStockAge, daysSinceLastSale: metrics.daysSinceLastSale,
      oldestDatedLotDays: oldestAcquisition === null ? null : Math.max(0, calendarDaysBetween(oldestAcquisition, today)),
      dailySalesVelocity: metrics.velocity, nextExpiry,
      daysUntilExpiry: nextExpiry === null ? null : calendarDaysBetween(today, nextExpiry),
      movement: classifyMovement(metrics, fact, fact.uncertainSales),
      checkoutApprovalRequired: approvalRequired,
      ...result };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
