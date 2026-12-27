import { formatDate } from "./format";

/** Calendar day for a store, formatted for an HTML date input in any browser locale. */
export function businessDay(date: Date, timezone?: string): string {
  const parts = new Intl.DateTimeFormat("en", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: timezone,
  }).formatToParts(date);
  return ["year", "month", "day"].map(key => parts.find(p => p.type === key)?.value).join("-");
}

/** Format a calendar day without letting the till's timezone change its date. */
export function formatBusinessDate(value: string | null | undefined, timezone?: string) {
  if (!value) return formatDate(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDate(`${value}T12:00:00`);
  if (!timezone || !Number.isFinite(Date.parse(value))) return formatDate(value);
  return formatDate(`${businessDay(new Date(value), timezone)}T12:00:00`);
}
