import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";

const signalLabels: Record<string, string> = {
  historical_reassignment: "Salesperson changed after checkout",
  repeated_attribution_changes: "At least three attribution changes",
  high_refund_share: "Refunds reached half the invoice total",
  many_commission_recipients: "Commission assigned to more than four people",
};

export function CommissionRiskQueue() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const permitted = hasPermission("audit.view") && hasPermission("commission.view");
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const queue = useQuery({ queryKey: ["commission-risk-queue", businessId, userId, from, to], enabled: permitted && open && !!from && !!to && from <= to,
    queryFn: async () => (await api.get<{ data: { entryId: number; saleId: number; invoiceNumber: string; signals: string[] }[] }>(
      "/commission/risk-queue", { params: { from, to } })).data.data });
  if (!permitted) return null;
  return <details className="rounded border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Commission investigation queue</summary>
    {open && <div className="mt-2 grid gap-2">
      <div className="flex flex-wrap gap-3">
        <label>From <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>To <input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
      </div>
      {queue.isError && <p role="alert">The review queue could not be loaded.</p>}
      {queue.data?.length === 0 && <p>No commission signals in this period.</p>}
      {queue.data?.map((row) => <details key={row.saleId} className="rounded border p-2">
        <summary>{row.invoiceNumber} · {row.signals.map((signal) => signalLabels[signal]).join(" · ")}</summary>
        <CommissionRisk entryId={row.entryId} />
      </details>)}
    </div>}
  </details>;
}

export function CommissionRisk({ entryId }: { entryId: number }) {
  const [open, setOpen] = useState(false);
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const permitted = hasPermission("audit.view");
  const risk = useQuery({
    queryKey: ["commission-risk", businessId, userId, entryId],
    enabled: open && permitted,
    queryFn: async () => (await api.get<{ data: { alerts: { id: number; status: string }[]; signals: string[] } }>(
      `/commission/entries/${entryId}/risk`,
    )).data.data,
  });
  if (!permitted) return null;
  return <div className="mt-1 grid gap-1">
    <Button size="sm" variant="ghost" onClick={() => setOpen(!open)} aria-expanded={open}>
      {open ? "Hide alerts" : "Review related alerts"}
    </Button>
    {open && <>
      {risk.isPending && <p role="status">Loading alerts…</p>}
      {risk.isError && <p role="alert">Related alerts could not be loaded.</p>}
      {risk.data?.alerts.length === 0 && risk.data.signals.length === 0 && <p>No review signals or open alerts for this sale.</p>}
      {risk.data?.signals.map((signal) => <p key={signal}>{signalLabels[signal]}</p>)}
      {risk.data?.alerts.map((alert) => <p key={alert.id}>Alert #{alert.id} · {alert.status.replaceAll("_", " ")}</p>)}
      <Link to="/loss-prevention/alerts" className="underline">Open Loss Prevention</Link>
    </>}
  </div>;
}
