import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReportTable } from "@/features/reports/components/ReportTable";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { fetchPlanningStock, type StockPlanning } from "../finance.planning.api";

type RecoveryItem = StockPlanning["recovery"][number] & { locationId: number };
const links = "text-sm underline underline-offset-4";

export function PlanningStockPanel({ recovery, onEstimate, onRecovery }: {
  recovery: boolean; onEstimate: (amount: string, name: string) => void; onRecovery: (row: RecoveryItem) => void;
}) {
  const businessId = useSessionStore((state) => state.businessId);
  const locations = useSessionStore((state) => state.locations);
  const current = useSessionStore((state) => state.activeLocationId);
  const [branch, setBranch] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const active = locations.filter(({ status }) => status === "active");
  const locationId = active.find(({ id }) => id === (branch ?? current))?.id ?? active[0]?.id;
  const query = useQuery({ queryKey: ["finance", "planning-stock", businessId, locationId, search],
    queryFn: () => fetchPlanningStock(locationId!, search), enabled: locationId !== undefined });
  const data = query.data;
  const currency = data?.currency ?? "";
  const runSearch = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); setSearch(draft.trim()); };

  return <Card><CardHeader><CardTitle>{recovery ? "Inventory recovery candidates" : "Inventory forecast and reorder suggestions"}</CardTitle></CardHeader><CardContent className="space-y-3">
    <form onSubmit={runSearch} className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">Stock location
        <select className="min-h-9 rounded-md border bg-background px-2" value={locationId ?? ""} onChange={(event) => setBranch(Number(event.target.value))}>
          {!active.length && <option value="">No active locations</option>}
          {active.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-sm">Search products<Input value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={100} /></label>
      <Button type="submit" variant="outline" disabled={locationId === undefined}>Search</Button>
      {recovery ? <><Link to={`/inventory-health?view=actions${locationId === undefined ? "" : `&locationId=${locationId}`}`} className={links}>Inventory recovery actions</Link>
        <Link to="/purchases-list" className={links}>Purchase and return records</Link></> :
        <><Link to="/procurement/reorder" className={links}>Reorder planning</Link><Link to="/suppliers/intelligence" className={links}>Supplier intelligence</Link>
          <Link to="/procurement/quotation-requests" className={links}>Supplier quotations</Link>
          <Link to="/purchases-list" className={links}>Purchase orders</Link></>}
    </form>
    {query.isFetching && <p role="status" className="text-sm">Loading location stock…</p>}
    {query.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(query.error)}</p>}
    {data && (recovery ? <ReportTable data={data.recovery} keyExtractor={(row) => row.variantId} emptyMessage="No eligible recovery stock in this view."
      columns={[
        { key: "stock", header: "Stock", render: (row) => <div>{row.product} · {row.variant}<p className="text-sm text-muted-foreground">{row.reason}</p></div> },
        { key: "available", header: "Available units", render: (row) => `${row.available} ${row.unitLabel ?? ""}` },
        { key: "value", header: "Carrying value", render: (row) => row.carryingValue === null ? "Unavailable" : `${currency} ${row.carryingValue}` },
        { key: "action", header: "Clearance", render: (row) => <Button variant="outline" size="sm" onClick={() => onRecovery({ ...row, locationId: data.location.id })}>Simulate clearance</Button> },
      ]} /> : <>
      <p className="text-sm text-muted-foreground">30-day demand and replenishment use the selected location. Cash capacity covers the whole business. Estimated order costs use the last recorded unit cost.</p>
      <ReportTable data={data.suggestions} keyExtractor={(row) => row.variantId} emptyMessage="No reorder suggestions in this view."
        columns={[
          { key: "product", header: "Product", render: (row) => <div>
            <Link className={links} to={`/inventory-intelligence/variants/${row.variantId}?locationId=${data.location.id}`}>{row.product}{row.variant ? ` · ${row.variant}` : ""}</Link>
            <p className="text-sm text-muted-foreground">{row.supplier ?? "Supplier unavailable"}</p>
          </div> },
          { key: "available", header: "Available / incoming", render: (row) => `${row.available} / ${row.incoming}` },
          { key: "forecast", header: "30-day demand", render: (row) => row.projectedDemand === null ? "Unavailable" : `${row.projectedDemand} · ${row.forecastConfidence ?? "unknown"}` },
          { key: "stockout", header: "Stockout", render: (row) => row.stockout?.timing === "current" ? "Current" : row.stockout?.date ?? "—" },
          { key: "qty", header: "Order suggestion", render: (row) => row.forecastQuantity === null ? row.reorderQuantity === null ? "—" : `${row.reorderQuantity} · reorder rule`
            : `${row.forecastQuantity}${row.orderBy ? ` by ${row.orderBy}` : ""}` },
          { key: "cost", header: "Estimated cost", render: (row) => row.estimatedCost === null ? "Unavailable" : `${currency} ${row.estimatedCost}` },
          { key: "action", header: "Budget", render: (row) => <Button variant="outline" size="sm" disabled={row.estimatedCost === null || Number(row.estimatedCost) <= 0}
            onClick={() => { if (row.estimatedCost) onEstimate(row.estimatedCost, row.product); }}>Use estimate</Button> },
        ]} />
      {data.reorderCount > data.suggestions.length && <p className="text-sm text-muted-foreground">Showing {data.suggestions.length} of {data.reorderCount}. Search to find another item.</p>}
    </>)}
  </CardContent></Card>;
}
