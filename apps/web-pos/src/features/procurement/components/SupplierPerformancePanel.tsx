import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { captureSupplierScore, readSupplierPerformance, scoreLabels,
  type LeadTimes, type PerformancePeriod, type PerformanceReport } from "../api/supplierPerformance.api";
import { formatProcurementAmount } from "../utils/priceMath";
import { SupplierScoreSettingsForm } from "./SupplierScoreSettingsForm";

const number = (value: number | null) => value === null ? "—" : value.toLocaleString(undefined, { maximumFractionDigits: 3 });
const percent = (value: number | null) => value === null ? "—" : `${number(value)}%`;
const scoreLabel = { insufficient: "Insufficient data", preliminary: "Preliminary", established: "Established" };
const classification = { excellent: "Excellent", good: "Good", acceptable: "Acceptable", improve: "Requires improvement", review: "High review priority" };
const revisionLabels: Record<string, string> = { supplier_delay: "Supplier delay", buyer_requested: "Buyer requested", agreed_change: "Agreed change", unknown: "Cause unknown" };

function LeadTimeRow({ label, stats }: { label: string; stats: LeadTimes }) {
  return <tr>
    <th scope="row" className="py-2 text-left font-medium">{label}</th>
    {[stats.samples, stats.mean, stats.median, stats.min, stats.max, stats.recent, stats.standardDeviation, stats.conservativeDays].map((value, index) =>
      <td key={index} className="px-2 py-2 text-right tabular-nums">{number(value)}</td>)}
  </tr>;
}

function DeliveryEvidence({ delivery, tolerance }: { delivery: PerformanceReport["delivery"]; tolerance: number }) {
  const metrics = [
    { name: "First delivery on time", value: delivery.firstOnTimeRate, count: delivery.onTimeFirst, total: delivery.eligibleCompleted },
    { name: "Full delivery on time", value: delivery.onTimeRate, count: delivery.onTimeFull, total: delivery.eligibleCompleted },
    { name: "On time and in full (OTIF)", value: delivery.otifRate, count: delivery.otif, total: delivery.eligibleCompleted },
    { name: "In-full orders", value: delivery.inFullRate, count: delivery.inFull, total: delivery.fulfillmentSamples },
  ];
  return <section className="space-y-3">
    <h4 className="font-semibold">Delivery and fulfillment</h4>
    <dl className="grid gap-2 sm:grid-cols-3">
      {metrics.map((metric) => <div key={metric.name} className="rounded-md border p-2">
        <dt className="text-muted-foreground">{metric.name}</dt>
        <dd className="font-semibold">{percent(metric.value)} <span className="font-normal text-muted-foreground">({metric.count}/{metric.total})</span></dd>
      </div>)}
      <div className="rounded-md border p-2"><dt className="text-muted-foreground">Mean line fill rate</dt><dd className="font-semibold">{percent(delivery.meanFillRate)} ({delivery.fulfillmentSamples} orders)</dd></div>
      <div className="rounded-md border p-2"><dt className="text-muted-foreground">Open overdue</dt><dd className="font-semibold">{delivery.overdueOpen}</dd></div>
    </dl>
    <p className="text-muted-foreground">The original promise is the scoring deadline, with {tolerance} calendar days of tolerance. Timeliness counts physically delivered units. OTIF also requires accepted quantities on every eligible line.</p>
    <p className="text-muted-foreground">{delivery.confirmedBaselineOrders} of {delivery.ordersInPeriod} orders have a usable promise. {delivery.missingIssueOrders} lack issue evidence, {delivery.incompleteEvidenceOrders} have incomplete receipt or cancellation evidence, {delivery.buyerAdjustedOrders} have a documented buyer reduction, and {delivery.closedWithoutDelivery} closed without a delivery.</p>
    <div className="overflow-x-auto">
      <table className="w-full border-b text-sm">
        <caption className="text-left font-medium">Lead times in calendar days</caption>
        <thead className="border-b text-right text-muted-foreground">
          <tr>{["From / to", "Samples", "Mean", "Median", "Min", "Max", "Recent", "Deviation", "Conservative"].map((heading) =>
            <th key={heading} scope="col" className="px-2 py-2 first:text-left">{heading}</th>)}</tr>
        </thead>
        <tbody>
          <LeadTimeRow label="Issue to first delivery" stats={delivery.leadTime.first} />
          <LeadTimeRow label="Issue to full acceptance" stats={delivery.leadTime.full} />
          <LeadTimeRow label="Supplier acceptance to full receipt" stats={delivery.leadTime.afterAcceptance} />
        </tbody>
      </table>
    </div>
    {delivery.recentOrders.length > 0 && <details className="rounded-md border p-3">
      <summary className="cursor-pointer font-medium">Order evidence ({delivery.recentOrders.length} shown)</summary>
      <ul className="mt-3 space-y-2">
        {delivery.recentOrders.map((order) => <li key={order.purchaseId}>
          <details className="rounded-md border p-2">
            <summary className="cursor-pointer font-medium">{order.purchaseOrderNumber} · {
              !order.consistent ? "Incomplete evidence" : order.overdue ? "Open overdue" : order.deliveryEligible ? (order.otif ? "OTIF met" : "OTIF missed") : order.closed ? "Closed" : "Open"
            }</summary>
            <div className="mt-2 space-y-2 text-muted-foreground">
              <Link className="text-primary underline" to="/purchases-list">Open purchase list</Link>
              <p>Issued {order.issueDay ?? "—"} · Supplier accepted {order.acceptanceDay ?? "—"} · Original promise {order.originalPromise ?? "—"}</p>
              {order.revisedPromise && <p>Revised promise {order.revisedPromise} · {revisionLabels[order.revisionCause ?? "unknown"]}
                {order.revisedOtif !== null && ` · OTIF against revised date ${order.revisedOtif ? "met" : "missed"}`}</p>}
              <p>First receipt {order.firstDay ?? "—"} · Last receipt {order.lastDay ?? "—"} · Full delivery {order.fullPhysicalDay ?? "—"} · Full acceptance {order.fullAcceptedDay ?? "—"}</p>
              {order.estimatedFullDay && <p>Historical estimate {order.estimatedFullDay}{order.conservativeFullDay && ` · Conservative planning date ${order.conservativeFullDay}`}</p>}
              {order.lines.map((line) => <p key={line.purchaseItemId}>
                <strong className="text-foreground">{line.name} · {line.sku}</strong>
                {" · "}{number(line.ordered)} {line.unit ?? "base units"} ordered · {number(line.eligibleOrdered)} eligible · {number(line.delivered)} delivered · {number(line.accepted)} accepted
                {" · "}{number(line.rejected)} rejected · {number(line.cancelled)} cancelled · {number(line.outstanding)} outstanding · {number(line.overDelivered)} over-delivered
              </p>)}
            </div>
          </details>
        </li>)}
      </ul>
    </details>}
  </section>;
}

