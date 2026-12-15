import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { DetectionRuleSettings, detectionSeverities, type RuleDefinition, type RuleSettings } from "./DetectionRuleSettings";
import { employeeExceptionPermissions } from "./audit.api";
import { investigationPermissions } from "./investigations.api";

const statusLabels = {
  open: "Open", new: "New", acknowledged: "Acknowledged", under_review: "Under review", escalated: "Escalated",
  resolved: "Resolved", dismissed: "Dismissed", false_positive: "False positive", all: "All statuses",
};
const actionLabels: Record<string, string> = {
  acknowledge: "Acknowledge", review: "Start review", escalate: "Escalate", resolve: "Resolve", dismiss: "Dismiss",
  false_positive: "Mark false positive", reopen: "Reopen", assign: "Assign reviewer", note: "Add note",
  request_documentation: "Request supporting documentation",
};
type AlertRow = {
  id: number; status: keyof typeof statusLabels; severity: number; locationId: number | null; ruleKey: string;
  name: string; category: string; ruleRevision: number; occurrenceCount: number; lastSeenAt: string; reviewerName: string | null;
};
type Evidence = {
  auditEventId: number | null; entityType: string; entityId: number | null; recordedAt: string | null;
  expected: number | null; actual: number; measuredValue: number; exposure: number | null; approved: boolean;
  matches: number | null; sampleSize: number | null; priorityReason: string; windowFrom?: string; windowTo?: string;
};
type AlertDetail = Omit<AlertRow, "name" | "category" | "reviewerName"> & {
  version: number; reviewerUserId: number | null; firstSeenAt: string; reviewActions: string[];
  ruleSnapshot: RuleSettings & { title: string; review: string; limitation: string; unit: RuleDefinition["unit"]; definitionVersion: number };
  evidence: { id: number; detectedAt: string; evidence: Evidence }[];
  history: { id: number; recordedAt: string; actorUserId: number | null; action: string; metadata: { reason?: string; reviewerUserId?: number | null } }[];
};
const selectStyle = "w-full rounded-md border border-input bg-background p-2 text-sm";
const positive = (value: string | null) => value !== null && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 2_147_483_647 ? Number(value) : null;
const measure = (value: number, unit: RuleDefinition["unit"]) =>
  unit === "BDT" ? formatCurrency(value) : unit === "percent" ? `${value.toFixed(2)}%` : `${value} units`;

export default function LossPreventionPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const key = `${businessId}:${version}`;
  return <AlertCenter key={key} scopeKey={key} />;
}

