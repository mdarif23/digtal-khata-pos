import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { usePermissions } from "@/hooks/usePermissions";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";

const views = { balances: "Stock ledger differences", physical_counts: "Physical count variances",
  write_offs: "Damage, expiry and loss", cycle_counts: "Scheduled counts due" };
type Row = { variantId: number; productName: string; sku: string | null; category: string | null; locationName: string } & (
  | { locationId: number; systemQuantity: number | null; batchQuantity: number; ledgerQuantity: number | null; reserved: number; serialQuantity: number | null }
  | { eventId: number; sessionId: number; recordedAt: string; expected: number; counted: number; variance: number; cost: number | null }
  | { movementId: number; recordedAt: string; quantity: number; reason: string; cost: number | null; approvalId: number | null }
  | { locationId: number; dueDate: string | null; lastCountedAt: string | null; intervalDays: number }
);

export function InventoryReconciliationPanel({ scopeKey, locationId, canViewCost }: {
  scopeKey: string; locationId: number | "all"; canViewCost: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { hasPermission } = usePermissions();
  const [view, setView] = useState<keyof typeof views>("balances");
  const [days, setDays] = useState(30);
  const [page, setPage] = useState(1);
  const report = useQuery({
    queryKey: ["inventory-health", "reconciliation", scopeKey, view, days, page],
    enabled: open,
    queryFn: async ({ signal }) => (await api.get<{ rows: Row[]; hasNext: boolean }>("/inventory-health/reconciliation", {
      params: { locationId, view, days, page }, signal,
    })).data,
  });
  const selectClass = "rounded-md border bg-background p-2 text-sm";
  return (
    <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">Inventory reconciliation</summary>
      {open && <>
        <div className="my-3 flex flex-wrap items-center gap-3">
          <Label htmlFor="inventory-reconciliation-view">Review</Label>
          <select id="inventory-reconciliation-view" className={selectClass} value={view}
            onChange={(event) => { setView(event.target.value as keyof typeof views); setPage(1); }}>
            {Object.entries(views).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          {(view === "physical_counts" || view === "write_offs") && <>
            <Label htmlFor="inventory-reconciliation-days">Lookback</Label>
            <select id="inventory-reconciliation-days" className={selectClass} value={days}
              onChange={(event) => { setDays(Number(event.target.value)); setPage(1); }}>
              {[7, 30, 90, 365].map((value) => <option key={value} value={value}>{value} days</option>)}
            </select>
          </>}
        </div>
        {report.isError ? <p role="alert">Unable to load inventory reconciliation.</p>
          : report.isPending ? <p role="status">Loading inventory reconciliation…</p>
          : report.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">{view === "cycle_counts" ? "No scheduled counts due." : "No discrepancies in this view."}</p>
          : <Table>
            <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Location</TableHead>
              <TableHead>{view === "cycle_counts" ? "Schedule" : "Evidence"}</TableHead>
              {canViewCost && (view === "physical_counts" || view === "write_offs") && <TableHead>Inventory cost</TableHead>}
            </TableRow></TableHeader>
            <TableBody>{report.data.rows.map((row) => (
              <TableRow key={"locationId" in row ? `${row.locationId}:${row.variantId}`
                : "eventId" in row ? `${row.eventId}:${row.variantId}` : row.movementId}>
                <TableCell>{row.productName}
                  <p className="text-xs text-muted-foreground">{[row.sku, row.category].filter(Boolean).join(" · ")}</p>
                </TableCell>
                <TableCell>{row.locationName}</TableCell>
                <TableCell>
                  {"systemQuantity" in row ? <>
                    System {row.systemQuantity ?? "—"} · Batches {row.batchQuantity} · Reserved {row.reserved}
                    {row.ledgerQuantity !== null && ` · Movement ledger ${row.ledgerQuantity}`}
                    {row.serialQuantity !== null && ` · Serials ${row.serialQuantity}`}
                  </> : "intervalDays" in row ? <>
                    <p>{row.dueDate ? `Due ${row.dueDate}` : "First count due"} · Every {row.intervalDays} days</p>
                    {hasPermission("inventory.adjust") && <Link className="text-sm text-primary underline"
                      to={`/stock-counts?variantId=${row.variantId}&locationId=${row.locationId}`}>Start count</Link>}
                  </> : <>
                    <p>{"expected" in row
                      ? `Expected ${row.expected} · Counted ${row.counted} · ${row.variance < 0 ? "Short" : "Over"} ${Math.abs(row.variance)}`
                      : `${row.quantity} removed · ${row.reason}${row.approvalId ? " · Approved" : ""}`}</p>
                    <p className="text-xs text-muted-foreground">{formatDateTime(row.recordedAt)}</p>
                  </>}
                </TableCell>
                {canViewCost && "cost" in row && <TableCell>{row.cost === null ? "—" : formatCurrency(row.cost)}</TableCell>}
              </TableRow>
            ))}</TableBody>
          </Table>}
        {(page > 1 || report.data?.hasNext) && <div className="mt-3 flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <Button type="button" variant="outline" disabled={!report.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
        </div>}
      </>}
    </details>
  );
}
