import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import type { DbLike } from "../../services/audit.js";
import { allocateByBasis, amountToMicros, microsToAmount, MICROS_PER_CENT } from "../landed-cost/landed-cost.money.js";
import { factorToMicros, microsToNumber, MICROS } from "../uom/uom.money.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { catalogId, offerQuantity } from "./supplierCatalog.schema.js";
import { receivedEventsCte } from "./priceHistory.service.js";

const charge = z.number().min(0).max(9999999999.99).refine((amount) => Math.abs(Math.round(amount * 100) - amount * 100) < 0.001);
export const supplierComparisonInput = z.strictObject({
  lines: z.array(z.strictObject({
    variantId: catalogId,
    quantity: offerQuantity.refine((value) => factorToMicros(value) % 1000n === 0n, "Enter quantities to at most 3 decimal places."),
  })).min(1).max(20),
  method: z.enum(["value", "quantity"]).default("value"),
  adjustments: z.array(z.strictObject({
    supplierId: catalogId,
    deliveryFee: charge.optional(),
    orderDiscount: charge.default(0),
    capitalizableCharges: charge.default(0),
    recoverableTax: charge.default(0),
  })).max(50).default([]),
}).superRefine(({ lines, adjustments }, ctx) => {
  if (new Set(lines.map((line) => line.variantId)).size !== lines.length) {
    ctx.addIssue({ code: "custom", path: ["lines"], message: "Include each variant once." });
  }
  if (new Set(adjustments.map((adjustment) => adjustment.supplierId)).size !== adjustments.length) {
    ctx.addIssue({ code: "custom", path: ["adjustments"], message: "Enter one set of adjustments per supplier." });
  }
});

type Input = z.infer<typeof supplierComparisonInput>;
type Line = Input["lines"][number];
type Adjustment = Input["adjustments"][number];
type Scope = { businessId: number; locationId: number };
type Offer = {
  id: number;
  unitName: string;
  factor: number;
  minimum: number | null;
  increment: number | null;
  price: number | null;
  currency: string;
  quotedOn: string | null;
  validThrough: string | null;
  tiers: { minimumQuantity: number; unitPrice: number }[];
  isBase: boolean;
  unitSupported: boolean;
};
type CatalogRow = Record<string, unknown> & {
  supplierId: number;
  supplierName: string;
  status: string | null;
  variantId: number;
  availability: "unknown" | "available" | "unavailable" | "discontinued" | null;
  availabilityCheckedOn: string | null;
  leadTimeDays: number | null;
  hasLocations: boolean;
  servesLocation: boolean;
  minimumOrderValue: number | null;
  standardDeliveryFee: number | null;
  freeDeliveryMinimum: number | null;
  termsCurrency: string | null;
  preferred: boolean;
  offers: Offer[];
};
type HistoricalCost = Record<string, unknown> & {
  supplierId: number;
  variantId: number;
  receivedOn: string;
  currency: string | null;
  actualUnitCost: number;
  landedUnitCost: number | null;
  landedStatus: "posted" | "pending" | "batch_only" | "unavailable";
};

function ceilDivide(value: bigint, divisor: bigint) {
  return (value + divisor - 1n) / divisor;
}

