import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Calculator, ChevronLeft, ChevronRight, ClipboardList } from "lucide-react";
import { Link } from "react-router";
import { EmptyState } from "@/components/common/EmptyState";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatNumber } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { actionLabels, actionStatusFilters, actionStatusLabels, actionStatuses, actionTypes, getAction, getActions, updateAction,
  type ActionChange, type ActionDetail, type ActionFilters, type ActionStatus } from "./inventoryActions.api";
import { clearancePromotionLink } from "./inventoryOperations.api";
import { healthMoney, healthQuantity, healthTimestamp } from "./inventoryHealth.presentation";
import { filterSelectClass } from "./StockWorklist";

function actionTone(status: ActionStatus) {
  return status === "completed" ? "success" : status === "in_progress" || status === "under_review" ? "info" :
    status === "snoozed" ? "warning" : "neutral";
}

function localDateTime(value: string | null) {
  if (!value) return undefined;
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function ActionForm({ data, scopeKey }: { data: ActionDetail; scopeKey: string }) {
  const [status, setStatus] = useState(data.status);
  const [note, setNote] = useState("");
  const [assignee, setAssignee] = useState(data.assigneeUserId === null ? "" : String(data.assigneeUserId));
  const ownerQuery = useQueryClient();
  const update = useMutation({
    mutationFn: (input: ActionChange) => updateAction(data.key, input),
    onSuccess: async () => {
      await Promise.all([
        ownerQuery.invalidateQueries({ queryKey: ["inventory-health-action-detail", scopeKey, data.key] }),
        ownerQuery.invalidateQueries({ queryKey: ["inventory-health-actions", scopeKey] }),
      ]);
    },
  });
  const nextAssignee = assignee === "" ? null : Number(assignee);
  const reassigned = nextAssignee !== data.assigneeUserId;
  const needsNote = status === "completed" || status === "dismissed" || (status === data.status && status !== "snoozed" && !reassigned);
  const options = actionStatuses.filter((item) => item === data.status || data.allowedStatuses.includes(item));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const end = String(new FormData(event.currentTarget).get("snoozedUntil") ?? "");
    update.mutate({
      revision: data.revision, status,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(reassigned ? { assigneeUserId: nextAssignee } : {}),
      ...(status === "snoozed" && end ? { snoozedUntil: new Date(end).toISOString() } : {}),
    });
  }
  return <Card>
    <CardHeader><CardTitle>Record action</CardTitle>
      <CardDescription>Update the review status or record what was decided.</CardDescription></CardHeader>
    <CardContent>
      <form onSubmit={submit} className="space-y-3">
        <label className="grid gap-1 text-sm font-medium">Status<select className={filterSelectClass} value={status}
          onChange={(event) => setStatus(options.find((item) => item === event.target.value) ?? data.status)}>
          {options.map((item) => <option key={item} value={item}>{actionStatusLabels[item]}</option>)}
        </select></label>
        <label className="grid gap-1 text-sm font-medium">Assignee<select className={filterSelectClass} value={assignee}
          onChange={(event) => setAssignee(event.target.value)}>
          <option value="">Unassigned</option>
          {data.assigneeUserId !== null && !data.assignees.some((person) => person.id === data.assigneeUserId) &&
            <option value={data.assigneeUserId}>{data.assignedTo ?? "Previous assignee"}</option>}
          {data.assignees.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select></label>
        {status === "snoozed" && <label className="grid gap-1 text-sm font-medium">Snooze until (your local time)
          <Input name="snoozedUntil" type="datetime-local" defaultValue={localDateTime(data.snoozedUntil)} required />
        </label>}
        <label className="grid gap-1 text-sm font-medium">Action note
          <Textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={1000} required={needsNote} />
        </label>
        <Button type="submit" disabled={update.isPending}>{update.isPending ? "Saving…" : "Save action"}</Button>
        {update.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(update.error)}</p>}
      </form>
    </CardContent>
  </Card>;
}

