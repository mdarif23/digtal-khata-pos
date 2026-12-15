import { ChevronDown, ExternalLink, FileBarChart } from "lucide-react";
import { Link } from "react-router";
import type { AssistantNote, Evidence, Measure, Period, ReportValues, ResolvedScope } from "./assistant.api";

const sourceReports: Record<string, { name: string; href: string }> = {
  "/api/reports/sales/summary": { name: "Sales Summary", href: "/reports?tab=sales-summary" },
  "/api/finance/reports/pnl": { name: "Profit & Loss", href: "/finance/reports" },
  "/api/reports/financial/expenses": { name: "Expense Report", href: "/reports?tab=expenses" },
  "/api/inventory-health/summary": { name: "Inventory Health", href: "/inventory-health" },
  "/api/dashboard_summary": { name: "Dashboard Low Stock", href: "/dashboard" },
  "/api/reports/financial/receivables": { name: "Customer Receivables", href: "/reports?tab=receivables" },
  "/api/reports/purchases/payables": { name: "Supplier Payables", href: "/reports?tab=supplier-payables" },
  "/api/reports/locations/comparison": { name: "Location Comparison", href: "/reports?tab=location-comparison" },
  "/api/inventory-health/recommendations": { name: "Inventory Health recommendations", href: "/inventory-health?view=actions&actionType=clearance" },
  "/api/inventory-intelligence/forecast-summary": { name: "Inventory Forecast", href: "/inventory-intelligence" },
  "/api/customer-intelligence/dashboard": { name: "Customer Intelligence", href: "/customer/intelligence" },
  "/api/pricing/intelligence/recommendations": { name: "Pricing Intelligence", href: "/pricing/intelligence" },
  "/api/finance/forecasts": { name: "Cash Forecast", href: "/finance/forecasts" },
  "/api/loss-prevention/alerts": { name: "Loss Prevention Alerts", href: "/loss-prevention/alerts" },
  "/api/commission/dashboard": { name: "Commission Dashboard", href: "/commissions" },
  "/api/inventory-health/stock-balancing": { name: "Inventory Health stock balancing", href: "/inventory-health?view=balance" },
  "/api/finance/growth": { name: "Growth Analytics", href: "/finance/growth" },
};

