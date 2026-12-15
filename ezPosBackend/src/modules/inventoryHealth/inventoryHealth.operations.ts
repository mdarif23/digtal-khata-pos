import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { BadRequestError } from "../../utils/handleError.js";
import { loadConversionFactorMap } from "../uom/uom.service.js";
import { enteredToBaseMicros, factorToMicros, microsToNumber } from "../uom/uom.money.js";
import { businessLocalDate } from "../../utils/money.js";
import type { DbLike } from "../../services/audit.js";
import { formatCost } from "./inventoryHealth.calculations.js";
import { readIncomingStock, stockKey } from "./inventoryHealth.insightQueries.js";
import { loadInventoryHealth, type LoadedHealth } from "./inventoryHealth.service.js";
import { planStockBalance } from "../replenishment/stockBalancing.calculations.js";
import { calendarDay } from "../demandAnalytics/forecastPlanning.calculations.js";

const targetDays = 30;
const epsilon = 1e-8;
const keyId = z.number().int().positive().max(2147483647);

export const warningInput = z.object({
  items: z.array(z.object({ variantId: keyId, quantity: z.number().positive().max(999_999_999), uomConversionId: keyId.nullish() })).min(1).max(500),
});

export async function purchaseWarnings(businessId: number, locationId: number, input: z.infer<typeof warningInput>, canViewCost: boolean, coverageTarget = targetDays) {
  const variantIds = [...new Set(input.items.map((item) => item.variantId))];
  const [health, supply, variants, conversionMap] = await Promise.all([
    loadInventoryHealth(businessId, [locationId], new Date(), undefined, variantIds), readIncomingStock(businessId, [locationId], db, variantIds),
    db.select({ id: productVariants.id, productId: productVariants.productId }).from(productVariants).where(and(
      eq(productVariants.businessId, businessId), inArray(productVariants.id, variantIds),
    )),
    loadConversionFactorMap(db, businessId, [...new Set(input.items.flatMap((item) => item.uomConversionId == null ? [] : [item.uomConversionId]))]),
  ]);
  const productByVariant = new Map(variants.map((item) => [item.id, item.productId]));
  const incomingByVariant = new Map<number, number>();
  for (const item of input.items) {
    const product = productByVariant.get(item.variantId);
    if (!product) throw new BadRequestError("An order item is unavailable in this business.");
    let base = item.quantity;
    if (item.uomConversionId != null) {
      const conversion = conversionMap.get(item.uomConversionId);
      if (!conversion || !conversion.isPurchaseEnabled || conversion.productId !== product ||
          (conversion.variantId !== null && conversion.variantId !== item.variantId)) {
        throw new BadRequestError("An order item has an unavailable packaging unit.");
      }
      const baseMicros = enteredToBaseMicros(item.quantity, factorToMicros(conversion.conversionFactor));
      if (baseMicros % 1000n !== 0n) throw new BadRequestError("A packaging unit does not convert to a valid order quantity.");
      base = microsToNumber(baseMicros);
    }
    incomingByVariant.set(item.variantId, (incomingByVariant.get(item.variantId) ?? 0) + base);
  }

  const warnings = health.rows.flatMap(({ fact, metrics, classification, reason }) => {
    const orderQuantity = incomingByVariant.get(fact.variantId);
    if (!orderQuantity || metrics.mismatched) return [];
    const arrival = supply.get(stockKey(locationId, fact.variantId));
    const onOrder = arrival?.onOrder ?? 0;
    const inTransit = arrival?.inTransit ?? 0;
    const projected = metrics.available + onOrder + inTransit + orderQuantity;
    const velocity = metrics.observationDays === fact.lookbackDays ? metrics.velocity : null;
    const target = velocity !== null && velocity > 0 ? velocity * coverageTarget : null;
    const inactive = classification === "dead_stock" || classification === "never_sold";
    if (!inactive && (target === null || projected <= target + epsilon)) return [];
    return [{
      variantId: fact.variantId, variantName: fact.variantName, unitLabel: fact.unitLabel, reason: inactive ? reason :
        `This order would bring projected stock above the ${coverageTarget}-day demand target.`,
      available: metrics.available, onOrder, inTransit, orderQuantity, projected, coverageDays: metrics.coverageDays,
      netSales: metrics.netSalesQuantity, observationDays: metrics.observationDays,
      currentExcess: target === null ? null : Math.max(0, metrics.available - target),
      lastSaleDays: metrics.daysSinceLastSale, projectedExcess: target === null ? null : Math.max(0, projected - target),
      deadStockCapital: canViewCost && classification === "dead_stock" && metrics.unpricedQuantity <= epsilon ? formatCost(metrics.availableCost) : null,
    }];
  });
  return { currency: health.scope.currency, locationId, locationName: health.rows[0]?.fact.locationName ?? null, warnings };
}