function evaluateOffer(offer: Offer, line: Line, currency: string, today: string, soldByWeight: boolean) {
  const needed = factorToMicros(line.quantity);
  const factor = factorToMicros(offer.factor);
  const minimum = offer.minimum === null ? 0n : factorToMicros(offer.minimum);
  const increment = offer.increment === null ? (offer.isBase && soldByWeight ? 1000n : MICROS) : factorToMicros(offer.increment);
  const minimumEntered = ceilDivide(needed * MICROS, factor);
  const orderQuantity = ceilDivide(minimumEntered > minimum ? minimumEntered : minimum, increment) * increment;
  const tier = offer.tiers.findLast((row) => factorToMicros(row.minimumQuantity) <= orderQuantity);
  const unitPrice = tier?.unitPrice ?? offer.price;
  const issues: string[] = [];
  if (!offer.unitSupported) issues.push("Purchase unit changed or is disabled");
  if (offer.currency !== currency) issues.push("Quote currency differs from business currency");
  if (unitPrice === null || !offer.quotedOn || offer.quotedOn > today) issues.push("No current catalog quote");
  if (offer.validThrough !== null && offer.validThrough < today) issues.push("Quote expired");
  if (orderQuantity * factor !== needed * MICROS) issues.push("Minimum quantity or order increment requires a different quantity");
  if (orderQuantity % 1000n !== 0n) issues.push("Purchase quantity exceeds supported purchase-unit precision");
  if (!soldByWeight && needed % MICROS !== 0n) issues.push("This variant requires a whole base quantity");
  const notes = offer.validThrough === null && unitPrice !== null ? ["Quote validity was not recorded"] : [];
  // Round line merchandise to currency cents before allocating shared charges.
  const gross = unitPrice === null ? null
    : ((orderQuantity * (amountToMicros(unitPrice) / MICROS_PER_CENT) + MICROS / 2n) / MICROS) * MICROS_PER_CENT;
  return {
    offerId: offer.id, unitName: offer.unitName, enteredQuantity: microsToNumber(orderQuantity),
    orderBaseQuantity: Number(orderQuantity * factor) / Number(MICROS * MICROS),
    unitPrice, quoteCurrency: offer.currency, quotedOn: offer.quotedOn, validThrough: offer.validThrough,
    tierMinimum: tier?.minimumQuantity ?? null, issues, notes, gross,
  };
}

