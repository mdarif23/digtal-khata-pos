import { z } from "zod";
import { businessLocalDate } from "../../utils/money.js";
import { calendarDay } from "./forecastPlanning.calculations.js";

export const forecastAlertKinds = ["forecast_stockout", "forecast_replenishment", "forecast_supplier_delay"] as const;
export type ForecastAlertKind = typeof forecastAlertKinds[number];
export const forecastJobSettingsSchema = z.object({
  enabled: z.boolean(),
  alerts: z.array(z.enum(forecastAlertKinds)).max(3).refine((items) => new Set(items).size === items.length),
  stockoutDays: z.number().int().min(1).max(14),
  cooldownHours: z.number().int().min(1).max(168),
  dailySummary: z.boolean(),
  weeklySummary: z.boolean(),
});
export type ForecastJobSettings = z.infer<typeof forecastJobSettingsSchema>;
export const defaultForecastJobSettings: ForecastJobSettings = {
  enabled: true, alerts: [...forecastAlertKinds], stockoutDays: 7, cooldownHours: 24, dailySummary: true, weeklySummary: true,
};

export function forecastSlot(now: Date, timezone: string) {
  const day = businessLocalDate(now, timezone);
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "2-digit", hourCycle: "h23" }).format(now));
  const week = calendarDay(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
  return { day, week, key: `${day}T${String(hour - hour % 6).padStart(2, "0")}` };
}

export type JobStatus = "started" | "completed" | "failed";
export type RunMarker = { status: JobStatus; at: string; slot: string | null; attempt: number };
export function scheduledAttempt(slot: string, prior: RunMarker | null, now: Date) {
  if (!prior || prior.slot !== slot) return 1;
  if (prior.status === "completed" || prior.attempt >= 3) return null;
  const retryAfter = 15 * 2 ** (prior.attempt - 1) * 60_000;
  return now.valueOf() - Date.parse(prior.at) >= retryAfter ? prior.attempt + 1 : null;
}

export function stockoutFingerprint(days: number) {
  return days === 0 ? "current" : days === 1 ? "one_day" : days <= 3 ? "three_days" : "upcoming";
}

export function supplierDelayFingerprint(daysLate: number, expected: string) {
  return `${expected}:${daysLate < 3 ? "late" : daysLate < 7 ? "three_days" : "week"}`;
}
