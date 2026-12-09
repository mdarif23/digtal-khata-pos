import { calendarDaysBetween, costPercentage } from "./inventoryHealth.calculations.js";

export const defaultAgeBreaks = [30, 60, 90, 180, 365];

export function ageBucketLabels(breaks: number[]) {
  return [
    ...breaks.map((end, index) => `${index === 0 ? 0 : breaks[index - 1]! + 1}–${end}`),
    `${breaks[breaks.length - 1]! + 1}+`, "Unknown",
  ];
}

export function ageBucket(days: number | null, breaks = defaultAgeBreaks) {
  if (days === null) return "Unknown";
  const index = breaks.findIndex((limit) => days <= limit);
  return index === -1 ? `${breaks[breaks.length - 1]! + 1}+` :
    `${index === 0 ? 0 : breaks[index - 1]! + 1}–${breaks[index]}`;
}

export function valueShare(value: bigint, quantity: number, totalQuantity: number) {
  if (totalQuantity <= 0 || quantity <= 0) return 0n;
  const scale = 1_000_000;
  return value * BigInt(Math.round(Math.min(quantity, totalQuantity) * scale)) /
    BigInt(Math.max(1, Math.round(totalQuantity * scale)));
}

export function overstock(available: number, incoming: number, velocity: number | null, targetDays: number) {
  if (velocity === null || velocity <= 0) return null;
  const target = velocity * targetDays;
  return { target, excess: Math.max(0, available - target), projectedExcess: Math.max(0, available + incoming - target) };
}

export function expiryForecast<T extends { id: number; expiryDate: string | null; quantity: number }>(
  lots: T[], today: string, reserved: number, velocity: number | null,
) {
  let holds = reserved;
  let allocated = 0;
  return [...lots].sort((a, b) =>
    (a.expiryDate ?? "9999-12-31").localeCompare(b.expiryDate ?? "9999-12-31") || a.id - b.id,
  ).map((lot) => {
    const days = lot.expiryDate === null ? null : calendarDaysBetween(today, lot.expiryDate);
    if (days !== null && days < 0) return { ...lot, days, unsold: null };
    const committed = Math.min(holds, lot.quantity);
    holds -= committed;
    const free = lot.quantity - committed;
    if (days === null || velocity === null || velocity <= 0) return { ...lot, days, unsold: null };
    const expected = Math.min(free, Math.max(0, velocity * days - allocated));
    allocated += expected;
    return { ...lot, days, unsold: free - expected };
  });
}

export function rankAbc<T extends { id: number; contribution: bigint | null }>(items: T[], aPercent: number, bPercent: number) {
  const positives = items.filter((row) => row.contribution !== null && row.contribution > 0n)
    .sort((a, b) => a.contribution === b.contribution ? a.id - b.id : a.contribution! > b.contribution! ? -1 : 1);
  const total = positives.reduce((acc, row) => acc + row.contribution!, 0n);
  let cumulative = 0n;
  let previous: bigint | null = null;
  let abc: "A" | "B" | "C" = "A";
  const ranked = positives.map((row) => {
    if (row.contribution !== previous) {
      abc = cumulative * 100n < total * BigInt(aPercent) ? "A" :
        cumulative * 100n < total * BigInt(bPercent) ? "B" : "C";
      previous = row.contribution;
    }
    cumulative += row.contribution!;
    return { ...row, abc, share: costPercentage(row.contribution!, total), cumulative: costPercentage(cumulative, total) };
  });
  return { total, rows: [...ranked, ...items.filter((row) => row.contribution === null || row.contribution <= 0n)
    .sort((a, b) => a.id - b.id).map((row) => ({
      ...row, abc: row.contribution === null ? "Unavailable" as const : "Unranked" as const, share: null, cumulative: null,
    }))] };
}

export const scoreWeights = { deadStock: 30, slowStock: 20, overstock: 15, expiry: 15, availability: 10, turnover: 10 } as const;
export type ScoreFactor = keyof typeof scoreWeights;
type FactorInput = { score: number | null; evidence: string; action: string; coverage?: number | null };

export function scoreHealth(inputs: Record<ScoreFactor, FactorInput>) {
  const factors = (Object.keys(scoreWeights) as ScoreFactor[]).map((key) => {
    const input = inputs[key];
    const score = input.score === null ? null : Math.max(0, Math.min(100, input.score));
    return { key, ...input, score, weight: scoreWeights[key] };
  });
  const measuredWeight = factors.reduce((weight, factor) => weight + (factor.score === null ? 0 : factor.weight), 0);
  const measuredPoints = factors.reduce((points, factor) => points + (factor.score ?? 0) * factor.weight, 0);
  return { score: measuredWeight >= 70 ? Math.round(measuredPoints / measuredWeight) : null, measuredWeight, factors };
}

export function efficiencyRatios(opening: number, closing: number, cogs: number, grossProfit: number, days: number) {
  if (opening < 0 || closing < 0 || cogs < 0 || days <= 0) return null;
  const average = (opening + closing) / 2;
  if (average <= 0) return null;
  return {
    average, turnover: cogs / average, dio: cogs > 0 ? average / cogs * days : null,
    gmroi: grossProfit / average,
  };
}

export function sellThrough(netUnits: number, opening: number, additionalSupply: number) {
  const supply = opening + additionalSupply;
  if (opening < -1e-8 || additionalSupply < 0 || supply <= 0 || netUnits < 0 || netUnits > supply + 1e-8) return null;
  return Math.min(100, netUnits / supply * 100);
}
