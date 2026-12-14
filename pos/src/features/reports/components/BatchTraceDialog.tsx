import { useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDate, formatDateTime, formatQty } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { exportToCsv } from "../utils/reportUtils";
import { BatchReviewPanel } from "./BatchReviewPanel";
import { BatchMarkdownPanel } from "./BatchMarkdownPanel";

interface BatchTrace {
  batch: {
    id: number; batchNumber: string; productName: string; sku: string; locationName: string | null;
    manufacturer: string | null; manufacturerLotNumber: string | null; manufacturerLotId: number | null;
    quantityReceived: number; quantityRemaining: number; quarantinedQuantity: number;
    recalled: boolean; trackingType: string; expiryDate: string | null; daysRemaining: number | null;
    landedCost: number | null; purchaseId: number | null; purchaseOrderNumber: string | null; supplierName: string | null;
    sourceBatchNumber: string | null;
  };
  cases: { id: number; openQuantity: number; serialNumber: string | null }[];
  distribution: { location: string; quantity: number }[];
  history: { id: number; source: string; kind: string; quantity: number; at: string; referenceId: number;
    referenceLabel: string | null; actorId: number | null; reason: string | null }[];
  hasNext: boolean;
}

const eventLabel: Record<string, string> = {
  received: "Received", sold: "Sold", purchase: "Received", return: "Returned", adjustment: "Stock adjustment",
  transfer_in: "Transfer received", transfer_out: "Transfer dispatched", quarantine: "Quarantined",
  release: "Released", dispose: "Disposed", recall: "Recall activated",
};

function formatUnits(quantity: number) {
  return `${formatQty(quantity)} ${Math.abs(quantity) === 1 ? "unit" : "units"}`;
}

