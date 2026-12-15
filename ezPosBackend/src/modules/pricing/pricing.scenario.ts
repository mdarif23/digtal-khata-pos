import { z } from "zod";
import {
  HUNDRED_PERCENT_MILLI, MICROS, applyFinalRounding, divRoundHalfUp,
  microsToMoney, moneyToMicros, parseNumericToMicros, percentToMilliUnits,
  roundingIncrementMicros, type RoundingIncrement,
} from "./pricing.money.js";

const money = z.number().min(0).max(100_000_000).multipleOf(0.01);
export const priceScenarioSchema = z.object({
  currentPrice: money,
  proposedPrice: money,
  unitCost: z.number().min(0).max(100_000_000).multipleOf(0.000001),
  expectedQuantity: z.number().min(0).max(1_000_000).multipleOf(0.001),
  demandChangePercent: z.number().min(-100).max(1000).multipleOf(0.001),
  discountPercent: z.number().min(0).max(100).multipleOf(0.001),
  vatPercent: z.number().min(0).max(100).multipleOf(0.001),
  taxTreatment: z.enum(["exclusive", "inclusive"]),
  fixedSellingCost: money,
  sellingFeePercent: z.number().min(0).max(99.999).multipleOf(0.001),
  quantityIncrement: z.enum(["unit", "fractional"]).default("unit"),
});
export type PriceScenarioInput = z.output<typeof priceScenarioSchema>;

const currency = (micros: bigint) => microsToMoney(applyFinalRounding(micros, "0.01", "nearest"));

/** A fixed-assumption scenario using tax-exclusive merchandise as the fee base. */
export function simulatePriceChange(input: PriceScenarioInput) {
  const full = HUNDRED_PERCENT_MILLI;
  const discount = percentToMilliUnits(input.discountPercent);
  const fee = percentToMilliUnits(input.sellingFeePercent);
  const vat = percentToMilliUnits(input.vatPercent);
  const cost = parseNumericToMicros(input.unitCost.toFixed(6));
  const fixed = moneyToMicros(input.fixedSellingCost);
  const quantityStep = input.quantityIncrement === "unit" ? 1000n : 1n;
  const currentQuantity = BigInt(Math.round(input.expectedQuantity * 1000));
  const proposedQuantity = divRoundHalfUp(
    currentQuantity * (full + percentToMilliUnits(input.demandChangePercent)), full * quantityStep,
  ) * quantityStep;
  const model = (price: number, quantity: bigint) => {
    const afterDiscount = divRoundHalfUp(moneyToMicros(price) * (full - discount), full);
    const revenue = input.taxTreatment === "inclusive"
      ? divRoundHalfUp(afterDiscount * full, full + vat) : afterDiscount;
    const gross = revenue - cost;
    const contribution = gross - fixed - divRoundHalfUp(revenue * fee, full);
    const margin = (value: bigint) => revenue === 0n ? null : Number(divRoundHalfUp(value * 10_000n, revenue)) / 100;
    return {
      contribution,
      view: {
        quantity: Number(quantity) / 1000,
        netUnitRevenue: currency(revenue), grossProfitPerUnit: currency(gross),
        grossMargin: margin(gross), contributionPerUnit: currency(contribution),
        contributionMargin: margin(contribution),
        netRevenue: currency(divRoundHalfUp(revenue * quantity, 1000n)),
        grossProfit: currency(divRoundHalfUp(gross * quantity, 1000n)),
        contribution: currency(divRoundHalfUp(contribution * quantity, 1000n)),
      },
    };
  };
  const current = model(input.currentPrice, currentQuantity);
  const proposed = model(input.proposedPrice, proposedQuantity);
  const contributionTarget = current.contribution * currentQuantity;
  const stepContribution = proposed.contribution * quantityStep;
  const requiredQuantity = contributionTarget <= 0n ? 0
    : stepContribution <= 0n ? null
    : Number(((contributionTarget + stepContribution - 1n) / stepContribution) * quantityStep) / 1000;
  return { current: current.view, proposed: proposed.view, requiredQuantity };
}

export function grossMarginAt(price: number, cost: number): number | null {
  return price > 0 ? (price - cost) / price * 100 : null;
}

/** Compute the smallest configured price grid point meeting the target after inclusive VAT. */
export function suggestMarginPrice(cost: number, target: number, inclusiveVat: number, increment: RoundingIncrement): number | null {
  const denominator = HUNDRED_PERCENT_MILLI - percentToMilliUnits(target);
  if (denominator <= 0n) return null;
  const grid = roundingIncrementMicros(increment);
  const numerator = parseNumericToMicros(cost.toFixed(6)) * (HUNDRED_PERCENT_MILLI + percentToMilliUnits(inclusiveVat));
  const step = denominator * grid;
  const price = ((numerator + step - 1n) / step) * grid;
  return price > 99_999_999_999n * MICROS ? null : microsToMoney(price);
}
