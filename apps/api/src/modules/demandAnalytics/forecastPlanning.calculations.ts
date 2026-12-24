export function calendarDay(day: string, offset: number) {
  return new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0, 10);
}

export type Adjustment = {
  id: number;
  start: string;
  end: string;
  value: number;
  variantId: number | null;
  categoryId: number | null;
} & (
  { kind: "event"; annual: boolean } |
  { kind: "override"; mode: "fixed" | "percent" | "manual" } |
  { kind: "launch"; safetyUnits: number; minimumUnits: number; initialPurchase: number; reviewDays: number }
);

export function appliesOn(rule: Adjustment, day: string) {
  if (rule.kind !== "event" || !rule.annual) return day >= rule.start && day <= rule.end;
  if (day < rule.start) return false;
  const start = rule.start.slice(5);
  const end = rule.end.slice(5);
  const monthDay = day.slice(5);
  return start <= end ? monthDay >= start && monthDay <= end : monthDay >= start || monthDay <= end;
}

export function applyForecastPlanning(
  base: readonly number[] | null, today: string, horizon: number, rules: readonly Adjustment[],
) {
  const applied = new Map<number, { coveredDays: number; changedDays: number }>();
  const sorted = [...rules].sort((a, b) => Number(b.variantId !== null) - Number(a.variantId !== null) ||
    Number(b.categoryId !== null) - Number(a.categoryId !== null) || b.id - a.id);
  const launch = base === null ? sorted.find((rule) => rule.kind === "launch" && appliesOn(rule, today)) : undefined;
  const profile = Array.from({ length: horizon }, (_, offset) => {
    const day = calendarDay(today, offset);
    let units = base?.[offset] ?? null;
    for (const kind of ["launch", "event", "override"] as const) {
      const rule = kind === "launch" ? launch && appliesOn(launch, day) ? launch : undefined
        : sorted.find((item) => item.kind === kind && appliesOn(item, day));
      if (!rule) continue;
      const original = units;
      if (rule.kind === "launch" || rule.kind === "override" && rule.mode === "manual") units = rule.value;
      else if (units !== null) {
        units = Math.max(0, rule.kind === "override" && rule.mode === "fixed" ? units + rule.value : units * (1 + rule.value / 100));
      }
      const counts = applied.get(rule.id) ?? { coveredDays: 0, changedDays: 0 };
      counts.coveredDays++;
      if (units !== original) counts.changedDays++;
      applied.set(rule.id, counts);
    }
    return units;
  });
  const total = profile.every((units) => units !== null) ? profile.reduce<number>((sum, units) => sum + (units ?? 0), 0) : null;
  return {
    days: profile, total, dailyUnits: total === null ? null : total / horizon,
    applied: [...applied].map(([id, counts]) => ({ id, ...counts })),
    launch: launch?.kind === "launch" ? launch : null,
  };
}
