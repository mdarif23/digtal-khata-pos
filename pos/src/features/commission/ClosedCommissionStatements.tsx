import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

type ClosedPeriod = { startOn: string; endOn: string | null };
type Statement = ClosedPeriod & { reference: string; business: { name: string; currency: string };
  balances?: { salesperson: string; opening: string; closing: string }[];
  rows: { id: number; saleId: number; salesperson: string; rule: string; status: string; earned: string; recognized: string; standalonePaid: string; payrollAllocated: string }[] };

export function ClosedCommissionStatements() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const base = "/commission/me/closed-periods";
  const periods = useQuery({ queryKey: ["closed-commission-periods", businessId, userId],
    queryFn: async () => (await api.get<{ data: ClosedPeriod[] }>(base)).data.data });
  const preview = useQuery({ queryKey: ["closed-commission-preview", businessId, userId, selected], enabled: selected !== "",
    queryFn: async () => (await api.get<{ data: Statement }>(`${base}/${selected}/statement`)).data.data });

  async function download() {
    setBusy(true);
    setDownloadError(false);
    try {
      const { data } = await api.get<Blob>(`${base}/${selected}/statement`, { params: { format: "pdf" }, responseType: "blob" });
      const url = URL.createObjectURL(data);
      const link = document.createElement("a");
      link.href = url;
      link.download = `commission-${selected}.pdf`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setDownloadError(true);
    } finally {
      setBusy(false);
    }
  }

  if (!periods.data?.length) return null;
  return <section className="grid gap-2 rounded border p-3">
    <style>{`@media print { body * { visibility:hidden } #closed-commission-preview, #closed-commission-preview * { visibility:visible } #closed-commission-preview { position:absolute; inset:0; overflow:visible } }`}</style>
    <Label htmlFor="closed-commission-period">Closed commission statement</Label>
    <select id="closed-commission-period" value={selected} className="rounded border bg-background p-2"
      onChange={(event) => { setSelected(event.target.value); setDownloadError(false); }}>
      <option value="">Choose a period</option>
      {periods.data.map((period) => <option key={period.startOn} value={period.startOn}>{period.startOn} to {period.endOn ?? period.startOn}</option>)}
    </select>
    {preview.isError && <p role="alert">The statement could not be loaded.</p>}
    {preview.data && <>
      <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => window.print()}>Print</Button>
        <Button size="sm" variant="outline" onClick={() => void download()} disabled={busy}>Download PDF</Button></div>
      {downloadError && <p role="alert">The PDF could not be downloaded.</p>}
      <div id="closed-commission-preview" className="overflow-auto">
        <h2 className="font-medium">{preview.data.business.name} · {preview.data.rows[0]?.salesperson ?? preview.data.balances?.[0]?.salesperson}</h2>
        <p>{preview.data.reference} · {preview.data.business.currency}</p>
        {preview.data.balances?.map((balance) => <dl key={balance.salesperson} className="my-2 flex flex-wrap gap-4 text-sm">
          <div><dt>Opening commission payable</dt><dd>{balance.opening}</dd></div>
          <div><dt>Closing commission payable</dt><dd>{balance.closing}</dd></div>
        </dl>)}
        <table className="w-full text-sm"><thead><tr>{["Entry", "Sale", "Plan", "Status", "Earning or adjustment", "Approved", "Standalone paid", "Payroll allocated"]
          .map((header) => <th className="p-2 text-left" key={header}>{header}</th>)}</tr></thead>
          <tbody>{preview.data.rows.map((row) => <tr key={row.id} className="border-t">
            {[row.id, row.saleId, row.rule, row.status, row.earned, row.recognized, row.standalonePaid, row.payrollAllocated]
              .map((cell, index) => <td className="p-2" key={index}>{cell}</td>)}
          </tr>)}</tbody></table>
      </div>
    </>}
  </section>;
}