const labels: Record<string, string> = {
  netSales: "Net invoice sales", invoiceSales: "Invoice total", refunds: "Refunds", invoices: "Invoices",
  netProfit: "Net profit", grossProfit: "Gross profit", netRevenue: "Net revenue", cogs: "Cost of goods sold",
  operatingExpenses: "Operating expenses", interest: "Interest", expenses: "Incurred expenses", expenseCount: "Expense records",
  variantLocations: "Variant-location records", knownInventoryCost: "Known inventory cost", inconsistentRows: "Inconsistent records",
  unpricedRows: "Unpriced records", onHand: "On hand", receivable: "Outstanding receivables", customers: "Customers",
  payable: "Outstanding payables", suppliers: "Suppliers",
  clearanceReviews: "Clearance reviews", suggestedUnits: "Suggested units", onHandAvailable: "Available units",
  daysSinceLastSale: "Days since last sale", observation: "Observation", priority: "Priority", confidence: "Confidence",
  variantId: "Variant ID", horizonDays: "Forecast days", expectedUnits: "Expected units", dailyUnits: "Daily units",
  suggestedPurchaseUnits: "Suggested purchase units", scheduledIncomingUnits: "Scheduled inbound units", daysUntilStockout: "Days until stockout",
  purchasingStatus: "Purchasing status", orderBy: "Suggested order date", forecastRefreshedAt: "Forecast refreshed", supplierId: "Supplier ID",
  supplierScore: "Supplier score (out of 100)", scoreCoveragePercent: "Score coverage (%)", onTimePercent: "On-time orders (%)",
  meanFillPercent: "Mean fill rate (%)", eligibleOrders: "Eligible completed orders", attributableReceipts: "Attributable receipts",
  newCustomers: "New customers", returningCustomers: "Returning customers", atRiskCustomers: "At-risk customers",
  repeatRatePercent: "Repeat rate (%)", retentionRatePercent: "Retention (%)", pricingReviews: "Prices to review",
  belowCostProducts: "Below-cost products", missingCostProducts: "Products without costs", targetMarginPercent: "Target margin (%)",
  currentPrice: "Current price", suggestedPrice: "Suggested price", unitCost: "Unit cost", marginPercent: "Margin (%)",
  priceReason: "Pricing signal", costBasis: "Cost basis", openingCash: "Opening cash", projectedClosing: "Projected closing cash",
  lowestProjectedClosing: "Lowest projected closing cash", forecastHistoryDays: "Forecast history days", excludedObligations: "Excluded obligations",
  forecastStart: "Forecast start", forecastEnd: "Forecast end", lowCashDate: "Lowest projected cash date", cutoffAt: "Forecast cutoff",
  alertsOnFirstPage: "Alerts on first page", alertRowsShown: "Alert rows shown", occurrences: "Occurrences", alertStatus: "Alert status",
  moreResults: "Additional results", severity: "Severity", commissionEarned: "Earned commission", commissionExpense: "Posted commission expense",
  attributedRevenue: "Attributed sales", transferSuggestions: "Transfer suggestions", stockMatrixRows: "Stock matrix rows",
  targetDays: "Target coverage days", suggestedTransferUnits: "Suggested transfer units", sourceAvailableUnits: "Available at source",
  destinationIncomingUnits: "Inbound to destination", merchandiseRevenue: "Net merchandise revenue", merchandiseGrossProfit: "Merchandise gross profit",
  salesCount: "Sales count",
};

const limitations: Record<string, string> = {
  ledger_coverage: "The posted ledger does not cover this period.",
  select_fewer_locations: "Select up to 50 locations.",
  select_multiple_locations: "Select at least two authorized locations.",
  mixed_currency: "Some supplier balances use a different or unknown currency.",
  select_single_location: "Select one active location for this report.",
  insufficient_forecast: "The source report has insufficient data for a cash projection.",
};

const labelFor = (key: string) => labels[key] ?? key;
const valueFor = (value: string | number, currency: string) => {
  if (typeof value === "number") return value.toLocaleString(undefined, { maximumFractionDigits: 8 });
  const [whole, fraction] = value.split(".");
  return `${currency} ${whole?.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction ? `.${fraction}` : ""}`;
};
const periodLabel = (period: Period | null) => period ? `${period.from} – ${period.to}` : "Current snapshot";
const primaryMoney: Record<string, string> = {
  invoiceNetSales: "netSales", postedNetProfit: "netProfit", incurredExpenses: "expenses", locationComparison: "netSales",
};

export function scopeLabel(scope: ResolvedScope, names: ReadonlyMap<number, string>) {
  return scope.kind === "business" ? "Entire business" : scope.ids.map((id) => names.get(id) ?? `Location ${id}`).join(", ");
}

function ReportNumbers({ values, currency }: { values: ReportValues; currency: string }) {
  const pairs = Object.entries(values);
  if (!pairs.length) return null;
  return <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
    {pairs.map(([key, value]) => <div key={key} className="rounded-lg border bg-background px-3 py-2">
      <dt className="text-xs text-muted-foreground">{labelFor(key)}</dt>
      <dd className="mt-0.5 break-words text-sm font-semibold tabular-nums">{valueFor(value, currency)}</dd>
    </div>)}
  </dl>;
}

