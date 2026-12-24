export interface Purchase {
  id: number;
  customerId: number | null;
  day: string;
  channel: string;
  locationId: number | null;
  gross: number;
  refund: number;
  discount: number;
  countable: boolean;
  profit: number | null;
}

export interface SegmentFilter {
  minPurchases?: number | undefined;
  maxRecency?: number | undefined;
  minNetSales?: number | undefined;
  segment?: string | undefined;
}

const DAY_MS = 86_400_000;

export function addDays(day: string, days: number) {
  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(earlier: string, later: string) {
  return (Date.parse(later) - Date.parse(earlier)) / DAY_MS;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

export function purchaseCadence(days: string[]) {
  const dates = [...new Set(days)].sort();
  const intervals = dates.slice(1).map((date, index) => daysBetween(dates[index]!, date));
  const medianInterval = intervals.length ? median(intervals) : null;
  if (intervals.length < 3 || medianInterval === null) return { medianInterval, window: null };
  const deviation = median(intervals.map((interval) => Math.abs(interval - medianInterval)));
  const last = dates.at(-1)!;
  return {
    medianInterval,
    window: {
      from: addDays(last, Math.max(1, Math.floor(medianInterval - Math.max(2, deviation)))),
      to: addDays(last, Math.ceil(medianInterval + Math.max(2, deviation))),
      observations: intervals.length,
    },
  };
}

export function summarizePurchases(purchases: Purchase[], asOf: string, inactivityDays: number) {
  const completed = purchases.filter((purchase) => purchase.countable);
  const days = completed.map(({ day }) => day).sort();
  const netSales = purchases.reduce((total, sale) => total + sale.gross - sale.refund, 0);
  const gross = purchases.reduce((total, sale) => total + sale.gross, 0);
  const refunds = purchases.reduce((total, sale) => total + sale.refund, 0);
  const grossProfit = purchases.every((sale) => sale.profit !== null)
    ? purchases.reduce((total, sale) => total + (sale.profit ?? 0), 0) : null;
  const first = days[0] ?? null;
  const last = days.at(-1) ?? null;
  const recency = last === null ? null : daysBetween(last, asOf);
  const cadence = purchaseCadence(days);
  const atRisk = recency !== null && (cadence.window ? asOf > cadence.window.to : recency >= inactivityDays);
  const horizonSales = purchases.filter(({ day }) => day > addDays(asOf, -180))
    .reduce((total, sale) => total + sale.gross - sale.refund, 0);
  const next90DayRevenue = first && daysBetween(first, asOf) >= 180 && cadence.window && !atRisk && horizonSales > 0
    ? Math.round(horizonSales / 2) : null;
  return {
    purchases: days.length, first, last, recency, netSales, grossProfit, refunds,
    refundRate: gross > 0 ? refunds / gross : null,
    discounts: purchases.reduce((total, sale) => total + sale.discount, 0),
    averageOrder: days.length ? Math.round(netSales / days.length) : null,
    ...cadence, atRisk, next90DayRevenue,
    recommendation: atRisk ? "Review reactivation eligibility"
      : cadence.window ? "Review replenishment opportunities"
      : days.length === 1 ? "Support a second purchase" : null,
  };
}

export function rankScores<T>(items: T[], value: (item: T) => number) {
  const values = items.map(value).sort((a, b) => a - b);
  const scores = new Map<number, number>();
  for (let index = 0; index < values.length;) {
    const start = index;
    const current = values[index]!;
    while (index < values.length && values[index] === current) index++;
    scores.set(current, Math.max(1, Math.ceil(5 * ((start + index) / 2) / values.length)));
  }
  return items.map((item) => scores.get(value(item))!);
}

export function matchesSegment(row: { purchases: number; recency: number | null; netSales: number; segment: string }, filter: SegmentFilter) {
  return (filter.minPurchases === undefined || row.purchases >= filter.minPurchases)
    && (filter.maxRecency === undefined || (row.recency !== null && row.recency <= filter.maxRecency))
    && (filter.minNetSales === undefined || row.netSales >= filter.minNetSales)
    && (filter.segment === undefined || row.segment === filter.segment);
}

export function backtestCadence(purchases: Purchase[]) {
  const days = [...new Set(purchases.filter((sale) => sale.countable).map((sale) => sale.day))].sort();
  let evaluated = 0;
  let hits = 0;
  let absoluteErrorDays = 0;
  for (let index = 4; index < days.length; index++) {
    const history = days.slice(Math.max(0, index - 12), index);
    const { medianInterval, window } = purchaseCadence(history);
    if (!window || medianInterval === null) continue;
    const actual = days[index]!;
    const expected = addDays(history.at(-1)!, Math.round(medianInterval));
    evaluated++;
    hits += Number(actual >= window.from && actual <= window.to);
    absoluteErrorDays += Math.abs(daysBetween(expected, actual));
  }
  return { evaluated, hits, absoluteErrorDays };
}

export function buildCohorts(groups: Purchase[][], asOf: string) {
  const cohorts = new Map<string, { customers: number; counts: number[] }>();
  const monthNumber = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
  for (const purchases of groups) {
    const months = [...new Set(purchases.filter(({ countable }) => countable).map(({ day }) => day.slice(0, 7)))].sort();
    const first = months[0];
    if (!first || monthNumber(first) < monthNumber(asOf) - 11) continue;
    const cohort = cohorts.get(first) ?? { customers: 0, counts: Array<number>(12).fill(0) };
    cohort.customers++;
    for (const month of months) {
      const offset = monthNumber(month) - monthNumber(first);
      if (offset < 12) cohort.counts[offset]!++;
    }
    cohorts.set(first, cohort);
  }
  return [...cohorts].sort(([a], [b]) => b.localeCompare(a)).map(([month, cohort]) => ({
    month, customers: cohort.customers,
    retention: cohort.counts.map((count, index) => (
      monthNumber(month) + index < monthNumber(asOf) ? count / cohort.customers : null
    )),
  }));
}
