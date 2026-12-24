import { recoveryScenario } from "./batchDecisions";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatQty } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";

interface Review {
  list: number; today: string; until: string | null; usable: number;
  suggestion: { price: number; percent: number; days: number } | null;
  offers: { id: number; starts: string; ends: string; price: number; units: number | null; state: string; reason: string;
    marginPercent: number | null; retainedPercent: number | null;
    recovery: { revenue: number; reduction: number; profit: number } | null }[];
}

function RecoveryEstimate({ recovery }: { recovery: NonNullable<Review["offers"][number]["recovery"]> }) {
  const [share,setShare] = useState(0);
  const result = recoveryScenario(recovery.revenue,recovery.profit,recovery.reduction,share);
  return <details className="rounded border p-2">
    <summary className="cursor-pointer py-1">Estimate avoided loss</summary>
    <p>Without this offer, what share of retained units would have expired? Assume the rest sold at regular price and expired units had no salvage value.</p>
    <label className="block py-2">Assumed expiry share · {share}%
      <input className="block w-full" type="range" min={0} max={100} step={1} value={share}
        aria-valuetext={share+" percent"} onChange={e=>setShare(e.target.valueAsNumber)}/>
    </label>
    <output className="block font-medium">Estimated write-off avoided {formatCurrency(result.avoidedWriteOff)}
      {" · "}Net benefit after discount {formatCurrency(result.incremental)}</output>
    {result.breakEven !== null && <p>Break-even expiry share {result.breakEven.toFixed(1)}%</p>}
    <p className="text-xs text-muted-foreground">Scenario only. Net benefit already accounts for avoided write-offs. No journal entry is created.</p>
  </details>;
}

export function BatchMarkdownPanel({ batchId, locationId }: { batchId: number; locationId: number | undefined }) {
  const { hasPermission } = usePermissions();
  const business = useSessionStore((s) => s.businessId);
  const user = useSessionStore((s) => s.user);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/inventory/batches/${batchId}/markdowns`;
  const sessionVersion = useSessionStore((s) => s.version);
  const review = useQuery({
    queryKey: ["batch-markdowns", sessionVersion, business, user?.id, locationId, batchId],
    enabled: open && hasPermission("pricing.view"),
    queryFn: async ({ signal }) => (await api.get<{ data: Review }>(path, { params: { locationId }, signal })).data.data,
  });
  if (!hasPermission("pricing.view")) return null;
  async function submit(payload: object) {
    setBusy(true);
    setError("");
    try {
      await api.post(path, payload, { params: { locationId } });
      await review.refetch();
    } catch (e) { setError(getErrorMessage(e)); } finally { setBusy(false); }
  }
  const data = review.data;
  return <details className="rounded-lg border p-3 text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">Batch offers and recovery</summary>
    {review.isFetching && <p>Checking offers…</p>}
    {(review.error || error) && <p className="text-destructive" role="alert">{error || getErrorMessage(review.error)}</p>}
    {data && <div className="mt-3 space-y-3">
      <p>Regular price {formatCurrency(data.list)} · {formatQty(data.usable)} units outside quality holds</p>
      {data.suggestion && <p className="rounded-md bg-muted p-2">With {data.suggestion.days} days to expiry, review a {data.suggestion.percent}% reduction to {formatCurrency(data.suggestion.price)}.
        This starting price uses shelf life. Check local demand and supplier terms before approval.</p>}
      {data.offers.map((offer) => <section className="space-y-1 rounded-md border p-3" key={offer.id}>
        <p className="font-medium">{formatCurrency(offer.price)} · {offer.state === "approved"
          ? offer.ends < data.today ? "Ended" : offer.starts > data.today ? "Scheduled" : "Approved"
          : offer.state}</p>
        <p>{offer.starts} – {offer.ends}</p><p className="break-words">{offer.reason}</p>
        {offer.recovery && offer.units !== null && <p>{formatQty(offer.units)} sold · Net sales {formatCurrency(offer.recovery.revenue)}
          {" · "}Price reduction {formatCurrency(offer.recovery.reduction)} · Gross profit {formatCurrency(offer.recovery.profit)}</p>}
        {offer.recovery && !!offer.units && <RecoveryEstimate recovery={offer.recovery}/>}
        {offer.marginPercent != null && <p className="text-xs text-muted-foreground">Gross margin {offer.marginPercent}%</p>}
        {offer.retainedPercent != null && <p className="text-xs text-muted-foreground">{offer.retainedPercent}% of discounted units retained after refunds</p>}
        {hasPermission("pricing.manage") && <div className="flex flex-wrap gap-2">
          {offer.state === "pending" && <>
            <Button type="button" size="sm" disabled={busy} onClick={() => submit({ action: "approve", id: offer.id })}>Approve offer</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => submit({ action: "reject", id: offer.id })}>Reject</Button>
          </>}
          {offer.state === "approved" && offer.ends >= data.today &&
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => submit({ action: "cancel", id: offer.id })}>Cancel offer</Button>}
        </div>}
      </section>)}
      {data.offers.length > 0 && <p className="text-xs text-muted-foreground">Recovery covers retained units on completed sales. Partial refunds reduce net sales in proportion to units returned. Avoided losses are unverified.</p>}
      {hasPermission("pricing.product.manage") && data.until && data.until >= data.today && data.usable > 0 &&
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) => {
          event.preventDefault();
          const fields = Object.fromEntries(new FormData(event.currentTarget));
          void submit({ ...fields, price: Number(fields.price), action: "propose" });
        }}>
          <label>Offer price<Input required name="price" type="number" min="0.01" step="0.01" max={data.list} defaultValue={data.suggestion?.price} /></label>
          <label>Offer reason<Input required name="reason" minLength={3} maxLength={500} /></label>
          <label>First sale date<Input required type="date" name="startsOn" min={data.today} max={data.until} defaultValue={data.today} /></label>
          <label>Last sale date<Input required type="date" name="endsOn" min={data.today} max={data.until} defaultValue={data.until} /></label>
          <Button type="submit" disabled={busy}>Propose offer</Button>
        </form>}
    </div>}
  </details>;
}