function RecommendationDetail({ action, scopeKey, back, simulateLink, variantLink, canViewCost, canManagePromotions }: {
  action: string; scopeKey: string; back: string; simulateLink: (variantId: number, locationId: number) => string;
  variantLink: (variantId: number, locationId: number) => string; canViewCost: boolean; canManagePromotions: boolean;
}) {
  const [before, setBefore] = useState<number | null>(null);
  const detail = useQuery({
    queryKey: ["inventory-health-action-detail", scopeKey, action, before],
    queryFn: ({ signal }) => getAction(action, before, signal), retry: false,
  });
  const data = detail.data;
  return <div className="space-y-4">
    <Link to={back} className={buttonVariants({ variant: "ghost", size: "sm" })}><ArrowLeft aria-hidden="true" /> Back to recommendations</Link>
    {detail.isPending ? <Skeleton className="h-36" />
      : detail.isError ? <div role="alert"><EmptyState title="Could not load recommendation" description={getErrorMessage(detail.error)}
        action={<Button variant="outline" onClick={() => void detail.refetch()}>Try again</Button>} /></div>
      : data && <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{actionLabels[data.type]}</CardTitle>
                <StatusBadge tone={actionTone(data.status)}>{actionStatusLabels[data.status]}</StatusBadge>
              </div>
              <CardDescription>{data.evidence.variantName} · {data.evidence.locationName}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!data.active && <p className="rounded-md border bg-muted/40 p-3 text-sm">The current stock and sales evidence no longer triggers this recommendation. The last recorded evidence follows.</p>}
              <p className="text-sm">{data.evidence.reason}</p>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {[
                  ["Available", healthQuantity(data.evidence.available, data.evidence.unitLabel)],
                  ["Units to review", healthQuantity(data.evidence.suggestedQuantity, data.evidence.unitLabel)],
                  ...(data.knownExposure === null ? [] : [["Known available stock cost", healthMoney(data.knownExposure, data.currency)]]),
                  ...(data.evidence.onOrder === undefined ? [] : [["Open purchases", healthQuantity(data.evidence.onOrder, data.evidence.unitLabel)]]),
                  ...(data.evidence.inTransit === undefined ? [] : [["Inbound transfers", healthQuantity(data.evidence.inTransit, data.evidence.unitLabel)]]),
                  ...(data.evidence.targetQuantity == null ? [] : [["30-day demand target", healthQuantity(data.evidence.targetQuantity, data.evidence.unitLabel)]]),
                  ...(data.evidence.supplierName ? [["Supplier", data.evidence.supplierName], ["Source purchase", data.evidence.purchaseNumber]] : []),
                  ...(data.supplierCreditEstimate === null ? [] : [["Estimated goods credit", healthMoney(String(data.supplierCreditEstimate), data.currency)]]),
                  ...(data.snoozedUntil ? [["Snoozed until", healthTimestamp(data.snoozedUntil, data.timezone)]] : []),
                  ...(data.assignedTo ? [["Assigned to", data.assignedTo]] : []),
                ].map(([label, value]) => <div key={label} className="rounded-md bg-muted/40 p-2.5">
                  <dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-1 font-medium">{value}</dd>
                </div>)}
              </dl>
              {data.type === "supplier_return" && <p className="text-xs text-muted-foreground">Confirm the supplier’s terms and acceptance. Alternative purchase lines may share the same available stock.</p>}
              <div className="flex flex-wrap gap-2">
                <Link to={variantLink(data.variantId, data.locationId)} className={buttonVariants({ variant: "outline", size: "sm" })}>Variant details <ArrowUpRight aria-hidden="true" /></Link>
                {data.returnDraft && <Link
                  to={`/purchase-return/${data.returnDraft.purchaseId}?focusItem=${data.returnDraft.purchaseItemId}&suggestedQuantity=${data.returnDraft.quantity}`}
                  className={buttonVariants({ size: "sm" })}>Review supplier return</Link>}
                {canManagePromotions && data.active && data.type === "clearance" &&
                  <Link to={clearancePromotionLink(data.variantId, data.locationId)} className={buttonVariants({ variant: "outline", size: "sm" })}>Draft promotion</Link>}
                {canViewCost && data.active && data.type === "clearance" &&
                  <Link to={simulateLink(data.variantId, data.locationId)} className={buttonVariants({ size: "sm" })}><Calculator aria-hidden="true" /> Simulate clearance</Link>}
              </div>
            </CardContent>
          </Card>
          {data.canManage && before === null && <ActionForm key={`${data.key}:${data.revision}`} data={data} scopeKey={scopeKey} />}
        </div>
        <Card>
          <CardHeader><CardTitle>Action history</CardTitle>
            {data.trackedAt && <CardDescription>First tracked {healthTimestamp(data.trackedAt, data.timezone)}</CardDescription>}</CardHeader>
          <CardContent>
            {data.history.length === 0 ? <p className="text-sm text-muted-foreground">No actions recorded yet.</p>
              : <ol className="divide-y">
                {data.history.map((entry) => <li key={entry.id} className="space-y-1 py-3 first:pt-0">
                  <p className="text-sm font-medium">{entry.fromStatus === entry.toStatus ? actionStatusLabels[entry.toStatus]
                    : `${actionStatusLabels[entry.fromStatus]} → ${actionStatusLabels[entry.toStatus]}`}</p>
                  <p className="text-xs text-muted-foreground">{entry.actorName ?? "Former user"} · {healthTimestamp(entry.createdAt, data.timezone)}</p>
                  {entry.note && <p className="text-sm break-words whitespace-pre-wrap">{entry.note}</p>}
                  {(entry.toAssigneeName || entry.fromAssigneeName) && <p className="text-xs text-muted-foreground">
                    {entry.toAssigneeName ? `Assigned to ${entry.toAssigneeName}` : `Unassigned from ${entry.fromAssigneeName}`}
                  </p>}
                  {entry.snoozedUntil && <p className="text-xs text-muted-foreground">Until {healthTimestamp(entry.snoozedUntil, data.timezone)}</p>}
                </li>)}
              </ol>}
            <div className="mt-3 flex gap-2">
              {before !== null && <Button variant="outline" size="sm" onClick={() => setBefore(null)}>Latest actions</Button>}
              {data.before !== null && <Button variant="outline" size="sm" onClick={() => setBefore(data.before)}>Earlier actions</Button>}
            </div>
          </CardContent>
        </Card>
      </div>}
  </div>;
}

