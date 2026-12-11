import { businessLocalDate } from "../../utils/money.js";
import type { HealthSettings } from "./inventoryHealth.validation.js";
import { dailyVelocity } from "../demandAnalytics/demandAnalytics.calculations.js";
import { stockAvailability, stockTolerance as quantityTolerance } from "../inventory/stockAvailability.js";

const millisecondsPerDay = 86_400_000;

export const movementClasses = [
  "out_of_stock", "new_product", "never_sold", "insufficient_data",
  "dead_stock", "at_risk", "slow_moving", "fast_moving", "healthy",
] as const;
export type MovementClass = typeof movementClasses[number];

export interface HealthFacts {
  onHand: number | null;
  onlineReserved: number;
  cardReserved: number;
  transferReserved?: number;
  expired: number;
  layerQuantity: number;
  pricedQuantity: number;
  pricedSellableQuantity: number;
  knownCostMicros: string;
  knownSellableCostMicros: string;
  firstStockAt: Date | null;
  firstExposureAt: Date | null;
  firstSaleAt: Date | null;
  lastSaleAt: Date | null;
  netSalesQuantity: number;
  uncertainSales: boolean;
}

export function calendarDaysBetween(earlier: string, later: string) {
  return Math.round((Date.parse(later) - Date.parse(earlier)) / millisecondsPerDay);
}

export function healthCalendar(asOf: Date, timezone: string) {
  const today = businessLocalDate(asOf, timezone);
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format;
  return (date: Date | null) =>
    date === null ? null : Math.max(0, calendarDaysBetween(format(date), today));
}

export function calculateHealth(facts: HealthFacts, rules: HealthSettings, age: ReturnType<typeof healthCalendar>) {
  const daysSinceLastSale = age(facts.lastSaleAt);
  const firstSaleAge = age(facts.firstSaleAt);
  const firstStockAge = age(facts.firstStockAt);
  const exposureAge = age(facts.firstExposureAt);
  const firstExposureWasAcquisition = facts.firstStockAt !== null &&
    facts.firstStockAt.getTime() === facts.firstExposureAt?.getTime();
  const knownAges = [exposureAge, firstSaleAge].filter((days) => days !== null);
  const observedAge = knownAges.length === 0 ? null : Math.max(...knownAges);
  const observationDays = observedAge === null ? null : Math.min(rules.lookbackDays, observedAge + 1);
  const velocity = facts.uncertainSales ? null : dailyVelocity(facts.netSalesQuantity, observationDays);
  const onHand = Math.max(0, facts.onHand ?? 0);
  const { reserved, sellable, available } = stockAvailability(onHand, facts.expired, facts.onlineReserved, facts.cardReserved, facts.transferReserved);
  const mismatched = facts.onHand === null || facts.onHand < 0 ||
    Math.abs(onHand - facts.layerQuantity) > quantityTolerance || reserved > sellable + quantityTolerance;
  const unpricedQuantity = Math.max(0, onHand - facts.pricedQuantity);
  const knownCost = BigInt(facts.knownCostMicros);
  const eligibleCost = BigInt(facts.knownSellableCostMicros);
  // Allocate unassigned holds proportionally across sellable units, including
  // any unpriced units. Cap the share using the priced quantity on a mismatch.
  const costBasis = Math.max(sellable, facts.pricedSellableQuantity);
  const availableCost = costBasis > 0
    ? eligibleCost * BigInt(Math.round(available * 1e6)) / BigInt(Math.max(1, Math.round(costBasis * 1e6)))
    : 0n;
  return {
    onHand: facts.onHand, reserved, available, sellable, expired: facts.expired,
    onlineReserved: facts.onlineReserved, cardReserved: facts.cardReserved, transferReserved: facts.transferReserved ?? 0,
    unpricedQuantity, mismatched, knownCost, availableCost,
    observationDays, velocity, coverageDays: velocity !== null && velocity > 0 ? available / velocity : null,
    daysSinceLastSale, observedAge, firstStockAge, firstSaleAge, firstExposureWasAcquisition,
    netSalesQuantity: facts.netSalesQuantity,
  };
}

type CalculatedHealth = ReturnType<typeof calculateHealth>;

export function classifyMovement(metrics: CalculatedHealth, rules: HealthSettings, uncertainSales: boolean, fastVelocity?: number) {
  const result = (classification: MovementClass, reason: string) => ({ classification, reason });
  const { daysSinceLastSale, observedAge, firstSaleAge, firstStockAge, firstExposureWasAcquisition, available, sellable, velocity } = metrics;
  if (sellable <= quantityTolerance) return result("out_of_stock", "No normal sellable stock remains.");
  if (available <= quantityTolerance) return result("insufficient_data", "All sellable stock is committed to active holds.");
  if (uncertainSales) return result("insufficient_data", "Some sales lack reliable timing or refund information.");
  if (firstStockAge !== null && firstStockAge < rules.newDays && firstExposureWasAcquisition &&
      (firstSaleAge === null || firstSaleAge <= firstStockAge)) {
    return result("new_product", `First observed acquisition was ${firstStockAge} days ago. Grace period is ${rules.newDays} days.`);
  }
  if (daysSinceLastSale === null) {
    if (observedAge === null || observedAge < rules.neverSoldDays) {
      return result("insufficient_data", `No retained sale found. Evaluation requires ${rules.neverSoldDays} days of observed history.`);
    }
    return result("never_sold", `No retained sale found over ${observedAge} days of observed history.`);
  }
  if (daysSinceLastSale >= rules.deadDays) return result("dead_stock", `Last retained sale was ${daysSinceLastSale} days ago. Dead-stock threshold is ${rules.deadDays} days.`);
  if (daysSinceLastSale >= rules.atRiskDays) return result("at_risk", `Last retained sale was ${daysSinceLastSale} days ago. At-risk threshold is ${rules.atRiskDays} days.`);
  if (daysSinceLastSale >= rules.slowDays) return result("slow_moving", `Last retained sale was ${daysSinceLastSale} days ago. Slow-moving threshold is ${rules.slowDays} days.`);
  if (fastVelocity !== undefined && velocity !== null && velocity > 0 && velocity >= fastVelocity) {
    return result("fast_moving", "Sales velocity meets or exceeds the 75th percentile of comparable category peers.");
  }
  return result("healthy", `Last retained sale was ${daysSinceLastSale} days ago, within the ${rules.slowDays}-day slow-moving threshold.`);
}

export function formatCost(micros: bigint): string {
  const cents = ((micros < 0n ? -micros : micros) + 5_000n) / 10_000n;
  return `${micros < 0n && cents > 0n ? "-" : ""}${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

export function costPercentage(numerator: bigint, denominator: bigint): number | null {
  if (denominator <= 0n) return null;
  return Number((numerator * 10_000n + denominator / 2n) / denominator) / 100;
}
