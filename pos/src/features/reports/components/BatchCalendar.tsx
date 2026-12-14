import { addDays, addMonths, eachDayOfInterval, endOfMonth, format, parseISO, startOfMonth } from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatQty } from "@/lib/format";
import type { BatchExpiryReportData } from "../types/report.types";

export function BatchCalendar({ mode, setMode, report, anchor, selected, move, select, money, cost }: {
  mode: "Month" | "Week" | "Timeline"; setMode: (mode: "Month" | "Week" | "Timeline") => void;
  report: BatchExpiryReportData; anchor: string; selected: string;
  move: (day: string) => void; select: (start: string, end: string) => void;
  money: (value: number | null) => string; cost: boolean;
}) {
  const date = parseISO(anchor || report.today);
  const iso = (d: Date) => format(d, "yyyy-MM-dd");
  const start = mode === "Month" ? startOfMonth(date) : date;
  const end = mode === "Month" ? endOfMonth(date) : addDays(start, mode === "Week" ? 6 : 29);
  const rows = new Map(report.calendar.map((entry) => [entry.day, entry]));
  const days = eachDayOfInterval({ start, end });
  const offset = (n: number) => move(iso(mode === "Month" ? addMonths(start, n) : addDays(start, n * days.length)));
  const timeline = days.filter((day) => rows.has(iso(day)));
  return <section className="space-y-3 rounded-xl border bg-card p-3" aria-label="Expiry calendar">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        <Button size="icon" variant="ghost" aria-label="Previous period" onClick={() => offset(-1)}><ChevronLeft /></Button>
        <h2 className="text-sm font-semibold">{mode === "Month" ? format(start, "MMMM yyyy") : format(start,"d MMM") + " – " + format(end,"d MMM yyyy")}</h2>
        <Button size="icon" variant="ghost" aria-label="Next period" onClick={() => offset(1)}><ChevronRight /></Button>
      </div>
      <div className="flex flex-wrap gap-1">
        <Button size="sm" variant="outline" onClick={() => move(report.today)}>Today</Button>
        {(["Month","Week","Timeline"] as const).map((name) => <Button key={name} size="sm" aria-pressed={mode === name}
          variant={mode === name ? "default" : "ghost"} onClick={() => setMode(name)}>{name}</Button>)}
      </div>
    </div>
    {mode === "Month" ? <div className="grid grid-cols-7 gap-1 text-xs">
      {["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map((label) => <div key={label} className="py-1 text-center text-muted-foreground">{label}</div>)}
      {days.map((day, index) => {
        const key = iso(day);
        const row = rows.get(key);
        return <button type="button" key={key} style={index === 0 ? { gridColumnStart: day.getDay()+1 } : undefined}
          aria-label={key + " · " + (row?.batches ?? 0) + " batches"} aria-pressed={selected === key}
          onClick={() => select(key,key)}
          className={`flex min-h-14 flex-col items-center rounded-md border p-1 hover:border-primary md:min-h-20 md:items-start md:p-2 ${selected === key ? "ring-2 ring-primary" : ""}
            ${row?.urgent ? "border-rose-200 bg-rose-50 text-rose-900" : row ? "border-amber-200 bg-amber-50 text-amber-950" : "text-muted-foreground"}`}>
          <span className={key === report.today ? "font-bold underline" : ""}>{day.getDate()}</span>
          {row && <><strong>{row.batches}<span className="hidden md:inline"> {row.batches === 1 ? "batch" : "batches"}</span>{row.urgent > 0 && " !"}</strong>
            <span className="hidden lg:inline">{formatQty(row.quantity)} units</span>
            {cost && <span className="hidden max-w-full break-words xl:inline">{money(row.value)}</span>}</>}
        </button>;
      })}
    </div> : <div className="divide-y">
      {timeline.map((day) => {
        const row = rows.get(iso(day))!;
        return <button type="button" key={row.day} onClick={() => select(row.day,row.day)}
          className="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left text-sm hover:bg-muted">
          <b>{format(day,"EEE, d MMM")}</b><span>{row.batches} batches · {formatQty(row.quantity)} units</span>
          {cost && <span>{money(row.value)}</span>}<span>{row.urgent} urgent</span>
        </button>;
      })}
      {!timeline.length && <p className="py-4 text-sm">No dated stock expires in this period.</p>}
    </div>}
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <p>Choose a day to see its batches below. ! indicates urgent review. Quantities use product base units.</p>
      <Button variant="outline" size="sm" onClick={() => select(iso(start), iso(end))}>Show period in table</Button>
    </div>
    {selected && rows.has(selected) && <p className="text-sm font-medium">{selected} · {formatQty(rows.get(selected)!.quantity)} units
      {cost && " · " + money(rows.get(selected)!.value)} · {rows.get(selected)!.urgent} urgent</p>}
  </section>;
}
