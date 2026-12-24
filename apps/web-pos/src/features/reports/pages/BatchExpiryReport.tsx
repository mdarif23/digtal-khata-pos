import { renderBarcodeSvg } from "@/features/barcodes/public/render-svg";
import { createPortal, flushSync } from "react-dom";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, ResponsiveContainer, Tooltip } from "recharts";
import { Link, useSearchParams } from "react-router";
import { AlertTriangle, Calendar, CalendarX, Layers } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { formatDate, formatQty } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { healthMoney } from "@/features/inventory-health/public/presentation";
import { reportsApi } from "../api/reports.api";
import type { ReportFilters, BatchRow } from "../types/report.types";
import { exportToCsv } from "../utils/reportUtils";
import { ReportHeader } from "@/components/common/ReportHeader";
import { ReportDateFilter } from "../components/ReportDateFilter";
import { ReportMetricCard } from "@/components/common/ReportMetricCard";
import { ReportTable, type ReportColumn } from "@/components/common/ReportTable";
import { StatusBadge } from "../components/StatusBadge";
import { ExpiryPolicyDialog } from "../components/ExpiryPolicyDialog";
import { BatchTraceDialog } from "../components/BatchTraceDialog";
import { BatchRecoveryPanel } from "../components/BatchRecoveryPanel";
import { BatchCalendar } from "../components/BatchCalendar";

const views = {
  all: "Active inventory", action: "Urgent review", today: "Expires today", week: "Within 7 days",
  month: "Under 30 days", expired: "Expired", held: "Quarantine", recall: "Recalled lots",
  offer: "Clearance candidates", missing: "Missing expiry", disposed: "Write-offs", history: "Depleted batches",
};
const initial: ReportFilters = { period: "this_month", page: 1, limit: 50, sortDir: "asc", sortBy: "expiryDate" };
const selectClass = "h-9 min-w-0 rounded-md border bg-background px-2 text-sm";
const linkClass = "rounded-md px-2 py-1.5 text-sm font-medium text-primary hover:bg-muted";
const extras = ["location", "supplier", "receivedAt", "landedCost", "value", "purchasePrice", "eligible", "action"];
const action = (b: BatchRow) => b.quantityRemaining === 0 ? "Review history" : b.recalled ? "Isolate and trace"
  : b.expiryStatus === "expired" ? "Review disposal" : b.blocked ? "Check sale policy"
  : b.quarantinedQuantity ? "Inspect held units" : b.days === null ? "Verify printed date"
  : b.days <= 7 ? "Review return or clearance" : "Use expiry order";

export function BatchExpiryReport() {
  const business = useSessionStore((s) => s.businessId);
  const user = useSessionStore((s) => s.user?.id);
  const { permissions } = usePermissions();
  const version = useSessionStore((s) => s.version);
  const key = [business,user,permissions.join(",")].join(":");
  return <BatchWorkspace key={key+version} scope={key} />;
}

