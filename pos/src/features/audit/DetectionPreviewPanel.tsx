import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";

type Unit = "BDT" | "units" | "percent";
type Rule = { id: string; name: string; unit: Unit; threshold: number; limitation: string };
type Finding = {
  auditEventId: number | null; entityType: string; entityId: number | null; locationId: number | null;
  recordedAt: string | null; actual: number; expected: number | null; measuredValue: number;
  exposure: number | null; matches: number | null; sampleSize: number | null; approved: boolean; severity: string; priorityReason: string;
};
type Preview = { name: string; threshold: number; unit: Unit; since: string; asOf: string; review: string; limitation: string; hasMore: boolean; rows: Finding[] };
type PreviewInput = { ruleId: string; threshold: number; days: number; minimumSamples: number; includeApproved: boolean; locationId?: number };

const measure = (value: number, unit: Unit) => unit === "BDT" ? formatCurrency(value)
  : unit === "percent" ? `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}%` : `${value} units`;

export function DetectionPreviewPanel() {
  const businessId = useSessionStore((state) => state.businessId);
  const sessionVersion = useSessionStore((state) => state.version);
  return <DetectionPreview key={`${businessId}:${sessionVersion}`} businessId={businessId} sessionVersion={sessionVersion} />;
}

function DetectionPreview({ businessId, sessionVersion }: { businessId: number | null; sessionVersion: number }) {
  const locations = useSessionStore((state) => state.locations);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState("");
  const rules = useQuery({
    queryKey: ["loss-prevention", "available-rules", businessId, sessionVersion],
    enabled: open && businessId !== null,
    queryFn: async ({ signal }) => (await api.get<{ data: Rule[] }>("/loss-prevention/rules", { signal })).data.data,
  });
  const preview = useMutation({
    mutationFn: async (input: PreviewInput) => (await api.post<{ data: Preview }>("/loss-prevention/rules/preview", input)).data.data,
  });
  const rule = rules.data?.find((item) => item.id === selection) ?? rules.data?.[0];
  const locationName = (id: number | null) => id === null ? "Unassigned" : locations.find((location) => location.id === id)?.name ?? `Location #${id}`;

  return <details className="rounded-lg border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Detection rule preview</summary>
    {open && <div className="mt-3 space-y-3 text-sm">
      {rules.isPending && <p role="status">Loading detection rules…</p>}
      {rules.isError && <p role="alert">Unable to load detection rules.</p>}
      {rules.data?.length === 0 && <p>No rules are available with your current permissions.</p>}
      {rule && <form key={rule.id} className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const locationId = Number(data.get("locationId"));
        preview.mutate({
          ruleId: rule.id, threshold: Number(data.get("threshold")), days: Number(data.get("days")),
          minimumSamples: Number(data.get("minimumSamples") ?? 30), includeApproved: data.has("includeApproved"),
          ...(locationId > 0 && { locationId }),
        });
      }}>
        <label>Rule
          <select className="block w-full rounded-md border bg-background p-2" value={rule.id}
            onChange={(event) => { preview.reset(); setSelection(event.target.value); }}>
            {rules.data?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label>Threshold ({rule.unit})<Input name="threshold" type="number" min="0.0001" max={rule.unit === "percent" ? 100 : 1_000_000_000}
          step="any" required defaultValue={rule.threshold} /></label>
        <label>Lookback (days)<Input name="days" type="number" min={1} max={30} required defaultValue={7} /></label>
        <label>Location
          <select name="locationId" className="block w-full rounded-md border bg-background p-2">
            <option value="">All accessible locations</option>
            {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
          </select>
        </label>
        {rule.unit === "percent" && <label>Minimum checkout sample<Input name="minimumSamples" type="number"
          min={1} max={100_000} required defaultValue={30} /></label>}
        <label className="flex items-center gap-2 self-center"><input name="includeApproved" type="checkbox" defaultChecked /> Include approved activity</label>
        <Button type="submit" disabled={preview.isPending}>Preview matches</Button>
      </form>}
      {rule && !preview.data && <p className="text-muted-foreground">{rule.limitation}</p>}
      {preview.isError && <p role="alert" className="text-destructive">{getErrorMessage(preview.error)}</p>}
      {preview.data && <div className="space-y-2 overflow-x-auto">
        <p className="font-medium">{preview.data.name} · Threshold {measure(preview.data.threshold, preview.data.unit)}</p>
        <p className="text-muted-foreground">{formatDateTime(preview.data.since)} to {formatDateTime(preview.data.asOf)}. {preview.data.limitation}</p>
        {preview.data.rows.length === 0 ? <p>No matches in this preview.</p> : <Table>
          <TableHeader><TableRow><TableHead>Evidence</TableHead><TableHead>Measured value</TableHead><TableHead>Review priority</TableHead></TableRow></TableHeader>
          <TableBody>{preview.data.rows.map((finding) => <TableRow key={finding.auditEventId ?? `branch-${finding.locationId}`}>
            <TableCell>
              <p>{locationName(finding.locationId)}</p>
              {finding.auditEventId !== null && <p className="text-xs text-muted-foreground">
                {finding.entityType.replaceAll("_", " ")} {finding.entityId !== null && `#${finding.entityId}`} · Audit #{finding.auditEventId}
                {finding.recordedAt && ` · ${formatDateTime(finding.recordedAt)}`}
              </p>}
            </TableCell>
            <TableCell>
              <p>{measure(finding.measuredValue, preview.data!.unit)}</p>
              {finding.expected !== null && <p className="text-xs">Expected {measure(finding.expected, preview.data!.unit)} · Recorded {measure(finding.actual, preview.data!.unit)}</p>}
              {finding.sampleSize !== null && <p className="text-xs">{finding.matches} refunded sales out of {finding.sampleSize} checkouts</p>}
            </TableCell>
            <TableCell>
              <p className="capitalize">{finding.severity}</p>
              <p className="text-xs text-muted-foreground">{finding.priorityReason}</p>
            </TableCell>
          </TableRow>)}</TableBody>
        </Table>}
        {preview.data.hasMore && <p>Showing the 50 largest matches. Narrow the preview to see a smaller set.</p>}
        {preview.data.rows.length > 0 && <p>{preview.data.review}</p>}
      </div>}
    </div>}
  </details>;
}
