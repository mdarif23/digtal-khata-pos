import { ArrowUpRight, CircleAlert, CircleDollarSign, Package, PackageSearch, Timer } from "lucide-react";
import { Link } from "react-router";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common/EmptyState";
import { formatNumber } from "@/lib/format";
import { movementStatuses, type HealthSummary, type MovementStatus } from "./inventoryHealth.api";
import { healthMoney, healthTimestamp, movementPresentation } from "./inventoryHealth.presentation";

const reviewItems = [
  { status: "dead_stock", description: "Stock past its inactivity threshold" },
  { status: "at_risk", description: "Stock nearing its dead-stock threshold" },
  { status: "slow_moving", description: "Stock beyond its slow-moving threshold" },
  { status: "never_sold", description: "Stock with enough history and no retained sales" },
] as const;

export function HealthOverview({ data, stockLink }: {
  data: HealthSummary;
  stockLink: (status?: MovementStatus, dataQuality?: boolean) => string;
}) {
  if (data.variantLocationCount === 0) {
    return <EmptyState icon={PackageSearch} title="No inventory in this scope"
      description="Stock health appears when there are inventory records in the selected locations." />;
  }

  const { valuation, movementCounts, variantLocationCount, dataQuality, currency } = data;
  const cards = [
    ...(valuation ? [{
      label: "Known inventory cost", value: healthMoney(valuation.knownInventoryCost, currency),
      detail: `${formatNumber(valuation.pricedStockRows)} of ${formatNumber(valuation.stockedRows)} stocked rows fully costed`,
      icon: CircleDollarSign, color: "text-primary bg-primary/10",
    }, {
      label: "Dead stock capital", value: healthMoney(valuation.deadStockCapital, currency),
      detail: valuation.deadStockCapitalPercentage === null
        ? "Share unavailable without known sellable cost"
        : `${formatNumber(valuation.deadStockCapitalPercentage)}% of known available stock cost`,
      icon: CircleAlert, color: "text-destructive bg-destructive/10", to: stockLink("dead_stock"),
    }] : []),
    {
      label: "Slow or at risk", value: formatNumber(movementCounts.slow_moving + movementCounts.at_risk),
      detail: `${formatNumber(movementCounts.at_risk)} at risk of becoming dead stock`,
      icon: Timer, color: "text-warning bg-warning/10",
    },
    {
      label: "Never sold", value: formatNumber(movementCounts.never_sold),
      detail: valuation ? `${healthMoney(valuation.neverSoldCapital, currency)} in available stock` : "Stock with no retained sales",
      icon: Package, color: "text-primary bg-primary/10", to: stockLink("never_sold"),
    },
  ];

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map(({ label, value, detail, icon: Icon, color, to }) => (
          <Card key={label} className="gap-3 py-4">
            <CardHeader className="flex items-center justify-between gap-2 px-4 sm:px-5">
              <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
              <div className={`rounded-md p-2 ${color}`}><Icon className="size-4" aria-hidden="true" /></div>
            </CardHeader>
            <CardContent className="space-y-1 px-4 sm:px-5">
              <p className="break-words text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
              <p className="text-xs text-muted-foreground">{detail}</p>
              {to && <Link to={to} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
                View {label.toLowerCase()} <ArrowUpRight className="size-3" aria-hidden="true" />
              </Link>}
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle>Stock by movement</CardTitle>
            <CardDescription>{formatNumber(variantLocationCount)} variant-location records</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex h-3 overflow-hidden rounded-full bg-muted" aria-hidden="true">
              {movementStatuses.map((status) => (
                <div key={status} className={movementPresentation[status].bar}
                  style={{ width: `${movementCounts[status] / variantLocationCount * 100}%` }} />
              ))}
            </div>
            <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {movementStatuses.map((status) => {
                const presentation = movementPresentation[status];
                return <li key={status}>
                  <Link to={stockLink(status)} className="flex items-center gap-2 rounded-md px-1.5 py-1.5 text-sm hover:bg-muted/60">
                    <span className={`size-2.5 shrink-0 rounded-full ${presentation.bar}`} aria-hidden="true" />
                    <span className="grow">{presentation.label}</span>
                    <span className="font-medium tabular-nums">{formatNumber(movementCounts[status])}</span>
                  </Link>
                </li>;
              })}
            </ul>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Stock to review</CardTitle>
            <CardDescription>Choose a group to see the affected stock.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {reviewItems.map(({ status, description }) => (
                <li key={status}>
                  <Link to={stockLink(status)} className="flex items-start gap-3 rounded-md px-2 py-3 hover:bg-muted/60">
                    <span className={`mt-1.5 size-2 shrink-0 rounded-full ${movementPresentation[status].bar}`} aria-hidden="true" />
                    <span className="grow">
                      <span className="block text-sm font-medium">{movementPresentation[status].label}</span>
                      <span className="block text-xs text-muted-foreground">{description}</span>
                    </span>
                    <span className="text-sm font-medium tabular-nums">{formatNumber(movementCounts[status])}</span>
                    <ArrowUpRight className="mt-0.5 size-4 text-muted-foreground" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </div>
      {(dataQuality.unpricedRows > 0 || dataQuality.inconsistentRows > 0 || dataQuality.incompleteSalesRows > 0) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3 text-sm">
          <CircleAlert className="size-4 text-warning" aria-hidden="true" />
          <span className="font-medium">Data quality</span>
          <span className="text-muted-foreground">
            {[
              dataQuality.unpricedRows ? `${dataQuality.unpricedRows} with incomplete cost` : "",
              dataQuality.inconsistentRows ? `${dataQuality.inconsistentRows} with stock discrepancies` : "",
              dataQuality.incompleteSalesRows ? `${dataQuality.incompleteSalesRows} with incomplete sales history` : "",
            ].filter(Boolean).join(" · ")}
          </span>
          <Link to={stockLink(undefined, true)} className="ml-auto font-medium text-primary hover:underline">Review data</Link>
        </div>
      )}
      <p className="text-xs text-muted-foreground">As of {healthTimestamp(data.asOf, data.timezone)} · {data.timezone}</p>
    </div>
  );
}
