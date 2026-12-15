import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { intelligenceError, intelligencePost, money, percent, useIntelligence } from "./customerIntelligence.api";

const sources = {
  physical_store: "Physical store", website: "Website", facebook: "Facebook", google: "Google",
  referral: "Referral", organic_search: "Organic search", direct: "Direct", marketplace: "Marketplace",
  salesperson: "Salesperson", other: "Other verified source", unknown: "Unknown",
};
const verifiedSources = Object.entries(sources).filter(([key]) => key !== "unknown");
const field = "h-9 rounded-md border bg-background px-2 text-sm";
type Acquisition = {
  month: string;
  rows: { source: keyof typeof sources; customers: number; returning: number; firstSales: number; firstProfit: number | null;
    observedSales: number; spend: number | null; acquisitionCost: number | null }[];
  referrals: { recorded: number; qualified: number; returned: number; repeated: number; sales: number };
};

export function AcquisitionReport({ currency, canWrite }: { currency?: string | undefined; canWrite: boolean }) {
  const [month, setMonth] = useState("");
  const [open, setOpen] = useState(false);
  const report = useIntelligence<Acquisition>("/acquisition", month ? { month } : undefined, open);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (input: object) => intelligencePost("/acquisition/spend", input),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    save.mutate({ month: input.get("month"), source: input.get("source"), evidence: input.get("evidence"),
      amountMinor: Math.round(Number(input.get("spend")) * 100) });
  }
  return <section className="space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-semibold">Acquisition and referrals</h2>
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">Acquisition month<Input type="month" value={month || report.data?.month || ""} onChange={(e) => setMonth(e.target.value)} /></label>
      <Button variant="outline" onClick={() => setOpen(!open)}>{open ? "Hide report" : "View acquisition report"}</Button>
    </div>
    {open && report.isPending && <p role="status">Loading acquisition report…</p>}
    {open && report.error && <p role="alert" className="text-sm text-destructive">{intelligenceError(report.error)}</p>}
    {open && report.data && <>
      <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm">
        <thead><tr>{["Source", "Acquired", "Repeat rate", "First-purchase sales", "First-purchase profit", "Observed sales", "Verified spend", "Cost per acquisition"].map((item) => <th className="p-2" key={item}>{item}</th>)}</tr></thead>
        <tbody className="divide-y">{report.data.rows.map((row) => <tr key={row.source}><th className="p-2">{sources[row.source]}</th>
          <td className="p-2">{row.customers}</td><td className="p-2">{percent(row.customers ? row.returning / row.customers : null)}</td>
          {[row.firstSales, row.firstProfit, row.observedSales, row.spend, row.acquisitionCost].map((amount, index) => <td className="p-2" key={index}>{money(amount, currency)}</td>)}
        </tr>)}</tbody>
      </table></div>
      {!report.data.rows.length && <p className="text-sm">No attributed acquisition activity in this period.</p>}
      <p className="text-sm text-muted-foreground">Cost per acquisition uses verified spending and first purchases in a closed month at this location.</p>
      <p className="text-sm">{report.data.referrals.qualified} qualified of {report.data.referrals.recorded} recorded referrals · {report.data.referrals.repeated} repeat customers · {money(report.data.referrals.sales, currency)} associated sales</p>
      {canWrite && <form onSubmit={submit} key={report.data.month} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">Spend month<Input type="month" name="month" defaultValue={report.data.month} required /></label>
        <label className="grid gap-1 text-sm">Source<select name="source" className={field}>{verifiedSources.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label className="grid gap-1 text-sm">Verified monthly spend<Input name="spend" type="number" min="0" max="100000000" step="0.01" required /></label>
        <label className="grid gap-1 text-sm">Ledger or invoice reference<Input name="evidence" minLength={3} maxLength={240} required /></label>
        <Button type="submit" disabled={save.isPending}>Save verified spend</Button>
      </form>}
      {save.isSuccess && <p role="status" className="text-sm">Acquisition spend saved.</p>}
      {save.error && <p role="alert" className="text-sm text-destructive">{intelligenceError(save.error)}</p>}
    </>}
  </section>;
}

export function AcquisitionEvidence({ customerId }: { customerId: number }) {
  const [source, setSource] = useState("physical_store");
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (input: object) => intelligencePost("/acquisition", { customerId, ...input }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  const code = useMutation({ mutationFn: () => intelligencePost<{ code: string }>("/referrals/" + customerId + "/code") });

  return <section className="space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-semibold">Acquisition evidence</h2>
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      save.mutate({ source, evidence: input.get("evidence"), ...(source === "referral" ? {
        code: input.get("referral"), minimumMinor: Math.round(Number(input.get("minimum")) * 100), returnDays: Number(input.get("returnDays")),
      } : {}) });
    }}>
      <label className="grid gap-1 text-sm">Verified source<select className={field} value={source} onChange={(e) => setSource(e.target.value)}>
        {verifiedSources.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className="grid gap-1 text-sm">Evidence reference<Input name="evidence" minLength={3} maxLength={240} required /></label>
      {source === "referral" && <>
        <label className="grid gap-1 text-sm">Referrer's code<Input name="referral" required /></label>
        <label className="grid gap-1 text-sm">Minimum first purchase<Input name="minimum" type="number" min="0.01" step="0.01" required /></label>
        <label className="grid gap-1 text-sm">Return window (days)<Input name="returnDays" type="number" min={1} max={120} defaultValue={30} required /></label>
      </>}
      <Button type="submit" disabled={save.isPending || save.isSuccess}>Record acquisition source</Button>
    </form>
    {save.isSuccess && <p role="status" className="text-sm">Acquisition evidence recorded.</p>}
    <Button variant="outline" disabled={code.isPending} onClick={() => code.mutate()}>Show this customer's referral code</Button>
    {code.data && <p role="status" className="break-all text-sm">{code.data.code}</p>}
    {(save.error || code.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(save.error ?? code.error)}</p>}
  </section>;
}
