import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router";
import { switchLocation } from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getStockWorklist } from "@/features/inventory-health/inventoryHealth.api";
import { healthMoney, healthQuantity } from "@/features/inventory-health/inventoryHealth.presentation";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { selectClass } from "./ForecastDashboard";
import { planningWindows, type ForecastOptions, type PlanningDays } from "./inventoryIntelligence.api";
import { dateLabel, intelligencePath, positiveId, reviewReasons } from "./inventoryIntelligence.presentation";
import {
  approveDraft, compareSuppliers, planningSelectionLimit, previewDraft,
  type ApprovedPlan, type DraftLine, type PlanOptions, type PurchaseDraft, type Scenario, type SupplierComparison,
} from "./purchasePlanning.api";

interface Choice { supplierId: number; quantity: string; price: string; editedPrice: boolean; freight?: string }
const scenarioLabels: Record<Scenario["name"], string> = {
  full: "Full replenishment", budget: "Within budget", critical: "Critical only", priority: "Critical and high priority",
};
const quoteLabels = { catalog_quote: "Catalog quote", observed_quote: "Recorded quote", accepted_receipt: "Last accepted receipt", manual: "Entered price" };
const unitAmount = (amount: number | null, currency: string) => healthMoney(amount === null ? null : String(amount), currency);
const pageSize = 12;
const exclusionLabels: Record<string, string> = {
  supplier_inactive: "Supplier is inactive.",
  supplier_location_restricted: "Supplier does not serve this location.",
  catalog_unavailable: "Catalog lists this variant as unavailable.",
  availability_unverified: "A recent availability record is required.",
  misses_delivery_deadline: "Estimated arrival misses the deadline or is unknown.",
  purchase_unit_changed: "Supplier purchase unit has changed or is disabled.",
  purchase_increment_unsupported: "Supplier increment is incompatible with this purchase unit.",
  quantity_below_supplier_minimum_or_increment: "Supplier minimum or increment exceeds forecast need.",
  purchase_quantity_constraint: "Quantity is outside the supported purchase-unit precision.",
  existing_slow_stock_covers_review: "Existing slow stock covers the review period.",
};
const recommendationLabels: Record<string, string> = {
  before_stockout: "Estimated arrival is before the projected stockout.",
  earliest_late_arrival: "The projected stockout precedes all estimated arrivals. This option has the shortest lead time.",
  balanced: "Ranked by stockout timing, recent availability evidence, and cost per base unit.",
  cost: "Ranked by stockout timing and cost per base unit.",
  reliability: "Ranked by stockout timing and on-time performance where at least three deliveries are recorded.",
};

export default function PurchasePlanningPage() {
  const [params] = useSearchParams();
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const activeId = useSessionStore((state) => state.activeLocationId);
  const locations = useSessionStore((state) => state.locations);
  const permissions = useSessionStore((state) => state.permissions);
  const canApprove = permissions.includes("*") || (permissions.includes("purchases.create") && permissions.includes("purchases.edit"));
  const location = locations.find(({ id, status }) => id === activeId && status === "active");
  const requestedId = positiveId(params.get("branch"));
  const requested = locations.find(({ id, status }) => id === requestedId && status === "active");
  const variantId = positiveId(params.get("variant"));
  return <PageContainer width="wide">
    <Link to={intelligencePath} className={buttonVariants({ variant: "ghost", size: "sm" })}><ArrowLeft aria-hidden="true" /> Back to forecasts</Link>
    <PageHeader title="Purchase Planning" description={location ? `Review supplier options and draft orders for ${location.name}.` : undefined} />
    {requestedId && requestedId !== activeId
      ? <EmptyState title={requested ? `Switch to ${requested.name} to review this variant` : "Planning location unavailable"}
          description="Purchase plans and approved orders are scoped to the active location."
          action={requested && <Button onClick={() => switchLocation(requested.id)}>Switch location</Button>} />
      : businessId && location
        ? <Planner key={`${businessId}:${version}:${location.id}:${variantId}`} scope={`${businessId}:${version}`}
            locationId={location.id} canApprove={canApprove} seedVariant={variantId}
            options={{
              window: planningWindows.find((value) => String(value) === params.get("window")) ?? 30,
              horizon: planningWindows.find((value) => String(value) === params.get("horizon")) ?? 60,
            }} />
        : <EmptyState title="Select an active location" description="Purchase orders are created for one location at a time." />}
  </PageContainer>;
}