function QualityActions({ trace, onChange }: { trace: BatchTrace; onChange: () => void }) {
  const { hasPermission, permissions } = usePermissions();
  const { batch, cases } = trace;
  const expired = batch.daysRemaining !== null && batch.daysRemaining < 0;
  const canApprove = hasPermission("inventory.approve_adjustment");
  const wholeLot = canApprove && permissions.includes("*") && batch.manufacturerLotId !== null && !batch.recalled;
  const [action, setAction] = useState<"quarantine" | "release" | "dispose" | "recall" | "">("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const lastRequest = useRef<{ payload: string; key: string } | null>(null);

  const options = [
    { value: "quarantine", label: "Quarantine units", allowed: !batch.recalled && batch.quantityRemaining > batch.quarantinedQuantity && hasPermission("inventory.adjust") },
    { value: "release", label: "Release quarantined units", allowed: canApprove && !expired && !batch.recalled && cases.length > 0 },
    { value: "dispose", label: "Record approved disposal", allowed: canApprove && batch.quantityRemaining > 0 && (expired || batch.recalled || cases.length > 0) },
    { value: "recall", label: "Activate lot recall", allowed: wholeLot },
  ].filter((option) => option.allowed);
  if (!options.length && !message) return null;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || !options.some((option) => option.value === action)) return;
    const data = new FormData(event.currentTarget);
    const selectedCase = data.get("caseId");
    const reason = String(data.get("reason") ?? "");
    const body = action === "recall" ? { reason } : { action, reason, quantity: Number(data.get("quantity")),
      ...(batch.trackingType === "serial" ? { serialNumber: String(data.get("serialNumber")) } : {}),
      ...(selectedCase ? { caseId: Number(selectedCase) } : {}) };
    const payload = JSON.stringify([action, body]);
    if (lastRequest.current?.payload !== payload) lastRequest.current = { payload, key: crypto.randomUUID() };
    const path = action === "recall" ? `/inventory/manufacturer-lots/${batch.manufacturerLotId}/recall`
      : `/inventory/batches/${batch.id}/quality`;
    setSaving(true);
    setMessage(null);
    try {
      await api.post(path, { ...body, requestKey: lastRequest.current.key });
      setAction("");
      setMessage({ error: false, text: "Batch action recorded." });
      lastRequest.current = null;
      onChange();
    } catch (error) {
      setMessage({ error: true, text: getErrorMessage(error) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)} className="space-y-2 rounded-lg border p-3">
      <fieldset disabled={saving} className="grid gap-2">
        <Label htmlFor="batch-action">Batch action</Label>
        <select id="batch-action" value={action} className="rounded-md border bg-background p-2 text-sm"
          onChange={(event) => setAction(event.target.value as typeof action)}>
          <option value="">Choose an action</option>
          {options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
        </select>
        {action === "recall" && <p className="text-sm text-destructive">This blocks the lot at checkout and dispatch across every branch.</p>}
        {action && action !== "recall" && <>
          {(action === "release" || (action === "dispose" && cases.length > 0)) && <>
            <Label htmlFor="batch-case">Quarantine case</Label>
            <select id="batch-case" name="caseId" className="rounded-md border bg-background p-2 text-sm"
              required={action === "release" || (!expired && !batch.recalled)}>
              <option value="">{action === "dispose" && (expired || batch.recalled) ? "Expired or recalled units outside a case" : "Choose a case"}</option>
              {cases.map((item) => <option key={item.id} value={item.id}>Case {item.id} {item.serialNumber} · {formatUnits(item.openQuantity)}</option>)}
            </select>
          </>}
          {batch.trackingType === "serial" && <label className="text-sm">Serial number
            <Input name="serialNumber" required maxLength={100} /></label>}
          <Label htmlFor="batch-action-quantity">Quantity in base units</Label>
          <Input id="batch-action-quantity" name="quantity" readOnly={batch.trackingType === "serial"} defaultValue={batch.trackingType === "serial" ? 1 : undefined} type="number" step="any" min="0.001" max={batch.quantityRemaining} required />
        </>}
        {action && <>
          <Label htmlFor="batch-action-reason">Reason</Label>
          <Textarea id="batch-action-reason" name="reason" required minLength={3} maxLength={500} />
          <Button type="submit" variant={action === "recall" || action === "dispose" ? "destructive" : "default"}
            className="justify-self-start">
            {saving ? "Saving…" : options.find((option) => option.value === action)?.label}
          </Button>
        </>}
      </fieldset>
      {message && <p role={message.error ? "alert" : "status"} className="text-sm">{message.text}</p>}
    </form>
  );
}

export function BatchTraceDialog({ batchId, locationId, onClose, onChange }: {
  batchId: number; locationId?: number | undefined; onClose: () => void; onChange: () => void;
}) {
  const [page, setPage] = useState(1);
  const businessId = useSessionStore((state) => state.businessId);
  const { hasPermission } = usePermissions();
  const sessionVersion = useSessionStore((s) => s.version);
  const trace = useQuery({
    queryKey: ["batch-trace", sessionVersion, businessId, locationId, batchId, page],
    queryFn: async ({ signal }) => (await api.get<{ data: BatchTrace }>(`/reports/inventory/batches/${batchId}`,
      { params: { page, locationId }, signal })).data.data,
  });
  const batch = trace.data?.batch;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{batch ? `Batch ${batch.batchNumber}` : "Batch details"}</DialogTitle>
          <DialogDescription>{batch ? [batch.productName, batch.sku, batch.locationName].filter(Boolean).join(" · ") : "Inventory and recorded activity"}</DialogDescription>
        </DialogHeader>
        {trace.isPending && <p role="status">Loading batch details…</p>}
        {trace.isError && <p role="alert">{getErrorMessage(trace.error)}</p>}
        {trace.isSuccess && <>
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <div><dt className="text-muted-foreground">On hand</dt><dd>{formatUnits(trace.data.batch.quantityRemaining)}</dd></div>
            <div><dt className="text-muted-foreground">Quarantined</dt><dd>{formatUnits(trace.data.batch.quarantinedQuantity)}</dd></div>
            <div><dt className="text-muted-foreground">Expiry</dt><dd>{formatDate(trace.data.batch.expiryDate)}</dd></div>
            <div><dt className="text-muted-foreground">Manufacturer lot</dt><dd>{[trace.data.batch.manufacturer, trace.data.batch.manufacturerLotNumber].filter(Boolean).join(" · ") || "Unrecorded"}</dd></div>
            {trace.data.batch.purchaseOrderNumber && <div><dt className="text-muted-foreground">Purchase order</dt><dd>{trace.data.batch.purchaseOrderNumber}</dd></div>}
            {trace.data.batch.supplierName && <div><dt className="text-muted-foreground">Supplier</dt><dd>{trace.data.batch.supplierName}</dd></div>}
            {trace.data.batch.sourceBatchNumber && <div><dt className="text-muted-foreground">Source batch</dt><dd>{trace.data.batch.sourceBatchNumber}</dd></div>}
            {trace.data.batch.landedCost !== null && <div><dt className="text-muted-foreground">Unit landed cost</dt><dd>{formatCurrency(trace.data.batch.landedCost)}</dd></div>}
          </dl>
          {trace.data.distribution?.length > 0 && <div className="text-sm">
            <h3 className="font-semibold">Manufacturer lot in visible locations</h3>
            {trace.data.distribution.map((row,i) => <p key={i}>{row.location} · {formatUnits(row.quantity)}</p>)}
          </div>}
          {trace.data.batch.recalled && <p className="rounded-md bg-destructive/10 p-2 text-sm font-medium text-destructive">Manufacturer lot recalled</p>}
          {trace.data.batch.purchaseId && hasPermission("purchases.return") &&
            trace.data.batch.quantityRemaining > trace.data.batch.quarantinedQuantity &&
            <p className="text-sm"><Link className="text-primary underline" to={"/purchase-return/"+trace.data.batch.purchaseId}>
              Review supplier return
            </Link> · Verify the purchase lines and quantities before posting. This batch is not preselected.</p>}
          <BatchReviewPanel key={batchId} batch={trace.data.batch} batchId={batchId} locationId={locationId} recalled={trace.data.batch.recalled}
            purchase={!!trace.data.batch.purchaseId} quantity={trace.data.batch.quantityRemaining}/>
          <QualityActions trace={trace.data} onChange={() => { void trace.refetch(); onChange(); }} />
          {trace.data.batch.trackingType === "batch" && <BatchMarkdownPanel key={trace.data.batch.quarantinedQuantity} batchId={batchId} locationId={locationId} />}
          <section aria-label="Recorded batch history" className="space-y-2">
            <div className="flex flex-wrap justify-between gap-2 items-center">
              <h3 className="text-sm font-semibold">Recorded history</h3>
              <Button variant="outline" size="sm" disabled={!trace.data.history.length || trace.isFetching}
                onClick={() => exportToCsv("batch-history-" + trace.data.batch.id + "-" + page,
                  ["Batch","Location","SKU","Event","Time","Quantity","Source","Reference","Actor ID","Reason"],
                  trace.data.history.map((item) => [trace.data.batch.batchNumber, trace.data.batch.locationName, trace.data.batch.sku, item.kind, item.at,
                    item.quantity, item.source, item.referenceLabel ?? item.referenceId, item.actorId, item.reason]))}>
                Export history page
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">Includes transactions with a recorded link to this batch.</p>
            {trace.data.history.length === 0 && <p className="text-sm text-muted-foreground">No linked history for this page.</p>}
            <ol className="divide-y">
              {trace.data.history.map((item) => (
                <li key={`${item.source}-${item.id}`} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
                  <div>
                    <p className="font-medium">{item.source === "purchase_return" ? "Returned to supplier" : eventLabel[item.kind] ?? item.kind}
                      {item.kind === "recall" ? "" : ` · ${formatUnits(item.quantity)}`}</p>
                    <p className="text-xs text-muted-foreground">{item.referenceLabel ?? `Record #${item.referenceId}`}{item.reason ? ` · ${item.reason}` : ""}</p>
                  </div>
                  <time dateTime={item.at} className="text-xs text-muted-foreground">{formatDateTime(item.at)}</time>
                </li>
              ))}
            </ol>
            {(page > 1 || trace.data.hasNext) && <div className="flex items-center justify-between">
              <Button type="button" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Newer</Button>
              <Button type="button" variant="outline" disabled={!trace.data.hasNext} onClick={() => setPage(page + 1)}>Older</Button>
            </div>}
          </section>
        </>}
      </DialogContent>
    </Dialog>
  );
}
