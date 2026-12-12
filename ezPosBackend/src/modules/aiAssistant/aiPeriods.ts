import { z } from "zod";
import { businessLocalDate } from "../../utils/money.js";
import { BadRequestError } from "../../utils/handleError.js";

export const datePresets = ["today", "yesterday", "this_week", "last_week", "this_month", "last_month",
  "this_quarter", "this_year", "7d", "30d", "90d"] as const;
export const datedToolInput = z.strictObject({
  period: z.union([z.enum(datePresets), z.strictObject({ from: z.iso.date(), to: z.iso.date() })]).optional(),
  compare: z.boolean().optional(),
});
export type DatedToolInput = z.infer<typeof datedToolInput>;
export type ReportRange = { from: string; to: string };

const dayMs = 86_400_000;
const dateAt = (value: string) => new Date(`${value}T00:00:00.000Z`);
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
const shiftDays = (date: string, days: number) => isoDate(new Date(dateAt(date).getTime() + days * dayMs));

export function resolveAssistantRanges(input: DatedToolInput, asOf: Date, timezone: string) {
  const today = businessLocalDate(asOf, timezone);
  const date = dateAt(today);
  const period = input.period ?? "this_month";
  let current: ReportRange;
  let comparison: ReportRange | null = null;
  if (typeof period === "object") {
    current = period;
  } else {
    const monthStart = `${today.slice(0, 7)}-01`;
    const lastMonthEnd = shiftDays(monthStart, -1);
    const weekStart = shiftDays(today, -((date.getUTCDay() + 6) % 7));
    switch (period) {
      case "today": current = { from: today, to: today }; break;
      case "yesterday": current = { from: shiftDays(today, -1), to: shiftDays(today, -1) }; break;
      case "this_week": current = { from: weekStart, to: today }; break;
      case "last_week": current = { from: shiftDays(weekStart, -7), to: shiftDays(weekStart, -1) }; break;
      case "this_month": current = { from: monthStart, to: today }; break;
      case "last_month": current = { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd }; break;
      case "this_quarter": {
        const month = Math.floor(date.getUTCMonth() / 3) * 3 + 1;
        current = { from: `${today.slice(0, 4)}-${String(month).padStart(2, "0")}-01`, to: today };
        break;
      }
      case "this_year": current = { from: `${today.slice(0, 4)}-01-01`, to: today }; break;
      default: current = { from: shiftDays(today, 1 - Number(period.slice(0, -1))), to: today };
    }
    if (input.compare && period === "this_month") {
      const previousStart = `${lastMonthEnd.slice(0, 7)}-01`;
      const previousEnd = [shiftDays(previousStart, date.getUTCDate() - 1), lastMonthEnd].sort()[0]!;
      comparison = { from: previousStart, to: previousEnd };
      // Compare the same number of days even when the prior month is shorter.
      current.to = shiftDays(current.from, dateAt(previousEnd).getUTCDate() - 1);
    }
  }
  const days = (dateAt(current.to).getTime() - dateAt(current.from).getTime()) / dayMs + 1;
  if (!Number.isFinite(days) || days < 1 || days > 366 || current.to > today || current.from < "1900-01-01") {
    throw new BadRequestError("Choose a completed or current date range of up to 366 days.");
  }
  if (input.compare && !comparison) comparison = { from: shiftDays(current.from, -days), to: shiftDays(current.from, -1) };
  return { current, comparison };
}
