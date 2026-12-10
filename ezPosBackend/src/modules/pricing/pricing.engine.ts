/**
 * Pricing calculation engine — PURE module (no DB, no request context).
 *
 * Markup and margin are DIFFERENT formulas (master prompt §5.1/§5.2):
 *   markup:  price = cost × (1 + pct/100)          → cost × (100000 + milli) / 100000
 *   margin:  price = cost / (1 − pct/100)          → cost × 100000 / (100000 − milli)
 * margin ≥ 100 is a division by zero and is REJECTED (never clamped).
 *
 * All arithmetic is BigInt micros (see pricing.money.ts). The engine returns
 * an UNROUNDED price; rounding to the business's configured grid happens
 * exactly once at the final pricing stage (applyFinalRounding) — never inside
 * this module.
 *
 * A missing cost is never silently substituted with zero: percentage methods
 * get an explicit cost_unavailable result (master prompt Part 8).
 */

import {
  HUNDRED_PERCENT_MILLI,
  MICROS_PER_POISHA,
  applyFinalRounding,
  divRoundHalfUp,
  microsToMoney,
  moneyToMicros,
  moneyPercentToMilliUnits,
  percentToMilliUnits,
  roundingIncrementMicros,
  type RoundingDirection,
  type RoundingIncrement,
} from "./pricing.money.js";

export type PricingMethod = "fixed" | "markup" | "margin";

/** A resolved pricing rule/settings configuration. */
export interface PricingConfiguration {
  method: PricingMethod;
  /** Percent for markup/margin; REQUIRED NULL for fixed (mirrors the DB CHECKs). */
  percentage: number | null;
  /** Fixed selling price for method 'fixed'; REQUIRED NULL otherwise. */
  fixedPrice: number | null;
}

export type EngineResult =
  | {
      status: "ok";
      method: PricingMethod;
      /** Unrounded price in micros (finalize with applyFinalRounding). */
      priceMicros: bigint;
    }
  | { status: "invalid"; reason: string }
  | { status: "cost_unavailable"; reason: string };

/**
 * Compute the unrounded recommended price in micros from a configuration and
 * an effective unit cost (micros, or null when no priced inventory exists).
 * `fixed` needs no cost; markup/margin need one.
 */
export function computeRecommendedPrice(
  config: PricingConfiguration,
  costMicros: bigint | null,
): EngineResult {
  if (config.method === "fixed") {
    const fixed = config.fixedPrice;
    if (fixed == null || !Number.isFinite(fixed) || fixed < 0) {
      return { status: "invalid", reason: "Fixed price configuration is missing or invalid." };
    }
    return { status: "ok", method: "fixed", priceMicros: moneyToMicros(fixed) };
  }

  if (config.percentage == null || !Number.isFinite(config.percentage)) {
    return {
      status: "invalid",
      reason: "Percentage configuration is missing for a percentage method.",
    };
  }
  const milli = percentToMilliUnits(config.percentage);
  if (milli < 0n) {
    return { status: "invalid", reason: "Percentage cannot be negative." };
  }
  if (config.method === "margin" && milli >= HUNDRED_PERCENT_MILLI) {
    return {
      status: "invalid",
      reason: "Margin percentage must be below 100%.",
    };
  }
  if (costMicros == null || costMicros < 0n) {
    return {
      status: "cost_unavailable",
      reason:
        "No priced inventory cost is available for this variant — a percentage price cannot be calculated.",
    };
  }
  if (config.method === "markup") {
    return {
      status: "ok",
      method: "markup",
      priceMicros: divRoundHalfUp(
        costMicros * (HUNDRED_PERCENT_MILLI + milli),
        HUNDRED_PERCENT_MILLI,
      ),
    };
  }
  // margin: price = cost × 100000 / (100000 − milli); milli < 100000 here.
  return {
    status: "ok",
    method: "margin",
    priceMicros: divRoundHalfUp(
      costMicros * HUNDRED_PERCENT_MILLI,
      HUNDRED_PERCENT_MILLI - milli,
    ),
  };
}

/**
 * Round an engine result to the final effective price (2-dp money), applying
 * the business rounding configuration ONCE (master prompt Part 10).
 */
export function finalizeRecommendedPrice(
  result: EngineResult,
  increment: RoundingIncrement,
  direction: RoundingDirection,
): { status: "ok"; price: number } | { status: "invalid" | "cost_unavailable"; reason: string } {
  if (result.status !== "ok") {
    return { status: result.status, reason: result.reason };
  }
  const rounded = applyFinalRounding(result.priceMicros, increment, direction);
  return { status: "ok", price: microsToMoney(rounded) };
}

export interface ProfitabilityAssumptions {
  fixedSellingCost: number;
  sellingFeePercent: number;
  targetContributionMarginPercent: number;
}

export interface ProfitabilityPreview {
  evaluatedPrice: number;
  grossProfit: number;
  grossMarginPercent: number | null;
  percentageSellingFee: number;
  contributionProfit: number;
  contributionMarginPercent: number | null;
  inventoryBreakEvenPrice: number;
  contributionBreakEvenPrice: number;
  minimumPermittedPrice: number | null;
  minimumPermittedPriceUnavailable: boolean;
  targetContributionPrice: number;
}

