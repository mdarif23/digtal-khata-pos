import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";

const views = {
  purchase_receiving: { label: "Purchase receiving discrepancies", permission: "purchases.view" },
  purchase_prices: { label: "Purchase price changes", permission: "purchases.view" },
  expense_duplicates: { label: "Potential duplicate expenses", permission: "expenses.view" },
  expense_register: { label: "Expense and drawer differences", permission: "expenses.view" },
  expense_documentation: { label: "Settled expenses missing documentation", permission: "expenses.view" },
  online_orders: { label: "Online orders needing review", permission: "orders.view" },
} as const;
type View = keyof typeof views;
const issues: Record<string, string> = {
  over_receival: "Received over order quantity", shortage: "Shortage", rejection: "Rejected goods", cancellation: "Cancelled quantity",
  matching_reference: "Matching amount and reference", matching_payee_and_title: "Matching amount, date, category, payee and title",
  drawer_amount_difference: "Cash payment differs from linked drawer movements",
  delivered_cod_balance: "Delivered COD order with recorded balance", failed_delivery: "Failed delivery",
  paid_awaiting_fulfillment: "Paid and awaiting fulfillment for more than 7 days",
  purchase_unit_price_change: "Base-unit cost differs from recent purchases from this supplier",
  settled_expense_missing_document: "Requires documentation under current policy",
  courier_return_uninspected: "Courier return received. Inspection needs to be recorded.",
};
type Row = {
  recordId: number; evidenceId: number | null; label: string; issue: string; recordedAt: string;
  quantity?: number; amount?: number; recordedAmount?: number; status?: string;
  expectedCollection?: number | null; recordedDue?: number | null;
  itemName?: string;
};

export function OperationalExceptions() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<View | null>(null);
  const [page, setPage] = useState(1);
  const businessId = useSessionStore((state) => state.businessId);
  const sessionVersion = useSessionStore((state) => state.version);
  const { hasPermission } = usePermissions();
  const available = (Object.keys(views) as View[]).filter((key) => hasPermission(views[key].permission));
  const view = selected && available.includes(selected) ? selected : available[0];
  const report = useQuery({
    queryKey: ["finance", "operational-exceptions", businessId, sessionVersion, view, page],
    enabled: open && businessId !== null && view !== undefined,
    queryFn: async ({ signal }) => (await api.get<{ rows: Row[]; hasNext: boolean }>("/finance/operational-exceptions", {
      params: { view, page }, signal,
    })).data,
  });

  if (!view) return null;
  return <details className="rounded-lg border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Operational exceptions</summary>
    {open && <>
      <select aria-label="Operational exception type" className="my-3 rounded-md border bg-background p-2 text-sm" value={view}
        onChange={(event) => { setSelected(event.target.value as View); setPage(1); }}>
        {available.map((value) => <option key={value} value={value}>{views[value].label}</option>)}
      </select>
      {report.isError ? <p role="alert">Unable to load operational exceptions.</p>
        : report.isPending ? <p role="status">Loading operational exceptions…</p>
        : report.data.rows.length === 0 ? <p>No records need review in this view.</p>
        : <Table>
          <TableHeader><TableRow><TableHead>Record</TableHead><TableHead>Evidence</TableHead><TableHead>Date</TableHead></TableRow></TableHeader>
          <TableBody>{report.data.rows.map((row) => <TableRow key={`${row.recordId}:${row.evidenceId}:${row.issue}`}>
            <TableCell>{view === "online_orders" ? <Link className="underline" to={`/online-orders/${row.recordId}`}>{row.label}</Link>
              : <>{row.label} <span className="text-muted-foreground">#{row.recordId}</span></>}
            </TableCell>
            <TableCell>
              <p>{issues[row.issue] ?? row.issue}</p>
              {row.itemName && <p>{row.itemName}</p>}
              <p className="text-xs text-muted-foreground">
                {row.quantity !== undefined && `${row.quantity} units · ${row.status}`}
                {row.amount !== undefined && formatCurrency(row.amount)}
                {view === "expense_duplicates" && ` · Compare with expense #${row.evidenceId}`}
                {row.recordedAmount !== undefined && ` · ${view === "purchase_prices" ? "Historical median" : "Drawer"} ${formatCurrency(row.recordedAmount)}`}
                {row.issue === "delivered_cod_balance" && row.expectedCollection != null && row.recordedDue != null &&
                  `Courier collection ${formatCurrency(row.expectedCollection)} · Recorded due ${formatCurrency(row.recordedDue)}`}
              </p>
            </TableCell>
            <TableCell>{view === "expense_duplicates" || view === "expense_documentation" ? row.recordedAt : formatDateTime(row.recordedAt)}</TableCell>
          </TableRow>)}</TableBody>
        </Table>}
      {(page > 1 || report.data?.hasNext) && <div className="mt-3 flex justify-end gap-2">
        <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <Button variant="outline" disabled={!report.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </>}
  </details>;
}
