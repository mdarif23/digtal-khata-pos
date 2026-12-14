import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { createSupplierIssue, issueCategories, issueCauses, issueLinkLabels, issueStatuses, listSupplierIssueEvents, listSupplierIssues, resolutions, updateSupplierIssue,
  type Assignee, type Issue, type IssueCategory, type IssueCause, type IssueLink, type IssueResolution, type IssueStatus, type NewIssue } from "../api/supplierIssues.api";
import { formatProcurementAmount } from "../utils/priceMath";

const field = "grid gap-1";
const select = "h-9 rounded-md border bg-background px-2";
const text = (data: FormData, name: string) => String(data.get(name) ?? "").trim() || null;
const decimal = (data: FormData, name: string) => {
  const value = text(data, name);
  return value === null ? null : Number(value);
};

function issueRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function AssignmentFields({ assignees, issue }: { assignees: Assignee[]; issue?: Issue }) {
  return <div className="grid gap-2 sm:grid-cols-2">
    <label className={field}>Assigned employee<select name="assignee" className={select} defaultValue={issue?.assignedUserId ?? ""}>
      <option value="">Unassigned</option>
      {issue?.assignedUserId && !assignees.some(({ id }) => id === issue.assignedUserId) &&
        <option value={issue.assignedUserId}>Previously assigned employee</option>}
      {assignees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
    </select></label>
    <label className={field}>Target resolution date<Input name="targetDate" type="date" defaultValue={issue?.targetDate ?? ""} /></label>
  </div>;
}

function IssueCauseField({ value = "undetermined" }: { value?: IssueCause }) {
  return <label className={field}>Cause<select name="cause" className={select} defaultValue={value}>
    {Object.entries(issueCauses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
  </select></label>;
}

function NewIssueForm({ supplierId, assignees, onSaved, onCancel, purchaseNumber }: {
  supplierId: number; assignees: Assignee[]; onSaved: () => Promise<void>; onCancel: () => void; purchaseNumber?: string;
}) {
  const previous = useRef<{ key: string; id: string } | null>(null);
  const add = useMutation({ mutationFn: (input: NewIssue) => createSupplierIssue(supplierId, input), onSuccess: onSaved });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const links = Object.fromEntries((Object.keys(issueLinkLabels) as IssueLink[]).flatMap((key) => {
      const value = decimal(data, key);
      return value === null ? [] : [[key, value]];
    }));
    const payload = {
      category: text(data, "category") as IssueCategory, title: text(data, "title") ?? "", evidence: text(data, "evidence") ?? "",
      cause: text(data, "cause") as IssueCause,
      purchaseNumber: text(data, "purchaseNumber"), links, quantity: decimal(data, "quantity"), estimatedExposure: decimal(data, "exposure"),
      assignedUserId: decimal(data, "assignee"), targetDate: text(data, "targetDate"),
    };
    const key = JSON.stringify(payload);
    const id = previous.current?.key === key ? previous.current.id : issueRequestId();
    previous.current = { key, id };
    add.mutate({ ...payload, requestId: id });
  }
  return <form className="space-y-2 rounded border p-3" onSubmit={submit}>
    <div className="grid gap-2 sm:grid-cols-2">
      <label className={field}>Issue type<select name="category" className={select} required defaultValue="">
        <option value="" disabled>Choose a type</option>
        {Object.entries(issueCategories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className={field}>Title<Input name="title" required minLength={3} maxLength={150} /></label>
      <IssueCauseField />
      <label className={field}>Purchase order number<Input name="purchaseNumber" maxLength={50} defaultValue={purchaseNumber ?? ""} /></label>
      <label className={field}>Affected quantity in base units<Input name="quantity" type="number" min={0.001} step={0.001} /></label>
      <label className={field}>Estimated exposure<Input name="exposure" type="number" min={0} step={0.01} /></label>
    </div>
    <label className={field}>Evidence and notes<Textarea name="evidence" required minLength={3} maxLength={2000} /></label>
    <details className="rounded border p-2"><summary className="cursor-pointer">Link supporting records</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {Object.entries(issueLinkLabels).map(([key, label]) => <label className={field} key={key}>{label}<Input name={key} type="number" min={1} step={1} /></label>)}
      </div>
    </details>
    <AssignmentFields assignees={assignees} />
    <div className="flex gap-2"><Button type="submit" size="sm" disabled={add.isPending}>Save issue</Button>
      <Button type="button" variant="outline" size="sm" disabled={add.isPending} onClick={onCancel}>Cancel</Button></div>
    {add.isError && <p role="alert" className="text-destructive">{getErrorMessage(add.error)}</p>}
  </form>;
}

function IssueUpdate({ supplierId, issue, assignees, refresh }: { supplierId: number; issue: Issue; assignees: Assignee[]; refresh: () => Promise<void> }) {
  const [status, setStatus] = useState<IssueStatus>(issue.status);
  const [resolution, setResolution] = useState<IssueResolution | "">("");
  const update = useMutation({ mutationFn: (data: FormData) => {
    const referenceId = decimal(data, "referenceId");
    const type = resolution === "replacement" ? "receiving_record" : "purchase_return";
    const assigned = decimal(data, "assignee");
    const date = text(data, "targetDate");
    return updateSupplierIssue(supplierId, issue.id, {
      expectedVersion: issue.version, status, note: text(data, "note") ?? "",
      cause: text(data, "cause") as IssueCause,
      assignedUserId: assigned, targetDate: date,
      ...(status === "resolved" && resolution ? { resolution, ...(referenceId ? { reference: { type, id: referenceId } } : {}) } : {}),
    });
  }, onSuccess: refresh });
  return <details className="rounded border p-2">
    <summary className="cursor-pointer">Update issue</summary>
    <form className="mt-2 space-y-2" onSubmit={(event) => { event.preventDefault(); update.mutate(new FormData(event.currentTarget)); }}>
      <label className={field}>Status<select className={select} value={status} onChange={(event) => setStatus(event.target.value as IssueStatus)}>
        {[issue.status, ...issue.nextStatuses].map((key) => <option key={key} value={key}>{issueStatuses[key]}</option>)}
      </select></label>
      {status === "resolved" && <>
        <label className={field}>Resolution<select className={select} value={resolution} required onChange={(event) => setResolution(event.target.value as IssueResolution)}>
          <option value="" disabled>Choose a resolution</option>
          {Object.entries(resolutions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        {(resolution === "replacement" || resolution === "supplier_credit") && <label className={field}>
          {resolution === "replacement" ? "Replacement receipt ID" : "Completed purchase return ID"}
          <Input key={resolution} name="referenceId" type="number" min={1} step={1} />
        </label>}
      </>}
      <IssueCauseField value={issue.cause} />
      <AssignmentFields issue={issue} assignees={assignees} />
      <label className={field}>Update note<Textarea name="note" required minLength={3} maxLength={2000} /></label>
      <Button type="submit" size="sm" disabled={update.isPending}>Record update</Button>
      {update.isError && <p role="alert" className="text-destructive">{getErrorMessage(update.error)}</p>}
    </form>
  </details>;
}

function IssueHistory({ supplierId, issue, scope }: { supplierId: number; issue: Issue; scope: string }) {
  const [enabled, setEnabled] = useState(false);
  const [page, setPage] = useState(1);
  const history = useQuery({
    queryKey: ["supplier-issue-history", scope, supplierId, issue.id, issue.version, page],
    queryFn: () => listSupplierIssueEvents(supplierId, issue.id, page), enabled,
  });
  return <details onToggle={(event) => setEnabled(event.currentTarget.open)}>
    <summary className="cursor-pointer">Issue history</summary>
    {enabled && <div className="space-y-1 pt-2">
      {history.isPending && <p role="status">Loading updates…</p>}
      {history.isError && <p role="alert" className="text-destructive">{getErrorMessage(history.error)}</p>}
      {history.data?.events.map((event) => <p key={event.id} className="break-words"><span className="text-muted-foreground">
        {new Date(event.createdAt).toLocaleDateString()} · {issueStatuses[event.status]} · {issueCauses[event.cause]} · </span>{event.note}</p>)}
      {(page > 1 || history.data?.hasNextPage) && <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button size="sm" variant="ghost" disabled={!history.data?.hasNextPage} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </div>}
  </details>;
}

export function SupplierIssuesPanel({ supplierId, canManage, purchaseNumber }: { supplierId: number; canManage: boolean; purchaseNumber?: string }) {
  const scope = useSessionStore((state) => `${state.businessId}:${state.activeLocationId}`);
  return <SupplierIssues key={`${scope}:${supplierId}:${purchaseNumber ?? ""}`} scope={scope} supplierId={supplierId} canManage={canManage}
    {...(purchaseNumber === undefined ? {} : { purchaseNumber })} />;
}

function SupplierIssues({ supplierId, canManage, purchaseNumber, scope }: { supplierId: number; canManage: boolean; purchaseNumber?: string; scope: string }) {
  const [expanded, setExpanded] = useState(!!purchaseNumber);
  const [creating, setCreating] = useState(!!purchaseNumber && canManage);
  const [page, setPage] = useState(1);
  const client = useQueryClient();
  const result = useQuery({ queryKey: ["supplier-issues", scope, supplierId, page], queryFn: () => listSupplierIssues(supplierId, page), enabled: expanded });
  const data = result.data;
  async function refresh() {
    await Promise.all([result.refetch(), client.invalidateQueries({ queryKey: ["supplier-risk"] }), client.invalidateQueries({ queryKey: ["supplier-finance"] })]);
  }
  return <details open={expanded} className="rounded-lg border bg-card p-4" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Supplier issues and disputes</summary>
    {expanded && <div className="mt-3 space-y-3 text-sm">
      {result.isPending && <p role="status">Loading supplier issues…</p>}
      {result.isError && <p role="alert" className="text-destructive">{getErrorMessage(result.error)}</p>}
      {data && <>
        <p>{data.summary.reduce((sum, row) => sum + row.open, 0)} open · {data.summary.reduce((sum, row) => sum + row.overdue, 0)} overdue
          {" · "}{data.summary.reduce((sum, row) => sum + row.resolved, 0)} resolved.</p>
        {data.summary.length > 0 && <details><summary className="cursor-pointer">Resolution history by issue type</summary>
          <ul className="space-y-1 pt-2">{data.summary.map((row) => <li key={`${row.category}:${row.cause}:${row.currency}`}>
            {issueCategories[row.category]} · {issueCauses[row.cause]} · {row.count} issues · {row.closedUnresolved} closed unresolved
            {row.resolved > 0 && ` · ${(row.resolvedHours / row.resolved / 24).toFixed(1)} mean days to resolution`}
            {row.recovered > 0 && ` · ${formatProcurementAmount(row.recovered, row.currency)} verified credits`}
          </li>)}</ul>
        </details>}
        {canManage && (creating ? <NewIssueForm supplierId={supplierId} assignees={data.assignees}
          {...(purchaseNumber === undefined ? {} : { purchaseNumber })}
          onSaved={async () => { setCreating(false); setPage(1); await refresh(); }} onCancel={() => setCreating(false)} />
          : <Button type="button" size="sm" onClick={() => setCreating(true)}>Record supplier issue</Button>)}
        {data.issues.map((issue) => <article key={issue.id} className="space-y-2 rounded border p-3">
          <h4 className="font-semibold">#{issue.id} {issue.title} <Badge variant="secondary">{issueStatuses[issue.status]}</Badge></h4>
          <p className="text-muted-foreground">{issueCategories[issue.category]} · {issueCauses[issue.cause]} · {issue.targetDate ? `Target ${issue.targetDate}` : "No resolution target"}
            {issue.assignedUserId && ` · ${data.assignees.find((employee) => employee.id === issue.assignedUserId)?.name ?? `Employee #${issue.assignedUserId}`}`}</p>
          <p className="break-words">{issue.evidence}</p>
          {issue.estimatedExposure !== null && <p>Estimated exposure {formatProcurementAmount(issue.estimatedExposure, issue.currency)}</p>}
          {issue.resolution && <p>Resolution {resolutions[issue.resolution]}{issue.resolutionRefId && ` · Linked record #${issue.resolutionRefId}`}
            {issue.recoveredAmount !== null && ` · Verified credit ${formatProcurementAmount(issue.recoveredAmount, issue.currency)}`}</p>}
          {issue.purchaseId && <p>Purchase ID {issue.purchaseId} {Object.entries(issue.links).map(([key, value]) => ` · ${issueLinkLabels[key as IssueLink]} ${value}`)}</p>}
          <IssueHistory key={issue.version} supplierId={supplierId} issue={issue} scope={scope} />
          {canManage && issue.nextStatuses.length > 0 && <IssueUpdate key={issue.version} supplierId={supplierId} issue={issue} assignees={data.assignees} refresh={refresh} />}
        </article>)}
        {(page > 1 || data.hasNextPage) && <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={page === 1 || creating} onClick={() => setPage(page - 1)}>Previous</Button>
          Page {page}
          <Button size="sm" variant="outline" disabled={!data.hasNextPage || creating} onClick={() => setPage(page + 1)}>Next</Button>
        </div>}
      </>}
    </div>}
  </details>;
}
