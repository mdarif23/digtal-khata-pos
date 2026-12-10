import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { assessCashRisk, type CashRiskPolicy } from "./finance.cashRisk.calculations.js";
import { projectCash, shiftDay, type CashForecast, type ForecastCashEvent } from "./finance.forecast.calculations.js";

export const scenarioMovements = {
  equipment: "out", withdrawal: "out", capital: "in", purchase: "out", payroll: "out", rent: "out",
  expansion: "out", clearance: "in", loan: "in", loan_repayment: "out", expense: "out",
} as const;
export type ScenarioMovement = {
  kind: keyof typeof scenarioMovements; date: string; amount: string; note: string;
};
export type ScenarioAssumptions = {
  salesChangePercent: number;
  collectionShiftDays: number;
  settlementDelayDays: number;
  movements: ScenarioMovement[];
  supplierReschedules: { id: string; originalDate: string; agreedDate: string }[];
};

export const baselineAssumptions: ScenarioAssumptions = {
  salesChangePercent: 0, collectionShiftDays: 0, settlementDelayDays: 0, movements: [], supplierReschedules: [],
};

export const scenarioPresets = [
  { key: "baseline", label: "Baseline", assumptions: baselineAssumptions },
  { key: "optimistic", label: "Optimistic", assumptions: { ...baselineAssumptions, salesChangePercent: 10, collectionShiftDays: -3 } },
  { key: "pessimistic", label: "Pessimistic", assumptions: { ...baselineAssumptions, salesChangePercent: -10, collectionShiftDays: 7, settlementDelayDays: 3 } },
];

export function canReschedulePayable(event: ForecastCashEvent) {
  return event.category === "payable" && event.direction === "out" && event.confidence === "confirmed";
}

function applyAssumptions(forecast: CashForecast, assumptions: ScenarioAssumptions) {
  const reschedules = new Map(assumptions.supplierReschedules.map((row) => [row.id, row]));
  const ignored: string[] = [];
  const events: ForecastCashEvent[] = [];
  const outside = { in: 0n, out: 0n, count: 0 };
  let commitments = 0n;

  function include(event: ForecastCashEvent) {
    if (event.date < forecast.from || event.date > forecast.to) {
      outside[event.direction] += decimalToMinor(event.amount);
      outside.count++;
      return false;
    }
    events.push(event);
    return true;
  }

  for (const source of forecast.events) {
    const change = reschedules.get(source.id);
    let event = source;
    if (change && canReschedulePayable(source) && change.originalDate === source.date) {
      event = { ...source, date: change.agreedDate, basis: "Supplier-agreed date entered for this scenario" };
      reschedules.delete(source.id);
    } else if (source.confidence !== "recorded" && source.direction === "in") {
      if (source.category === "cash_sales") {
        const adjusted = (decimalToMinor(source.amount) * BigInt(100 + assumptions.salesChangePercent) + 50n) / 100n;
        if (adjusted === 0n) continue;
        event = { ...source, amount: formatMinor(adjusted) };
      }
      if (source.category === "receivable" || source.category === "settlement") {
        const days = source.category === "receivable" ? assumptions.collectionShiftDays : assumptions.settlementDelayDays;
        const shifted = shiftDay(source.date, days);
        event = { ...source, date: shifted < forecast.from ? forecast.from : shifted };
      }
    }
    include(event);
  }
  for (const { id } of reschedules.values()) ignored.push(`Supplier payment ${id} is unavailable or its scheduled date has changed.`);

  assumptions.movements.forEach(({ kind, date, amount, note }, index) => {
    const direction = scenarioMovements[kind];
    if (include({ id: `scenario:${index}`, date, amount, category: kind, direction, confidence: "estimated", reference: note || kind,
      basis: "Hypothetical cash movement" }) && direction === "out") commitments += decimalToMinor(amount);
  });
  return { events, ignored, outside: { count: outside.count, inflow: formatMinor(outside.in), outflow: formatMinor(outside.out) },
    additionalCommitments: formatMinor(commitments) };
}

export function evaluateScenario(forecast: CashForecast, available: string | null, policy: CashRiskPolicy, assumptions: ScenarioAssumptions) {
  const { events, ignored, outside, additionalCommitments } = applyAssumptions(forecast, assumptions);
  const opening = forecast.opening;
  const projection = opening === null ? { daily: [], monthly: [] } : projectCash(opening, forecast.from, forecast.to, events);
  const risk = assessCashRisk({ ...forecast, events, ...projection }, available, policy);
  const recorded = opening === null ? 0n : decimalToMinor(opening);
  const availableOffset = available === null ? null : decimalToMinor(available) - recorded;
  const liquidityOffset = availableOffset !== null && availableOffset < 0n ? availableOffset : 0n;
  const balanceViews = (row: { closing: string }) => ({
    cashClosing: formatMinor(decimalToMinor(row.closing) + liquidityOffset),
    availableClosing: availableOffset === null ? null : formatMinor(decimalToMinor(row.closing) + availableOffset),
  });
  const close = projection.daily.at(-1);
  const sum = (direction: "inflow" | "outflow") => formatMinor(projection.monthly.reduce((total, row) => total + decimalToMinor(row[direction]), 0n));
  return {
    assumptions, ignored, outside, additionalCommitments, basis: risk.basis, confidence: risk.confidence,
    shortage: risk.shortage, reserve: risk.reserve,
    closingCash: close ? balanceViews(close).cashClosing : null,
    inflow: close ? sum("inflow") : null, outflow: close ? sum("outflow") : null,
    daily: projection.daily.map((row) => ({ ...row, ...balanceViews(row) })),
    monthly: projection.monthly.map((row) => ({ ...row, ...balanceViews(row) })),
  };
}
