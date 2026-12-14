import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { useProductsQuery } from "@/features/products/hooks/useProducts";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";
import { CatalogMultiSelect } from "../components/CatalogMultiSelect";
import { extractApiError } from "../components/RuleDialog";

type Status = "pending" | "approved" | "active" | "applied" | "ended" | "failed" | "rejected" | "cancelled";
type Schedule = {
  id: number; status: Status; startsAt: string; endsAt: string | null; timezone: string;
  locationId: number | null; priceListId: number | null; channel: string | null;
  reason: string; decisionReason: string | null; requestedBy: number | null; decidedBy: number | null;
  targets: { variantId: number; oldPrice: number; newPrice: number }[];
  result: { changed?: number; restored?: number; superseded?: number; error?: string } | null;
};
type SchedulePage = { rows: Schedule[]; hasNext: boolean; timezone: string };
type ListOption = { id: number; name: string; isActive: boolean };
type Action = "approve" | "reject" | "cancel";
const tones: Record<Status, StatusTone> = {
  pending: "warning", approved: "info", active: "success", applied: "success",
  ended: "neutral", failed: "danger", rejected: "danger", cancelled: "neutral",
};
const channels = { pos: "POS", custom_storefront: "Storefront", woocommerce: "WooCommerce" };
const selectClass = "h-9 rounded-md border bg-background px-2 text-sm";
const displayDate = (value: string, zone: string) => new Intl.DateTimeFormat(undefined,
  { timeZone: zone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

export function PriceSchedulesPage() {
  const { hasPermission } = usePermissions();
  const canRequest = hasPermission("pricing.manage");
  const canDecide = hasPermission("pricing.product.manage");
  const businessId = useSessionStore((s) => s.businessId);
  const actor = useSessionStore((s) => s.user?.id);
  const locations = useSessionStore((s) => s.locations);
  const catalog = useProductsQuery();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [showForm, setShowForm] = useState(false);
  const [products, setProducts] = useState<number[]>([]);
  const [variants, setVariants] = useState<number[]>([]);
  const [price, setPrice] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [location, setLocation] = useState("");
  const [channel, setChannel] = useState("");
  const [list, setList] = useState("");
  const [reason, setReason] = useState("");
  const [decision, setDecision] = useState<{ id: number; action: "reject" | "cancel" }>();
  const [decisionReason, setDecisionReason] = useState("");
  const key = ["pricing", "schedules", businessId] as const;
  const schedules = useQuery({ queryKey: [...key, page], queryFn: async () =>
    (await api.get<{ data: SchedulePage }>("/pricing/schedules", { params: { page } })).data.data,
    refetchInterval: 30_000,
  });
  const lists = useQuery({ queryKey: ["pricing", "schedule-list-options", businessId], enabled: canRequest && showForm, queryFn: async () =>
    (await api.get<{ data: ListOption[] }>("/pricing/price-lists")).data.data.filter((p) => p.isActive),
  });
  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["pricing"] });
  }
  const create = useMutation({
    mutationFn: () => api.post("/pricing/schedules", {
      variantIds: variants, productIds: products, price: Number(price), startsLocal: start, endsLocal: end || null,
      locationId: location ? Number(location) : null, channel: channel || null, priceListId: list ? Number(list) : null, reason: reason.trim(),
    }),
    onSuccess: async () => {
      setShowForm(false);
      setProducts([]);
      setVariants([]);
      setPrice("");
      setReason("");
      setPage(1);
      await refresh();
      toast.add({ type: "success", description: "Schedule submitted for approval." });
    },
  });
  const decide = useMutation({
    mutationFn: ({ id, action, note }: { id: number; action: Action; note?: string }) =>
      api.post(`/pricing/schedules/${id}/${action}`, { reason: note }),
    onSuccess: async () => {
      setDecision(undefined);
      setDecisionReason("");
      await refresh();
    },
  });
  const zone = schedules.data?.timezone;
  const productOptions = (catalog.data ?? []).map((p) => ({ id: p.id, label: p.name }));
  const variantOptions = (catalog.data ?? []).flatMap((p) => p.variants.flatMap((v) =>
    typeof v.id === "number" ? [{ id: v.id, label: [p.name, v.sku].filter(Boolean).join(" · ") }] : []));
  const scoped = Boolean(location || channel || list);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (variants.length || products.length) create.mutate();
  }

  return <PageContainer width="wide">
    <PageHeader title="Scheduled prices"
      description={zone ? `Schedule and approve price changes in ${zone} business time.` : "Schedule and approve future price changes."}
      actions={canRequest ? <Button onClick={() => setShowForm(!showForm)}>{showForm ? "Close request" : "Request a schedule"}</Button> : undefined} />
    {showForm && <Card><CardContent>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <CatalogMultiSelect label="Products" placeholder="Search products" emptyMessage="No products found."
            options={productOptions} selectedIds={products} onChange={setProducts} disabled={create.isPending} maxSelections={100} />
          <CatalogMultiSelect label="Specific variants" placeholder="Search by name or SKU" emptyMessage="No variants found."
            options={variantOptions} selectedIds={variants} onChange={setVariants} disabled={create.isPending} maxSelections={100} />
          <label className="grid content-start gap-1 text-sm">New unit price
            <Input type="number" min={0} max={9_999_999_999.99} step="0.01" required value={price} onChange={(e) => setPrice(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">Location
            <select className={selectClass} value={location} onChange={(e) => setLocation(e.target.value)}>
              <option value="">All locations</option>
              {locations.filter((l) => l.status === "active").map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">Sales channel
            <select className={selectClass} value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="">All sales channels</option>
              {Object.entries(channels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">Price list
            <select className={selectClass} value={list} onChange={(e) => setList(e.target.value)}>
              <option value="">No particular price list</option>
              {lists.data?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">Start time
            <Input type="datetime-local" required value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">{scoped ? "End time" : "End time (optional)"}
            <Input type="datetime-local" required={scoped} value={end} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">Reason
            <Input maxLength={300} required value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </div>
        <p className="text-sm text-muted-foreground">
          {scoped ? "Temporary scoped prices follow price-list precedence. The normal pricing rules resume at the end."
            : "Changes apply to catalog base prices. A temporary change restores the previous price only while the scheduled price is still current and valid."}
        </p>
        {(catalog.isError || lists.isError || create.isError) && <p role="alert" className="text-sm text-destructive">
          {extractApiError(create.error ?? catalog.error ?? lists.error, "Could not load or submit the schedule.")}
        </p>}
        <Button type="submit" disabled={create.isPending || !zone || !reason.trim() || !(products.length || variants.length)}>Submit for approval</Button>
      </form>
    </CardContent></Card>}
    {schedules.isPending && <p role="status" className="text-sm text-muted-foreground">Loading schedules…</p>}
    {schedules.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(schedules.error, "Could not load schedules.")}</p>}
    {schedules.data?.rows.length === 0 && <p className="text-sm text-muted-foreground">No scheduled price changes.</p>}
    {decide.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(decide.error, "Could not update the schedule.")}</p>}
    {schedules.data?.rows.map((row) => <Card key={row.id}><CardContent className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">{row.reason}</h2>
          <p className="text-sm text-muted-foreground">
            #{row.id} · {row.targets.length} variant(s) · {formatCurrency(row.targets[0]?.newPrice ?? 0)} per unit
          </p>
        </div>
        <StatusBadge tone={tones[row.status]}>{row.status === "pending" ? "Awaiting approval" : row.status}</StatusBadge>
      </div>
      <p className="text-sm">{displayDate(row.startsAt, row.timezone)} {row.endsAt ? `through ${displayDate(row.endsAt, row.timezone)}` : "onward"} · {row.timezone}</p>
      <p className="text-sm text-muted-foreground">
        {row.locationId ? locations.find((location) => location.id === row.locationId)?.name ?? `Location #${row.locationId}` : "All locations"}
        {" · "}{row.channel ? channels[row.channel as keyof typeof channels] : "All sales channels"}
        {row.priceListId ? ` · Price list #${row.priceListId}` : ""}
        {row.decidedBy ? ` · Reviewed by user #${row.decidedBy}` : ""}
      </p>
      <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">Variant prices</summary>
        <ul className="mt-1 space-y-1">{row.targets.map((target) => <li key={target.variantId}>
          {variantOptions.find((option) => option.id === target.variantId)?.label ?? `Variant #${target.variantId}`} · {formatCurrency(target.oldPrice)} → {formatCurrency(target.newPrice)}
        </li>)}</ul>
      </details>
      {row.decisionReason && <p className="text-sm">{row.decisionReason}</p>}
      {row.result?.error && <p className="text-sm text-destructive">{row.result.error}</p>}
      {row.result?.restored != null && <p className="text-sm">{row.result.restored} expired or restored · {row.result.superseded ?? 0} skipped during restoration</p>}
      {canDecide && (row.status === "pending" || row.status === "approved") && <div className="flex flex-wrap gap-2">
        {row.status === "pending" && <>
          <Button size="sm" disabled={decide.isPending || row.requestedBy === actor}
            title={row.requestedBy === actor ? "Another manager must approve your request." : undefined}
            onClick={() => decide.mutate({ id: row.id, action: "approve" })}>Approve</Button>
          <Button size="sm" variant="outline" onClick={() => { setDecision({ id: row.id, action: "reject" }); setDecisionReason(""); }}>Reject</Button>
        </>}
        <Button size="sm" variant="outline" onClick={() => { setDecision({ id: row.id, action: "cancel" }); setDecisionReason(""); }}>Cancel schedule</Button>
      </div>}
      {decision?.id === row.id && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
        e.preventDefault();
        if (decisionReason.trim()) decide.mutate({ ...decision, note: decisionReason.trim() });
      }}>
        <label className="grid gap-1 text-sm">Reason for {decision.action === "reject" ? "rejection" : "cancellation"}
          <Input required maxLength={300} value={decisionReason} onChange={(e) => setDecisionReason(e.target.value)} />
        </label>
        <Button type="submit" disabled={decide.isPending || !decisionReason.trim()}>Confirm</Button>
        <Button type="button" variant="ghost" onClick={() => setDecision(undefined)}>Back</Button>
      </form>}
    </CardContent></Card>)}
    {(page > 1 || schedules.data?.hasNext) && <div className="flex gap-2">
      <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
      <Button variant="outline" disabled={!schedules.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
  </PageContainer>;
}
