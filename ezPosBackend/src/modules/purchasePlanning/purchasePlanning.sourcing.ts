import { amountToMicros, MICROS_PER_CENT } from "../landed-cost/landed-cost.money.js";
import { divideMicrosHalfUp, factorToMicros, MICROS, quantityToMillis } from "../uom/uom.money.js";
import type { CatalogPurchaseOffer, SupplierEvidence } from "./purchasePlanning.query.js";

export const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
export const cents = (value: number) => amountToMicros(value) / MICROS_PER_CENT;

export type PlanningUnit = { conversionId: number | null; factor: number; label: string; multiple: number };
type PriceSource = "catalog_quote" | "observed_quote" | "accepted_receipt";
type Price = { unitPrice: number | null; priceSource: PriceSource | null; priceDate: string | null };
type PricingContext = {
  evidence: SupplierEvidence; today: string; unit: PlanningUnit; catalog: CatalogPurchaseOffer | null;
};

export function catalogQuoteCurrent(offer: CatalogPurchaseOffer, today: string, currency: string) {
  return offer.currency === currency && offer.price !== null && offer.quotedOn !== null && offer.quotedOn <= today &&
    (offer.validThrough === null || offer.validThrough >= today);
}

export function priceForQuantity({ evidence, today, unit, catalog }: PricingContext, quantity: number | null): Price {
  if (catalog && catalogQuoteCurrent(catalog, today, evidence.currency)) {
    const tier = (catalog.tiers ?? []).findLast(({ minimumQuantity }) => quantity !== null && minimumQuantity <= quantity);
    return { unitPrice: tier?.unitPrice ?? catalog.price, priceSource: "catalog_quote", priceDate: catalog.quotedOn };
  }
  // An observed market quote has no validity guarantee. A newer accepted receipt takes precedence over it.
  const observation = evidence.quotePrice !== null && (evidence.receiptDate === null || evidence.quoteDate! >= evidence.receiptDate);
  if (observation) {
    const packageFactor = factorToMicros(evidence.quotedPackage ?? 1);
    if (packageFactor > 0n) {
      const amount = divideMicrosHalfUp(cents(evidence.quotePrice!) * factorToMicros(unit.factor), packageFactor);
      if (amount <= 9_999_999_999n) return { unitPrice: Number(amount) / 100, priceSource: "observed_quote", priceDate: evidence.quoteDate };
    }
  }
  if (evidence.receiptCost !== null) {
    const amount = divideMicrosHalfUp(factorToMicros(evidence.receiptCost) * factorToMicros(unit.factor), MICROS * MICROS_PER_CENT);
    if (amount <= 9_999_999_999n) return { unitPrice: Number(amount) / 100, priceSource: "accepted_receipt", priceDate: evidence.receiptDate };
  }
  return { unitPrice: null, priceSource: null, priceDate: null };
}

export function quantityFitsUnit(quantity: number, unit: PlanningUnit) {
  const milli = quantityToMillis(quantity);
  const factor = factorToMicros(unit.factor);
  return milli > 0n && milli % quantityToMillis(unit.multiple) === 0n &&
    milli * factor % MICROS === 0n && milli * factor / MICROS <= 999_999_999_999n;
}

export function chooseOrderUnit(
  units: PlanningUnit[], defaultUnit: PlanningUnit, evidence: SupplierEvidence,
  today: string, need: number | null, projectionAllowsOrder: boolean,
) {
  const candidates = evidence.offers.length ? evidence.offers.flatMap((catalog) => {
    const unit = units.find((candidate) => candidate.conversionId === catalog.conversionId &&
      factorToMicros(candidate.factor) === factorToMicros(catalog.factor));
    return unit ? [{ unit, catalog }] : [];
  }) : [{ unit: defaultUnit, catalog: null }];
  if (!candidates.length) {
    return { unit: defaultUnit, catalog: null, suggestedQuantity: null, minimumQuantity: null,
      ...priceForQuantity({ evidence, today, unit: defaultUnit, catalog: null }, null),
      unitIssue: "purchase_unit_changed" };
  }
  const scored = candidates.map(({ unit, catalog }) => {
    const defaultStep = quantityToMillis(unit.multiple);
    const catalogStep = factorToMicros(catalog?.increment ?? unit.multiple);
    const stepValid = catalogStep % 1000n === 0n && (catalogStep / 1000n) % defaultStep === 0n;
    const multiple = stepValid && catalogStep > 0n ? Number(catalogStep) / 1e6 : unit.multiple;
    const effectiveUnit = { ...unit, multiple };
    const minimum = catalog?.minimum ?? null;
    const needInUnits = need === null ? 0 : need / unit.factor;
    const required = Number((Math.ceil(needInUnits / multiple - 1e-8) * multiple).toFixed(3));
    // The catalog may reduce eligibility. Its minimum and increments never inflate the forecast target beyond normal unit rounding.
    const nativeCeiling = Number((Math.ceil(needInUnits / unit.multiple - 1e-8) * unit.multiple).toFixed(3));
    const unitIssue = !stepValid ? "purchase_increment_unsupported" :
      projectionAllowsOrder && required > 0 && (required + 1e-8 < (minimum ?? 0) || required > nativeCeiling + 1e-8)
        ? "quantity_below_supplier_minimum_or_increment"
        : required > 0 && !quantityFitsUnit(required, effectiveUnit) ? "purchase_quantity_constraint" : null;
    const suggestedQuantity = projectionAllowsOrder && !unitIssue && required > 0 ? required : null;
    return { unit: effectiveUnit, catalog, suggestedQuantity, minimumQuantity: minimum,
      ...priceForQuantity({ evidence, today, unit: effectiveUnit, catalog }, suggestedQuantity), unitIssue };
  });
  return scored.sort((a, b) => Number(b.suggestedQuantity !== null) - Number(a.suggestedQuantity !== null) ||
    Number(b.priceSource === "catalog_quote") - Number(a.priceSource === "catalog_quote") ||
    (a.unitPrice === null ? Infinity : a.unitPrice / a.unit.factor) -
      (b.unitPrice === null ? Infinity : b.unitPrice / b.unit.factor) ||
    Number(b.unit.conversionId === defaultUnit.conversionId) - Number(a.unit.conversionId === defaultUnit.conversionId))[0]!;
}

export const estimatedFreight = (subtotal: number, fee: number | null, freeAt: number | null) =>
  freeAt !== null && cents(subtotal) >= cents(freeAt) ? 0 : fee;
