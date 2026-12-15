import { computeRecommendedPrice, finalizeRecommendedPrice } from "./pricing.engine.js";
import {
  HUNDRED_PERCENT_MILLI, MICROS, applyFinalRounding, divRoundHalfUp, microsToMoney,
  moneyToMicros, parseNumericToMicros, percentToMilliUnits,
  type RoundingDirection, type RoundingIncrement,
} from "./pricing.money.js";

export type PriceListChannel = "pos" | "custom_storefront" | "woocommerce";
export type ListMethod = "fixed" | "amount" | "percentage" | "markup" | "margin";
export type ListAssignment = {
  customerId: number | null;
  groupId: number | null;
  locationId: number | null;
  channel: PriceListChannel | null;
};
export type ListRule = {
  id: number;
  variantId: number | null;
  productId: number | null;
  categoryId: number | null;
  brandId: number | null;
  minQuantity: number;
  maxQuantity: number | null;
  method: ListMethod;
  value: number;
};
export type ListedProduct = {
  variantId: number;
  productId: number;
  categoryIds: readonly number[];
  brandId: number | null;
  quantity: number;
};

export function assignmentRank(assignment: ListAssignment, context: ListAssignment): number {
  if (
    (assignment.customerId !== null && assignment.customerId !== context.customerId) ||
    (assignment.groupId !== null && assignment.groupId !== context.groupId) ||
    (assignment.locationId !== null && assignment.locationId !== context.locationId) ||
    (assignment.channel !== null && assignment.channel !== context.channel)
  ) return -1;
  return (assignment.customerId === null ? 0 : 8) + (assignment.groupId === null ? 0 : 4)
    + (assignment.locationId === null ? 0 : 2) + (assignment.channel === null ? 0 : 1);
}

function productRank(rule: ListRule, item: ListedProduct): number {
  if (rule.variantId != null) return rule.variantId === item.variantId ? 103 : -1;
  if (rule.productId != null) return rule.productId === item.productId ? 102 : -1;
  if (rule.categoryId != null) {
    const depth = item.categoryIds.indexOf(rule.categoryId);
    return depth < 0 ? -1 : 101 - depth;
  }
  if (rule.brandId != null) return rule.brandId === item.brandId ? 1 : -1;
  return 0;
}

export function selectListRule(rules: readonly ListRule[], item: ListedProduct): ListRule | undefined {
  return rules
    .filter((r) => r.minQuantity <= item.quantity && (r.maxQuantity == null || item.quantity <= r.maxQuantity))
    .map((rule) => ({ rule, rank: productRank(rule, item) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => b.rank - a.rank || b.rule.minQuantity - a.rule.minQuantity
      || (a.rule.maxQuantity ?? Infinity) - (b.rule.maxQuantity ?? Infinity) || a.rule.id - b.rule.id)[0]?.rule;
}

export function calculateListUnitPrice(
  rule: Pick<ListRule, "method" | "value">,
  basePrice: number,
  cost: bigint | null,
  rounding: { roundingIncrement: RoundingIncrement; roundingDirection: RoundingDirection },
): number | null {
  if (rule.method === "markup" || rule.method === "margin") {
    const calculated = finalizeRecommendedPrice(
      computeRecommendedPrice({ method: rule.method, percentage: rule.value, fixedPrice: null }, cost),
      rounding.roundingIncrement,
      rounding.roundingDirection,
    );
    return calculated.status === "ok" ? calculated.price : null;
  }
  if (rule.method === "fixed") return rule.value;
  const base = parseNumericToMicros(basePrice.toFixed(6));
  const adjusted = rule.method === "amount"
    ? base + moneyToMicros(rule.value)
    : divRoundHalfUp(base * (HUNDRED_PERCENT_MILLI + percentToMilliUnits(rule.value)), HUNDRED_PERCENT_MILLI);
  // Relative adjustments also work on the six-place per-base price of a
  // pack. Round that pack's line amount at the usual transaction boundary.
  return adjusted < 0n ? null
    : base % (MICROS / 100n) === 0n ? microsToMoney(applyFinalRounding(adjusted, "0.01", "nearest"))
    : Number(adjusted) / Number(MICROS);
}

export function quantitiesByVariant(lines: readonly { variantId: number; quantity: number }[]) {
  const quantities = new Map<number, number>();
  for (const line of lines) {
    quantities.set(line.variantId, (quantities.get(line.variantId) ?? 0) + Math.round(line.quantity * 1000));
  }
  return new Map([...quantities].map(([id, quantity]) => [id, quantity / 1000]));
}
