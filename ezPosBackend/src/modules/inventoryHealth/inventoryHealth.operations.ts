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

const targetDays = 30;
const epsilon = 1e-8;
const keyId = z.number().int().positive().max(2147483647);

export const warningInput = z.object({
  items: z.array(z.object({ variantId: keyId, quantity: z.number().positive().max(999_999_999), uomConversionId: keyId.nullish() })).min(1).max(500),
});

export function planStockBalance(outlets: { id: number; excess: number; shortage: number }[]) {
  const ranked = (field: "excess" | "shortage") => outlets.filter((row) => row[field] >= 1)
    .map((row) => ({ id: row.id, units: Math.floor(row[field] + epsilon) }))
    .sort((a, b) => b.units - a.units || a.id - b.id);
  const sources = ranked("excess");
  const destinations = ranked("shortage");
  const proposals: { fromId: number; toId: number; quantity: number }[] = [];
  let sourceIndex = 0;
  let destinationIndex = 0;
  while (sourceIndex < sources.length && destinationIndex < destinations.length) {
    const source = sources[sourceIndex]!;
    const destination = destinations[destinationIndex]!;
    const quantity = Math.min(source.units, destination.units);
    proposals.push({ fromId: source.id, toId: destination.id, quantity });
    source.units -= quantity;
    destination.units -= quantity;
    if (source.units === 0) sourceIndex++;
    if (destination.units === 0) destinationIndex++;
  }
  return proposals;
}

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
  if (!health.rows.length) return { asOf: health.scope.asOf, targetDays, proposals: [] };
  const idList = sql.join(locations.map((id) => sql`${id}`), sql`, `);
  const today = businessLocalDate(new Date(health.scope.asOf), health.scope.timezone);
  const [supply, drafts, serialStock] = await Promise.all([
    readIncomingStock(businessId, locations, client),
    client.execute<{ variantId: number; locationId: number; outbound: number; inbound: number }>(sql`
      SELECT variant_id AS "variantId", location_id AS "locationId",
             SUM(outbound)::float8 AS outbound, SUM(inbound)::float8 AS inbound
      FROM (
        SELECT i.variant_id, t.from_location_id AS location_id, i.quantity AS outbound, 0 AS inbound
        FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i.transfer_id AND t.business_id = i.business_id
        WHERE t.business_id = ${businessId} AND t.status = 'draft' AND t.from_location_id IN (${idList})
        UNION ALL
        SELECT i.variant_id, t.to_location_id, 0, i.quantity
        FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i.transfer_id AND t.business_id = i.business_id
        WHERE t.business_id = ${businessId} AND t.status = 'draft' AND t.to_location_id IN (${idList})
      ) plans GROUP BY variant_id, location_id
    `),
    client.execute<{ variantId: number; locationId: number; quantity: number }>(sql`
      SELECT variant_id AS "variantId", location_id AS "locationId", SUM(units)::float8 AS quantity
      FROM (
        SELECT b.variant_id, b.location_id, LEAST(FLOOR(b.quantity_remaining), COUNT(s.id)) AS units
        FROM inventory_batches b
        JOIN serial_numbers s ON s.batch_id = b.id AND s.business_id = b.business_id
          AND s.variant_id = b.variant_id AND s.location_id = b.location_id AND s.status = 'in_stock'
        WHERE b.business_id = ${businessId} AND b.location_id IN (${idList}) AND b.quantity_remaining > 0
          AND (b.expiry_date IS NULL OR b.expiry_date >= GREATEST(CURRENT_DATE, ${today}::date))
        GROUP BY b.id
      ) batches GROUP BY variant_id, location_id
    `),
  ]);
  const draftByStock = new Map(drafts.rows.map((row) => [stockKey(row.locationId, row.variantId), row]));
  const serialUnits = new Map(serialStock.rows.map((row) => [stockKey(row.locationId, row.variantId), row.quantity]));
  const byVariant = new Map<number, {
    id: number; name: string; variantName: string; unitLabel: string | null; available: number;
    velocity: number; incoming: number; excess: number; shortage: number;
  }[]>();
  for (const { fact, metrics, classification } of health.rows) {
    if (metrics.mismatched || metrics.velocity === null || metrics.observationDays !== fact.lookbackDays ||
        fact.assembledOnSale || fact.variantStatus === "inactive" || fact.productStatus === "inactive" ||
        (fact.productType !== null && fact.productType !== "physical")) continue;
    const key = stockKey(fact.locationId, fact.variantId);
    const arrival = supply.get(key);
    const draft = draftByStock.get(key);
    const incoming = (arrival?.onOrder ?? 0) + (arrival?.inTransit ?? 0) + (draft?.inbound ?? 0);
    const executable = fact.trackingType === "serial"
      ? Math.max(0, Math.min(metrics.sellable, serialUnits.get(key) ?? 0) - metrics.reserved)
      : metrics.available;
    const available = Math.max(0, executable - (draft?.outbound ?? 0));
    const target = metrics.velocity * targetDays;
    const inactive = classification === "dead_stock" || classification === "never_sold";
    const excess = metrics.velocity > 0 || inactive ? Math.max(0, available - target) : 0;
    const shortage = Math.max(0, target - available - incoming);
    const group = byVariant.get(fact.variantId) ?? [];
    group.push({ id: fact.locationId, name: fact.locationName, variantName: fact.variantName, unitLabel: fact.unitLabel,
      available, velocity: metrics.velocity, incoming, excess, shortage });
    byVariant.set(fact.variantId, group);
  }
  const proposals = [...byVariant].flatMap(([variantId, outlets]) => {
    const rows = new Map(outlets.map((outlet) => [outlet.id, outlet]));
    return planStockBalance(outlets).flatMap(({ fromId, toId, quantity }) => {
      if (requestedLocation !== undefined && requestedLocation !== "all" && requestedLocation !== fromId && requestedLocation !== toId) return [];
      const source = rows.get(fromId)!;
      const destination = rows.get(toId)!;
      return [{ variantId, fromId, toId, quantity, variantName: source.variantName, unitLabel: source.unitLabel,
        fromName: source.name, toName: destination.name, sourceFree: source.available, destinationFree: destination.available,
        destinationIncoming: destination.incoming, destinationDailySales: destination.velocity }];
    });
  }).sort((a, b) => a.variantName.localeCompare(b.variantName) || a.variantId - b.variantId || a.fromId - b.fromId || a.toId - b.toId);
  return { asOf: health.scope.asOf, targetDays, proposals };
}
