import { decimalToMinor, formatMinor } from "../../utils/money.js";

export const forecastHorizons = ["7", "14", "30", "60", "90", "180", "12m"] as const;
export type ForecastHorizon = (typeof forecastHorizons)[number];
export const forecastModelVersion = "cash-flow-v3";
export const salesWindow = 56;
const minimumSalesDays = 28;
const minimumActiveDays = 4;
const minimumTimingSamples = 5;
const dayMilliseconds = 86_400_000;

export function shiftDay(date: string, days: number) {
  return new Date(Date.parse(date) + days * dayMilliseconds).toISOString().slice(0,10);
}

export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(to) - Date.parse(from)) / dayMilliseconds);
}

export function forecastEnd(origin: string, horizon: ForecastHorizon) {
  if (horizon !== "12m") return shiftDay(origin, Number(horizon));
  const end = new Date(`${origin.slice(0,7)}-01T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 13, 0);
  end.setUTCDate(Math.min(Number(origin.slice(8)), end.getUTCDate()));
  return end.toISOString().slice(0,10);
}

export type CashSaleObservation = { date: string; knownOn: string; amount: string };
export type ForecastTiming = { samples: number; medianDays: number | null };
export type ForecastCashEvent = {
  id: string;
  date: string;
  category: string;
  direction: "in" | "out";
  amount: string;
  confidence: "recorded" | "confirmed" | "estimated";
  reference: string;
  basis: string;
};
export type Projection = { opening: string; inflow: string; outflow: string; net: string; closing: string };
export type ForecastDaily = Projection & { date: string };
export type ForecastMonthly = Projection & { month: string; from: string; to: string };
export type ExclusionReason = "undated" | "past_due" | "awaiting_verification" | "purchase_commitment" | "other_currency" | "outside_horizon";
export type ExcludedObligations = { reason: ExclusionReason; currency: string; direction: "in" | "out"; amount: string; count: number };
export type CashForecast = {
  modelVersion: string;
  cutoffAt: string;
  origin: string;
  timezone: string;
  currency: string;
  horizon: ForecastHorizon;
  from: string;
  to: string;
  opening: string | null;
  daily: ForecastDaily[];
  monthly: ForecastMonthly[];
  events: ForecastCashEvent[];
  excluded: ExcludedObligations[];
  assumptions: string[];
  confidence: {
    level: "unavailable" | "limited" | "supported";
    reasons: string[];
    historyDays: number;
    activeSalesDays: number;
    collections: ForecastTiming;
    supplierPayments: ForecastTiming;
  };
};

const abs = (value: bigint) => value < 0n ? -value : value;
function average(total: bigint, count: number) {
  const divisor = BigInt(count);
  return divisor === 0n ? 0n : (abs(total) + divisor / 2n) / divisor * (total < 0n ? -1n : 1n);
}

export function fitCashSales(observations: CashSaleObservation[], firstLedgerDay: string, origin: string, knownThrough: string) {
  const first = [shiftDay(origin, 1 - salesWindow), firstLedgerDay].sort().at(-1)!;
  const historyDays = Math.max(0, daysBetween(first,origin) + 1);
  const byDate = new Map<string, bigint>();
  for (const row of observations) {
    if (row.date >= first && row.date <= origin && row.knownOn <= knownThrough) {
      byDate.set(row.date,(byDate.get(row.date) ?? 0n) + decimalToMinor(row.amount));
    }
  }
  const activeDays = [...byDate.values()].filter((amount) => amount > 0n).length;
  if (historyDays < minimumSalesDays || activeDays < minimumActiveDays) {
    return { historyDays, activeDays, model: null };
  }
  const totals = Array<bigint>(7).fill(0n);
  const samples = Array<number>(7).fill(0);
  for (let date = first; date <= origin; date = shiftDay(date,1)) {
    const weekday = new Date(date).getUTCDay();
    totals[weekday] = totals[weekday]! + (byDate.get(date) ?? 0n);
    samples[weekday] = samples[weekday]! + 1;
  }
  return {
    historyDays, activeDays,
    model: {
      byWeekday: totals.map((total, weekday) => average(total,samples[weekday]!)),
      flat: average(totals.reduce((sum, amount) => sum+amount,0n),historyDays),
    },
  };
}

export function timingFromSamples(delays: number[]): ForecastTiming {
  const sorted = delays.filter((n) => Number.isSafeInteger(n) && n >= 0).toSorted((a,b) => a-b);
  const middle = Math.floor(sorted.length / 2);
  return {
    samples: sorted.length,
    medianDays: sorted.length < minimumTimingSamples ? null :
      Math.round((sorted[middle]! + sorted[Math.floor((sorted.length-1)/2)]!) / 2),
  };
}

export function projectCash(opening: string, from: string, to: string, events: ForecastCashEvent[]) {
  const movements = new Map<string, { inflow: bigint; outflow: bigint }>();
  for (const event of events) {
    const day = movements.get(event.date) ?? { inflow: 0n, outflow: 0n };
    day[event.direction === "in" ? "inflow" : "outflow"] += decimalToMinor(event.amount);
    movements.set(event.date,day);
  }
  const daily: ForecastDaily[] = [];
  const monthly: ForecastMonthly[] = [];
  let balance = decimalToMinor(opening);
  for (let date = from; date <= to; date = shiftDay(date,1)) {
    const { inflow, outflow } = movements.get(date) ?? { inflow: 0n, outflow: 0n };
    const start = balance;
    balance += inflow - outflow;
    const month = date.slice(0,7);
    daily.push({ date, ...projection(start,inflow,outflow) });
    const prior = monthly.at(-1);
    if (prior?.month === month) {
      Object.assign(prior,{ to: date, ...projection(decimalToMinor(prior.opening),
        decimalToMinor(prior.inflow)+inflow,decimalToMinor(prior.outflow)+outflow) });
    } else {
      monthly.push({ month, from: date, to: date, ...projection(start,inflow,outflow) });
    }
  }
  return { daily, monthly };
}

function projection(opening: bigint, inflow: bigint, outflow: bigint): Projection {
  return { opening: formatMinor(opening), inflow: formatMinor(inflow), outflow: formatMinor(outflow),
    net: formatMinor(inflow-outflow), closing: formatMinor(opening+inflow-outflow) };
}

export function measureErrors(observations: { predicted: bigint; actual: bigint }[]) {
  if (!observations.length) return null;
  let errors = 0n;
  let absolute = 0n;
  let actualMagnitude = 0n;
  for (const { predicted, actual } of observations) {
    errors += predicted-actual;
    absolute += abs(predicted-actual);
    actualMagnitude += abs(actual);
  }
  return {
    samples: observations.length,
    mae: formatMinor(average(absolute,observations.length)),
    bias: formatMinor(average(errors,observations.length)),
    wapePercent: actualMagnitude === 0n ? null : Number(absolute * 10_000n / actualMagnitude) / 100,
  };
}

export function backtestCashSales(observations: CashSaleObservation[], firstLedgerDay: string, lastCompleteDay: string) {
  const actual = new Map<string,bigint>();
  for (const row of observations) {
    if (row.knownOn <= shiftDay(lastCompleteDay,1)) {
      actual.set(row.date,(actual.get(row.date) ?? 0n)+decimalToMinor(row.amount));
    }
  }
  const rows: { origin: string; date: string; actual: string; weekday: string; baseline: string }[] = [];
  for (let fold = 4; fold > 0; fold--) {
    const origin = shiftDay(lastCompleteDay,-7*fold);
    const { model } = fitCashSales(observations,firstLedgerDay,origin,origin);
    if (!model) continue;
    for (let day = 1; day <= 7; day++) {
      const date = shiftDay(origin,day);
      rows.push({ origin, date, actual: formatMinor(actual.get(date) ?? 0n),
        weekday: formatMinor(model.byWeekday[new Date(date).getUTCDay()]!), baseline: formatMinor(model.flat) });
    }
  }
  return {
    rows,
    weekday: measureErrors(rows.map((row) => ({ predicted: decimalToMinor(row.weekday),actual: decimalToMinor(row.actual) }))),
    baseline: measureErrors(rows.map((row) => ({ predicted: decimalToMinor(row.baseline),actual: decimalToMinor(row.actual) }))),
  };
}
