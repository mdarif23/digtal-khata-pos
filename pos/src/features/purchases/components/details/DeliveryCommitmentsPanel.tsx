import { useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { purchaseDetailKeys } from "../../hooks/usePurchaseDetail";
import { purchaseListKeys } from "../../hooks/usePurchaseList";

type Commitment = {
  id: number;
  promisedDate: string;
  confirmedOn: string;
  source: keyof typeof sources;
  evidenceNote: string;
  purchaseRevision: number;
  revisionCause: keyof typeof causes | null;
};

const sources = { phone: "Phone", email: "Email", whatsapp: "WhatsApp", in_person: "In person", other: "Other" } as const;
const causes = { supplier_delay: "Supplier delay", buyer_requested: "Buyer requested", agreed_change: "Agreed change", unknown: "Unknown" } as const;

function newRequestId() {
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = Array.from(
    crypto.getRandomValues(new Uint16Array(8)),
    (part) => part.toString(16).padStart(4, "0"),
  );
  return `${first}${second}-${third}-4${fourth!.slice(1)}-a${fifth!.slice(1)}-${sixth}${seventh}${eighth}`;
}

export function DeliveryCommitmentsPanel({ purchaseId, unassigned }: { purchaseId: number; unassigned: boolean }) {
  const businessId = useSessionStore((state) => state.businessId);
  const locationId = useSessionStore((state) => state.activeLocationId);
  const locationName = useSessionStore((state) => state.activeLocationName);
  return <DeliveryCommitments key={`${businessId}:${locationId}:${purchaseId}`}
    purchaseId={purchaseId} unassigned={unassigned} businessId={businessId} locationId={locationId} locationName={locationName} />;
}

function DeliveryCommitments({ purchaseId, unassigned, businessId, locationId, locationName }: {
  purchaseId: number; unassigned: boolean; businessId: number | null; locationId: number | null; locationName: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const lastAttempt = useRef<{ input: string; requestId: string } | null>(null);
  const { hasPermission } = usePermissions();
  const queryClient = useQueryClient();
  const path = `/purchases/${purchaseId}/delivery-commitments`;
  const history = useQuery({
    queryKey: ["purchase-delivery-commitments", businessId, locationId, purchaseId],
    queryFn: async () => (await api.get<{ data: { original: Commitment | null; recent: Commitment[] } }>(path)).data.data,
    enabled: expanded,
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const input = {
      promisedDate: values.get("promisedDate"),
      confirmedOn: values.get("confirmedOn"),
      source: values.get("source"),
      evidenceNote: String(values.get("evidenceNote") ?? "").trim(),
      ...(values.has("revisionCause") ? { revisionCause: values.get("revisionCause") } : {}),
    };
    const serialized = JSON.stringify(input);
    const requestId = lastAttempt.current?.input === serialized ? lastAttempt.current.requestId : newRequestId();
    lastAttempt.current = { input: serialized, requestId };
    setSaving(true);
    setError("");
    try {
      await api.post(path, { ...input, requestId });
      lastAttempt.current = null;
      setRecording(false);
      await Promise.all([
        history.refetch(),
        queryClient.invalidateQueries({ queryKey: purchaseDetailKeys.detail(purchaseId) }),
        queryClient.invalidateQueries({ queryKey: purchaseListKeys.all }),
        queryClient.invalidateQueries({ queryKey: ["supplier-performance"] }),
      ]);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const original = history.data?.original;
  const recent = history.data?.recent ?? [];
  const display = original && !recent.some((record) => record.id === original.id) ? [...recent, original] : recent;
  return <details className="rounded-lg border p-3" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">Delivery commitments</summary>
    {expanded && <div className="mt-3 space-y-3 text-sm">
      {history.isPending && <p role="status">Loading delivery commitments…</p>}
      {history.isError && <p role="alert" className="text-destructive">{getErrorMessage(history.error)}</p>}
      {history.data && !original && <p className="text-muted-foreground">No supplier-confirmed delivery date recorded.</p>}
      {display.length > 0 && <ol className="space-y-2">
        {display.map((row, index) => <li key={row.id} className="space-y-1 rounded-md border p-2">
          <p className="font-medium">{row.id === original?.id ? "Original commitment" : "Revised commitment"} · {row.promisedDate}{index === 0 ? " (current)" : ""}</p>
          <p className="text-muted-foreground">Confirmed {row.confirmedOn} · {sources[row.source]} · PO revision {row.purchaseRevision}</p>
          {row.revisionCause && <p className="text-muted-foreground">Revision cause: {causes[row.revisionCause]}</p>}
          <p className="break-words">{row.evidenceNote}</p>
        </li>)}
      </ol>}
      {history.data && hasPermission("purchases.edit") && !recording && <Button type="button" size="sm" variant="outline" onClick={() => setRecording(true)}>
        {original ? "Record revised commitment" : "Record delivery commitment"}
      </Button>}
      {recording && <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        {unassigned && <p className="text-muted-foreground">Saving assigns this PO to {locationName ?? "the active location"} for receiving.</p>}
        <fieldset disabled={saving} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1">Promised delivery date<Input name="promisedDate" type="date" required /></label>
            <label className="grid gap-1">Supplier confirmed on<Input name="confirmedOn" type="date" required /></label>
          </div>
          <label className="grid gap-1">Confirmation source
            <select name="source" required defaultValue="" className="h-9 rounded-md border bg-background px-2">
              <option value="" disabled>Choose a source</option>
              {Object.entries(sources).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {original && <label className="grid gap-1">Revision cause
            <select name="revisionCause" defaultValue="unknown" className="h-9 rounded-md border bg-background px-2">
              {Object.entries(causes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>}
          <label className="grid gap-1">Evidence note<Textarea name="evidenceNote" minLength={3} maxLength={500} required /></label>
          <div className="flex gap-2">
            <Button type="submit" size="sm">{saving ? "Saving…" : "Save commitment"}</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => { setRecording(false); setError(""); }}>Cancel</Button>
          </div>
        </fieldset>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </form>}
    </div>}
  </details>;
}
