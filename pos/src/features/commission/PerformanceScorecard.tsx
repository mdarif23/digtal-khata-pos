import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import { getPerformanceApi } from "./commission.api";
import { CommissionDashboardCharts } from "./CommissionDashboardCharts";

export function PerformanceScorecard() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const isOwner = useSessionStore((state) => state.roleSlug === "owner");
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(today.slice(0, 7) + "-01");
  const [to, setTo] = useState(today);
  const [rankBy, setRankBy] = useState<"netSales" | "grossProfit" | "salesCount" | "">("");
  const valid = Boolean(from && to && from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86400000);
  const scorecard = useQuery({
    queryKey: ["commission-performance", businessId, userId, from, to], enabled: valid,
    queryFn: () => getPerformanceApi(from, to),
  });
  const rows = rankBy && scorecard.data ? [...scorecard.data].sort((left, right) => {
    if (left[rankBy] === null) return right[rankBy] === null ? 0 : 1;
    if (right[rankBy] === null) return -1;
    return Number(right[rankBy]) - Number(left[rankBy]);
  }) : scorecard.data;
  const review = (scorecard.data ?? []).filter((row) => row.grossProfit !== null
    && Number(row.commissionEarned) > 0 && Number(row.commissionEarned) > Number(row.grossProfit));
  return <section className="grid gap-3 rounded-md border p-4">
    <h2 className="font-medium">Employee sales performance</h2>
    <div className="flex flex-wrap gap-3">
      <div className="grid gap-1"><Label htmlFor="commission-report-from">From</Label>
        <Input type="date" id="commission-report-from" value={from} onChange={(event) => setFrom(event.target.value)} />
      </div>
      <div className="grid gap-1"><Label htmlFor="commission-report-to">To</Label>
        <Input type="date" id="commission-report-to" value={to} onChange={(event) => setTo(event.target.value)} />
      </div>
      <div className="grid gap-1"><Label htmlFor="commission-scorecard-sort">Rank employees by</Label>
        <select id="commission-scorecard-sort" value={rankBy} onChange={(event) => setRankBy(event.target.value as typeof rankBy)}
          className="rounded border bg-background p-2 text-sm">
          <option value="">Default order</option><option value="netSales">Net revenue</option>
          <option value="salesCount">Sales</option>
          {scorecard.data?.some((row) => row.grossProfit !== null) && <option value="grossProfit">Gross profit</option>}
        </select>
      </div>
    </div>
    {!valid && <p role="status">Select a date range of up to one year.</p>}
    {scorecard.isError && <p role="alert">Performance could not be loaded.</p>}
    {scorecard.data?.length === 0 && <p className="text-sm text-muted-foreground">No attributed sales in this period.</p>}
    {Boolean(scorecard.data?.length) && <div className="overflow-auto">
      <table className="w-full whitespace-nowrap text-sm">
        <thead className="text-left"><tr>
          {["Employee", "Sales", "Units", "Net revenue", "Average order", "Gross profit", "Gross margin", "Discounts", "Sales with refunds", "Commission", "Gross profit after commission"].map((label) =>
            <th className="p-2" key={label} scope="col">{label}</th>)}
        </tr></thead>
        <tbody>{rows?.map((row) => <tr key={row.userId} className="border-t">
          <th scope="row" className="p-2 text-left font-medium">{isOwner
            ? <Link className="underline" to={`/commissions/employees/${row.userId}?from=${from}&to=${to}`}>{row.userName}</Link>
            : row.userName}</th>
          <td className="p-2">{row.salesCount}</td>
          <td className="p-2">{row.units}</td>
          <td className="p-2">{formatCurrency(Number(row.netSales))}</td>
          <td className="p-2">{row.averageOrderValue === null ? "Unavailable" : formatCurrency(Number(row.averageOrderValue))}</td>
          <td className="p-2">{row.grossProfit === null ? "Unavailable" : formatCurrency(Number(row.grossProfit))}</td>
          <td className="p-2">{row.grossMarginPercent === null ? "Unavailable" : `${row.grossMarginPercent}%`}</td>
          <td className="p-2">{formatCurrency(Number(row.discounts))}</td>
          <td className="p-2">{row.refundedSales}</td>
          <td className="p-2">{formatCurrency(Number(row.commissionEarned))}</td>
          <td className="p-2">{row.profitAfterCommission === null ? "Unavailable" : formatCurrency(Number(row.profitAfterCommission))}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    <CommissionDashboardCharts from={from} to={to} enabled={valid} />
    {review.length > 0 && <details className="rounded border p-2 text-sm">
      <summary>Review incentive expense</summary>
      <p className="mt-2">{from} to {to}</p>
      <ul className="list-disc pl-5">{review.map((row) => <li key={row.userId}>
        {row.userName} earned {formatCurrency(Number(row.commissionEarned))} in commission against {formatCurrency(Number(row.grossProfit))} in measured gross profit. Review the rules applied and simulate a margin-based plan before scheduling a new plan.
      </li>)}</ul>
    </details>}
  </section>;
}