/** Calculate a per-base-unit scenario on a price exclusive of VAT. */
export function calculateProfitabilityPreview(input: {
  price: number;
  costMicros: bigint;
  assumptions: ProfitabilityAssumptions;
  minSellingPrice: number | null;
  minMarginPercent: number | null;
  roundingIncrement: RoundingIncrement;
}): ProfitabilityPreview {
  const { price, costMicros, assumptions, minSellingPrice, minMarginPercent } = input;
  const fullRate = HUNDRED_PERCENT_MILLI;
  const feeRate = percentToMilliUnits(assumptions.sellingFeePercent);
  const target = percentToMilliUnits(assumptions.targetContributionMarginPercent);
  const fixedCost = moneyToMicros(assumptions.fixedSellingCost);
  const targetDenominator = fullRate - feeRate - target;
  if (targetDenominator <= 0n) {
    throw new RangeError("Selling fee and target contribution margin must total less than 100%.");
  }

  const grid = roundingIncrementMicros(input.roundingIncrement);
  // Ceil the exact ratio onto the grid. Intermediate rounding could turn
  // a value just above a grid boundary into an unsafe minimum.
  const roundMinimum = (numerator: bigint, denominator: bigint): bigint => {
    const step = grid * denominator;
    return ((numerator + step - 1n) / step) * grid;
  };
  const inventoryBreakEven = roundMinimum(costMicros, 1n);
  const directCost = (costMicros + fixedCost) * fullRate;
  const contributionBreakEven = roundMinimum(directCost, fullRate - feeRate);
  const targetContributionPrice = roundMinimum(directCost, targetDenominator);
  const explicitFloor = roundMinimum(moneyToMicros(minSellingPrice ?? 0), 1n);
  const marginDenominator = fullRate - percentToMilliUnits(minMarginPercent ?? 0);
  const minimumPermittedPriceUnavailable = marginDenominator <= 0n && costMicros > 0n;
  const marginFloor = minMarginPercent == null || minimumPermittedPriceUnavailable
    ? 0n
    : marginDenominator <= 0n
      ? grid // A zero-cost item reaches 100% gross margin at any positive price.
      : roundMinimum(costMicros * fullRate, marginDenominator);
  const configuredFloor = minSellingPrice != null || minMarginPercent != null;

  const revenue = moneyToMicros(price);
  // Keep the fee and profit at full precision until formatting the outputs.
  const fee = revenue * feeRate;
  const gross = (revenue - costMicros) * fullRate;
  const contribution = gross - fixedCost * fullRate - fee;
  const money = (amount: bigint) =>
    microsToMoney(divRoundHalfUp(amount, fullRate * MICROS_PER_POISHA) * MICROS_PER_POISHA);
  const margin = (amount: bigint) =>
    revenue === 0n ? null : Number(divRoundHalfUp(amount, revenue * 10n)) / 100;

  return {
    evaluatedPrice: price,
    grossProfit: money(gross),
    grossMarginPercent: margin(gross),
    percentageSellingFee: money(fee),
    contributionProfit: money(contribution),
    contributionMarginPercent: margin(contribution),
    inventoryBreakEvenPrice: microsToMoney(inventoryBreakEven),
    contributionBreakEvenPrice: microsToMoney(contributionBreakEven),
    minimumPermittedPrice: configuredFloor && !minimumPermittedPriceUnavailable
      ? microsToMoney(explicitFloor > marginFloor ? explicitFloor : marginFloor)
      : null,
    minimumPermittedPriceUnavailable,
    targetContributionPrice: microsToMoney(targetContributionPrice),
  };
}

// ---------------------------------------------------------------------------
// Minimum-price protection (master prompt Part 11)
// ---------------------------------------------------------------------------

export type MinimumPriceViolation = "minimum_price" | "minimum_margin";

export interface MinimumPriceInput {
  /** Candidate selling price (2-dp money). */
  price: number;
  /** Effective unit cost when available (2-dp money otherwise null). */
  cost: number | null;
  /** Per-variant explicit floor. */
  minSellingPrice?: number | null;
  /** Business-wide margin floor (percent). */
  minMarginPercent?: number | null;
}

export interface MinimumPriceResult {
  violated: boolean;
  violations: MinimumPriceViolation[];
  /** profit = price − cost in micros; null when cost unknown. */
  profitMicros: bigint | null;
}

/**
 * Evaluate a candidate price against the configured floors. Never fabricates
 * a cost: when cost is unknown the margin floor simply cannot be evaluated.
 */
export function evaluateMinimumPrice(input: MinimumPriceInput): MinimumPriceResult {
  const violations: MinimumPriceViolation[] = [];
  const pricePoisha = BigInt(Math.round(input.price * 100));
  const costPoisha =
    input.cost != null ? BigInt(Math.round(input.cost * 100)) : null;
  const profitMicros =
    costPoisha != null ? (pricePoisha - costPoisha) * 10_000n : null;

  if (
    input.minSellingPrice != null &&
    Number.isFinite(input.minSellingPrice) &&
    input.price < input.minSellingPrice
  ) {
    violations.push("minimum_price");
  }

  if (input.minMarginPercent != null && costPoisha != null && pricePoisha > 0n) {
    // margin (milli-percent) = (price − cost) / price × 100 × 1000
    const marginMilli = ((pricePoisha - costPoisha) * 100_000n) / pricePoisha;
    const floorMilli = moneyPercentToMilliUnits(input.minMarginPercent);
    if (marginMilli < floorMilli) {
      violations.push("minimum_margin");
    }
  }

  return { violated: violations.length > 0, violations, profitMicros };
}