function AlertCenter({ scopeKey }: { scopeKey: string }) {
  const [params, setParams] = useSearchParams();
  const locations = useSessionStore((state) => state.locations);
  const { hasPermission, hasAllPermissions } = usePermissions();
  const [tab, setTab] = useState<"queue" | "rules">("queue");
  const [status, setStatus] = useState("open");
  const [minimumSeverity, setMinimumSeverity] = useState("");
  const [locationId, setLocationId] = useState("");
  const [ruleKey, setRuleKey] = useState("");
  const [page, setPage] = useState(1);
  const selected = positive(params.get("alertId"));
  const canConfigure = hasPermission("settings.edit");
  const showingRules = tab === "rules" && canConfigure;
  const filters = { status, page, ...(minimumSeverity && { minimumSeverity }), ...(locationId && { locationId }), ...(ruleKey && { ruleKey }) };
  const definitions = useQuery({
    queryKey: ["loss-prevention", scopeKey, "definitions"],
    queryFn: async () => (await api.get<{ data: RuleDefinition[] }>("/loss-prevention/rules")).data.data,
  });
  const queue = useQuery({
    queryKey: ["loss-prevention", scopeKey, "alerts", filters], enabled: !showingRules,
    queryFn: async () => (await api.get<{ data: { rows: AlertRow[]; hasNext: boolean } }>("/loss-prevention/alerts", { params: filters })).data.data,
    refetchInterval: 60_000,
  });
  function openAlert(id: number | null) {
    setParams((current) => {
      if (id === null) current.delete("alertId");
      else current.set("alertId", String(id));
      return current;
    });
  }
  const locationName = (id: number | null) => id === null ? "Business-wide" : locations.find((location) => location.id === id)?.name ?? `Location #${id}`;

  return <PageContainer>
    <PageHeader title="Loss prevention" actions={<>
      {hasAllPermissions(investigationPermissions) && <Button variant="outline" nativeButton={false}
        render={<Link to="/loss-prevention" />}>Case dashboard</Button>}
      {hasAllPermissions(employeeExceptionPermissions) && <Button variant="outline" nativeButton={false}
        render={<Link to="/loss-prevention/employee-exceptions" />}>Employee exceptions</Button>}
      <Button variant="outline" nativeButton={false} render={<Link to="/audit-logs" />}>Preview rules</Button>
    </>} />
    {canConfigure && <div className="flex gap-2" aria-label="Loss prevention views">
      <Button aria-pressed={!showingRules} variant={showingRules ? "outline" : "default"} onClick={() => setTab("queue")}>Alerts</Button>
      <Button aria-pressed={showingRules} variant={showingRules ? "default" : "outline"} onClick={() => setTab("rules")}>Rule settings</Button>
    </div>}
    {showingRules ? (definitions.isError ? <p role="alert">Unable to load rule definitions.</p>
      : definitions.data ? <DetectionRuleSettings definitions={definitions.data} scopeKey={scopeKey} />
      : <p role="status">Loading rule definitions…</p>) : <section className="space-y-4">
      <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <label>Status<select className={selectStyle} value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}>
          {Object.entries(statusLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label>Minimum severity<select className={selectStyle} value={minimumSeverity} onChange={(event) => { setMinimumSeverity(event.target.value); setPage(1); }}>
          <option value="">Any severity</option>
          {detectionSeverities.map((severity) => <option key={severity} value={severity}>{severity}</option>)}
        </select></label>
        <label>Location<select className={selectStyle} value={locationId} onChange={(event) => { setLocationId(event.target.value); setPage(1); }}>
          <option value="">All accessible locations</option>
          {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select></label>
        <label>Rule<select className={selectStyle} value={ruleKey} onChange={(event) => { setRuleKey(event.target.value); setPage(1); }}>
          <option value="">All rules</option>
          {definitions.data?.map((rule) => <option key={rule.id} value={rule.id}>{rule.name}</option>)}
        </select></label>
      </div>
      {queue.isPending ? <p role="status">Loading alerts…</p> : queue.isError ? <p role="alert">Unable to load alerts.</p>
        : queue.data.rows.length === 0 ? <p>No alerts match these filters.</p>
        : <div className="overflow-x-auto rounded-lg border"><Table>
          <TableHeader><TableRow><TableHead>Alert</TableHead><TableHead>Location</TableHead><TableHead>Severity</TableHead>
            <TableHead>Status</TableHead><TableHead>Last detected</TableHead></TableRow></TableHeader>
          <TableBody>{queue.data.rows.map((alert) => <TableRow key={alert.id}>
            <TableCell><Button size="sm" variant="link" onClick={() => openAlert(alert.id)} className="h-auto px-0 text-wrap">{alert.name}</Button>
              <p className="text-xs text-muted-foreground">{alert.category} · {alert.occurrenceCount} recorded {alert.occurrenceCount === 1 ? "match" : "matches"}</p></TableCell>
            <TableCell>{locationName(alert.locationId)}</TableCell>
            <TableCell className="capitalize">{detectionSeverities[alert.severity]}</TableCell>
            <TableCell>{statusLabels[alert.status]}
              {alert.reviewerName && <p className="text-xs text-muted-foreground">{alert.reviewerName}</p>}</TableCell>
            <TableCell>{formatDateTime(alert.lastSeenAt)}</TableCell>
          </TableRow>)}</TableBody>
        </Table></div>}
      {(page > 1 || queue.data?.hasNext) && <div className="flex justify-end gap-2">
        <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <Button variant="outline" disabled={!queue.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </section>}
    {selected !== null && <AlertReview key={selected} alertId={selected} scopeKey={scopeKey} close={() => openAlert(null)} locationName={locationName} />}
  </PageContainer>;
}

function AlertReview({ alertId, scopeKey, close, locationName }: {
  alertId: number; scopeKey: string; close: () => void; locationName: (id: number | null) => string;
}) {
  const { hasPermission } = usePermissions();
  const canReview = hasPermission("loss_prevention.review");
  const [action, setAction] = useState("note");
  const [reason, setReason] = useState("");
  const [reviewerUserId, setReviewerUserId] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const client = useQueryClient();
  const path = `/loss-prevention/alerts/${alertId}`;
  const details = useQuery({
    queryKey: ["loss-prevention", scopeKey, "alert", alertId],
    queryFn: async () => (await api.get<{ data: AlertDetail }>(path)).data.data,
  });
  const data = details.data;
  const reviewers = useQuery({
    queryKey: ["loss-prevention", scopeKey, "reviewers", alertId], enabled: canReview && action === "assign",
    queryFn: async () => (await api.get<{ data: { id: number; name: string }[] }>(`${path}/reviewers`)).data.data,
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data) return;
    setSaving(true);
    setError("");
    try {
      await api.post(`${path}/actions`, {
        action, reason, version: data.version, ...(action === "assign" && { reviewerUserId: reviewerUserId ? Number(reviewerUserId) : null }),
      });
      setReason("");
      setAction("note");
      await client.invalidateQueries({ queryKey: ["loss-prevention", scopeKey] });
    } catch (err) {
      setError(getErrorMessage(err));
      await details.refetch();
    } finally { setSaving(false); }
  }

  return <section className="space-y-4 rounded-lg border p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">{data?.ruleSnapshot.title ?? `Alert #${alertId}`}</h2>
      <Button variant="outline" size="sm" onClick={close}>Close alert</Button>
    </div>
    {details.isPending && <p role="status">Loading alert…</p>}
    {details.isError && <p role="alert">Unable to open this alert.</p>}
    {data && <>
      <p className="text-sm">
        #{data.id} · {locationName(data.locationId)} · {statusLabels[data.status]} · Rule revision {data.ruleRevision}
      </p>
      <p className="text-sm">Threshold {measure(data.ruleSnapshot.threshold, data.ruleSnapshot.unit)}. {data.ruleSnapshot.review}</p>
      <p className="text-sm text-muted-foreground">{data.ruleSnapshot.limitation}</p>
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Evidence ({data.occurrenceCount})</h3>
        {data.evidence.map(({ id, evidence, detectedAt }) => <div key={id} className="rounded-md border p-3 text-sm">
          <div className="flex flex-wrap items-baseline gap-2">
            <p className="font-medium">{measure(evidence.measuredValue, data.ruleSnapshot.unit)}</p>
            <p className="text-xs text-muted-foreground">{formatDateTime(evidence.recordedAt ?? detectedAt)}</p>
          </div>
          {evidence.expected !== null && <p>Expected {measure(evidence.expected, data.ruleSnapshot.unit)} · Recorded {measure(evidence.actual, data.ruleSnapshot.unit)}</p>}
          {evidence.sampleSize !== null && <p>{evidence.matches} refunded sales out of {evidence.sampleSize} checkouts</p>}
          {evidence.windowFrom && evidence.windowTo && <p>Cohort window {formatDateTime(evidence.windowFrom)} to {formatDateTime(evidence.windowTo)}</p>}
          {evidence.exposure !== null && <p>Value under review {formatCurrency(evidence.exposure)}</p>}
          <p>{evidence.priorityReason}</p>
          {evidence.auditEventId !== null && <Link className="text-primary underline" to={`/audit-logs?auditEventId=${evidence.auditEventId}`}>
            {evidence.entityType.replaceAll("_", " ")} {evidence.entityId !== null && `#${evidence.entityId}`} · Audit #{evidence.auditEventId}
          </Link>}
        </div>)}
        {data.occurrenceCount > data.evidence.length && <p className="text-xs">Showing the latest 25 matches.</p>}
      </div>
      {canReview && <form className="space-y-3 rounded-md border p-3 text-sm" onSubmit={(event) => { void submit(event); }}>
        <label>Review action<select className={selectStyle} value={action} onChange={(event) => setAction(event.target.value)}>
          {data.reviewActions.map((value) => <option key={value} value={value}>{actionLabels[value]}</option>)}
        </select></label>
        {action === "assign" && <label>Reviewer<select className={selectStyle} aria-label="Reviewer" value={reviewerUserId}
          disabled={reviewers.isPending || reviewers.isError} onChange={(event) => setReviewerUserId(event.target.value)}>
          <option value="">Unassigned</option>
          {reviewers.data?.map((reviewer) => <option key={reviewer.id} value={reviewer.id}>{reviewer.name}</option>)}
        </select></label>}
        {action === "assign" && reviewers.isError && <p role="alert">Unable to load eligible reviewers.</p>}
        <label>Reason<Textarea required minLength={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <Button type="submit" disabled={saving || !data.reviewActions.includes(action) || (action === "assign" && !reviewers.data)}>Save review</Button>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </form>}
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Review history</h3>
        {data.history.length === 0 && <p className="text-sm text-muted-foreground">No review actions recorded.</p>}
        {data.history.map((entry) => <div key={entry.id} className="text-sm">
          <p className="font-medium">{actionLabels[entry.action.replace("loss_prevention.alert.", "")] ?? entry.action}</p>
          {entry.metadata.reason && <p className="whitespace-pre-wrap">{entry.metadata.reason}</p>}
          <p className="text-xs text-muted-foreground">{formatDateTime(entry.recordedAt)}{entry.actorUserId && ` · User #${entry.actorUserId}`}
            {entry.metadata.reviewerUserId && ` · Assigned to #${entry.metadata.reviewerUserId}`}</p>
        </div>)}
      </div>
    </>}
  </section>;
}