export async function stockBalance(businessId: number, ids: number[], requestedLocation: number | "all" | undefined,
  client: DbLike = db, loaded?: LoadedHealth) {
  const active = ids.length ? await client.execute<{ id: number }>(sql`
    SELECT id FROM locations WHERE business_id = ${businessId} AND status = 'active'
      AND id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
  `) : { rows: [] };
  const locations = active.rows.map(({ id }) => id).sort((a, b) => a - b);
  const health = loaded ?? await loadInventoryHealth(businessId, locations.length >= 2 ? locations : [], new Date(), undefined, undefined, client);
  if (!health.rows.length) return { asOf: health.scope.asOf, targetDays, proposals: [], matrix: [], matrixTotal: 0 };
  const idList = sql.join(locations.map((id) => sql`${id}`), sql`, `);
  const today = businessLocalDate(new Date(health.scope.asOf), health.scope.timezone);
  const [supply, serialStock, configuredLanes] = await Promise.all([
    readIncomingStock(businessId, locations, client, undefined, { from: today, through: calendarDay(today, targetDays) }),
    client.execute<{ variantId: number; locationId: number; quantity: number }>(sql`
      SELECT variant_id AS "variantId", location_id AS "locationId", SUM(units)::float8 AS quantity
      FROM (
        SELECT b.variant_id, b.location_id, LEAST(FLOOR(b.quantity_remaining), COUNT(s.id)) AS units
        FROM inventory_batches b
        JOIN serial_numbers s ON s.batch_id = b.id AND s.business_id = b.business_id
          AND s.variant_id = b.variant_id AND s.location_id = b.location_id AND s.status = 'in_stock'
        WHERE b.business_id = ${businessId} AND b.location_id IN (${idList}) AND b.quantity_remaining > 0
          AND (b.expiry_date IS NULL OR b.expiry_date >= ${today}::date)
        GROUP BY b.id
      ) batches GROUP BY variant_id, location_id
    `),
    client.execute<{ sourceId: number; destinationId: number; enabled: boolean; minimumQuantity: number; maximumQuantity: number | null }>(sql`
      SELECT source_id AS "sourceId", destination_id AS "destinationId", enabled,
        minimum_quantity::float8 AS "minimumQuantity", maximum_quantity::float8 AS "maximumQuantity"
      FROM stock_transfer_lanes WHERE business_id = ${businessId} AND source_id IN (${idList}) AND destination_id IN (${idList})
    `),
  ]);
  const routes = new Map(configuredLanes.rows.map((lane) => [`${lane.sourceId}:${lane.destinationId}`, lane]));
  const serialUnits = new Map(serialStock.rows.map((row) => [stockKey(row.locationId, row.variantId), row.quantity]));
  const byVariant = new Map<number, {
    id: number; name: string; variantName: string; unitLabel: string | null; available: number;
    velocity: number; incoming: number; excess: number; shortage: number; urgency: number;
  }[]>();
  for (const { fact, metrics, classification } of health.rows) {
    if (metrics.mismatched || metrics.velocity === null || metrics.observationDays !== fact.lookbackDays ||
        fact.assembledOnSale || fact.variantStatus === "inactive" || fact.productStatus === "inactive" ||
        (fact.productType !== null && fact.productType !== "physical")) continue;
    const key = stockKey(fact.locationId, fact.variantId);
    const arrival = supply.get(key);
    const incoming = (arrival?.onOrder ?? 0) + (arrival?.inTransit ?? 0);
    const available = fact.trackingType === "serial"
      ? Math.max(0, Math.min(metrics.sellable, serialUnits.get(key) ?? 0) - metrics.reserved)
      : metrics.available;
    const target = metrics.velocity * targetDays;
    const inactive = classification === "dead_stock" || classification === "never_sold";
    const excess = metrics.velocity > 0 || inactive ? Math.max(0, available - target) : 0;
    const shortage = Math.max(0, target - available - incoming);
    const group = byVariant.get(fact.variantId) ?? [];
    group.push({ id: fact.locationId, name: fact.locationName, variantName: fact.variantName, unitLabel: fact.unitLabel,
      available, velocity: metrics.velocity, incoming, excess, shortage,
      urgency: metrics.velocity > 0 ? Math.floor(available / metrics.velocity) : targetDays });
    byVariant.set(fact.variantId, group);
  }
  const proposals = [...byVariant].flatMap(([variantId, outlets]) => {
    const rows = new Map(outlets.map((outlet) => [outlet.id, outlet]));
    return planStockBalance(outlets, routes.size ? (from, to) => routes.get(`${from}:${to}`) : undefined).flatMap(({ fromId, toId, quantity }) => {
      if (requestedLocation !== undefined && requestedLocation !== "all" && requestedLocation !== fromId && requestedLocation !== toId) return [];
      const source = rows.get(fromId)!;
      const destination = rows.get(toId)!;
      return [{ variantId, fromId, toId, quantity, variantName: source.variantName, unitLabel: source.unitLabel,
        fromName: source.name, toName: destination.name, sourceFree: source.available, destinationFree: destination.available,
        sourceSafetyUnits: Math.max(0, source.available - source.excess),
        destinationIncoming: destination.incoming, destinationDailySales: destination.velocity }];
    });
  }).sort((a, b) => a.variantName.localeCompare(b.variantName) || a.variantId - b.variantId || a.fromId - b.fromId || a.toId - b.toId);
  const allLocations = requestedLocation === undefined || requestedLocation === "all";
  const matrix = loaded ? [] : [...byVariant].flatMap(([variantId, rows]) => rows.filter((row) => allLocations || row.id === requestedLocation)
    .map((row) => ({ variantId, variantName: row.variantName, locationId: row.id, locationName: row.name,
      unitLabel: row.unitLabel, available: row.available, shortage: row.shortage, surplus: row.excess,
      status: row.shortage >= 1 ? "shortage" : row.excess >= 1 ? "surplus" : "balanced",
      coverageDays: row.velocity > 0 && Number.isFinite(row.available / row.velocity) ? row.available / row.velocity : null,
    }))).sort((a, b) => b.shortage - a.shortage || b.surplus - a.surplus || a.variantId - b.variantId || a.locationId - b.locationId);
  return { asOf: health.scope.asOf, targetDays, proposals, matrix: matrix.slice(0, 250), matrixTotal: matrix.length };
}