function compareSupplier(rows: CatalogRow[], lines: Line[], history: HistoricalCost[], currency: string,
  today: string, method: Input["method"], adjustments: Adjustment | undefined, weightVariants: Set<number>) {
  const supplier = rows[0]!;
  const issues: string[] = [];
  const notes: string[] = [];
  if (supplier.status !== "active") issues.push("Supplier is inactive");
  if (supplier.hasLocations && !supplier.servesLocation) issues.push("Supplier does not list this service location");
  if (!supplier.hasLocations) notes.push("Service coverage has not been recorded");
  if (supplier.termsCurrency && supplier.termsCurrency !== currency) notes.push("Saved delivery terms use a different currency");
  const estimates = lines.map((line) => {
    const catalog = rows.find((row) => row.variantId === line.variantId);
    const old = history.find((record) => record.variantId === line.variantId) ?? null;
    const lineIssues: string[] = [];
    if (catalog?.availability === "unavailable" || catalog?.availability === "discontinued") lineIssues.push("Catalog marks this item unavailable");
    if (!catalog?.offers.length) lineIssues.push("No catalog offer for this variant");
    const offers = (catalog?.offers ?? []).map((offer) => evaluateOffer(offer, line, currency, today, weightVariants.has(line.variantId)));
    const selected = offers.filter((offer) => offer.issues.length === 0 && offer.gross !== null)
      .sort((a, b) => a.gross! < b.gross! ? -1 : a.gross! > b.gross! ? 1 : a.offerId - b.offerId)[0];
    if (!selected && offers.length) lineIssues.push("No offer matches the requested quantity and quote terms");
    return {
      ...line, availability: catalog?.availability ?? "unknown", availabilityCheckedOn: catalog?.availabilityCheckedOn ?? null,
      preferred: catalog?.preferred ?? false, leadTimeDays: catalog?.leadTimeDays ?? null,
      historical: old, selectedOfferId: selected?.offerId ?? null, issues: lineIssues,
      offers: offers.map(({ gross, ...offer }) => ({ ...offer, merchandise: gross === null ? null : microsToAmount(gross) })),
      gross: selected?.gross ?? null,
    };
  });
  const allPriced = estimates.every((line) => line.issues.length === 0 && line.gross !== null);
  const gross = estimates.reduce((total, line) => total + (line.gross ?? 0n), 0n);
  const discount = amountToMicros(adjustments?.orderDiscount ?? 0);
  const otherCharges = amountToMicros(adjustments?.capitalizableCharges ?? 0);
  const net = gross - discount;
  if (allPriced && discount > gross) issues.push("Order discount exceeds merchandise");
  if (allPriced && supplier.minimumOrderValue !== null && net < amountToMicros(supplier.minimumOrderValue)) {
    issues.push("Basket is below the supplier minimum order value");
  }
  const termsMatch = supplier.termsCurrency === currency;
  const freight = adjustments?.deliveryFee !== undefined ? amountToMicros(adjustments.deliveryFee)
    : termsMatch && supplier.freeDeliveryMinimum !== null && net >= amountToMicros(supplier.freeDeliveryMinimum) ? 0n
    : termsMatch && supplier.standardDeliveryFee !== null ? amountToMicros(supplier.standardDeliveryFee)
    : null;
  if (allPriced && freight === null) notes.push("Delivery fee is unknown");
  const limit = amountToMicros(999999999999.99);
  if (allPriced && (gross > limit || net + otherCharges + (freight ?? 0n) > limit)) issues.push("Estimated total exceeds the supported monetary range");
  const eligible = allPriced && issues.length === 0;
  const landedTotal = eligible && freight !== null ? net + freight + otherCharges : null;
  const basis = estimates.map((line) => ({ key: String(line.variantId),
    basisMicros: method === "quantity" || gross === 0n ? factorToMicros(line.quantity) : line.gross ?? 0n }));
  const allocate = (amount: bigint) => allocateByBasis(amount / MICROS_PER_CENT, basis);
  const discountAllocation = eligible ? allocateByBasis(discount / MICROS_PER_CENT,
    estimates.map((line) => ({ key: String(line.variantId), basisMicros: line.gross ?? 0n }))) : null;
  const shared = landedTotal !== null ? allocate(freight! + otherCharges) : null;
  return {
    supplierId: supplier.supplierId, supplierName: supplier.supplierName,
    eligible, issues, notes, locationVerified: supplier.servesLocation,
    merchandise: allPriced ? microsToAmount(gross) : null,
    orderDiscount: microsToAmount(discount),
    deliveryFee: allPriced && freight !== null ? microsToAmount(freight) : null,
    capitalizableCharges: microsToAmount(otherCharges),
    recoverableTax: adjustments?.recoverableTax ?? 0,
    estimatedLandedTotal: landedTotal === null ? null : microsToAmount(landedTotal),
    lines: estimates.map(({ gross: merchandise, ...line }) => {
      const key = String(line.variantId);
      const charges = shared?.get(key);
      const lineDiscount = discountAllocation?.get(key);
      const landed = charges === undefined || merchandise === null || lineDiscount === undefined
        ? null : merchandise + (charges - lineDiscount) * MICROS_PER_CENT;
      return {
        ...line,
        allocatedCharges: charges === undefined ? null : microsToAmount(charges * MICROS_PER_CENT),
        estimatedLandedTotal: landed === null ? null : microsToAmount(landed),
        estimatedLandedUnitCost: landed === null ? null : microsToAmount((landed * MICROS + factorToMicros(line.quantity) / 2n) / factorToMicros(line.quantity)),
      };
    }),
  };
}

