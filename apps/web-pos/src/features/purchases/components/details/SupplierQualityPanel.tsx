import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { formatQty } from "../../utils/uom";
import type { PurchaseDetailItem } from "../../purchase.types";

type Review = { revision: number; inspectedQuantity: number; supplierDefects: number; otherDefects: number;
  unattributedDefects: number; evidence: string; verifiedAt: string };
type Receipt = { id: number; purchaseItemId: number; deliveredQuantity: number; acceptedQuantity: number;
  rejectedQuantity: number; receivedAt: string; rejectionCategory: string | null; rejectionReason: string | null; review: Review | null };

export function SupplierQualityPanel({ purchaseId, items }: { purchaseId: number; items: PurchaseDetailItem[] }) {
  const scope = useSessionStore((state) => `${state.businessId}:${state.activeLocationId}`);
  return <SupplierQuality key={`${scope}:${purchaseId}`} scope={scope} purchaseId={purchaseId} items={items} />;
}

function SupplierQuality({ scope, purchaseId, items }: { scope: string; purchaseId: number; items: PurchaseDetailItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<number | null>(null);
  const { hasPermission } = usePermissions();
  const client = useQueryClient();
  const root = `/purchases/${purchaseId}/supplier-quality`;
  const inspections = useQuery({
    queryKey: ["supplier-quality", scope, purchaseId, page],
    queryFn: async () => (await api.get<{ data: { receipts: Receipt[]; hasNextPage: boolean } }>(root, { params: { page } })).data.data,
    enabled: expanded,
  });
  async function saved() {
    setEditing(null);
    await Promise.all([inspections.refetch(), client.invalidateQueries({ queryKey: ["supplier-performance"] })]);
  }
  return <details className="rounded-lg border p-3" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">Supplier quality inspections</summary>
    {expanded && <div className="mt-3 space-y-3 text-sm">
      {inspections.isPending && <p role="status">Loading receipts…</p>}
      {inspections.isError && <p role="alert" className="text-destructive">{getErrorMessage(inspections.error)}</p>}
      {inspections.data?.receipts.length === 0 && <p className="text-muted-foreground">No deliveries recorded for inspection.</p>}
      {inspections.data?.receipts.map((receipt) => {
        const item = items.find((line) => line.id === receipt.purchaseItemId);
        const review = receipt.review;
        return <section key={receipt.id} className="space-y-2 rounded-md border p-3">
          <h4 className="font-medium">{item?.variantName || item?.productName || `Line ${receipt.purchaseItemId}`} · Receipt {receipt.id}</h4>
          <p className="text-muted-foreground">{new Date(receipt.receivedAt).toLocaleString()} · {formatQty(receipt.deliveredQuantity)} delivered · {formatQty(receipt.rejectedQuantity)} rejected</p>
          {receipt.rejectionReason && <p>Rejection evidence: {receipt.rejectionCategory} · {receipt.rejectionReason}</p>}
          {review ? <>
            <p>{formatQty(review.inspectedQuantity)} inspected · {formatQty(review.supplierDefects)} verified supplier defects · {formatQty(review.otherDefects)} other · {formatQty(review.unattributedDefects)} unattributed</p>
            <p className="break-words text-muted-foreground">Revision {review.revision} · {review.evidence}</p>
          </> : <p className="text-muted-foreground">Inspection has not been verified.</p>}
          {editing === receipt.id ? <ReviewForm receipt={receipt} path={`${root}/${receipt.id}`} onSaved={saved} onCancel={() => setEditing(null)} />
            : hasPermission("purchases.edit") && <Button type="button" variant="outline" size="sm" onClick={() => setEditing(receipt.id)}>
              {review ? "Correct inspection" : "Verify inspection"}
            </Button>}
        </section>;
      })}
      {(page > 1 || inspections.data?.hasNextPage) && <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={page === 1 || editing !== null} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button type="button" size="sm" variant="outline" disabled={!inspections.data?.hasNextPage || editing !== null} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </div>}
  </details>;
}

function ReviewForm({ receipt, path, onSaved, onCancel }: {
  receipt: Receipt; path: string; onSaved: () => Promise<void>; onCancel: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const review = receipt.review;
  const quantities = [
    { key: "inspectedQuantity", label: "Inspected base units", min: 0.001 },
    { key: "supplierDefects", label: "Verified supplier defects", min: 0 },
    { key: "otherDefects", label: "Defects attributed elsewhere", min: 0 },
    { key: "unattributedDefects", label: "Defects with unknown cause", min: 0 },
  ] as const;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      await api.post(path, {
        expectedRevision: review?.revision ?? 0,
        ...Object.fromEntries(quantities.map(({ key }) => [key, Number(fields.get(key))])),
        evidence: String(fields.get("evidence") ?? "").trim(),
      });
      await onSaved();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }
  return <form onSubmit={(event) => void submit(event)} className="space-y-2">
    <p className="text-muted-foreground">Enter the complete inspection totals for this receipt. Count each unit once, even if more than one record documents the defect.</p>
    <fieldset disabled={saving} className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {quantities.map(({ key, label, min }) => <label key={key} className="grid gap-1">{label}
          <Input name={key} type="number" min={min} max={receipt.deliveredQuantity} step={0.001} required
            defaultValue={review?.[key] ?? (key === "inspectedQuantity" ? "" : 0)} />
        </label>)}
      </div>
      <label className="grid gap-1">Inspection findings and evidence references
        <Textarea name="evidence" required minLength={3} maxLength={1000} defaultValue={review?.evidence ?? ""} />
      </label>
      <div className="flex gap-2">
        <Button type="submit" size="sm">{saving ? "Saving…" : "Save verified inspection"}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </fieldset>
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </form>;
}