export function InventoryActionCenter({ filters, scopeKey, action, detailLink, back, simulateLink, variantLink, canViewCost, canViewSupplier, canManagePromotions, update }: {
  filters: ActionFilters; scopeKey: string; action: string | null; detailLink: (key: string) => string; back: string;
  simulateLink: (variantId: number, locationId: number) => string; variantLink: (variantId: number, locationId: number) => string;
  canViewCost: boolean; canViewSupplier: boolean; canManagePromotions: boolean; update: (values: Record<string, string | null>) => void;
}) {
  const query = useQuery({
    queryKey: ["inventory-health-actions", scopeKey, filters],
    queryFn: ({ signal }) => getActions(filters, signal),
    enabled: action === null, retry: false,
    placeholderData: (previous, prior) => prior?.queryKey[1] === scopeKey ? previous : undefined,
  });
  if (action !== null) return <RecommendationDetail key={action} action={action} scopeKey={scopeKey} back={back}
    simulateLink={simulateLink} variantLink={variantLink} canViewCost={canViewCost} canManagePromotions={canManagePromotions} />;
  const data = query.data;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1 text-xs font-medium">Recommendation<select className={filterSelectClass} value={filters.type ?? ""}
          onChange={(event) => update({ actionType: event.target.value || null, page: null })}>
          <option value="">All types</option>
          {actionTypes.filter((type) => type !== "supplier_return" || canViewSupplier).map((type) =>
            <option key={type} value={type}>{actionLabels[type]}</option>)}
        </select></label>
        <label className="grid gap-1 text-xs font-medium">Status<select className={filterSelectClass} value={filters.status}
          onChange={(event) => update({ actionStatus: event.target.value, page: null })}>
          {actionStatusFilters.map((status) => <option key={status} value={status}>{status === "active" ? "Needs attention" :
            status === "all" ? "All statuses" : actionStatusLabels[status]}</option>)}
        </select></label>
      </div>
      {data && !query.isPlaceholderData && <p className="text-xs text-muted-foreground">
        Evidence evaluated {healthTimestamp(data.asOf, data.timezone)}
      </p>}
    </div>
    {query.isPending || query.isPlaceholderData ? <Skeleton className="h-36" />
      : query.isError ? <div role="alert"><EmptyState title="Could not load the Action Center"
        description={getErrorMessage(query.error)} action={<Button variant="outline" onClick={() => void query.refetch()}>Try again</Button>} /></div>
      : data && <>
        {data.rows.length === 0 ? <EmptyState icon={ClipboardList} title="No matching recommendations"
          description="Choose another status or location to review more stock." />
          : <div className="overflow-hidden rounded-lg border bg-card">
            <Table aria-label="Inventory recommendations">
              <TableHeader><TableRow className="bg-muted/40">
                <TableHead>Recommendation</TableHead><TableHead>Evidence</TableHead><TableHead>Priority</TableHead>
                <TableHead>Units to review</TableHead><TableHead>Status</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {data.rows.map((row) => <TableRow key={row.key}>
                  <TableCell className="min-w-44">
                    <Link to={detailLink(row.key)} className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                      aria-label={`${actionLabels[row.type]} for ${row.evidence.variantName} at ${row.evidence.locationName}`}>
                      {actionLabels[row.type]} <ArrowUpRight className="size-3" aria-hidden="true" />
                    </Link>
                    <div className="text-xs text-muted-foreground">{row.evidence.variantName} · {row.evidence.locationName}</div>
                  </TableCell>
                  <TableCell className="min-w-56 max-w-lg text-muted-foreground whitespace-normal">{row.evidence.reason}</TableCell>
                  <TableCell><StatusBadge tone={row.evidence.priority === "high" ? "danger" : "warning"}>{row.evidence.priority === "high" ? "High" : "Medium"}</StatusBadge></TableCell>
                  <TableCell>{healthQuantity(row.evidence.suggestedQuantity, row.evidence.unitLabel)}</TableCell>
                  <TableCell><StatusBadge tone={actionTone(row.status)}>{actionStatusLabels[row.status]}</StatusBadge>
                    {!row.active && <div className="mt-1 text-xs text-muted-foreground">Condition cleared</div>}</TableCell>
                </TableRow>)}
              </TableBody>
            </Table>
          </div>}
        {(data.total > data.limit || data.page > 1) && <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <p>{formatNumber(data.total)} recommendations · Page {data.page} of {Math.max(1, Math.ceil(data.total / data.limit))}</p>
          <div className="flex gap-2">
            <Button variant="outline" size="icon" aria-label="Previous recommendations page" disabled={data.page <= 1}
              onClick={() => update({ page: String(data.page - 1) })}><ChevronLeft aria-hidden="true" /></Button>
            <Button variant="outline" size="icon" aria-label="Next recommendations page" disabled={data.page * data.limit >= data.total}
              onClick={() => update({ page: String(data.page + 1) })}><ChevronRight aria-hidden="true" /></Button>
          </div>
        </div>}
      </>}
  </div>;
}