function Planner({ scope, locationId, canApprove, seedVariant, options: initialOptions }: {
  scope: string; locationId: number; canApprove: boolean; seedVariant: number | undefined; options: ForecastOptions;
}) {
  const [options, setOptions] = useState(initialOptions);
  const [budget, setBudget] = useState("");
  const [deadline, setDeadline] = useState("");
  const [safety, setSafety] = useState("");
  const [requireAvailable, setRequireAvailable] = useState(false);
  const [priority, setPriority] = useState<NonNullable<PlanOptions["priority"]>>("balanced");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<number[]>(seedVariant ? [seedVariant] : []);
  const [comparison, setComparison] = useState<SupplierComparison | null>(null);
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [scenario, setScenario] = useState<Scenario["name"] | "custom">("full");
  const [draft, setDraft] = useState<PurchaseDraft | null>(null);
  const [orders, setOrders] = useState<ApprovedPlan | null>(null);
  const [error, setError] = useState("");
  const queryClient = useQueryClient();

  const catalog = useQuery({
    queryKey: ["purchase-planning-catalog", scope, locationId, search, page],
    queryFn: ({ signal }) => getStockWorklist({ locationId, sort: "name", direction: "asc", ...(search ? { search } : {}) }, page, pageSize, signal),
    retry: false,
  });
  const compare = useMutation({ mutationFn: compareSuppliers.bind(null, locationId) });
  const preview = useMutation({ mutationFn: previewDraft.bind(null, locationId) });
  const approval = useMutation({ mutationFn: approveDraft.bind(null, locationId) });
  const busy = compare.isPending || preview.isPending || approval.isPending;
  const currency = comparison?.currency ?? catalog.data?.currency ?? "BDT";
  const budgetValue = budget === "" ? null : Number(budget);
  const planOptions: PlanOptions = { ...options, budget: budgetValue,
    ...(deadline ? { deliveryDeadline: deadline } : {}),
    ...(requireAvailable ? { requireAvailable } : {}),
    ...(priority !== "balanced" ? { priority } : {}),
    ...(safety === "" ? {} : { safetyUnits: Number(safety) }) };
  const pageCount = Math.max(1, Math.ceil((catalog.data?.total ?? 0) / pageSize));
  const totalChoices = Object.keys(choices).length;

  function clearReview() {
    setDraft(null);
    setOrders(null);
    setError("");
  }

  function invalidateComparison() {
    clearReview();
    setComparison(null);
    setChoices({});
  }

  function applyScenario(next: Scenario) {
    clearReview();
    setScenario(next.name);
    setChoices(Object.fromEntries(next.selected.map((line) => [line.variantId, {
      supplierId: line.supplierId, quantity: String(line.quantity), price: String(line.unitPrice), editedPrice: false,
    }])));
  }

  async function compareSelected() {
    invalidateComparison();
    try {
      const result = await compare.mutateAsync({ ...planOptions, variantIds: selected });
      setComparison(result);
      const initial = result.scenarios.find(({ name }) => name === (budgetValue !== null ? "budget" : "full"));
      if (initial) applyScenario(initial);
    } catch (failure) {
      setError(getErrorMessage(failure));
    }
  }

  function choose(variantId: number, value?: Choice) {
    clearReview();
    setScenario("custom");
    setChoices((previous) => {
      const next = { ...previous };
      if (value) next[variantId] = value;
      else delete next[variantId];
      return next;
    });
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearReview();
    if (Object.values(choices).some(({ price, quantity }) => !price.trim() || !quantity.trim())) {
      setError("Enter a quantity and unit price for each selected variant.");
      return;
    }
    const lines: DraftLine[] = Object.entries(choices).map(([variantId, line]) => ({
      variantId: Number(variantId), supplierId: line.supplierId, quantity: Number(line.quantity),
      ...(line.editedPrice ? { unitPrice: Number(line.price) } : {}),
      ...(line.freight?.trim() ? { freight: Number(line.freight) } : {}),
    }));
    try {
      setDraft(await preview.mutateAsync({ ...planOptions, lines }));
    } catch (failure) {
      setError(getErrorMessage(failure));
    }
  }

  async function approve() {
    if (!draft || Date.parse(draft.expiresAt) <= Date.now()) return;
    setError("");
    try {
      setOrders(await approval.mutateAsync(draft.draftToken));
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: ["inventory-intelligence"] });
      void queryClient.invalidateQueries({ queryKey: ["purchases", "list"] });
    } catch (failure) {
      setError(getErrorMessage(failure));
    }
  }

  return <>
    <Card className="gap-3 p-4 shadow-none">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">Select variants</h2>
        <span className="text-xs text-muted-foreground">{selected.length} of {planningSelectionLimit} selected</span>
      </div>
      <form className="flex max-w-md gap-2" onSubmit={(event) => {
        event.preventDefault();
        setSearch(String(new FormData(event.currentTarget).get("search") ?? "").trim());
        setPage(1);
      }}>
        <Input name="search" type="search" aria-label="Search purchase variants" placeholder="Product, SKU or barcode" maxLength={100} />
        <Button type="submit" size="icon" variant="outline" aria-label="Search variants"><Search aria-hidden="true" /></Button>
      </form>
      {catalog.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading catalog…</p> :
        catalog.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(catalog.error)}</p> :
          catalog.data.rows.length ? <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {catalog.data.rows.map((variant) => <label key={variant.variantId} className="flex min-w-0 items-center gap-2 rounded-md border p-2.5 text-sm">
              <input type="checkbox" checked={selected.includes(variant.variantId)} disabled={busy || Boolean(orders) || (
                !selected.includes(variant.variantId) && selected.length >= planningSelectionLimit)}
                onChange={(event) => {
                  invalidateComparison();
                  setSelected((previous) => event.target.checked ? [...previous, variant.variantId] : previous.filter((id) => id !== variant.variantId));
                }} />
              <span className="truncate">{variant.variantName} <span className="text-xs text-muted-foreground">{variant.sku}</span></span>
            </label>)}
          </div> : <p className="text-sm text-muted-foreground">No matching variants were found at this location.</p>}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">Page {page} of {pageCount}</span>
        <div className="flex gap-1">
          <Button variant="outline" size="icon-sm" aria-label="Previous catalog page" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft aria-hidden="true" /></Button>
          <Button variant="outline" size="icon-sm" aria-label="Next catalog page" disabled={page >= pageCount} onClick={() => setPage(page + 1)}><ChevronRight aria-hidden="true" /></Button>
        </div>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void compareSelected(); }} className="flex flex-wrap items-end gap-3 border-t pt-3">
        <label className="space-y-1 text-xs font-medium">Purchase budget ({currency})
          <Input type="number" min="0" max="99999999.99" step="0.01" value={budget} placeholder="Optional cap" disabled={busy || Boolean(orders)}
            onChange={(event) => { setBudget(event.target.value); invalidateComparison(); }} />
        </label>
        <label className="space-y-1 text-xs font-medium">Planning horizon
          <select className={selectClass} value={options.horizon} disabled={busy || Boolean(orders)}
            onChange={(event) => { setOptions({ ...options, horizon: Number(event.target.value) as PlanningDays }); invalidateComparison(); }}>
            {planningWindows.map((days) => <option value={days} key={days}>{days} days</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">Ranking priority
          <select className={selectClass} value={priority} disabled={busy || Boolean(orders)} onChange={(event) => {
            invalidateComparison(); setPriority(event.target.value as typeof priority);
          }}><option value="balanced">Balanced</option><option value="cost">Lowest cost</option><option value="reliability">Delivery reliability</option></select>
        </label>
        <label className="grid gap-1 text-xs font-medium">Required delivery by<Input type="date" disabled={busy || Boolean(orders)} value={deadline}
          onChange={(event) => { invalidateComparison(); setDeadline(event.target.value); }} /></label>
        <label className="grid gap-1 text-xs font-medium">Safety stock per variant (base units)<Input type="number" min="0" step="0.001" disabled={busy || Boolean(orders)}
          value={safety} onChange={(event) => { invalidateComparison(); setSafety(event.target.value); }} /></label>
        <label className="flex items-center gap-2 text-xs font-medium"><input type="checkbox" checked={requireAvailable} disabled={busy || Boolean(orders)}
          onChange={(event) => { invalidateComparison(); setRequireAvailable(event.target.checked); }} /> Require availability recorded in the past 7 days</label>
        <Button type="submit" disabled={busy || selected.length === 0 || Boolean(orders)}>{compare.isPending ? "Comparing suppliers…" : "Compare suppliers"}</Button>
        {(selected.length > 0 || orders) && <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          setSelected([]);
          invalidateComparison();
        }}>{orders ? "Start another plan" : "Clear selection"}</Button>}
      </form>
    </Card>
    {comparison && !orders && <>
      <Card className="gap-3 p-4 shadow-none">
        <div><h2 className="text-base font-semibold">Budget scenarios</h2>
          <p className="text-sm text-muted-foreground">The budget scenario prioritizes earlier stockouts and checks supplier order minimums. Totals include merchandise and known freight. Review missing charges before approving.</p></div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {comparison.scenarios.map((item) => <button type="button" key={item.name} aria-pressed={scenario === item.name} disabled={busy}
            onClick={() => applyScenario(item)}
            className={`rounded-md border p-3 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring ${scenario === item.name ? "border-primary bg-primary/5" : ""}`}>
            <span className="block text-xs font-medium">{scenarioLabels[item.name]}</span>
            <span className="block py-1 text-lg font-semibold tabular-nums">{unitAmount(item.total, currency)}</span>
            <span className="block text-xs text-muted-foreground">{item.selected.length} selected · {comparison.variants.length - item.selected.length} deferred</span>
            {Boolean(item.unknownFreightSuppliers) && <span className="block text-xs text-warning">Freight incomplete</span>}
            {item.deferredStockoutRisks > 0 && <span className="block text-xs text-warning">{item.deferredStockoutRisks} deferred with stockout risk</span>}
            {item.remainingBudget !== null && <span className="block text-xs text-muted-foreground">
              {unitAmount(Math.abs(item.remainingBudget), currency)} {item.remainingBudget < 0 ? "over budget" : "remaining"}
            </span>}
          </button>)}
        </div>
      </Card>
      <form onSubmit={(event) => void review(event)} className="space-y-4">
        <h2 className="text-base font-semibold">Supplier comparison{scenario === "custom" ? " · Custom plan" : ""}</h2>
        {comparison.variants.map((variant) => {
          const choice = choices[variant.variantId];
          const chosen = variant.alternatives.find(({ supplierId }) => supplierId === choice?.supplierId);
          const chosenUnit = chosen?.unit ?? variant.unit;
          return <Card key={variant.variantId} className="gap-0 py-0 shadow-none">
            <div className="space-y-1 border-b p-4">
              <h3 className="text-base font-semibold">{variant.name} <span className="text-xs font-normal text-muted-foreground">{variant.sku}</span></h3>
              <p className="text-xs text-muted-foreground">{healthQuantity(variant.onHand)} on hand{variant.available != null && ` · ${healthQuantity(variant.available)} available`} · {healthQuantity(variant.forecastDemand)} forecast units{variant.forecastConfidence && ` · ${variant.forecastConfidence} forecast confidence`}</p>
              {variant.health && <p className="text-xs text-muted-foreground">{variant.health.reason} · {healthQuantity(variant.health.coverageDays)} days on hand</p>}
              {Boolean(variant.expiringUnits) && <p className="text-xs text-warning">{healthQuantity(variant.expiringUnits!)} units expired or expiring within 14 days</p>}
              {variant.demandSignal && <p className="text-xs text-muted-foreground">
                {variant.demandSignal.requests} customer requests · {variant.demandSignal.requestedUnits} requested units · {variant.demandSignal.interestedRequests} expressions of interest in this branch.
              </p>}
              {variant.recommendationBasis && <p className="text-xs text-muted-foreground">{recommendationLabels[variant.recommendationBasis]}</p>}
              {variant.split && <p className="text-xs text-muted-foreground">
                Split sourcing option · {variant.split.immediateBaseUnits} base units from {variant.split.fastSupplier} by {dateLabel(variant.split.fastArrival)}, then {variant.split.routineBaseUnits} from {variant.split.routineSupplier} by {dateLabel(variant.split.routineArrival)}. Estimated {unitAmount(variant.split.total, currency)} including freight. Review separate orders to use this option.
              </p>}
            </div>
            {variant.alternatives.length === 0 ? <p className="p-4 text-sm text-muted-foreground">No active supplier with price or lead-time evidence for this variant.</p> :
              <Table scrollLabel={`Supplier comparison for ${variant.name}`}>
                <TableHeader><TableRow><TableHead className="pl-4">Supplier</TableHead><TableHead>Price per purchase unit</TableHead>
                  <TableHead>Lead time</TableHead><TableHead>Suggested quantity</TableHead><TableHead>Selection</TableHead></TableRow></TableHeader>
                <TableBody>{variant.alternatives.map((offer) => <TableRow key={offer.supplierId}>
                  <TableCell className="pl-4"><span className="font-medium">{offer.supplierName}</span>
                    {variant.recommendedSupplierId === offer.supplierId && <StatusBadge tone="info" className="ml-2">Suggested</StatusBadge>}
                    {offer.minimumOrderValue !== null && <p className="text-xs text-muted-foreground">{unitAmount(offer.minimumOrderValue, currency)} order minimum</p>}
                  </TableCell>
                  <TableCell>{unitAmount(offer.unitPrice, currency)} / {offer.unit?.label ?? variant.unit.label}
                    {offer.priceSource && offer.priceDate && <p className="text-xs text-muted-foreground">{quoteLabels[offer.priceSource]} · {dateLabel(offer.priceDate)}</p>}
                    {offer.estimatedTotal != null && <p className="text-xs text-muted-foreground">{unitAmount(offer.estimatedTotal, currency)} estimated with freight</p>}
                    {offer.quoteValidThrough && <p className="text-xs text-muted-foreground">Valid through {dateLabel(offer.quoteValidThrough)}</p>}
                    {offer.hasExpiredCatalogQuote && <p className="text-xs text-warning">Expired catalog pricing excluded</p>}
                    {offer.quotation && <Link className="text-xs text-primary underline" to={`/procurement/quotation-requests/${offer.quotation.requestId}`}>Quotation {offer.quotation.reference}</Link>}
                    {offer.landedBaseCost !== null && <p className="text-xs text-muted-foreground">Historical landed / base unit {unitAmount(offer.landedBaseCost, currency)}</p>}
                  </TableCell>
                  <TableCell>{offer.leadDays === null ? "Unknown" : `${offer.leadDays} days · ${offer.leadSource}`}
                    {offer.qualityScore != null && <p className="text-xs text-muted-foreground">Quality score {offer.qualityScore}/100 · {offer.qualitySamples} samples</p>}
                    {offer.onTimeRate !== null && <p className="text-xs text-muted-foreground">{Math.round(offer.onTimeRate * 100)}% on time · {offer.deliverySamples} full receipts</p>}
                    {offer.stockoutBeforeReceipt && <p className="text-xs text-warning">Stockout before arrival</p>}
                  </TableCell>
                  <TableCell>{healthQuantity(offer.suggestedQuantity, offer.unit?.label ?? variant.unit.label)}
                    {offer.availabilityRecent ? <p className="text-xs text-muted-foreground">Availability recorded {dateLabel(offer.availabilityCheckedOn!)}</p> :
                      offer.availabilityRecent === false && <p className="text-xs text-muted-foreground">Current stock unverified</p>}
                    {offer.paymentTermDays != null && <p className="text-xs text-muted-foreground">Net {offer.paymentTermDays} days</p>}
                    {offer.projectedCoverage != null && <p className="text-xs text-muted-foreground">{offer.projectedCoverage} projected coverage days</p>}
                    {offer.exclusions?.map((issue) => <p className="text-xs text-warning" key={issue}>{exclusionLabels[issue] ?? issue}</p>)}
                    {offer.pendingUnits > 0 && <p className="text-xs text-muted-foreground">{healthQuantity(offer.pendingUnits)} base units on open orders</p>}
                    {offer.reason && <p className="max-w-60 whitespace-normal text-xs text-muted-foreground">
                      {offer.reason === "pending_orders_cover_need" ? "Open orders cover the remaining requirement." : reviewReasons[offer.reason]}
                    </p>}
                  </TableCell>
                  <TableCell><Button type="button" size="sm" variant={choice?.supplierId === offer.supplierId ? "secondary" : "outline"}
                    disabled={busy || offer.suggestedQuantity === null}
                    onClick={() => choose(variant.variantId, choice?.supplierId === offer.supplierId ? undefined : {
                      supplierId: offer.supplierId, quantity: String(offer.suggestedQuantity), price: offer.unitPrice?.toString() ?? "",
                      editedPrice: offer.unitPrice === null,
                    })}>{choice?.supplierId === offer.supplierId ? "Remove" : "Choose"}</Button></TableCell>
                </TableRow>)}</TableBody>
              </Table>}
            {choice && chosen && <div className="flex flex-wrap gap-3 border-t p-4">
              <label className="space-y-1 text-xs font-medium">Quantity · {chosenUnit.label}
                <Input aria-label={`Quantity for ${variant.name}`} type="number" required min={Math.ceil((chosen.minimumQuantity ?? chosenUnit.multiple) / chosenUnit.multiple) * chosenUnit.multiple} step={chosenUnit.multiple}
                  max={chosen.suggestedQuantity ?? undefined} disabled={busy} value={choice.quantity}
                  onChange={(event) => choose(variant.variantId, { ...choice, quantity: event.target.value })} />
              </label>
              <label className="space-y-1 text-xs font-medium">Unit price ({currency})
                <Input aria-label={`Unit price for ${variant.name}`} type="number" required min="0" max="99999999.99" step="0.01" disabled={busy} value={choice.price}
                  onChange={(event) => choose(variant.variantId, { ...choice, price: event.target.value, editedPrice: true })} />
              </label>
              <label className="space-y-1 text-xs font-medium">Order freight override ({currency})
                <Input aria-label={`Freight for ${variant.name}`} type="number" min="0" max="99999999.99" step="0.01" disabled={busy}
                  value={choice.freight ?? ""} onChange={(event) => choose(variant.variantId, { ...choice, freight: event.target.value })} />
              </label>
            </div>}
          </Card>;
        })}
        <Button type="submit" disabled={busy || totalChoices === 0}>{preview.isPending ? "Checking draft…" : `Review draft (${totalChoices})`}</Button>
      </form>
    </>}
    {draft && <DraftReview key={draft.draftToken} draft={draft} currency={currency} canApprove={canApprove} busy={busy} approve={() => void approve()} />}
    {orders && <Card className="gap-3 p-4 shadow-none" role="status">
      <h2 className="text-base font-semibold">{orders.purchases.length === 1 ? "Purchase order created" : "Purchase orders created"}</h2>
      <p className="text-sm text-muted-foreground">Open the purchase list to review the order and use the supplier communication tools.</p>
      <ul className="flex flex-wrap gap-2">{orders.purchases.map(({ id, purchaseOrderNumber }) =>
        <li key={id}><Link to={`/purchases-list?q=${encodeURIComponent(purchaseOrderNumber)}`}
          className={buttonVariants({ variant: "outline", size: "sm" })}>{purchaseOrderNumber}</Link></li>)}</ul>
    </Card>}
    {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
  </>;
}

