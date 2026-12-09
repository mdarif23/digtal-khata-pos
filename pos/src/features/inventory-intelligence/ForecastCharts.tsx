import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { ChartResponsiveContainer } from "@/components/common/ChartResponsiveContainer";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { healthQuantity } from "@/features/inventory-health/inventoryHealth.presentation";
import type { DemandSeries, Replenishment } from "./inventoryIntelligence.api";
import { addDays, dateLabel } from "./inventoryIntelligence.presentation";

const grid = "var(--border)";
const ticks = { fill: "var(--muted-foreground)", fontSize: 11 };
const tooltipStyle = { background: "var(--popover)", borderColor: "var(--border)", borderRadius: 8, fontSize: 12 };

function LegendItem({ name, color, dashed = false }: { name: string; color: string; dashed?: boolean }) {
  return <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
    <span aria-hidden="true" className={`h-0 w-3 border-t-2 ${dashed ? "border-dashed" : ""}`} style={{ borderColor: color }} />{name}
  </span>;
}

export function DemandChart({ data, unit }: { data: DemandSeries; unit: string | null }) {
  const daily = data.forecast.selected?.dailyUnits;
  const points: { day: string; observed?: number; incomplete?: number; predicted?: number }[] = data.days.map((row) => ({
    day: row.day,
    ...(row.grossUnits === null ? {} : row.availability === "in_stock" ? { observed: row.grossUnits } : { incomplete: row.grossUnits }),
  }));
  if (daily != null) {
    for (let day = 0; day < data.forecast.horizon; day++) points.push({
      day: addDays(data.forecastStart, day), predicted: data.forecast.selected?.dailyProfile?.[day] ?? daily,
    });
  }
  const hasValues = points.some(({ observed, incomplete, predicted }) => observed != null || incomplete != null || predicted != null);
  return <Card className="gap-3 p-4 shadow-none">
    <h2 className="text-base font-semibold">Historical and forecast demand</h2>
    {hasValues ? <>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <LegendItem name="Observed sales" color="var(--chart-2)" />
        <LegendItem name="Sales on days with incomplete stock evidence" color="var(--chart-3)" />
        {daily != null && <LegendItem name="Forecast" color="var(--chart-1)" dashed />}
      </div>
      <div className="h-64 min-w-0" aria-label="Historical and forecast demand chart">
        <ChartResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 8, right: 15, bottom: 0, left: -12 }} accessibilityLayer>
            <CartesianGrid vertical={false} stroke={grid} strokeDasharray="3 3" />
            <XAxis dataKey="day" minTickGap={22} tick={ticks} tickFormatter={(day: string) => dateLabel(day, true)} tickLine={false} />
            <YAxis tick={ticks} tickLine={false} axisLine={false} />
            <Tooltip labelFormatter={(day) => dateLabel(String(day))} contentStyle={tooltipStyle} />
            <Bar dataKey="observed" name="Observed sales" fill="var(--chart-2)" maxBarSize={16} isAnimationActive={false} />
            <Bar dataKey="incomplete" name="Incomplete stock evidence" fill="var(--chart-3)" maxBarSize={16} isAnimationActive={false} />
            {daily != null && <ReferenceLine x={data.forecastStart} stroke="var(--muted-foreground)" strokeDasharray="3 3" />}
            <Line dataKey="predicted" name="Forecast" stroke="var(--chart-1)" strokeWidth={2.5} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
          </ComposedChart>
        </ChartResponsiveContainer>
      </div>
    </> : <p className="py-6 text-sm text-muted-foreground">There are no recorded sales or forecasts in this window.</p>}
    <details className="rounded-md border">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium">View demand data</summary>
      <div className="max-h-64 overflow-auto border-t"><Table>
        <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Observed</TableHead><TableHead>Forecast</TableHead></TableRow></TableHeader>
        <TableBody>{points.map((row) => <TableRow key={row.day}>
          <TableCell>{dateLabel(row.day)}</TableCell>
          <TableCell>{healthQuantity(row.observed ?? row.incomplete ?? null, unit)}{row.incomplete != null && <span className="ml-1 text-xs text-muted-foreground">(incomplete evidence)</span>}</TableCell>
          <TableCell>{healthQuantity(row.predicted ?? null, unit)}</TableCell>
        </TableRow>)}</TableBody>
      </Table></div>
    </details>
  </Card>;
}

export function ProjectionChart({ plan, unit }: { plan: Replenishment; unit: string | null }) {
  const points = plan.projectedInventory;
  const safety = plan.safetyStock.units;
  const reorder = plan.recommendation.reorderPoint;
  return <Card className="gap-3 p-4 shadow-none">
    <h2 className="text-base font-semibold">Projected available inventory</h2>
    {points.length === 0 ? <p className="py-6 text-sm text-muted-foreground">An inventory timeline needs a demand forecast and reconciled stock.</p> : <>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <LegendItem name="End-of-day stock" color="var(--chart-2)" />
        <LegendItem name="Expected receipts" color="var(--chart-1)" />
        {safety != null && <LegendItem name="Safety stock" color="var(--chart-3)" dashed />}
        {reorder != null && <LegendItem name="Reorder point" color="var(--chart-4)" dashed />}
      </div>
      <div className="h-64 min-w-0" aria-label="Projected inventory chart">
        <ChartResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 8, right: 15, bottom: 0, left: -12 }} accessibilityLayer>
            <CartesianGrid vertical={false} stroke={grid} strokeDasharray="3 3" />
            <XAxis dataKey="day" minTickGap={22} tick={ticks} tickFormatter={(day: string) => dateLabel(day, true)} tickLine={false} />
            <YAxis tick={ticks} tickLine={false} axisLine={false} />
            <Tooltip labelFormatter={(day) => dateLabel(String(day))} contentStyle={tooltipStyle} />
            {safety != null && <ReferenceLine y={safety} stroke="var(--chart-3)" strokeDasharray="4 4" ifOverflow="extendDomain" />}
            {reorder != null && <ReferenceLine y={reorder} stroke="var(--chart-4)" strokeDasharray="4 4" ifOverflow="extendDomain" />}
            {plan.stockout && <ReferenceLine x={plan.stockout.date} stroke="var(--destructive)" strokeDasharray="3 3" />}
            <Bar dataKey="received" name="Expected receipts" fill="var(--chart-1)" maxBarSize={16} isAnimationActive={false} />
            <Line dataKey="ending" name="End-of-day stock" stroke="var(--chart-2)" strokeWidth={2.5} dot={false} isAnimationActive={false} />
          </ComposedChart>
        </ChartResponsiveContainer>
      </div>
      <details className="rounded-md border">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium">View projection data</summary>
        <div className="max-h-64 overflow-auto border-t"><Table>
          <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Ending stock</TableHead><TableHead>Expected receipts</TableHead><TableHead>Unmet demand</TableHead></TableRow></TableHeader>
          <TableBody>{points.map((row) => <TableRow key={row.day}>
            <TableCell>{dateLabel(row.day)}</TableCell><TableCell>{healthQuantity(row.ending, unit)}</TableCell>
            <TableCell>{healthQuantity(row.received, unit)}</TableCell><TableCell>{healthQuantity(row.unmet, unit)}</TableCell>
          </TableRow>)}</TableBody>
        </Table></div>
      </details>
    </>}
  </Card>;
}
