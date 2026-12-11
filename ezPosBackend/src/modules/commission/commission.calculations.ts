import type { CommissionLineBasis, CommissionPolicy } from "../../db/schema/commission.js";
import { decimalToMinor } from "../../utils/money.js";
import type { CommissionMethod } from "./commission.service.js";

export const minor = (value: string | number) =>
  decimalToMinor(typeof value === "number" ? value.toFixed(2) : value);

export function ratio(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) return 0n;
  if (numerator < 0n) return -ratio(-numerator, denominator);
  return (numerator * 2n + denominator) / (2n * denominator);
}

export function fractionOf(value: bigint, part: number, total: number) {
  if (!(total > 0) || !(part > 0)) return 0n;
  const scale = 1_000_000;
  return ratio(value * BigInt(Math.round(Math.min(part, total) * scale)), BigInt(Math.round(total * scale)));
}

export function computeCommission(
  method: CommissionMethod,
  rate: number,
  lines: CommissionLineBasis[],
  shareBps: number,
  policy: CommissionPolicy = {},
  precedingShareBps = 0,
) {
  const scale = (value: bigint, line: CommissionLineBasis) =>
    line.shareBps === undefined ? value : ratio(value * BigInt(line.shareBps), 10_000n);
  const hasLineWeights = lines.some((line) => line.shareBps !== undefined);
  const revenue = lines.reduce((sum, line) => sum + scale(minor(line.revenue), line), 0n);
  const knownCost = lines.every((line) => line.cost !== null);
  const grossProfit = knownCost ? revenue - lines.reduce((sum, line) => sum + scale(minor(line.cost!), line), 0n) : null;
  const quantity = lines.reduce((sum, line) => sum + scale(BigInt(Math.round(line.quantity * 1000)), line), 0n);
  const marginThreshold = BigInt(Math.round((policy.minMarginPercent ?? 0) * 10_000));
  if (revenue <= 0n || revenue < minor(policy.minRevenue ?? 0)
    || (policy.minMarginPercent != null && (grossProfit === null || grossProfit * 1_000_000n < revenue * marginThreshold))) {
    return { base: 0n, amount: 0n };
  }

  const rateUnits = BigInt(Math.round(rate * 10_000));
  const contribution = grossProfit !== null && lines.every((line) => line.directCost != null)
    ? grossProfit - lines.reduce((sum, line) => sum + scale(minor(line.directCost!), line), 0n) : null;
  const base = method === "percentage_of_contribution" ? contribution ?? 0n : method === "percentage_of_profit" ? grossProfit ?? 0n
    : method === "fixed_per_unit" ? ratio(quantity, 10n) : revenue;
  const numerator = method === "fixed_per_sale" ? rateUnits
    : method === "fixed_per_unit" ? rateUnits * quantity : rateUnits * base;
  const denominator = method === "fixed_per_sale" ? 100n : method === "fixed_per_unit" ? 100_000n : 1_000_000n;
  const multiplier = hasLineWeights && method !== "fixed_per_sale" ? 10_000n : BigInt(shareBps);
  const preceding = BigInt(precedingShareBps);
  const shareDenominator = denominator * 10_000n;
  const cap = policy.maxAmount === undefined ? null : minor(policy.maxAmount);
  const cappedNumerator = cap !== null && !hasLineWeights && cap * denominator < numerator
    ? cap * denominator : numerator;
  let amount = ratio(cappedNumerator * (preceding + multiplier), shareDenominator)
    - ratio(cappedNumerator * preceding, shareDenominator);
  if (cap !== null && hasLineWeights && cap < amount) amount = cap;
  return { base: hasLineWeights ? base : ratio(base * BigInt(shareBps), 10_000n), amount: amount > 0n ? amount : 0n };
}
