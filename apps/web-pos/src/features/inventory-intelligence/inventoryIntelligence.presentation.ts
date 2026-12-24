import type { StatusTone } from "@/components/common/StatusBadge";
import type { ConfidenceLevel, ForecastMethod, ForecastRow, RecommendationStatus } from "./inventoryIntelligence.api";

export const intelligencePath = "/inventory-intelligence";

export const confidenceLabels: Record<ConfidenceLevel, { label: string; tone: StatusTone }> = {
  medium: { label: "Medium", tone: "info" },
  low: { label: "Low", tone: "warning" },
  insufficient_data: { label: "Insufficient data", tone: "neutral" },
};

export const methodLabels: Record<ForecastMethod, string> = {
  seasonal_weekly: "Weekly seasonal forecast",
  intermittent_sba: "Intermittent demand (SBA)",
  launch_assumption: "New product assumption",
  business_adjusted: "Business-adjusted forecast",
  naive: "Last observed day", moving_average: "Moving average",
  weighted_moving_average: "Weighted moving average", exponential_smoothing: "Exponential smoothing",
};

export const recommendationLabels: Record<RecommendationStatus, string> = {
  needs_review: "Needs review", order_now: "Order now", order_later: "Order later", monitor: "Monitor",
};

export const riskLabels = {
  now: "Out of stock",
  next3: "1–3 days",
  next7: "4–7 days",
  next14: "8–14 days",
  next30: "15–30 days",
  later: "31+ days",
  clear: "No stockout in horizon",
  unknown: "Unassessed",
} as const;

export type Risk = keyof typeof riskLabels;
export type ForecastSort = "stockout" | "demand" | "coverage" | "name";

const timeline = [
  { key: "now", min: 0, max: 0 }, { key: "next3", min: 1, max: 3 }, { key: "next7", min: 4, max: 7 },
  { key: "next14", min: 8, max: 14 }, { key: "next30", min: 15, max: 30 }, { key: "later", min: 31, max: 90 },
] as const;

export function riskFor(row: ForecastRow): Risk {
  const stockout = row.plan?.stockout;
  if (stockout) {
    return timeline.find(({ max }) => stockout.daysRemaining <= max)?.key ?? "later";
  }
  if (!row.plan && !row.stock.dataIssue && row.stock.onHand !== null && row.stock.available === 0) return "now";
  return row.plan?.hasProjection ? "clear" : "unknown";
}

export function riskTimeline(rows: ForecastRow[], horizon: number) {
  return timeline.filter(({ min }) => min <= horizon).map(({ key }) => ({
    key, label: riskLabels[key], count: rows.filter((row) => riskFor(row) === key).length,
  }));
}

function compareNumbers(a: number | null | undefined, b: number | null | undefined, descending = false) {
  if (a == null) return b == null ? 0 : 1;
  if (b == null) return -1;
  return descending ? b - a : a - b;
}

export function orderForecastRows(rows: ForecastRow[], sort: ForecastSort) {
  return [...rows].sort((a, b) => {
    const byName = a.stock.variantName.localeCompare(b.stock.variantName) || a.stock.locationName.localeCompare(b.stock.locationName);
    switch (sort) {
      case "demand": return compareNumbers(a.forecast?.selected?.horizonUnits, b.forecast?.selected?.horizonUnits, true) || byName;
      case "coverage": return compareNumbers(a.plan?.coverageDays, b.plan?.coverageDays) || byName;
      case "stockout": {
        const riskA = riskFor(a);
        const riskB = riskFor(b);
        const ranks = Object.keys(riskLabels) as Risk[];
        return ranks.indexOf(riskA) - ranks.indexOf(riskB) ||
          compareNumbers(a.plan?.stockout?.daysRemaining, b.plan?.stockout?.daysRemaining) || byName;
      }
      case "name": return byName;
    }
  });
}

export function withSearch(path: string, params: URLSearchParams) {
  return params.size ? `${path}?${params}` : path;
}

export function positiveId(value: string | null | undefined) {
  if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > 2_147_483_647) return undefined;
  return Number(value);
}

const absoluteDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const shortDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
export function dateLabel(value: string, short = false) {
  return (short ? shortDay : absoluteDay).format(new Date(`${value}T00:00:00Z`));
}

export function addDays(value: string, offset: number) {
  return new Date(Date.parse(value) + offset * 86_400_000).toISOString().slice(0, 10);
}

export const reviewReasons: Record<string, string> = {
  insufficient_demand: "There are too few reliable sales days to calculate a purchase quantity.",
  unreconciled_inventory: "Recorded stock and batch quantities need to be reconciled.",
  commitments_exceed_sellable_stock: "More units are reserved than are currently sellable.",
  lead_time_unknown: "A supplier lead time is needed to calculate an order date and quantity.",
  safety_stock_evidence_insufficient: "There is too little evidence to calculate statistical safety stock.",
  forecast_horizon_too_short: "Choose a longer horizon to cover the lead time and purchase review period.",
  purchase_quantity_constraint: "The required quantity cannot be ordered within the purchase limits.",
};
