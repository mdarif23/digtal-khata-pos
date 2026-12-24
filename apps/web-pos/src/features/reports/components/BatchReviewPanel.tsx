import { recallDraft, suggestClaim, type BatchEvidence } from "./batchDecisions";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDateTime, formatQty } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";

type Review = {
  today: string;
  canClaim: boolean;
  claim: { quantity: number; credited: number; due: string; overdue: boolean } | null;
  impact: { units: number; transit: boolean; closed: boolean; sales: {
    saleId: number; state: string; invoice: string; quantity: number; name: string | null; phone: string | null;
  }[] } | null;
  history: { id: number; kind: string; reason: string; at: string; saleId: number | null; returnId: number | null;
    amount: number | null; quantity: number | null; due: string | null }[];
};

const names: Record<string,string> = { contact:"Contact recorded", acknowledge:"Acknowledged", unreachable:"Unreachable",
  close:"Follow-up closed", pending:"Awaiting contact", claim:"Claim opened", withdraw:"Claim withdrawn", credit:"Supplier credit" };

export function BatchReviewPanel({ batch, batchId, locationId, recalled, purchase, quantity }: {
  batch: BatchEvidence; batchId: number; locationId: number | undefined; recalled: boolean; purchase: boolean; quantity: number;
}) {
  const { hasPermission, permissions } = usePermissions();
  const session = useSessionStore(s=>s.version);
  const client = useQueryClient();
  const [open,setOpen] = useState(false);
  const [isClaim,setClaim] = useState(false);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState("");
  const path = "/inventory/batches/"+batchId+"/reviews";
  const recall = recalled && permissions.includes("*");
  const supplier = purchase && hasPermission("purchases.view") && hasPermission("purchases.return");
  const query = useQuery({ queryKey:["batch-review",session,batchId,locationId,recalled,quantity], enabled:open && (recall || supplier),
    queryFn: async ({signal}) => (await api.get<{data: Review}>(path,{signal,params:{locationId}})).data.data });
  if (!recall && !supplier) return null;
  const data = query.data;
  const claim = data?.claim;
  const remaining = claim ? Math.max(0,claim.quantity-claim.credited) : 0;
  const suggestion = suggestClaim(batch, !!data?.canClaim && !query.error && !query.isFetching, remaining);
  const impact = recall && !query.error ? data?.impact : null;
  const unresolved = impact?.sales.filter(s=>["pending","contact"].includes(s.state)) ?? [];
  const closable = impact && !impact.closed && !impact.transit && impact.units===0 && !unresolved.length;
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    const fields = new FormData(form);
    const [kind,id] = String(fields.get("action")).split("/");
    setBusy(true); setMessage("");
    try {
      await api.post(path,{kind,reason:String(fields.get("reason")), ...(id ? {saleId:Number(id)} : {}),
        ...(kind==="claim" ? {quantity:Number(fields.get("quantity")),dueOn:fields.get("dueOn")} : {})},{params:{locationId}});
      form.reset(); setClaim(false);
      setMessage("Review recorded.");
      await Promise.all([query.refetch(),client.invalidateQueries({queryKey:["batch-recovery"]})]);
    } catch (error) { setMessage(getErrorMessage(error)); }
    finally { setBusy(false); }
  }
  return <section className="space-y-3 rounded-lg border p-3 text-sm">
    <Button variant="outline" size="sm" aria-expanded={open} onClick={()=>setOpen(!open)}>
      {recall ? "Recall follow-up" : "Supplier claims"}{recall && supplier ? " and claims" : ""}
    </Button>
    {open && <>
      {query.isLoading && <p role="status">Loading review…</p>}
      {query.error && <p role="alert">{getErrorMessage(query.error)}</p>}
      {impact && <div className="space-y-2">
        <h3 className="font-semibold">All branches · {impact.closed ? "Follow-up closed" : "Active recall"}</h3>
        <p>{formatQty(impact.units)} {impact.units===1?"unit":"units"} on hand · {impact.transit ? "Shipment outstanding" : "No open shipment identified"} · {unresolved.length} {unresolved.length===1?"invoice":"invoices"} unresolved</p>
        <p>Includes completed invoices with linked consumption, even after partial refunds. Closing follow-up keeps the lot blocked.</p>
        <ol className="max-h-52 overflow-auto divide-y">{impact.sales.map(s=><li key={s.saleId} className="py-2">
          <strong>{s.invoice}</strong> · {formatQty(s.quantity)} {s.quantity===1?"unit":"units"} · {names[s.state]}
          <p>{s.name ?? "Walk-in"} {s.phone}</p>
          {!impact.closed && ["pending","contact"].includes(s.state) && batch.manufacturerLotNumber &&
            <details className="mt-1">
              <summary className="cursor-pointer py-2">Prepare recall notice for {s.invoice}</summary>
              <p>Verify the recipient, contact preferences and recall instructions. Edit and copy manually. Nothing is sent or saved.</p>
              <textarea aria-label={"Recall notice for "+s.invoice} rows={6} className="w-full rounded border bg-background p-2"
                onFocus={event=>event.currentTarget.select()} defaultValue={recallDraft(batch,s.invoice) ?? ""}/>
            </details>}
        </li>)}</ol>
      </div>}
      {suggestion && <aside className="rounded-md bg-muted p-3" role="status">
        {suggestion.reason} · Review a supplier claim for {formatQty(suggestion.units)} {suggestion.units===1?"unit":"units"}.
        Confirm eligibility and return terms first. Keep restricted stock isolated.
      </aside>}
      {claim && <p>Claim for {formatQty(claim.quantity)} {claim.quantity===1?"unit":"units"} · {remaining < 1e-8 ? "Covered by posted returns" :
        formatQty(remaining)+" outstanding · "+(claim.overdue?"Overdue since ":"Due ")+claim.due}</p>}
      {data?.canClaim && <p>Use the supplier’s agreed deadline. Posted returns against this batch reduce the outstanding quantity. Opening a claim does not move stock or issue credit.</p>}
      {data && <form onSubmit={submit}>
        <fieldset disabled={busy || query.isFetching || !!query.error} className="space-y-2">
          <label className="block">Record an action
            <select name="action" onChange={e=>setClaim(e.target.value==="claim")} required className="w-full min-w-0 max-w-full rounded-md border bg-background p-2">
              <option value="">Select an action</option>
              {data.canClaim && remaining > 1e-8 && <option value="withdraw">Withdraw remaining claim</option>}
              {data.canClaim && remaining <= 1e-8 && quantity>0 && <option value="claim">Open supplier claim</option>}
              {!impact?.closed && unresolved.map(s=><optgroup key={s.saleId} label={s.invoice}>
                {s.state==="pending" ? <option value={"contact/"+s.saleId}>Record contact · {s.invoice}</option> :
                  <option value={"acknowledge/"+s.saleId}>Record acknowledgement · {s.invoice}</option>}
                <option value={"unreachable/"+s.saleId}>Record unsuccessful outreach · {s.invoice}</option>
              </optgroup>)}
              {closable && <option value="close">Close recall follow-up</option>}
            </select>
          </label>
          {isClaim && data.canClaim && remaining<=1e-8 && quantity>0 && <div className="grid grid-cols-2 gap-2">
            <label>Claim units<Input name="quantity" defaultValue={suggestion?.units} required type="number" min="0.001" step="any" max={quantity}/></label>
            <label>Return deadline<Input name="dueOn" required type="date"/></label>
          </div>}
          <label className="block">Reason or evidence<Input name="reason" key={isClaim ? "claim" : "other"} defaultValue={isClaim ? suggestion?.reason : undefined} required minLength={3} maxLength={500}/></label>
          <p className="text-xs text-muted-foreground">Record only actions already taken. No messages are sent.</p>
          <Button size="sm" type="submit">Record review</Button>
        </fieldset>
      </form>}
      {message && <p role="status">{message}</p>}
      {!!data?.history.length && <details><summary>Recent activity</summary>{data.history.map(h=><p key={h.id} className="mt-2">
        {formatDateTime(h.at)} · {names[h.kind]} {h.saleId && "· Sale #"+h.saleId} {h.returnId && "· Return #"+h.returnId}
        {h.quantity!==null && " · "+formatQty(h.quantity)+" units"} {h.amount!==null && " · "+h.amount} {h.due} · {h.reason}
      </p>)}</details>}
    </>}
  </section>;
}
