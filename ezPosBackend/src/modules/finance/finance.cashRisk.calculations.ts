import { decimalToMinor, formatMinor } from "../../utils/money.js";
import type { CashForecast, ForecastCashEvent } from "./finance.forecast.calculations.js";

export const cashRiskHorizons = ["7", "14", "30", "60", "90"] as const;
export type CashRiskHorizon = (typeof cashRiskHorizons)[number];
export type ReserveMethod = "none" | "fixed" | "expense_days";
export type CashRiskPolicy = {
  currency: string;
  reserveMethod: ReserveMethod;
  reserveAmount: string | null;
  reserveDays: number | null;
  horizon: CashRiskHorizon;
  alertsEnabled: boolean;
  cooldownHours: number;
};

type Balance = { date: string; value: bigint };
const positive = (value: bigint) => value > 0n ? value : 0n;

export function cashReserveTarget(policy: CashRiskPolicy, currency: string) {
  if (policy.reserveAmount === null || policy.currency !== currency) return null;
  const amount = decimalToMinor(policy.reserveAmount);
  // Round the target up to the nearest minor unit on a 30-day budget basis.
  return policy.reserveMethod === "expense_days" ? (amount * BigInt(policy.reserveDays!) + 29n) / 30n : amount;
}

function coverage(value: bigint | undefined, target: bigint | null) {
  return value === undefined || target === null ? null : formatMinor((positive(value) * 10_000n + target / 2n) / target);
}