function ReportMeasure({ measure, period, currency, comparison = false }: {
  measure: Measure; period: Period | null; currency: string; comparison?: boolean;
}) {
  const columns = measure.status === "available" ? Array.from(new Set(measure.rows?.flatMap((row) => [...Object.keys(row.values), ...Object.keys(row.facts ?? {})]))) : [];
  return <section className="space-y-2" aria-label={comparison ? "Comparison period" : "Answer period"}>
    <h4 className="text-xs font-medium text-muted-foreground">{comparison && "Comparison · "}{periodLabel(period)}</h4>
    {measure.status === "unavailable" ? <p className="text-sm">{limitations[measure.reason] ?? "Figures are unavailable."}</p> : <>
      <ReportNumbers values={measure.values} currency={currency} />
      {measure.facts && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {Object.entries(measure.facts).map(([key, value]) => <div key={key} className="contents">
          <dt className="font-medium">{labelFor(key)}</dt><dd className="break-words">{value}</dd>
        </div>)}
      </dl>}
      {measure.rows && (measure.rows.length > 0 ? <div className="overflow-x-auto rounded-lg border bg-background">
        <table className="w-full text-left text-xs sm:text-sm">
          <thead className="bg-muted/60 text-muted-foreground"><tr>
            <th scope="col" className="p-2.5 font-medium">{columns.includes("onHand") ? "Product" : "Record"}</th>
            {columns.map((key) => <th key={key} scope="col" className="p-2.5 text-right font-medium">{labelFor(key)}</th>)}
          </tr></thead>
          <tbody>{measure.rows.map((row) => <tr key={row.id} className="border-t">
            <th scope="row" className="min-w-24 break-words p-2.5 font-medium">{row.label}</th>
            {columns.map((key) => <td key={key} className="p-2.5 text-right tabular-nums">
              {row.values[key] === undefined ? row.facts?.[key] ?? "—" : valueFor(row.values[key], currency)}
            </td>)}
          </tr>)}</tbody>
        </table>
      </div> : <p className="text-sm text-muted-foreground">No matching records.</p>)}
      {measure.rowCount !== undefined && measure.rows && measure.rowCount > measure.rows.length &&
        <p className="text-xs text-muted-foreground">Showing {measure.rows.length} of {measure.rowCount} rows. Totals include the full scope.</p>}
    </>}
  </section>;
}

function PeriodChart({ evidence }: { evidence: Evidence }) {
  if (evidence.current.status !== "available" || evidence.comparison?.status !== "available") return null;
  const key = primaryMoney[evidence.metric];
  if (!key) return null;
  const current = evidence.current.values[key];
  const previous = evidence.comparison.values[key];
  if (current === undefined || previous === undefined) return null;
  const values = [Number(current), Number(previous)];
  if (!values.every(Number.isFinite)) return null;
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const range = high - low || 1;

  return <figure aria-label={`${labelFor(key)} comparison`} className="space-y-2 rounded-lg border bg-background p-3">
    <figcaption className="text-xs font-semibold">{labelFor(key)} comparison</figcaption>
    {[{ title: "Current period", value: current, color: "bg-primary" }, { title: "Previous period", value: previous, color: "bg-muted-foreground/60" }].map(({ title, value, color }) => {
      const amount = Number(value);
      return <div key={title} className="space-y-1 text-xs">
        <div className="flex justify-between gap-2"><span className="text-muted-foreground">{title}</span><span className="tabular-nums">{valueFor(value, evidence.currency)}</span></div>
        <div aria-hidden="true" className="relative h-2 rounded-full bg-muted">
          <div className={`absolute inset-y-0 rounded-full ${color}`} style={{ left: `${(Math.min(0, amount) - low) / range * 100}%`, width: `${Math.abs(amount) / range * 100}%` }} />
          {low < 0 && high > 0 && <div className="absolute inset-y-0 w-px bg-foreground/70" style={{ left: `${-low / range * 100}%` }} />}
        </div>
      </div>;
    })}
  </figure>;
}

function retrievedAt(asOf: string, timezone: string) {
  const date = new Date(asOf);
  try { return `${date.toLocaleString(undefined, { timeZone: timezone })} · ${timezone}`; }
  catch { return `${date.toUTCString()}`; }
}

