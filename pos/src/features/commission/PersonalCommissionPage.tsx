import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { CommissionDisputes } from "./CommissionDisputes";
import { CommissionLeaderboard } from "./CommissionLeaderboard";
import { ClosedCommissionStatements } from "./ClosedCommissionStatements";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import { displayTargetAmount, downloadMyCommission, getMyCommission, getMyPerformance, getMyTargets, targetMetricLabels } from "./commission.api";

const eligibilityLabels = { collection: "When a customer due is collected", paid_at_checkout: "On a sale paid in full at checkout",
  full_payment: "When the invoice is paid in full", installments: "Proportionally as invoice payments arrive", sale: "At the sale" } as const;
type PersonalPolicy = { id: number; name: string; calcMethod: string; rate: number; effectiveOn: string | null; startsOn: string | null;
  endsOn: string | null; scopeLimited: boolean; eligibility: keyof typeof eligibilityLabels;
  requiresDelivery: boolean; stacks: boolean; maxAmount: number | null; monthlyLimit: number | null };

export function PersonalCommissionPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const [offset, setOffset] = useState(0);
  const to = new Date().toISOString().slice(0, 10);
  const from = to.slice(0, 7) + "-01";
  const weekStart = new Date(Date.parse(to) - ((new Date(to).getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
  const [salesPeriod, setSalesPeriod] = useState<"today" | "week" | "month">("month");
  const salesStart = salesPeriod === "today" ? to : salesPeriod === "week" ? weekStart : from;
  const commission = useQuery({ queryKey: ["personal-commission", businessId, userId, offset], queryFn: () => getMyCommission(offset) });
  const targets = useQuery({ queryKey: ["personal-targets", businessId, userId], queryFn: getMyTargets });
  const policies = useQuery({ queryKey: ["personal-commission-policies", businessId, userId],
    queryFn: async () => (await api.get<{ data: PersonalPolicy[] }>("/commission/me/policies")).data.data });
  const performance = useQuery({ queryKey: ["personal-performance", businessId, userId, salesStart, to], queryFn: () => getMyPerformance(salesStart, to) });
  const totals = commission.data?.totals;

  return <main className="mx-auto grid max-w-5xl gap-6 p-4 lg:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-xl font-semibold">My commission</h1>
      <Button variant="outline" disabled={!commission.data?.rows.length} onClick={() => {
        void downloadMyCommission(offset).catch(() => toast.add({ title: "Unable to download the statement.", type: "error" }));
      }}>Download statement</Button>
    </header>
    {commission.isPending && <p role="status">Loading your commission statement…</p>}
    {commission.isError && <p role="alert">Your commission statement could not be loaded.</p>}
    {totals && <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {Object.entries({ Estimated: totals.estimated, Pending: totals.pending, Payable: totals.approved, Paid: totals.paid, Adjustments: totals.reversed })
        .map(([label, value]) => <div key={label} className="rounded-lg border p-4">
          <dt className="text-sm text-muted-foreground">{label}</dt><dd className="mt-1 font-semibold">{formatCurrency(value)}</dd>
        </div>)}
    </dl>}
    <section className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">My sales</h2>
        <select aria-label="My sales period" className="rounded border bg-background p-2 text-sm" value={salesPeriod}
          onChange={(event) => setSalesPeriod(event.target.value as typeof salesPeriod)}>
          <option value="today">Today</option><option value="week">This week</option><option value="month">This month</option>
        </select>
      </div>
      {performance.isError && <p role="alert">Sales performance is unavailable.</p>}
      {performance.data?.length === 0 && <p className="text-sm text-muted-foreground">No attributed sales in this period.</p>}
      {performance.data?.map((row) => <p key={row.userId}>{formatCurrency(Number(row.netSales))} across {row.salesCount} sales · {row.units} units</p>)}
    </section>
    <section className="grid gap-2">
      <h2 className="font-medium">Current commission policies</h2>
      {policies.isError && <p role="alert">Your commission policies could not be loaded.</p>}
      {policies.data?.length === 0 && <p className="text-sm text-muted-foreground">No active commission rules apply to you.</p>}
      {policies.data?.map((policy) => <details key={policy.id} className="rounded border p-3 text-sm">
        <summary>{policy.name} · {policy.calcMethod.startsWith("fixed_") ? formatCurrency(policy.rate) : `${policy.rate}%`}</summary>
        <dl className="mt-2 grid gap-2 sm:grid-cols-2">
          <div><dt>Calculation</dt><dd>{policy.calcMethod.replaceAll("_", " ")}</dd></div>
          <div><dt>When you earn</dt><dd>{eligibilityLabels[policy.eligibility]}{policy.requiresDelivery && ", after online delivery or pickup"}</dd></div>
          {(policy.startsOn || policy.effectiveOn) && <div><dt>Effective from</dt><dd>{policy.startsOn && policy.effectiveOn
            ? [policy.startsOn, policy.effectiveOn].sort().at(-1) : policy.startsOn ?? policy.effectiveOn}</dd></div>}
          {policy.endsOn && <div><dt>Effective through</dt><dd>{policy.endsOn}</dd></div>}
          {policy.maxAmount !== null && <div><dt>Maximum per earning</dt><dd>{formatCurrency(policy.maxAmount)}</dd></div>}
          {policy.monthlyLimit !== null && <div><dt>Monthly limit</dt><dd>{formatCurrency(policy.monthlyLimit)}</dd></div>}
        </dl>
        {policy.scopeLimited && <p className="mt-2">Applies to selected sales.</p>}
        {policy.stacks && <p>Can earn alongside other eligible rules.</p>}
      </details>)}
    </section>
    <section className="grid gap-2">
      <h2 className="font-medium">Targets</h2>
      {targets.isError && <p role="alert">Your targets could not be loaded.</p>}
      {targets.data?.length === 0 && <p className="text-sm text-muted-foreground">No targets assigned.</p>}
      {targets.data?.map((target) => <div key={target.id ?? target.periodStart + target.periodEnd} className="rounded-md border p-3 text-sm">
        <p>{targetMetricLabels[target.metric]} · {target.periodStart} to {target.periodEnd}</p>
        <p>{displayTargetAmount(target.metric, target.actualAmount)} of {displayTargetAmount(target.metric, target.targetAmount)}
          {target.achievementPercent !== null ? ` · ${target.achievementPercent}%` : ""}</p>
        {target.remainingAmount !== null && <p>{displayTargetAmount(target.metric, target.remainingAmount)} remaining · {target.remainingDays} days</p>}
      </div>)}
    </section>
    <section className="grid gap-2">
      <h2 className="font-medium">Commission statement</h2>
      {commission.data?.rows.length === 0 && <p className="text-sm text-muted-foreground">No entries on this page.</p>}
      <div className="grid gap-2">
        {commission.data?.rows.map((entry) => <details className="rounded-md border p-3 text-sm" key={entry.id}>
          <summary>{entry.ruleName} · Sale #{entry.saleId} · {formatCurrency(entry.amount)} · {entry.status}</summary>
          <p className="mt-2">{entry.calcMethod.replaceAll("_", " ")} · Rate {entry.rate}</p>
          {entry.reviewHeld && <p>Held for review</p>}
          {entry.shareBps != null && <p>Attribution {entry.shareBps / 100}%</p>}
          {entry.reason && <p>{entry.reason}</p>}
          <p>Settled {formatCurrency(Number(entry.settled))} · Payable {formatCurrency(Number(entry.outstanding))}</p>
        </details>)}
      </div>
      <div className="flex gap-2">
        <Button variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</Button>
        <Button variant="outline" disabled={(commission.data?.rows.length ?? 0) < 50} onClick={() => setOffset(offset + 50)}>Next</Button>
      </div>
    </section>
    <CommissionDisputes personal entries={commission.data?.rows ?? []} />
    <ClosedCommissionStatements />
    <CommissionLeaderboard />
  </main>;
}
