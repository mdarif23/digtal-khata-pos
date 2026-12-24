import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getTransferPerformanceApi } from "./stockTransfers.api";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const hours = (value: number | null) => value === null ? "—" : `${value.toFixed(1)} h`;
const rate = (numerator: number, denominator: number) =>
  denominator ? `${(numerator / denominator * 100).toFixed(1)}%` : "—";

export function TransferPerformancePanel({ businessId }: { businessId: number | null }) {
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const report = useQuery({
    queryKey: ["transfer-performance", businessId, range],
    queryFn: () => getTransferPerformanceApi(range!.from, range!.to),
    enabled: range !== null,
    retry: false,
  });
  const to = new Date();
  const from = new Date(to.getTime() - 29 * 86_400_000);
  const dateValue = (date: Date) => date.toISOString().slice(0, 10);
  const data = report.data;
  const row = data?.summary;
  const money = new Intl.NumberFormat(undefined, { style: "currency", currency: data?.currency || "BDT" });
  const amount = (value: string | null) => value === null ? "—" : money.format(Number(value));
  return <details className="rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Transfer performance</summary>
    <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      setRange({ from: String(form.get("from")), to: String(form.get("to")) });
    }}>
      <label>From<Input name="from" type="date" required defaultValue={dateValue(from)} /></label>
      <label>Through<Input name="to" type="date" required defaultValue={dateValue(to)} /></label>
      <Button type="submit" disabled={report.isFetching}>Run report</Button>
    </form>
    {report.isFetching && <p role="status" className="mt-2">Loading transfer performance…</p>}
    {report.isError && <p role="alert" className="mt-2 text-destructive">{getErrorMessage(report.error)}</p>}
    {data && row && <>
      <dl className="my-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Transfers created", row.total], ["Completed", `${row.completed} · ${rate(row.completed, row.total - row.cancelled)}`],
          ["Cancelled", row.cancelled], ["Base units dispatched", number.format(row.shipped)],
          ["Base units accepted", number.format(row.received)], ["On-time deliveries", `${row.onTime}/${row.datedDeliveries} · ${rate(row.onTime, row.datedDeliveries)}`],
          ["Partially received", `${row.partialReceipts} · ${rate(row.partialReceipts, row.receivingTransfers)}`],
          ["Discrepancies", `${row.discrepant} · ${rate(row.discrepant, row.dispatched)}`],
          ["Written-off base units", `${number.format(row.lost)} · ${rate(row.lost, row.shipped)}`], ["Returned base units", number.format(row.returned)],
          ["Approval time", hours(row.approvalHours)], ["Picking time", hours(row.pickHours)],
          ["Dispatch time", hours(row.dispatchHours)], ["Transportation time", hours(row.transportHours)],
          ["Receiving time", hours(row.receivingHours)], ["Scheduled drafts completed", `${row.scheduledCompleted}/${row.scheduled}`],
          ...(data.canViewExpenses ? [
            ["Linked expense total", amount(row.booked)], ["Linked expenses paid", amount(row.paid)],
            ["Average cost per costed transfer", row.costedTransfers ? money.format(Number(row.booked) / row.costedTransfers) : "—"],
            ["Cost per costed base unit", row.costedUnits ? money.format(Number(row.booked) / row.costedUnits) : "—"],
          ] : []),
          ...(data.canViewCosts ? [["Recorded inventory value moved", amount(row.shippedValue)], ["Recorded inventory value lost", amount(row.lostValue)]] : []),
        ].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="font-medium">{value}</dd></div>)}
      </dl>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <caption className="caption-top pb-2 text-left font-medium">Routes</caption>
          <thead><tr className="border-b"><th className="p-2">Route</th><th className="p-2">Transfers</th><th className="p-2">Completed</th>
            <th className="p-2">Units accepted</th><th className="p-2">On time</th><th className="p-2">Discrepancies</th></tr></thead>
          <tbody>{data.routes.map((route) => <tr className="border-b" key={`${route.sourceId}:${route.destinationId}`}>
            <td className="p-2">{route.source} → {route.destination}</td><td className="p-2">{route.total}</td>
            <td className="p-2">{route.completed}</td><td className="p-2">{number.format(route.received)}</td>
            <td className="p-2">{rate(route.onTime, route.datedDeliveries)}</td><td className="p-2">{route.discrepant}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <details className="mt-3 text-muted-foreground">
        <summary className="cursor-pointer">Metric definitions</summary>
        <p>The report groups transfers by their creation date in {data.timezone} and includes activity recorded to date.
          Completion excludes cancelled transfers. On-time delivery requires a dated shipment with a fully accepted receipt.
          Partial receiving counts transfers with multiple receipts or a receipt and an open balance. Discrepancy rate uses dispatched transfers.
          Inventory loss rate uses dispatched base units. Averages use recorded
          timestamps. Receiving time runs from the first receipt to completion. Financial values use linked expenses and recorded shipment lots.</p>
      </details>
    </>}
  </details>;
}