function QualityEvidence({ quality }: { quality: PerformanceReport["quality"] }) {
  return <section className="space-y-2">
    <h4 className="font-semibold">Verified supplier quality</h4>
    <p>{quality.reviewedReceipts} of {quality.receipts} receipts reviewed ({percent(quality.receiptCoverage)}). Mean verified defect rate by variant {percent(quality.meanVariantDefectRate)}.</p>
    <p className="text-muted-foreground">Review inspections in Purchase Details. Defect rates use inspected units with determinate attribution. Coverage includes all delivered units for each variant.</p>
    {quality.variants.length > 0 && <div className="overflow-x-auto">
      <table className="w-full text-right">
        <thead className="border-b text-muted-foreground"><tr>
          {["Variant", "Delivered", "Inspected", "Coverage", "Supplier defects", "Other defects", "Unattributed", "Defect rate"].map((label) =>
            <th key={label} scope="col" className="p-2 first:text-left">{label}</th>)}
        </tr></thead>
        <tbody>
          {quality.variants.map((row) => <tr className="border-b" key={row.variantId}>
            <th scope="row" className="p-2 text-left font-medium">{row.name} · {row.sku} ({row.unit ?? "base units"})</th>
            {[number(row.delivered), number(row.inspected), percent(row.inspectionCoverage), number(row.supplierDefects),
              number(row.otherDefects), number(row.unattributedDefects), percent(row.defectRate)].map((value, index) => <td key={index} className="p-2">{value}</td>)}
          </tr>)}
        </tbody>
      </table>
    </div>}
    {quality.variantCount > quality.variants.length && <p className="text-muted-foreground">Showing the first {quality.variants.length} of {quality.variantCount} variants. All variants contribute to the metrics.</p>}
  </section>;
}

export function SupplierPerformancePanel({ supplierId, canManage }: { supplierId: number; canManage: boolean }) {
  const key = useSessionStore((state) => `${state.businessId}:${state.activeLocationId}`);
  return <SupplierPerformance key={`${key}:${supplierId}`} scopeKey={key} supplierId={supplierId} canManage={canManage} />;
}

