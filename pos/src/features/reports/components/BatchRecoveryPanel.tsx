import { useQuery } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import api from "@/api/axios";
import { healthMoney } from "@/features/inventory-health/inventoryHealth.presentation";
import { formatQty } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Report = {
  currency: string; today: string;
  months: {month:string;disposal:number;credit:number;profit:number;revenue:number;reduction:number;units:number;mismatch:boolean}[];
  suppliers: {supplier_id:number;supplier:string;batches:number;measured:number;days:number|null;disposal:number;credit:number}[];
  claims: {id:number;batch:string;due:string;supplier:string;remaining:number}[];
};
export function BatchRecoveryPanel({ locationId, open }: {locationId: number | undefined; open:(id:number)=>void}) {
  const version = useSessionStore(s=>s.version);
  const report = useQuery({
    queryKey:["batch-recovery",version,locationId],
    queryFn:async ({signal})=>(await api.get<{data:Report}>("/inventory/batch-recovery",{params:{locationId},signal})).data.data,
  });
  if (report.error) return <p role="alert">{getErrorMessage(report.error)}</p>;
  if (!report.data) return <p role="status">Loading recovery…</p>;
  const {today,currency,months,suppliers,claims} = report.data;
  const amount = (n:number)=>healthMoney(String(n),currency);
  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm" aria-label="Recovery and claims">
    <div className="flex flex-wrap justify-between gap-2">
      <h2 className="font-semibold">Recovery and claims · {today}</h2>
      <Button size="sm" variant="outline" disabled={report.isFetching} onClick={()=>void report.refetch()}>Refresh recovery</Button>
    </div>
    <p>Follows the location selector only. Open a claim to review the supplier return.</p>
    <h3 className="font-semibold">Outstanding claims · {claims.length}</h3>
    {claims.map(c=><button key={c.id} className="block w-full rounded-md border p-2 text-left hover:bg-muted" onClick={()=>open(c.id)}>
      <span className={c.due<=today ? "font-semibold text-destructive":""}>{c.due<today?"Overdue":c.due===today?"Due today":"Due"} · {c.due}</span>
      {" · "+c.supplier+" · "}<span className="underline">{c.batch}</span> · {formatQty(c.remaining)} {c.remaining===1?"unit":"units"}
    </button>)}
    <h3 className="font-semibold">Monthly results · last 12 months</h3>
    <p className="text-xs text-muted-foreground">Active months only. Refunds revise the original sale month. Profit is net sales less carrying cost. Write-offs include all causes.</p>
    {months.some(m=>m.mismatch) && <p role="alert" className="font-medium text-destructive">A supplier credit differs from the return or ledger. Reconcile before relying on these figures.</p>}
    {!months.length ? <p>No recorded activity.</p> : <Table>
      <TableHeader><TableRow>{["Month","Write-offs","Supplier credits","Offer units","Net offer sales","Price reduction","Gross profit","Margin"].map(h=><TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader>
      <TableBody>{months.map(m=><TableRow key={m.month}><TableCell>{m.month}</TableCell>
        <TableCell>{amount(m.disposal)}</TableCell><TableCell>{amount(m.credit)}{m.mismatch && " · Check"}</TableCell>
        <TableCell>{formatQty(m.units)}</TableCell><TableCell>{amount(m.revenue)}</TableCell>
        <TableCell>{amount(m.reduction)}</TableCell><TableCell>{amount(m.profit)}</TableCell>
        <TableCell>{m.revenue ? (100*m.profit/m.revenue).toFixed(1)+"%" : "—"}</TableCell>
      </TableRow>)}</TableBody>
    </Table>}
    <h3 className="font-semibold">Supplier comparison · all linked batches</h3>
    <p className="text-xs text-muted-foreground">Mean shelf life at receipt uses one observation per batch with both dates. Credits include recorded allocations since tracking began.</p>
    {!suppliers.length ? <p>No linked supplier receipts.</p> : <Table>
      <TableHeader><TableRow>{["Supplier","Dated / linked","Mean days","Write-offs","Credits"].map(h=><TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader>
      <TableBody>{suppliers.map(s=><TableRow key={s.supplier_id}>
        <TableCell>{s.supplier}</TableCell><TableCell>{s.measured} / {s.batches}</TableCell><TableCell>{s.days ?? "—"}</TableCell>
        <TableCell>{amount(s.disposal)}</TableCell><TableCell>{amount(s.credit)}</TableCell>
      </TableRow>)}</TableBody>
    </Table>}
  </section>;
}