export function compareSupplierBaskets({ businessId, locationId }: Scope, input: Input, executor?: DbLike) {
  const variantIds = input.lines.map((line) => line.variantId);
  const run = async (tx: DbLike) => {
    const variantParam = sql.param(variantIds);
    const { rows: variants } = await tx.execute<{ variantId: number; name: string; sku: string; unit: string | null; soldByWeight: boolean; currency: string; today: string }>(sql`
      SELECT v.id AS "variantId", p.name, v.sku, u.name AS unit, v.sold_by_weight AS "soldByWeight",
        biz.currency, (now() AT TIME ZONE biz.timezone)::date::text AS today
      FROM product_variants v JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
      JOIN businesses biz ON biz.id = v.business_id LEFT JOIN units u ON u.id = p.unit_id AND u.business_id = v.business_id
      WHERE v.business_id = ${businessId} AND v.status = 'active' AND p.status IS DISTINCT FROM 'deleted'
        AND v.id = ANY(${variantParam}::int[])
    `);
    if (variants.length !== variantIds.length) throw new NotFoundError("One or more variants are unavailable.");
    const { currency, today } = variants[0]!;
    const weights = new Set(variants.filter((row) => row.soldByWeight).map((row) => row.variantId));
    const history = await tx.execute<HistoricalCost>(sql`
      ${receivedEventsCte(businessId, { locationId, variantIds })}, latest AS (
        SELECT DISTINCT ON (supplier_id, variant_id) *
        FROM all_events WHERE supplier_id IS NOT NULL
        ORDER BY supplier_id, variant_id, purchase_date DESC, source DESC, event_id DESC
      )
      SELECT r.supplier_id AS "supplierId", r.variant_id AS "variantId", r.currency,
        r.received_on::text AS "receivedOn",
        r.unit_cost::float8 AS "actualUnitCost", batch.cost AS "landedUnitCost",
        CASE WHEN batch.cost IS NULL THEN 'unavailable'
             WHEN lc.status IN ('posted', 'adjusted') AND lc.pending_allocation_amount = 0 THEN 'posted'
             WHEN lc.id IS NOT NULL OR p.shipping_cost > 0 THEN 'pending'
             ELSE 'batch_only' END AS "landedStatus"
      FROM latest r JOIN purchases p ON p.id = r.purchase_id AND p.business_id = ${businessId}
      LEFT JOIN landed_costs lc ON lc.business_id = p.business_id AND lc.purchase_id = p.id AND lc.location_id = ${locationId}
      LEFT JOIN LATERAL (
        SELECT ROUND(SUM(b.quantity_received::numeric * b.landed_cost_per_unit) / NULLIF(SUM(b.quantity_received::numeric), 0), 6)::float8 AS cost
        FROM inventory_batches b
        WHERE b.business_id = p.business_id AND b.location_id = ${locationId} AND b.purchase_item_id = r.item_id
          AND ((r.source = 'legacy_batch' AND b.id = r.event_id)
            OR (r.source = 'receipt' AND
              (b.receiving_record_id = r.event_id OR (b.receiving_record_id IS NULL AND b.created_at = r.purchase_date))))
          AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
      ) batch ON true
    `);
    const historicalCandidates = history.rows.map(({ supplierId, variantId }) => ({ supplierId, variantId }));
    const { rows } = await tx.execute<CatalogRow>(sql`
      WITH candidates AS (
        SELECT supplier_id, variant_id FROM supplier_products
        WHERE business_id = ${businessId} AND variant_id = ANY(${variantParam}::int[])
        UNION
        SELECT "supplierId", "variantId"
        FROM jsonb_to_recordset(${JSON.stringify(historicalCandidates)}::jsonb) AS h("supplierId" int, "variantId" int)
      )
      SELECT s.id AS "supplierId", s.name AS "supplierName", s.status, c.variant_id AS "variantId",
        sp.availability, sp.availability_checked_on::text AS "availabilityCheckedOn", lt.lead_time_days AS "leadTimeDays",
        EXISTS (SELECT 1 FROM supplier_service_locations l WHERE l.business_id = s.business_id AND l.supplier_id = s.id) AS "hasLocations",
        EXISTS (SELECT 1 FROM supplier_service_locations l WHERE l.business_id = s.business_id AND l.supplier_id = s.id AND l.location_id = ${locationId}) AS "servesLocation",
        CASE WHEN s.order_settings_enabled THEN s.minimum_order_value::float8 END AS "minimumOrderValue",
        terms.standard_delivery_fee::float8 AS "standardDeliveryFee", terms.free_delivery_minimum::float8 AS "freeDeliveryMinimum",
        terms.currency AS "termsCurrency", COALESCE(pref.supplier_id = s.id, false) AS preferred,
        COALESCE(offer.units, '[]'::jsonb) AS offers
      FROM candidates c JOIN suppliers s ON s.id = c.supplier_id AND s.business_id = ${businessId}
      JOIN product_variants v ON v.id = c.variant_id AND v.business_id = s.business_id
      LEFT JOIN supplier_products sp ON sp.business_id = s.business_id AND sp.supplier_id = s.id AND sp.variant_id = c.variant_id
      LEFT JOIN supplier_commercial_terms terms ON terms.business_id = s.business_id AND terms.supplier_id = s.id
      LEFT JOIN supplier_lead_times lt ON lt.business_id = s.business_id AND lt.supplier_id = s.id AND lt.variant_id = c.variant_id
      LEFT JOIN LATERAL (
        SELECT supplier_id FROM preferred_suppliers pref
        WHERE pref.business_id = s.business_id AND (pref.location_id IS NULL OR pref.location_id = ${locationId})
          AND (pref.variant_id = c.variant_id OR pref.product_id = v.product_id OR (pref.variant_id IS NULL AND pref.product_id IS NULL))
        ORDER BY (pref.variant_id IS NOT NULL) DESC, (pref.product_id IS NOT NULL) DESC, (pref.location_id IS NOT NULL) DESC
        LIMIT 1
      ) pref ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'id', offer.id, 'unitName', offer.unit_name, 'factor', offer.conversion_factor,
          'minimum', offer.minimum_quantity, 'increment', offer.order_increment, 'price', offer.quoted_price,
          'currency', offer.currency, 'quotedOn', offer.quoted_on, 'validThrough', offer.valid_through, 'tiers', offer.price_tiers,
          'isBase', offer.uom_conversion_id IS NULL,
          'unitSupported', offer.uom_conversion_id IS NULL OR COALESCE(
            u.status = 'active' AND u.is_purchase_enabled AND u.product_id = v.product_id
            AND (u.variant_id IS NULL OR u.variant_id = v.id) AND u.conversion_factor = offer.conversion_factor, false)
        ) ORDER BY offer.id) AS units
        FROM supplier_purchase_units offer
        LEFT JOIN product_unit_conversions u ON u.business_id = offer.business_id AND u.id = offer.uom_conversion_id
        WHERE offer.business_id = s.business_id AND offer.supplier_product_id = sp.id
      ) offer ON true
      ORDER BY s.id, c.variant_id
    `);
    const grouped = new Map<number, CatalogRow[]>();
    for (const row of rows) {
      const existing = grouped.get(row.supplierId);
      if (existing) existing.push(row);
      else grouped.set(row.supplierId, [row]);
    }
    if (input.adjustments.some(({ supplierId }) => !grouped.has(supplierId))) {
      throw new BadRequestError("Apply adjustments only to suppliers in this comparison.");
    }
    const suppliers = [...grouped.entries()].map(([id, supplierRows]) =>
      compareSupplier(supplierRows, input.lines, history.rows.filter((row) => row.supplierId === id), currency,
        today, input.method, input.adjustments.find((row) => row.supplierId === id), weights));
    suppliers.sort((a, b) => (a.estimatedLandedTotal ?? Infinity) - (b.estimatedLandedTotal ?? Infinity) ||
      Number(b.eligible) - Number(a.eligible) || a.supplierName.localeCompare(b.supplierName) || a.supplierId - b.supplierId);
    return { currency, today, method: input.method, variants, suppliers, lowestEstimatedTotal: suppliers[0]?.estimatedLandedTotal ?? null };
  };
  return executor ? run(executor) : db.transaction(run, { isolationLevel: "repeatable read", accessMode: "read only" });
}
