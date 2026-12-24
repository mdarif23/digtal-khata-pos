import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api, { getActiveBusinessId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";

const kinds = {
  duplicate_reference: "Similar entered references",
  duplicate_capture: "Repeated verified captures",
  capture_mismatch: "Capture and payment differences",
  settlement_exception: "Settlement exceptions",
};

type Row =
  | { method?: string; provider?: string; reference: string; lastSeen: string; count: number; saleIds: number[] }
  | { intentId: number; saleId: number; provider: string; expected: number; recorded: number | null; capturedAt: string; issue: string }
  | { lineId: number; payoutId: number; saleId: number | null; provider: string; status: string; grossPoisha: number; feePoisha: number; localPoisha: number | null; updatedAt: string };

export function PaymentDiscrepancies() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<keyof typeof kinds>("duplicate_reference");
  const [page, setPage] = useState(1);
  const report = useQuery({
    queryKey: ["finance", "payment-discrepancies", getActiveBusinessId(), kind, page],
    queryFn: async ({ signal }) => (await api.get<{ rows: Row[]; hasNext: boolean }>("/finance/payment-discrepancies", {
      params: { kind, page }, signal,
    })).data,
    enabled: open,
  });

  return (
    <details className="rounded-lg border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">Payment discrepancies</summary>
      <div className="my-3 flex flex-wrap items-center gap-3">
        <Label htmlFor="payment-discrepancy-kind">Discrepancy type</Label>
        <select id="payment-discrepancy-kind" className="rounded-md border bg-background p-2 text-sm"
          value={kind} onChange={(event) => { setKind(event.target.value as keyof typeof kinds); setPage(1); }}>
          {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <span className="text-sm text-muted-foreground">Last 30 days</span>
      </div>
      {open && (report.isError ? <p role="alert">Unable to load payment discrepancies.</p>
        : report.isPending ? <p role="status">Loading payment discrepancies…</p>
        : report.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">No discrepancies for this view.</p>
        : (
          <Table>
            <TableHeader><TableRow><TableHead>Record</TableHead><TableHead>Evidence</TableHead><TableHead>Last activity</TableHead></TableRow></TableHeader>
            <TableBody>{report.data.rows.map((row) => {
              if ("reference" in row) {
                return <TableRow key={`${row.method ?? row.provider}:${row.reference}`}>
                  <TableCell>{row.reference} <span className="text-muted-foreground">{row.method ?? row.provider}</span></TableCell>
                  <TableCell>{row.count} records · Sales {row.saleIds.join(", ")}</TableCell>
                  <TableCell>{formatDateTime(row.lastSeen)}</TableCell>
                </TableRow>;
              }
              if ("intentId" in row) {
                return <TableRow key={row.intentId}>
                  <TableCell>Sale #{row.saleId} · Intent #{row.intentId}</TableCell>
                  <TableCell className="space-y-1">
                    <p className="capitalize">{row.issue.replaceAll("_", " ")}</p>
                    <p className="text-xs text-muted-foreground">Verified {formatCurrency(row.expected)} · Recorded {row.recorded === null ? "—" : formatCurrency(row.recorded)}</p>
                  </TableCell>
                  <TableCell>{formatDateTime(row.capturedAt)}</TableCell>
                </TableRow>;
              }
              return <TableRow key={row.lineId}>
                <TableCell>{row.provider} payout #{row.payoutId} · Line #{row.lineId}</TableCell>
                <TableCell className="space-y-1">
                  <p className="capitalize">{row.status.replaceAll("_", " ")}</p>
                  <p className="text-xs text-muted-foreground">
                    Gross {formatCurrency(row.grossPoisha / 100)} · Fee {formatCurrency(row.feePoisha / 100)}
                    {row.localPoisha !== null && ` · Local ${formatCurrency(row.localPoisha / 100)}`}
                  </p>
                </TableCell>
                <TableCell>{formatDateTime(row.updatedAt)}</TableCell>
              </TableRow>;
            })}</TableBody>
          </Table>
        ))}
      {(page > 1 || report.data?.hasNext) && <div className="mt-3 flex justify-end gap-2">
        <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <Button variant="outline" disabled={!report.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </details>
  );
}
