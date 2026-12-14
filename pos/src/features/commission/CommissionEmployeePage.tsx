import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import type { CommissionEntryRow } from "./commission.api";

type Profile = {
  employee: { name: string; status: string; jobTitle: string | null; employeeCode: string | null };
  locations: { id: number; name: string }[];
  rules: { id: number; name: string }[];
  performance: { netSales: string; grossProfit: string | null; commissionEarned: string } | null;
  ledger: {
    rows: CommissionEntryRow[];
    totals: { pending: number; estimated: number; approved: number; paid: number; reversed: number };
  };
  targets: { id: number; metric: string; periodStart: string; periodEnd: string; achievementPercent: number | null }[];
};

export function CommissionEmployeePage() {
  const { userId } = useParams();
  const [search] = useSearchParams();
  const businessId = useSessionStore((state) => state.businessId);
  const viewer = useSessionStore((state) => state.user?.id);
  const today = new Date().toISOString().slice(0, 10);
  const from = search.get("from") ?? `${today.slice(0, 7)}-01`;
  const to = search.get("to") ?? today;
  const profile = useQuery({
    queryKey: ["commission-employee", businessId, viewer, userId, from, to],
    queryFn: async () => (await api.get<{ data: Profile }>(`/commission/employees/${userId}/profile`, { params: { from, to } })).data.data,
  });
  const data = profile.data;
  return <main className="grid gap-4 p-4">
    <Link className="w-fit underline" to="/commissions">Back to commissions</Link>
    {profile.isPending && <p role="status">Loading employee profile…</p>}
    {profile.isError && <p role="alert">The employee commission profile could not be loaded.</p>}
    {data && <>
      <header>
        <h1 className="text-xl font-semibold">{data.employee.name}</h1>
        <p className="text-sm text-muted-foreground">{[data.employee.employeeCode, data.employee.jobTitle, data.employee.status].filter(Boolean).join(" · ")}</p>
        <p className="text-sm">{data.locations.map((location) => location.name).join(", ") || "No assigned locations"}</p>
      </header>
      <section className="rounded border p-4">
        <h2 className="font-medium">Sales performance</h2>
        <p className="mb-2 text-sm">{from} to {to}</p>
        {data.performance ? <dl className="grid gap-2 sm:grid-cols-3">
          <div><dt>Eligible net sales</dt><dd>{formatCurrency(Number(data.performance.netSales))}</dd></div>
          {data.performance.grossProfit !== null && <div><dt>Eligible gross profit</dt><dd>{formatCurrency(Number(data.performance.grossProfit))}</dd></div>}
          <div><dt>Commission earned on sales</dt><dd>{formatCurrency(Number(data.performance.commissionEarned))}</dd></div>
        </dl> : <p>No attributed sales in this period.</p>}
      </section>
      <section className="rounded border p-4">
        <h2 className="font-medium">Assigned commission rules</h2>
        {data.rules.length ? <ul className="list-disc pl-5">{data.rules.map((rule) => <li key={rule.id}>{rule.name}</li>)}</ul>
          : <p>No active rules assigned directly to this employee.</p>}
      </section>
      <section className="rounded border p-4">
        <h2 className="font-medium">Sales targets</h2>
        {data.targets.length ? <ul className="list-disc pl-5">{data.targets.map((target) => <li key={target.id}>
          {target.metric.replaceAll("_", " ")} · {target.periodStart} to {target.periodEnd} · {target.achievementPercent === null
            ? "Unavailable" : `${target.achievementPercent}% achieved`}
        </li>)}</ul> : <p>No assigned targets.</p>}
      </section>
      <section className="grid gap-3 rounded border p-4">
        <h2 className="font-medium">Commission ledger balances</h2>
        <dl className="grid gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {[
            ["Estimated", data.ledger.totals.estimated], ["Pending approval", data.ledger.totals.pending],
            ["Approved unpaid", data.ledger.totals.approved], ["Paid", data.ledger.totals.paid], ["Adjustments", data.ledger.totals.reversed],
          ].map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{formatCurrency(Number(amount))}</dd></div>)}
        </dl>
        <h3 className="text-sm font-medium">Latest ledger entries</h3>
        {data.ledger.rows.map((entry) => <details key={entry.id} className="rounded border p-2 text-sm">
          <summary>{entry.ruleName} · {entry.status} · {formatCurrency(entry.amount)}</summary>
          <dl className="mt-2 grid gap-2 sm:grid-cols-3">
            <div><dt>Source sale</dt><dd>#{entry.saleId}</dd></div>
            <div><dt>Calculation</dt><dd>{entry.calcMethod.replaceAll("_", " ")} · {entry.rate}</dd></div>
            {entry.baseAmount !== null && <div><dt>Calculation basis</dt><dd>{formatCurrency(Number(entry.baseAmount))}</dd></div>}
            {entry.shareBps != null && <div><dt>Allocation</dt><dd>{entry.shareBps / 100}%</dd></div>}
            {entry.refundId != null && <div><dt>Refund</dt><dd>#{entry.refundId}</dd></div>}
            {entry.originalEntryId != null && <div><dt>Original entry</dt><dd>#{entry.originalEntryId}</dd></div>}
          </dl>
        </details>)}
        {!data.ledger.rows.length && <p>No commission entries.</p>}
      </section>
    </>}
  </main>;
}
