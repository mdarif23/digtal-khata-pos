import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { ReportBarChart, ReportTrendChart } from "@/features/reports/components/ReportChart";

type Dashboard = {
  trends: { day: string; revenue: string; grossProfit: string | null; earned: string; expense: string }[];
  breakdown: { dimension: string; label: string; amount: string }[];
  targets: { label: string; count: number }[];
};

export function CommissionDashboardCharts({ from, to, enabled }: { from: string; to: string; enabled: boolean }) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const [dimension, setDimension] = useState("Employee");
  const [open, setOpen] = useState(false);
  const report = useQuery({
    queryKey: ["commission-dashboard", businessId, userId, from, to], enabled: enabled && open,
    queryFn: async () => (await api.get<{ data: Dashboard }>("/commission/dashboard", { params: { from, to } })).data.data,
  });
  return <details className="rounded border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Commission trends and breakdowns</summary>
    <div className="mt-3 grid gap-4">
      {open && enabled && report.isPending && <p role="status">Loading commission charts…</p>}
      {report.isError && <p role="alert">Commission charts could not be loaded.</p>}
      {report.data && <>
        <ReportTrendChart data={report.data.trends.map((row) => ({ day: row.day, revenue: Number(row.revenue),
          grossProfit: row.grossProfit === null ? null : Number(row.grossProfit), earned: Number(row.earned), expense: Number(row.expense) }))}
          xKey="day" lines={[
            { key: "revenue", name: "Eligible sales", color: "#0284c7" },
            ...(report.data.trends.some((row) => row.grossProfit !== null)
              ? [{ key: "grossProfit", name: "Eligible gross profit", color: "#059669" }] : []),
            { key: "earned", name: "Commission earned", color: "#7c3aed" },
            { key: "expense", name: "Posted commission expense", color: "#b45309" },
          ]} />
        <p className="text-sm text-muted-foreground">Sales use the business sale date. Earnings use the ledger entry date, and expense uses the accounting date.</p>
        <label className="grid w-fit gap-1 text-sm">Break down earned commission by
          <select className="rounded border bg-background p-2" value={dimension} onChange={(event) => setDimension(event.target.value)}>
            {["Employee", "Location", "Product category", "Channel"].map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>
        <ReportBarChart data={report.data.breakdown.filter((row) => row.dimension === dimension)
          .map((row) => ({ label: row.label, amount: Number(row.amount) }))} xKey="label"
          bars={[{ key: "amount", name: "Earned commission", color: "#7c3aed", isCurrency: true }]} />
        <h3 className="text-sm font-medium">Target achievement</h3>
        <ReportBarChart data={report.data.targets} xKey="label" height={220}
          bars={[{ key: "count", name: "Targets", color: "#0284c7" }]} />
      </>}
    </div>
  </details>;
}