export function assessCashRisk(forecast: CashForecast, availableCash: string | null, policy: CashRiskPolicy) {
  const recorded = forecast.opening === null ? null : decimalToMinor(forecast.opening);
  const available = availableCash === null ? null : decimalToMinor(availableCash);
  const opening = available !== null && recorded !== null && available < recorded ? available : recorded;
  const basis = recorded === null ? "unavailable" : available === null ? "recorded_cash" : "lower_of_recorded_and_available";
  const target = cashReserveTarget(policy, forecast.currency);
  const openingPoint = recorded === null || opening === null ? null : { date: forecast.origin, value: opening };
  const daily: Balance[] = openingPoint && recorded !== null
    ? forecast.daily.map((day) => ({ date: day.date, value: openingPoint.value + decimalToMinor(day.closing) - recorded }))
    : [];
  const points = openingPoint ? [openingPoint, ...daily] : daily;
  const minimum = points.reduce<Balance | undefined>((min, day) => !min || day.value < min.value ? day : min, undefined);
  const firstShortage = points.find((day) => day.value < 0n);
  const recovery = firstShortage && points.find((day) => day.date > firstShortage.date && day.value >= 0n);
  const reservePoints = available === null || openingPoint === null || target === null ? []
    : points.map((day) => ({ date: day.date, value: day.value + available - openingPoint.value }));
  const minimumReserve = minimum && available !== null && openingPoint ? minimum.value + available - openingPoint.value : undefined;
  const reserveBreaches = target === null ? [] : reservePoints.filter((day) => day.value < target);
  const reserveDays = reserveBreaches.filter((day) => day.date > forecast.origin);
  const firstBreach = reserveBreaches[0];
  const atRisk = new Set([...points.filter((day) => day.value < 0n), ...reserveDays].map(({ date }) => date));
  const obligations = forecast.events.filter((row) => row.direction === "out" && atRisk.has(row.date));
  const firstRisk = [firstShortage?.date, firstBreach?.date].filter((date) => date !== undefined).sort()[0];
  const expectedReceipts = firstRisk === undefined ? [] : forecast.events.filter((row) => row.direction === "in" && row.date <= firstRisk);
  const gap = minimum ? positive(-minimum.value) : null;
  const reserveGap = minimumReserve !== undefined && target !== null ? positive(target - minimumReserve) : null;
  const reasons = [...forecast.confidence.reasons];
  if (recorded !== null && available === null) reasons.push("Available cash is unverified. Shortage estimates use recorded cash, and projected reserve coverage is unavailable.");
  if (policy.reserveMethod !== "none" && policy.currency !== forecast.currency) reasons.push("The ledger currency changed. Save the reserve policy in the current currency to resume reserve checks.");

  const recommendations: { code: string; action: string; reason: string; href: string }[] = [];
  if (firstShortage && minimum && gap !== null) {
    recommendations.push({ code: "fund_shortfall", action: "Review funding before the first cash shortage",
      reason: `Balances cross below zero on ${firstShortage.date}. The largest gap is ${forecast.currency} ${formatMinor(gap)} on ${minimum.date}.`,
      href: "/finance/forecasts" });
  }
  if (firstBreach && reserveGap !== null && target !== null) {
    recommendations.push({ code: "protect_reserve", action: "Review discretionary spending before the reserve breach",
      reason: `Cash falls below the ${forecast.currency} ${formatMinor(target)} reserve on ${firstBreach.date}. The largest reserve gap is ${forecast.currency} ${formatMinor(reserveGap)}.`,
      href: "/finance/forecasts" });
  }
  const sum = (events: ForecastCashEvent[]) => formatMinor(events.reduce((total, row) => total + decimalToMinor(row.amount), 0n));
  const collections = expectedReceipts.filter((row) => row.category === "receivable");
  if (collections.length) recommendations.push({ code: "confirm_receipts", action: "Confirm the timing of expected customer collections",
    reason: `${collections.length} projected receivables total ${forecast.currency} ${sum(collections)} by ${firstRisk}. Check due dates and collection status.`, href: "/finance/calendar" });
  const suppliers = obligations.filter((row) => row.category === "payable");
  if (suppliers.length) recommendations.push({ code: "review_payables", action: "Review due dates and agreed terms with suppliers",
    reason: `${suppliers.length} supplier payments totaling ${forecast.currency} ${sum(suppliers)} fall on forecast risk dates.`, href: "/finance/calendar" });
  const payroll = obligations.filter((row) => row.category === "payroll");
  if (payroll.length) recommendations.push({ code: "review_payroll", action: "Confirm funding for scheduled payroll",
    reason: `Payroll totaling ${forecast.currency} ${sum(payroll)} falls on forecast risk dates. Review the due dates and available funds.`, href: "/finance/calendar" });
  if (forecast.excluded.some((row) => row.reason === "undated" || row.reason === "past_due" || row.reason === "awaiting_verification")) {
    recommendations.push({ code: "verify_calendar", action: "Verify excluded items in the financial calendar",
      reason: "Undated, overdue or unverified items can change the dates and amounts of forecast gaps.", href: "/finance/calendar" });
  }
  if (available === null || recorded === null) recommendations.push({ code: "verify_cash", action: "Review cash account balances and reconciliation",
    reason: recorded === null ? "The forecast needs a consolidated recorded opening balance." : "The ledger cannot currently verify how much recorded cash is available.",
    href: "/finance/cash-position" });

  return {
    scenario: "baseline" as const, asOf: forecast.origin, cutoffAt: forecast.cutoffAt, to: forecast.to, currency: forecast.currency,
    basis, confidence: { level: recorded === null ? "unavailable" : reasons.length ? "limited" : forecast.confidence.level, reasons },
    currentAvailable: availableCash,
    shortage: {
      firstDate: firstShortage?.date ?? null, firstRecoveryDate: recovery?.date ?? null,
      minimumBalance: minimum ? formatMinor(minimum.value) : null, minimumDate: minimum?.date ?? null,
      maxFundingGap: gap === null ? null : formatMinor(gap),
    },
    reserve: {
      target: target === null ? null : formatMinor(target),
      currentCoveragePercent: coverage(available ?? undefined, target),
      currentShortfall: available === null || target === null ? null : formatMinor(positive(target - available)),
      cashAboveReserve: available === null || target === null ? null : formatMinor(positive(available - target)),
      firstBreachDate: firstBreach?.date ?? null,
      daysBelowReserve: target !== null && openingPoint && available !== null ? reserveDays.length : null,
      minimumCoveragePercent: coverage(minimumReserve, target),
      maxFundingGap: reserveGap === null ? null : formatMinor(reserveGap),
    },
    obligations, expectedReceipts, recommendations,
  };
}