function BatchWorkspace({ scope }: { scope: string }) {
  const { hasPermission } = usePermissions();
  const cost = hasPermission("products.view_cost");
  const showLocations = useSessionStore((s) => s.locations.length > 1);
  const [url] = useSearchParams();
  const [selectedBatch, setSelectedBatch] = useState<number | null>(Number(url.get("batchId")) || null);
  const [filters, setFilters] = useState<ReportFilters>(() => ({ ...initial,
    ...(Number(url.get("locationId")) > 0 ? { locationId: Number(url.get("locationId")) } : {}) }));
  const [search, setSearch] = useState("");
  const [mode,setMode] = useState<"Month" | "Week" | "Timeline">("Month");
  const [recovery,setRecovery] = useState(false);
  const canReview = cost && hasPermission("purchases.view") && hasPermission("reports.sales.view") && hasPermission("finance.profit.view");
  const [calendar, setCalendar] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [printing, setPrinting] = useState(false);
  const [preview, setPreview] = useState(false);
  const savedKey = "batch-view:" + scope;
  const [visible, setVisible] = useState(["location", "value", "eligible", "action"]);
  const [saved, setSaved] = useState("");
  function change(next: Partial<ReportFilters>) {
    setSelected([]); setPreview(false);
    setFilters((old) => ({ ...old, page: 1, ...next }));
  }
  const version = useSessionStore((s) => s.version);
  const report = useQuery({
    queryKey: ["batch-report", scope, version, filters], retry: false,
    queryFn: async () => (await reportsApi.getBatchExpiry(filters)).data.data,
  });
  const data = report.data;
  const rows = data?.data ?? [];
  const summary = data?.summary;
  const money = (n: number | null) => healthMoney(n === null ? null : String(n), data?.currency ?? "BDT");
  const view = filters.batchView ?? "all";
  const switchView = (batchView: string) => change({ batchView, expiryFrom: "", expiryTo: "" });
  const open = (row: BatchRow) => setSelectedBatch(row.id);
  const chosen = rows.filter((row) => selected.includes(row.id));
  function exportRows(items: BatchRow[]) {
    exportToCsv("batch-expiry-report", ["Batch Number","Manufacturer","Manufacturer Lot","Product Name","Variant","SKU",
      "Location","Supplier","Received","Received Qty","Remaining Qty","Held","Eligible before reservations",
      "Manufactured Date","Expiry Date","Sale cutoff","Status","Recalled","Action",
      ...(cost ? ["Purchase cost","Landed cost","Value", "Currency"] : [])],
    items.map((b) => [b.batchNumber,b.manufacturer,b.manufacturerLotNumber,b.productName,b.variantOptions,b.sku,
      b.location,b.supplier,b.receivedAt,b.quantityReceived,b.quantityRemaining,b.quarantinedQuantity,b.eligible,
      b.manufacturedDate,b.expiryDate,b.saleUntil,b.expiryStatus,b.recalled ? "Yes":"No",action(b),
      ...(cost ? [b.purchasePrice,b.landedCost,b.value,data?.currency] : [])]));
  }
  function saveView() {
    try {
      localStorage.setItem(savedKey, JSON.stringify({ filters: { ...filters, page: 1 }, visible, calendar, mode }));
      setSaved("View saved on this device.");
    } catch { setSaved("Unable to save this view on this device."); }
  }
  function restoreView() {
    try {
      const config = JSON.parse(localStorage.getItem(savedKey) || "null");
      if (!config?.filters || !Array.isArray(config.visible)) throw Error();
      setSelected([]); setPreview(false); setSearch(config.filters.search || "");
      setFilters(config.filters); setVisible(config.visible); setCalendar(!!config.calendar);
      setMode(config.mode === "Timeline" || config.mode === "Week" ? config.mode : "Month"); setSaved("Saved view restored.");
    } catch { setSaved("No saved view available."); }
  }

  const columns: ReportColumn<BatchRow>[] = [
    { key:"select", header:"Pick", render:(row) => <input type="checkbox" aria-label={"Select " + row.batchNumber}
      checked={selected.includes(row.id)} onChange={(event) => {
        setPreview(false); setSelected(event.target.checked ? [...selected,row.id] : selected.filter((id) => id !== row.id));
      }} /> },
    { key:"batchNumber", header:"Batch #", sortable:true, render:(row) => <div>
      <button type="button" onClick={() => open(row)} className="font-mono font-semibold text-primary hover:underline">{row.batchNumber}</button>
      {row.manufacturerLotNumber && <p className="text-xs text-muted-foreground">{row.manufacturer} · Lot {row.manufacturerLotNumber}</p>}
      {row.recalled && <p className="font-semibold text-destructive">Recalled</p>}
      {!!row.quarantinedQuantity && <p className="text-xs text-purple-700">{formatQty(row.quarantinedQuantity)} quarantined</p>}
      {!!row.disposed && <p className="text-xs">{formatQty(row.disposed)} disposed</p>}
      {row.offer && <p className="text-xs">Offer {row.offer}</p>}
    </div> },
    { key:"productName", header:"Product & variant", sortable:true, render:(r) => <div className="min-w-32">
      <p className="font-medium">{r.variantName || r.productName}</p><p className="text-xs text-muted-foreground">{r.sku}</p></div> },
    { key:"location", header:"Location", render:(r) => r.location ?? "—" },
    { key:"supplier", header:"Supplier", render:(r) => r.supplier ?? "—" },
    { key:"receivedAt", header:"Received", sortable:true, render:(r) => r.receivedAt ? formatDate(r.receivedAt) : "—" },
    { key:"expiryDate", header:"Expiry", sortable:true, render:(r) => <div className="space-y-1 whitespace-nowrap">
      {r.expiryDate && <p className="font-medium">{formatDate(r.expiryDate)}</p>}
      <StatusBadge status={r.expiryStatus} />
      {r.days !== null && <p className="text-xs">{r.days < 0 ? -r.days + " days overdue" : r.days === 0 ? "Today" : r.days + " days left"}</p>}
      {r.saleUntil && r.saleUntil !== r.expiryDate && <p className="text-xs">Sell through {r.saleUntil}</p>}
      {r.manufacturedDate && <p className="text-xs text-muted-foreground">Made {formatDate(r.manufacturedDate)}</p>}
    </div> },
    { key:"quantityRemaining", header:"Left / received", sortable:true, render:(r) => formatQty(r.quantityRemaining) + " / " + formatQty(r.quantityReceived) },
    { key:"eligible", header:"Eligible¹", render:(r) => formatQty(r.eligible) },
    { key:"purchasePrice", header:"Purchase cost", render:(r) => money(r.purchasePrice) },
    { key:"landedCost", header:"Unit landed cost", render:(r) => money(r.landedCost) },
    { key:"value", header:"Value", render:(r) => money(r.value) },
    { key:"action", header:"Next step", render:(r) => <button type="button" onClick={() => open(r)}
      className="text-left text-sm font-medium text-primary hover:underline">{action(r)}</button> },
  ];
  const allowed = columns.filter((c) => cost || !["purchasePrice","landedCost","value"].includes(c.key));
  const distribution = summary ? [
    { label: "Expired", batches: summary.expired, amount: summary.expiredValue },
    { label: "0–7 days", batches: summary.critical, amount: summary.criticalValue },
    { label: "8–29 days", batches: summary.expiringSoon - summary.critical, amount: summary.soonValue },
    { label: "30+ days", batches: summary.healthy, amount: summary.laterValue },
    { label: "Undated", batches: summary.withoutExpiry, amount: summary.undatedValue },
  ] : [];
  const date = filters.expiryFrom === filters.expiryTo ? filters.expiryFrom || "" : "";
  const location = filters.locationId ? "&locationId=" + filters.locationId : "";
  return <div className="min-w-0 space-y-4">
    <ReportHeader category="Inventory Reports" title="Batch & Expiry Tracking"
      description="Choose a batch to trace stock, review a hold or manage an offer."
      {...(rows.length && !report.isFetching && !report.error ? { onExport: () => exportRows(rows) } : {})}
      exportLabel="Export page CSV" actions={hasPermission("settings.edit") && <ExpiryPolicyDialog />}
      onRefresh={() => void report.refetch()} loading={report.isFetching} />
    <nav className="flex flex-wrap items-center gap-1 border-b pb-2 print:hidden" aria-label="Batch tools">
      <Button size="sm" variant={!calendar ? "default":"ghost"} onClick={() => setCalendar(false)}>Inventory</Button>
      <Button size="sm" variant={calendar ? "default":"ghost"} onClick={() => setCalendar(true)}>Expiry calendar</Button>
      {canReview && <Button variant="outline" size="sm" aria-expanded={recovery} onClick={()=>setRecovery(!recovery)}>Recovery and claims</Button>}
      <Link className={linkClass} to={"/inventory-health?view=insights&insight=expiry"+location}>Risk forecast</Link>
      <Link className={linkClass} to={"/inventory-health?view=actions"+location}>Action center</Link>
      {hasPermission("inventory.transfer") && <Link className={linkClass} to={"/inventory-health?view=balance"+location}>Balance stock</Link>}
      <Link className={linkClass} to={"/inventory-health?view=alerts"+location}>Alerts</Link>
      {hasPermission("purchases.view") && <Link className={linkClass} to="/suppliers/intelligence?view=negotiation">Supplier quality</Link>}
    </nav>
    {showLocations && <ReportDateFilter filters={filters} onFiltersChange={(next) => { setSearch(next.search ?? ""); setFilters(next); setSelected([]); setPreview(false); }} showPeriodFilter={false} />}
    {recovery && canReview && <BatchRecoveryPanel locationId={filters.locationId} open={setSelectedBatch}/>}
    <div className="flex flex-wrap gap-2 print:hidden">
      <form className="flex w-full min-w-0 gap-1 lg:min-w-64 lg:flex-1" onSubmit={(e) => { e.preventDefault(); change({ search: search.trim() }); }}>
        <Input aria-label="Search batches" type="search" maxLength={120} value={search}
          placeholder="Batch, lot, product or SKU" onChange={(e) => setSearch(e.target.value)} />
        <Button variant="outline">Search</Button>
      </form>
      {(["categoryId","supplierId"] as const).map((key) => <select className={selectClass+" max-w-full max-sm:basis-[46%] max-sm:grow"} key={key} aria-label={key === "categoryId" ? "Category":"Supplier"}
        value={filters[key] ?? ""} onChange={(e) => change({ [key]: Number(e.target.value) || undefined })}>
        <option value="">{key === "categoryId" ? "All categories":"All suppliers"}</option>
        {(key === "categoryId" ? data?.categories : data?.suppliers)?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>)}
      <Button variant="ghost" onClick={() => { setSearch(""); setFilters(initial); setPreview(false); setSelected([]); }}>Reset filters</Button>
    </div>
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <ReportMetricCard title="Active Batches" value={summary?.active} isCurrency={false} isCount icon={Layers} accent="bg-sky-50 text-sky-700" />
      <ReportMetricCard title="Under 30 days" value={summary?.expiringSoon} isCurrency={false} isCount icon={Calendar} accent="bg-amber-50 text-amber-700" />
      <ReportMetricCard title="Expired Lots" value={summary?.expired} isCurrency={false} isCount icon={AlertTriangle} accent="bg-rose-50 text-rose-700" />
      <ReportMetricCard title="No Expiry Date" value={summary?.withoutExpiry} isCurrency={false} isCount icon={CalendarX} />
    </div>
    {summary && <section className="rounded-xl border bg-card p-3 space-y-2">
      <div className="flex flex-wrap justify-between gap-2 text-sm">
        <strong>Inventory as of {data?.today}</strong>
        {cost && <span>On hand {money(summary.value)} · Recorded disposal cost {money(summary.disposalCost)}</span>}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {([["expired","Expired",summary.expired,summary.expiredValue,"border-rose-500"],
          ["week","0–7 days",summary.critical,summary.criticalValue,"border-orange-500"],
          ["held","On hold",summary.held,summary.heldValue,"border-violet-500"],
          ["missing","Undated",summary.withoutExpiry,summary.undatedValue,"border-slate-400"]] as const)
          .map(([id,label,count,value,color]) => <button key={id} type="button" className={"text-left pl-2 border-l-4 text-sm hover:bg-muted "+color}
            onClick={() => switchView(id)}>{label} · {count}{cost && <span className="block font-semibold">{money(value)}</span>}</button>)}
      </div>
      <div className="flex flex-wrap gap-3 text-sm">
        <button className="font-medium text-destructive underline" onClick={() => switchView("action")}>{summary.urgent} urgent</button>
        <button className="underline" onClick={() => switchView("recall")}>{summary.recalled} recalled</button>
        <span className="text-muted-foreground">Totals follow location, search, supplier and category. Groups may overlap.</span>
        {cost && summary.unpriced > 0 && <span>{summary.unpriced} batches missing cost</span>}
      </div>
      <details>
        <summary className="cursor-pointer text-sm font-medium">Expiry distribution</summary>
        <div className="grid gap-4 pt-3 md:grid-cols-2">
          <div className="h-48 min-w-0" aria-hidden="true">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={distribution} layout="vertical">
                <XAxis type="number" allowDecimals={false} fontSize={11} />
                <YAxis type="category" dataKey="label" width={78} fontSize={12}/>
                <Tooltip /><Bar dataKey="batches" fill="#0d9488" radius={[0,4,4,0]} isAnimationActive={false}/>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <table className="w-full text-left text-sm">
            <thead><tr><th>Expiry</th><th>Batches</th>{cost && <th>Known value</th>}</tr></thead>
            <tbody>{distribution.map(b => <tr key={b.label} className="border-t">
              <td>{b.label}</td><td>{b.batches}</td>{cost && <td>{money(b.amount)}</td>}
            </tr>)}</tbody>
          </table>
        </div>
        <Link className={linkClass} to={"/inventory-health?view=trends"+location}>View inventory trends</Link>
      </details>
    </section>}
    {calendar && data && <BatchCalendar mode={mode} setMode={setMode} report={data} anchor={filters.calendarDay || ""} selected={date} cost={cost} money={money}
      move={(calendarDay)=>change({calendarDay,expiryFrom:"",expiryTo:"",batchView:"all"})}
      select={(expiryFrom,expiryTo)=>change({expiryFrom,expiryTo,batchView:"all"})}/>}
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      <select className={selectClass} aria-label="Batch view" value={view} onChange={(e)=>switchView(e.target.value)}>
        {Object.entries(views).map(([k,label])=><option key={k} value={k}>{label}</option>)}
      </select>
      <label className="text-sm">Expires from <input className={selectClass} type="date" value={filters.expiryFrom || ""} max={filters.expiryTo || undefined} onChange={(e)=>change({expiryFrom:e.target.value})}/></label>
      <label className="text-sm">Through <input className={selectClass} type="date" value={filters.expiryTo || ""} min={filters.expiryFrom || undefined} onChange={(e)=>change({expiryTo:e.target.value})}/></label>
      <Button size="sm" variant="outline" onClick={saveView}>Save view</Button>
      <Button size="sm" variant="ghost" onClick={restoreView}>Restore view</Button>
      <span role="status" className="text-xs">{saved}</span>
    </div>
    <details className="text-sm print:hidden"><summary className="cursor-pointer">Choose columns</summary>
      <div className="flex flex-wrap gap-3 py-2">{allowed.filter(c=>extras.includes(c.key)).map(c=><label key={c.key}>
        <input type="checkbox" checked={visible.includes(c.key)} onChange={e=>setVisible(e.target.checked?[...visible,c.key]:visible.filter(k=>k!==c.key))}/> {c.header}
      </label>)}</div>
    </details>
    {chosen.length > 0 && !report.isFetching && !report.error && <div className="rounded-lg border p-2 text-sm space-y-2">
      <Button size="sm" variant="outline" onClick={()=>setPreview(!preview)}>Review {chosen.length} selected</Button>
      {preview && <><p>{chosen.map(b=>b.batchNumber+" ("+formatQty(b.quantityRemaining)+")").join(", ")}</p>
        <Button size="sm" onClick={()=>exportRows(chosen)}>Export selected CSV</Button>
        {chosen.every(b=>b.scanCode) && <Button className="ml-1" variant="outline" size="sm" onClick={() => {
          flushSync(() => setPrinting(true));
          try { window.print(); } finally { setPrinting(false); }
        }}>Print batch labels</Button>}
        {printing && createPortal(<section id="batch-labels" className="hidden print:grid">
          <style>{`@media print { body > :not(#batch-labels) {display:none!important}
            #batch-labels {grid-template-columns:repeat(2,1fr); gap:4mm; color:black;} }`}</style>
          {chosen.map(b => <div key={b.id} className="break-inside-avoid border border-black p-3 text-sm">
            <strong>{b.variantName || b.productName}</strong>
            <p>{b.sku} · {b.location}</p><p>Batch {b.batchNumber}</p>
            {b.scanCode && <div className="[&_svg]:w-full" dangerouslySetInnerHTML={{ __html:
              renderBarcodeSvg("EZB:"+b.id+":"+b.scanCode,"code128",{ height: 90, displayValue: false }) }} />}
            {b.manufacturerLotNumber && <p>{b.manufacturer} · Lot {b.manufacturerLotNumber}</p>}
            <b>Expiry {b.expiryDate ?? "unrecorded"}</b>
            {b.saleUntil && b.saleUntil !== b.expiryDate && <p>Sell through {b.saleUntil}</p>}
            <p>{b.recalled ? "RECALLED" : b.blocked ? "SALE BLOCKED" : b.quarantinedQuantity ? "CHECK HOLD" : ""}</p>
          </div>)}
        </section>,document.body)}</>}
    </div>}
    <ReportTable columns={allowed.filter(c=>!extras.includes(c.key)||visible.includes(c.key))} data={rows}
      loading={report.isFetching} error={report.error ? getErrorMessage(report.error) : null} emptyMessage="No matching batches."
      keyExtractor={row=>row.id} page={filters.page} limit={filters.limit} total={data?.total}
      onPageChange={page=>change({page})} sortBy={filters.sortBy} sortDir={filters.sortDir}
      onSort={key=>change({sortBy:key,sortDir:filters.sortBy===key&&filters.sortDir==="asc"?"desc":"asc"})}/>
    <p className="text-xs text-muted-foreground">¹ Eligible quantity excludes holds, recalls and shelf-life restrictions before reservations.</p>
    {selectedBatch && <BatchTraceDialog key={selectedBatch} batchId={selectedBatch} locationId={filters.locationId} onClose={()=>setSelectedBatch(null)} onChange={()=>void report.refetch()}/>}
  </div>;
}
