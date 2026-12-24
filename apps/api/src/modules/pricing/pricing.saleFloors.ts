import { roundMoney } from "../../utils/roundMoney.js";
import { HUNDRED_PERCENT_MILLI, MICROS_PER_POISHA, percentToMilliUnits } from "./pricing.money.js";

export interface SaleMarginLine {
  variantId: number;
  quantity: number;
  minSellingPrice: number | null;
  /** Total cost of the allocated units. An incomplete allocation is unknown. */
  cost: number | null;
}

export function evaluateMinimumFloors(
  items: readonly SaleMarginLine[],
  netRevenue: readonly number[],
  minMarginPercent: number | null,
) {
  const marginRate = percentToMilliUnits(minMarginPercent ?? 0);
  return items.flatMap((item, index) => {
    const revenue = netRevenue[index]!;
    const priceFloor = item.minSellingPrice != null &&
      Math.round(revenue * 100) < Math.ceil(item.minSellingPrice * item.quantity * 100 - 1e-8);
    // Compare revenue and COGS at their respective precision, without
    // rounding the realized percentage or dividing by zero on free lines.
    const marginFloor = item.cost != null &&
      BigInt(Math.round(revenue * 100)) * MICROS_PER_POISHA * (HUNDRED_PERCENT_MILLI - marginRate) <
      BigInt(Math.round(item.cost * 1_000_000)) * HUNDRED_PERCENT_MILLI;
    if (!priceFloor && !marginFloor) return [];
    return [{
      index,
      variantId: item.variantId,
      effectiveUnitPrice: roundMoney(revenue / item.quantity),
      minPrice: priceFloor ? item.minSellingPrice : null,
      marginPercent: item.cost != null && revenue > 0
        ? roundMoney((1 - item.cost / revenue) * 100)
        : null,
      floorMarginPercent: marginFloor ? minMarginPercent ?? 0 : null,
      message: priceFloor
        ? "The line is priced below the minimum selling price."
        : "The line falls below its minimum gross margin.",
    }];
  });
}

/**
 * Find a safe additional fixed cart discount for the quoted stack. Reprice
 * each candidate with the checkout calculation, including cent allocation
 * and VAT. Discontinuous per-line rounding can make this conservative.
 */
export function searchSafeCartDiscount(
  maximum: number,
  isSafe: (additionalDiscount: number) => boolean,
): number {
  if (!isSafe(0)) return 0;
  let safe = 0;
  let unsafe = Math.max(0, Math.round(maximum * 100)) + 1;
  while (unsafe - safe > 1) {
    const midpoint = safe + Math.floor((unsafe - safe) / 2);
    if (isSafe(midpoint / 100)) safe = midpoint;
    else unsafe = midpoint;
  }
  return safe / 100;
}
