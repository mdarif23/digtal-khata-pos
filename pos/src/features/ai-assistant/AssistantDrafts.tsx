import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { assistantError, type DraftKind as Kind } from "./assistant.api";

const types = { purchase: "Purchase proposal", transfer: "Stock transfer proposal", price: "Price change proposal", communication: "Communication draft" };
type Payload = { kind: Kind; locationId: number; variantId?: number; supplierId?: number; recipientId?: number; recipientType?: string;
  message?: string; proposedPrice?: string; unitCost?: string; quantity?: number; destinationId?: number };
type Draft = { id: string; payload: Payload; digest: string; expiresAt: string; confirmedAt: string | null;
  evidence: { business: { name: string; currency: string }; locations: { id: number; name: string }[]; permissions: string[];
    product?: string; sku?: string; supplier?: string; recipient?: string; subtotal?: string; minimumOrder?: number;
    belowMinimum?: boolean; sourceAvailableUnits?: number; currentPrice?: string; minimumPrice?: string } };

export function AssistantDrafts({ tenantKey, locations, activeLocation, initial, onClose }: { tenantKey: string; initial: Kind;
  locations: { id: number; name: string }[]; activeLocation: number | null; onClose(): void }) {
  const [kind, setKind] = useState<Kind>(initial);
  const client = useQueryClient();
  const queryKey = ["assistant-saved-drafts", tenantKey];
  const list = useQuery({ queryKey, gcTime: 0, retry: false,
    queryFn: async ({ signal }) => (await api.get<{ data: Draft[] }>("/ai/drafts", { signal })).data.data });
  const preview = useMutation({ mutationFn: async (form: FormData) => {
    const payload: Payload = { kind, locationId: Number(form.get("locationId")) };
    if (kind === "communication") {
      payload.recipientId = Number(form.get("recipientId"));
      payload.recipientType = String(form.get("recipientType"));
      payload.message = String(form.get("message"));
    } else {
      payload.variantId = Number(form.get("variantId"));
      if (kind !== "price") payload.quantity = Number(form.get("quantity"));
      if (kind === "transfer") payload.destinationId = Number(form.get("destinationId"));
      if (kind === "price") payload.proposedPrice = String(form.get("proposedPrice"));
      if (kind === "purchase") {
        payload.supplierId = Number(form.get("supplierId"));
        payload.unitCost = String(form.get("unitCost"));
      }
    }
    return (await api.post<{ data: Draft }>("/ai/drafts/preview", { requestId: crypto.randomUUID(), payload })).data.data;
  } });
  const confirm = useMutation({ mutationFn: async (draft: Draft) => (await api.post<{ data: Draft }>(`/ai/drafts/${draft.id}/confirm`,
    { digest: draft.digest, confirm: true })).data.data, onSuccess: () => client.invalidateQueries({ queryKey }) });
  const shown = confirm.data ?? preview.data;
  const field = (name: string, label: string, min: number, step = "1") => <label className="grid gap-1">{label}
    <Input name={name} type="number" required min={min} step={step} /></label>;
  const branch = (name: string, label: string, initial?: number | null) => <label className="grid gap-1">{label}
    <select name={name} className="h-9 rounded-md border bg-background px-2" defaultValue={initial ?? ""} required>
      <option value="" disabled>Choose a location</option>{locations.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
    </select></label>;

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>Assistant drafts</DialogTitle>
        <DialogDescription>Prepare a proposal for review. Saving keeps it in Assistant drafts.</DialogDescription></DialogHeader>
      {shown ? <section className="space-y-3 rounded-md border p-3 text-sm" aria-label="Draft preview">
        <DraftSummary draft={shown} />
        {!shown.confirmedAt && <p className="text-muted-foreground">This preview expires at {new Date(shown.expiresAt).toLocaleTimeString()}.</p>}
        <div className="flex flex-wrap gap-2">
          {!shown.confirmedAt && <Button disabled={confirm.isPending} onClick={() => confirm.mutate(shown)}>Confirm and save draft</Button>}
          <Button variant="outline" disabled={confirm.isPending} onClick={() => { preview.reset(); confirm.reset(); }}>
            {shown.confirmedAt ? "New draft" : "Back to draft form"}</Button>
        </div>
        {shown.confirmedAt && <p role="status">Draft saved.</p>}
        {confirm.isError && <p role="alert">{assistantError(confirm.error, "The draft could not be confirmed. Create a new preview if the evidence changed.")}</p>}
      </section> : <form className="space-y-3 text-sm" onSubmit={(event) => { event.preventDefault(); preview.mutate(new FormData(event.currentTarget)); }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="grid gap-1">Draft type<select className="h-9 rounded-md border bg-background px-2" value={kind}
            onChange={(event) => setKind(event.target.value as Kind)}>{Object.entries(types).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          {branch("locationId", kind === "transfer" ? "Source location" : "Location", activeLocation)}
          {kind !== "communication" && field("variantId", "Variant ID", 1)}
          {(kind === "purchase" || kind === "transfer") && field("quantity", "Quantity", 0.001, "0.001")}
          {kind === "purchase" && <>{field("supplierId", "Supplier ID", 1)}{field("unitCost", "Unit cost", 0, "0.01")}</>}
          {kind === "transfer" && branch("destinationId", "Destination location")}
          {kind === "price" && field("proposedPrice", "Proposed price", 0, "0.01")}
          {kind === "communication" && <><label className="grid gap-1">Recipient type<select name="recipientType" className="h-9 rounded-md border bg-background px-2">
            <option value="supplier">Supplier</option><option value="customer">Customer</option></select></label>{field("recipientId", "Recipient ID", 1)}
            <label className="col-span-full grid gap-1">Message<textarea name="message" maxLength={2000} required className="min-h-24 rounded-md border bg-background p-2" /></label></>}
        </div>
        <Button type="submit" disabled={preview.isPending}>Preview draft</Button>
        {preview.isError && <p role="alert">{assistantError(preview.error, "Unable to preview these details.")}</p>}
      </form>}
      <section className="space-y-2 text-sm"><h3 className="font-medium">Recent saved drafts</h3>
        {list.isSuccess && !list.data.length && <p className="text-muted-foreground">No saved drafts.</p>}
        {list.isError && <p role="alert">Unable to load saved drafts.</p>}
        {list.data?.map((draft) => <details key={draft.id} className="rounded-md border p-2">
          <summary className="cursor-pointer">{types[draft.payload.kind]} · {new Date(draft.confirmedAt!).toLocaleDateString()}</summary>
          <div className="pt-2"><DraftSummary draft={draft} /></div>
        </details>)}
      </section>
    </DialogContent>
  </Dialog>;
}

function DraftSummary({ draft }: { draft: Draft }) {
  const { payload, evidence } = draft;
  const money = (value: string | number) => `${evidence.business.currency} ${value}`;
  const locationName = (id: number) => evidence.locations.find((row) => row.id === id)?.name ?? String(id);
  return <div className="space-y-1 break-words">
    <h3 className="font-medium">{types[payload.kind]}</h3>
    <p>{evidence.business.name} · {locationName(payload.locationId)}{payload.destinationId && ` → ${locationName(payload.destinationId)}`}</p>
    {evidence.product && <p>{evidence.product} · {evidence.sku} · Variant #{payload.variantId}{payload.quantity !== undefined && ` · ${payload.quantity} units`}</p>}
    {evidence.supplier && <p>Supplier {evidence.supplier} · #{payload.supplierId}</p>}
    {payload.unitCost && evidence.subtotal && <p>{money(payload.unitCost)} per unit · {money(evidence.subtotal)} before taxes and fees</p>}
    {evidence.belowMinimum && <p>This proposal is below the supplier minimum of {money(evidence.minimumOrder!)}.</p>}
    {evidence.sourceAvailableUnits !== undefined && <p>{evidence.sourceAvailableUnits} unreserved units at source</p>}
    {payload.proposedPrice && evidence.currentPrice && <p>{money(evidence.currentPrice)} current · {money(payload.proposedPrice)} proposed</p>}
    {evidence.recipient && <><p>{evidence.recipient} · #{payload.recipientId}</p><p className="whitespace-pre-wrap">{payload.message}</p></>}
    <p className="text-xs text-muted-foreground">Required permissions {evidence.permissions.join(", ")}</p>
  </div>;
}
