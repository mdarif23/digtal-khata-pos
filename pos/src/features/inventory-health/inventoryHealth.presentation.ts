import type { StatusTone } from "@/components/common/StatusBadge";
import { formatCurrency, formatQty } from "@/lib/format";
import type { MovementStatus } from "./inventoryHealth.api";

export const movementPresentation: Record<MovementStatus, { label: string; tone: StatusTone; bar: string }> = {
  dead_stock: { label: "Dead stock", tone: "danger", bar: "bg-destructive" },
  at_risk: { label: "At risk", tone: "warning", bar: "bg-orange-500" },
  slow_moving: { label: "Slow moving", tone: "warning", bar: "bg-warning" },
  never_sold: { label: "Never sold", tone: "primary", bar: "bg-violet-500" },
  healthy: { label: "Healthy", tone: "success", bar: "bg-success" },
  fast_moving: { label: "Fast moving", tone: "info", bar: "bg-info" },
  new_product: { label: "New product", tone: "primary", bar: "bg-primary" },
  out_of_stock: { label: "Out of stock", tone: "neutral", bar: "bg-muted-foreground" },
  insufficient_data: { label: "Insufficient data", tone: "neutral", bar: "bg-muted-foreground/50" },
};

export function healthMoney(value: string | null, currency: string) {
  if (value === null) return "—";
  if (currency === "BDT") return formatCurrency(value);
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(Number(value));
}

export function healthQuantity(value: number | null, unit: string | null = null) {
  return value === null ? "—" : [formatQty(value), unit].filter(Boolean).join(" ");
}

export function healthTimestamp(value: string, timezone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(new Date(value));
}