export function AssistantEvidence({ evidence, names, id }: { evidence: Evidence; names: ReadonlyMap<number, string>; id?: string }) {
  const supplier = /^\/api\/procurement\/suppliers\/(\d+)\/performance$/.exec(evidence.report)?.[1];
  const variantId = evidence.current.status === "available" ? evidence.current.values.variantId : undefined;
  const source = supplier ? { name: "Supplier Scorecard", href: `/procurement/suppliers/${supplier}` }
    : evidence.metric === "stockForecast" && typeof variantId === "number" && Number.isSafeInteger(variantId) && variantId > 0
      ? { name: "Variant Forecast", href: `/inventory-intelligence/variants/${variantId}` }
      : Object.hasOwn(sourceReports, evidence.report) ? sourceReports[evidence.report] : undefined;
  return <div id={id} className="min-w-0 space-y-3">
    <ReportMeasure measure={evidence.current} period={evidence.period} currency={evidence.currency} />
    {evidence.comparison && <ReportMeasure measure={evidence.comparison} period={evidence.comparisonPeriod} currency={evidence.currency} comparison />}
    <PeriodChart evidence={evidence} />
    <details className="group rounded-lg border bg-background">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
        <FileBarChart className="size-4 text-primary" aria-hidden="true" />
        <span className="flex-1">Report evidence</span>
        <ChevronDown className="size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="space-y-2 border-t px-3 py-3 text-xs leading-relaxed text-muted-foreground">
        {source && <Link to={source.href} className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-4 hover:underline">
          {source.name}<ExternalLink className="size-3" aria-hidden="true" />
        </Link>}
        <div>{evidence.basis}</div>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="font-medium text-foreground">Scope</dt><dd className="break-words">{scopeLabel(evidence.scope, names)}</dd>
          <dt className="font-medium text-foreground">Period</dt><dd>{periodLabel(evidence.period)}</dd>
          {evidence.comparisonPeriod && <><dt className="font-medium text-foreground">Comparison</dt><dd>{periodLabel(evidence.comparisonPeriod)}</dd></>}
          <dt className="font-medium text-foreground">Retrieved</dt><dd>{retrievedAt(evidence.asOf, evidence.timezone)}</dd>
          <dt className="font-medium text-foreground">Definition</dt><dd>Version {evidence.version}</dd>
        </dl>
      </div>
    </details>
  </div>;
}

export function AssistantNotes({ notes, results, requestId }: { notes: AssistantNote[]; results: Evidence[]; requestId: string }) {
  return <section aria-label="Evidence-backed analysis" className="space-y-2">
    {notes.map((note, index) => <div key={index} className="rounded-lg border bg-background px-3 py-2.5">
      <h4 className="text-xs font-semibold">{note.kind === "recommendation" ? "Recommendation" : "Explanation"}</h4>
      <p dir="auto" className="mt-1 text-sm">{note.text}</p>
      <ul className="mt-1.5 flex flex-wrap gap-1.5">
        {note.evidence.map(({ result, period, field, rowId }) => {
          const source = results[result];
          const measure = source?.[period];
          if (!source || measure?.status !== "available") return null;
          const row = rowId === undefined ? undefined : measure.rows?.find((item) => item.id === rowId);
          const evidence = rowId === undefined ? measure : row;
          const value = evidence?.values[field];
          const displayed = value === undefined ? evidence?.facts?.[field] : valueFor(value, source.currency);
          if (displayed === undefined) return null;
          return <li key={`${result}-${period}-${field}-${rowId ?? "summary"}`}>
            <a href={`#assistant-${requestId}-${result}`} className="inline-flex max-w-full break-words rounded-md bg-muted px-2 py-1 text-xs hover:underline">
              {period === "comparison" ? "Previous" : "Current"} · {row ? `${row.label} · ` : ""}{labelFor(field)} · {displayed}
            </a>
          </li>;
        })}
      </ul>
    </div>)}
  </section>;
}