function SupplierPerformance({ scopeKey, supplierId, canManage }: { scopeKey: string; supplierId: number; canManage: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [period, setPeriod] = useState<PerformancePeriod>({});
  const report = useQuery({
    queryKey: ["supplier-performance", scopeKey, supplierId, period],
    queryFn: () => readSupplierPerformance(supplierId, period),
    enabled: expanded,
  });
  const snapshot = useMutation({
    mutationFn: ({ from, to }: PerformancePeriod) => captureSupplierScore(supplierId, { from, to }),
    onSuccess: () => report.refetch(),
  });
  function applyPeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setPeriod({ from: String(data.get("from") ?? "") || undefined, to: String(data.get("to") ?? "") || undefined });
  }
  const data = report.data;
  return <details className="rounded-lg border bg-card p-4" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-base font-semibold">Supplier performance and scorecard</summary>
    {expanded && <div className="mt-4 space-y-5 text-sm">
      <form className="flex flex-wrap items-end gap-2" onSubmit={applyPeriod}>
        <label className="grid gap-1">Period start<Input key={data?.period.from ?? "from"} name="from" type="date" defaultValue={data?.period.from ?? period.from ?? ""} /></label>
        <label className="grid gap-1">Period end<Input key={data?.period.to ?? "to"} name="to" type="date" max={data?.period.today} defaultValue={data?.period.to ?? period.to ?? ""} /></label>
        <Button type="submit" size="sm" variant="outline">Apply period</Button>
      </form>
      {report.isPending && <p role="status">Loading performance…</p>}
      {report.isError && <p role="alert" className="text-destructive">{getErrorMessage(report.error)}</p>}
      {data && <>
        <section className="space-y-2">
          <h4 className="font-semibold">Scorecard</h4>
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-2xl">{data.score.score === null ? "—" : `${number(data.score.score)} / 100`}</strong>
            {data.score.classification && <Badge>{classification[data.score.classification]}</Badge>}
            <Badge variant="secondary">{scoreLabel[data.score.confidence]}</Badge>
            <span className="text-muted-foreground">{data.score.coverage}% weight covered</span>
          </div>
          <p className="text-muted-foreground">A score requires at least 60% weight coverage. Available dimensions share the scoring weight according to their configured proportions.</p>
          <ul className="space-y-2">
            {data.score.dimensions.map((dimension) => <li key={dimension.key} className="rounded-md border p-2">
              <p className="font-medium">{scoreLabels[dimension.key]} · {dimension.usable ? `${number(dimension.score)}/100` : dimension.weight === 0 ? "Disabled" : "Needs evidence"}</p>
              <p className="text-muted-foreground">{dimension.basis}</p>
              <p>{dimension.samples} samples ({dimension.minimum} minimum) · {dimension.weight}% configured · {number(dimension.effectiveWeight)}% effective
                {dimension.contribution !== null && ` · ${number(dimension.contribution)} points`}</p>
            </li>)}
          </ul>
          <p>Payment terms {data.commercial.paymentTermDays ?? "—"} days · Advance {percent(data.commercial.advancePaymentPercent)}.</p>
          {data.pricing.variants.length > 0 && <details className="rounded-md border p-2">
            <summary className="cursor-pointer font-medium">Posted landed-cost benchmarks ({data.pricing.comparableGroups} groups)</summary>
            <ul className="mt-2 space-y-1">
              {data.pricing.variants.map((row) => <li key={`${row.variantId}:${row.currency}`}>{row.name} · {row.sku}: {formatProcurementAmount(row.supplierAverage, row.currency)}
                {" · Cheapest peer "}{formatProcurementAmount(row.benchmark, row.currency)} · {row.samples} receipts · {row.peers} peer suppliers</li>)}
            </ul>
          </details>}
          {canManage && <SupplierScoreSettingsForm settings={data.settings} refresh={report.refetch} />}
          {canManage && <Button type="button" size="sm" variant="outline" disabled={snapshot.isPending}
            onClick={() => snapshot.mutate(data.period)}>Save scorecard snapshot</Button>}
          {snapshot.isSuccess && <p role="status">{snapshot.data.replayed ? "Today's snapshot already exists for this period and settings." : "Scorecard snapshot saved."}</p>}
          {snapshot.isError && <p role="alert" className="text-destructive">{getErrorMessage(snapshot.error)}</p>}
          {data.snapshots.length > 0 && <details className="rounded-md border p-2">
            <summary className="cursor-pointer font-medium">Snapshot history</summary>
            <ul className="mt-2 space-y-2">
              {data.snapshots.map((row) => <li key={row.id}><details>
                <summary className="cursor-pointer">{row.capturedOn} · {row.periodFrom} to {row.periodTo} · {number(row.score.score)} / 100 · {row.outdated ? "Outdated" : scoreLabel[row.score.confidence]}</summary>
                <p className="text-muted-foreground">Rule {row.rulesVersion}, settings revision {row.settingsRevision}, {row.score.coverage}% covered</p>
                <ul className="pl-3">{row.score.dimensions.map((dim) => <li key={dim.key}>{scoreLabels[dim.key]} · {number(dim.score)} · {dim.samples} samples · {dim.weight}% configured</li>)}</ul>
              </details></li>)}
            </ul>
          </details>}
        </section>
        <DeliveryEvidence delivery={data.delivery} tolerance={data.settings.lateToleranceDays} />
        <QualityEvidence quality={data.quality} />
      </>}
    </div>}
  </details>;
}