function DraftReview({ draft, currency, canApprove, busy, approve }: {
  draft: PurchaseDraft; currency: string; canApprove: boolean; busy: boolean; approve: () => void;
}) {
  const deadline = Date.parse(draft.expiresAt);
  const [expired, setExpired] = useState(() => !Number.isFinite(deadline) || deadline <= Date.now());
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);
  return <Card className="gap-4 border-primary/40 p-4 shadow-none">
    <div><h2 className="text-base font-semibold">Draft purchase orders</h2>
      <p className="text-sm text-muted-foreground">Approval saves these orders at the active location. Supplier communication is handled from the purchase order.</p></div>
    {draft.groups.map((group) => <section key={group.supplierId} className="rounded-md border">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b p-3">
        <h3 className="text-sm font-semibold">{group.supplierName}</h3><p className="text-sm font-medium">{unitAmount(group.total, currency)}</p>
        <p className="w-full text-xs text-muted-foreground">
          {group.estimatedArrival ? `Estimated arrival ${dateLabel(group.estimatedArrival)}` : "Unknown arrival date"}
          {group.freight === null && " · Freight unconfirmed"}
          {group.freight != null && ` · Freight ${unitAmount(group.freight, currency)}`}
          {group.estimatedAdvance != null && ` · Estimated advance ${unitAmount(group.estimatedAdvance, currency)}`}
          {group.targetOrderValue !== null && ` · Supplier order target ${unitAmount(group.targetOrderValue, currency)}`}
        </p>
      </div>
      <Table scrollLabel={`Draft items for ${group.supplierName}`}>
        <TableHeader><TableRow><TableHead>Variant</TableHead><TableHead>Recommended</TableHead><TableHead>Reviewed quantity</TableHead><TableHead>Reviewed unit price</TableHead></TableRow></TableHeader>
        <TableBody>{group.items.map((line) => <TableRow key={line.variantId}>
          <TableCell>{line.name}{line.orderBy && <p className="text-xs text-muted-foreground">Order by {dateLabel(line.orderBy)}</p>}</TableCell>
          <TableCell>{healthQuantity(line.suggestedQuantity, line.unit.label)}</TableCell>
          <TableCell>{healthQuantity(line.quantity, line.unit.label)}</TableCell>
          <TableCell>{unitAmount(line.unitPrice, currency)}{line.priceSource && <p className="text-xs text-muted-foreground">{quoteLabels[line.priceSource]}</p>}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </section>)}
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div><p className="text-sm font-semibold">Reviewed total {unitAmount(draft.total, currency)}</p>
        {draft.remainingBudget !== null && <p className="text-xs text-muted-foreground">{unitAmount(draft.remainingBudget, currency)} budget remaining</p>}
        <p role="status" className="text-xs text-muted-foreground">{expired ? "This draft expired. Review it again to approve."
          : `Approval expires at ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(deadline)}.`}</p>
      </div>
      {canApprove ? <Button disabled={busy || expired} onClick={approve}>{busy ? "Approving…" : "Approve & create purchase orders"}</Button>
        : <p className="text-sm text-muted-foreground">Approval requires purchase create and edit permissions.</p>}
    </div>
  </Card>;
}
