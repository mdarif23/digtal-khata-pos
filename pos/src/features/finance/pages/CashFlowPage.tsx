import { useState } from "react";
import { ArrowDownRight, ArrowUpRight, Scale } from "lucide-react";
import { Link } from "react-router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SummaryCard } from "@/components/common/SummaryCard";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { ReportDateFilter } from "@/features/reports/components/ReportDateFilter";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import type { ReportFilters } from "@/features/reports/types/report.types";
import { useActualCashFlow } from "../hooks/useFinance";
import type { ActualCashFlowResponse, CashFlowTotals } from "../finance.types";

type Report = NonNullable<ActualCashFlowResponse["report"]>;

const unavailable = {
  ledger_unopened: "Activate the Finance ledger and record opening balances to see actual cash flow.",
  outside_coverage: "The selected dates fall outside the recorded ledger period.",
  mixed_currency: "Cash activity spans ledgers linked to different currencies. A consolidated total is unavailable.",
};

export function CashFlowPage() {
  const [filters, setFilters] = useState<ReportFilters>({ period: "this_month", page: 1, limit: 50 });
  const cashFlow = useActualCashFlow(filters.dateRange?.startDate, filters.dateRange?.endDate);
  const data = cashFlow.data;
  const report = data?.report;
  const formatter = new Intl.NumberFormat("en-BD", { style: "currency", currency: data?.currency ?? "BDT" });
  const format = (value: string) => formatter.format(Number(value));

  function moneyColumn<T extends Record<K, string>, K extends keyof T>(key: K, header: string): ReportColumn<T> {
    return { key: String(key), header, render: (row) => format(row[key]), className: "text-right tabular-nums", headerClassName: "text-right" };
  }

  const sourceColumns: ReportColumn<Report["bySource"][number]>[] = [
    { key: "sourceType", header: "Source", render: (row) => <span className="capitalize">{row.sourceType.replace(/_/g, " ")}</span> },
    { key: "category", header: "Category", render: (row) => <span className="capitalize">{row.category}</span> },
    moneyColumn("inflow", "Inflow"), moneyColumn("outflow", "Outflow"), moneyColumn("net", "Net"),
  ];
  const accountColumns: ReportColumn<Report["accounts"][number]>[] = [
    { key: "name", header: "Account", render: (row) => <>
      <strong>{row.name}</strong>
      {row.attribution === "shared_gl" && <div className="text-muted-foreground">Shared GL · {row.linkedAccountNames.join(", ")}</div>}
      {row.attribution === "unmapped_gl" && <div className="text-muted-foreground">GL has no payment account</div>}
    </> },
    moneyColumn("openingBalance", "Opening"), moneyColumn("inflow", "Inflow"),
    moneyColumn("outflow", "Outflow"), moneyColumn("closingBalance", "Closing"),
  ];
  const series = report?.series.map((point) => ({
    date: point.date, inflow: Number(point.inflow), outflow: Number(point.outflow), net: Number(point.net),
  })) ?? [];
  const categories = ["operating", "investing", "financing", "unclassified"] as const satisfies (keyof Report["byCategory"])[];
  const movementLabels: Record<keyof CashFlowTotals, string> = { inflow: "Inflow", outflow: "Outflow", net: "Net" };

  return <PageContainer>
    <PageHeader title="Actual Cash Flow" description="Consolidated cash movements from posted business journals."
      actions={<Link to="/finance/cash-position" className="text-sm font-medium underline underline-offset-4">Cash position</Link>} />
    <ReportDateFilter filters={filters} onFiltersChange={setFilters} showLocationFilter={false} />
    {cashFlow.isPending && <p role="status">Loading actual cash flow…</p>}
    {cashFlow.isError && <p role="alert">Actual cash flow could not be loaded. Check the selected dates and try again.</p>}
    {data?.reason && <p role="status">{unavailable[data.reason]}</p>}
    {report && <>
      <p className="text-sm text-muted-foreground">
        {report.range.from} to {report.range.to}
        {report.quality.startsBeforeLedger && ` · Ledger coverage starts ${data.openingDate}.`}
        {report.quality.endsAfterToday && " · Future dates are excluded."}
      </p>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <SummaryCard title="Cash inflow" value={format(report.totals.inflow)} icon={<ArrowUpRight className="size-4" />} />
        <SummaryCard title="Cash outflow" value={format(report.totals.outflow)} icon={<ArrowDownRight className="size-4" />} />
        <SummaryCard title="Net movement" value={format(report.totals.net)} icon={<Scale className="size-4" />} />
        <SummaryCard title="Closing cash" value={format(report.reconciliation.closingBalance)}
          description={`Opening ${format(report.reconciliation.openingBalance)}`} icon={<Scale className="size-4" />} />
      </div>
      <p className="text-sm" role={report.reconciliation.difference === "0.00" ? "status" : "alert"}>
        {report.reconciliation.difference === "0.00" ? "Opening cash plus net movement reconciles to closing cash." :
          `Unreconciled difference ${format(report.reconciliation.difference)}.`}
        {report.quality.unclassifiedEntries === 1 && " 1 cash entry needs a category."}
        {report.quality.unclassifiedEntries > 1 && ` ${report.quality.unclassifiedEntries} cash entries need a category.`}
      </p>
      {series.length > 0 && <Card>
        <CardHeader><CardTitle className="text-base">Daily cash movement</CardTitle></CardHeader>
        <CardContent>
          <ReportTrendChart data={series} xKey="date" lines={[
            { key: "inflow", name: "Inflow", color: "var(--chart-1)", isCurrency: data.currency === "BDT" },
            { key: "outflow", name: "Outflow", color: "var(--destructive)", isCurrency: data.currency === "BDT" },
            { key: "net", name: "Net", color: "var(--chart-2)", isCurrency: data.currency === "BDT" },
          ]} />
        </CardContent>
      </Card>}
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {categories.map((category) => <Card key={category}>
          <CardHeader><CardTitle className="text-base capitalize">{category}</CardTitle></CardHeader>
          <CardContent>
            <dl className="space-y-1.5 text-sm">
              {(["inflow", "outflow", "net"] as const).map((key) => <div key={key} className="flex justify-between">
                <dt>{movementLabels[key]}</dt><dd className="tabular-nums">{format(report.byCategory[category][key])}</dd>
              </div>)}
            </dl>
          </CardContent>
        </Card>)}
      </section>
      <Card>
        <CardHeader><CardTitle className="text-base">Cash movement by source</CardTitle></CardHeader>
        <CardContent><ReportTable columns={sourceColumns} data={report.bySource}
          keyExtractor={(row) => `${row.category}:${row.sourceType}`} emptyMessage="No external cash movements in this period." /></CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle className="text-base">Movement by account</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">Account movements include both sides of internal transfers.</p>
          <ReportTable columns={accountColumns} data={report.accounts} keyExtractor={(row) => String(row.glAccountId)} emptyMessage="No cash accounts are recorded." />
        </CardContent>
      </Card>
    </>}
  </PageContainer>;
}
