import type {
  AvailabilityClass,
  DemandTrend,
  DemandLevel,
  DemandStatus,
} from "../types/demand.types.js";
import type { StatusTone } from "@/components/common/StatusBadge"; // eslint-disable-line

/**
 * Label/tone maps for the demand tracker — the warranty-format house
 * pattern: pure maps + helpers, wrapped by StatusBadge components.
 * Workflow status and demand LEVEL stay separate concepts everywhere.
 */

export const DEMAND_STATUS_OPTIONS: { value: DemandStatus | "all"; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "new", label: "New" },
  { value: "under_review", label: "Under review" },
  { value: "approved", label: "Approved" },
  { value: "ordered", label: "Ordered" },
  { value: "partially_received", label: "Partially received" },
  { value: "available", label: "Available" },
  { value: "rejected", label: "Rejected" },
  { value: "dismissed", label: "Dismissed" },
];

export const DEMAND_LEVEL_OPTIONS: { value: DemandLevel | "all"; label: string }[] = [
  { value: "all", label: "All levels" },
  { value: "new", label: "New" },
  { value: "potential", label: "Potential" },
  { value: "high", label: "High" },
  { value: "very_high", label: "Very high" },
];

export const AVAILABILITY_OPTIONS: { value: AvailabilityClass | "all"; label: string }[] = [
  { value: "all", label: "Any availability" },
  { value: "catalog_missing", label: "Not in catalog" },
  { value: "out_of_stock_here", label: "Out of stock" },
  { value: "unavailable_here", label: "Stock elsewhere" },
  { value: "in_stock_here", label: "In stock here" },
  { value: "inactive", label: "Inactive product" },
];

export const DEMAND_SORT_OPTIONS: { value: "last_requested" | "request_count" | "quantity"; label: string }[] = [
  { value: "last_requested", label: "Latest request" },
  { value: "request_count", label: "Most requests" },
  { value: "quantity", label: "Most quantity" },
];

export function demandStatusLabel(status: DemandStatus | "merged"): string {
  if (status === "merged") return "Merged";
  const match = DEMAND_STATUS_OPTIONS.find((o) => o.value === status);
  return match?.label ?? status;
}

export function demandStatusTone(status: DemandStatus | "merged"): StatusTone {
  switch (status) {
    case "new":
      return "info";
    case "under_review":
      return "warning";
    case "approved":
      return "primary";
    case "ordered":
      return "primary";
    case "partially_received":
      return "warning";
    case "available":
      return "success";
    case "rejected":
      return "danger";
    case "dismissed":
    case "merged":
      return "neutral";
    default:
      return "neutral";
  }
}

export function demandLevelLabel(level: DemandLevel): string {
  switch (level) {
    case "new":
      return "New";
    case "potential":
      return "Potential";
    case "high":
      return "High";
    case "very_high":
      return "Very high";
    default:
      return level;
  }
}

export function demandLevelTone(level: DemandLevel): StatusTone {
  switch (level) {
    case "new":
      return "neutral";
    case "potential":
      return "info";
    case "high":
      return "warning";
    case "very_high":
      return "danger";
    default:
      return "neutral";
  }
}

export function availabilityLabel(value: AvailabilityClass | null): string {
  if (!value) return "—";
  const match = AVAILABILITY_OPTIONS.find((o) => o.value === value);
  return match?.label ?? value;
}

/** Next-step actions the drawer offers, per current status (UX shaping —
 *  the backend transition map is authoritative). */
export function availableTransitions(status: DemandStatus): DemandStatus[] {
  switch (status) {
    case "new":
      return ["under_review", "rejected", "dismissed"];
    case "under_review":
      return ["approved", "rejected", "dismissed"];
    case "approved":
      return ["under_review", "rejected", "dismissed"];
    case "ordered":
      return ["dismissed"];
    case "partially_received":
      return ["dismissed"];
    case "available":
      return ["dismissed"];
    case "rejected":
    case "dismissed":
      return ["new"];
    default:
      return [];
  }
}

export function trendLabel(trend: DemandTrend): string {
  switch (trend) {
    case "increasing":
      return "Rising";
    case "decreasing":
      return "Cooling";
    default:
      return "Steady";
  }
}

export function trendGlyph(trend: DemandTrend): string {
  switch (trend) {
    case "increasing":
      return "↑";
    case "decreasing":
      return "↓";
    default:
      return "→";
  }
}

export function trendTone(trend: DemandTrend): StatusTone {
  switch (trend) {
    case "increasing":
      return "warning";
    case "decreasing":
      return "neutral";
    default:
      return "info";
  }
}
