import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useFinancialApproval } from "@/features/finance/components/useFinancialApproval";
import { ReceiptPrintDialog } from "@/features/pos/components/receipt/ReceiptPrintDialog";
import type { SaleReceiptData } from "@/features/pos/types/receipt.types";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { caseGet, caseLabel, caseOutcomes, casePath, casePost, casePriorities, caseSelect, sourceTypes,
  type CaseDetail, type CaseFile, type CaseLinks } from "./investigations.api";

const transitions: Record<CaseDetail["status"], string[]> = {
  open: ["review", "escalate"], under_review: ["escalate", "close"], escalated: ["review", "close"], closed: ["reopen"],
};
const actionNames: Record<string, string> = {
  review: "Start review", close: "Close case", reopen: "Reopen case", assign: "Assign reviewer", priority: "Change priority",
  note: "Add note", corrective_action: "Add corrective action", corrective_action_completed: "Complete corrective action",
};

export default function InvestigationCasePage() {
  const { id } = useParams();
  const scope = useSessionStore((state) => `${state.businessId}:${state.version}`);
  const caseId = Number(id);
  if (!id || !/^\d+$/.test(id) || caseId <= 0 || caseId > 2_147_483_647) return <PageContainer><p role="alert">Invalid case number.</p></PageContainer>;
  return <InvestigationCase key={`${scope}:${caseId}`} scope={scope} id={caseId} />;
}

function InvestigationCase({ scope, id }: { scope: string; id: number }) {
  const { hasPermission } = usePermissions();
  const locations = useSessionStore((state) => state.locations);
  const canManage = hasPermission("loss_prevention.case_manage");
  const canSeeEvidence = hasPermission("loss_prevention.case_evidence");
  const canConfirm = hasPermission("loss_prevention.case_confirm");
  const base = casePath(id);
  const key = ["investigations", scope, id];
  const queryClient = useQueryClient();
  const { approvalDialog, requestApproval } = useFinancialApproval();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [receipt, setReceipt] = useState<SaleReceiptData | null>(null);
  const detail = useQuery({ queryKey: [...key, "detail"], queryFn: () => caseGet<CaseDetail>(base) });
  const reviewers = useQuery({ enabled: canManage && detail.isSuccess, queryKey: [...key, "reviewers"],
    queryFn: () => caseGet<{ id: number; name: string }[]>(`${base}/reviewers`) });
  const links = useQuery({ enabled: canSeeEvidence && detail.isSuccess, queryKey: [...key, "links"], queryFn: () => caseGet<CaseLinks>(`${base}/links`) });
  const files = useQuery({ enabled: canSeeEvidence && detail.isSuccess, queryKey: [...key, "files"], queryFn: () => caseGet<CaseFile[]>(`${base}/evidence`) });

  async function perform(section: string, operation: () => Promise<void>, success: string) {
    setErrors((previous) => ({ ...previous, [section]: "" }));
    setNotice("");
    setBusy(true);
    try {
      await operation();
      await queryClient.invalidateQueries({ queryKey: ["investigations", scope] });
      setNotice(success);
    } catch (error) { setErrors((previous) => ({ ...previous, [section]: getErrorMessage(error) })); }
    finally { setBusy(false); }
  }

  function save(section: string, path: string, payload: Record<string, unknown>, onSuccess?: () => void) {
    const run = (approvalToken?: string) => perform(section, async () => {
      try {
        await casePost(`${base}/${path}`, { ...payload, ...(approvalToken ? { approvalToken } : {}) });
      } catch (error) {
        if (!approvalToken && requestApproval(error, "Authorize investigation decision", (approved) => { void run(approved); })) return;
        throw error;
      }
      onSuccess?.();
    }, "");
    void run();
  }

  const row = detail.data;
  return <PageContainer>
    <PageHeader title={row ? `LP-${id} · ${row.title}` : `Investigation LP-${id}`}
      actions={<Link className={buttonVariants({ variant: "outline" })} to="/loss-prevention">Case dashboard</Link>} />
    {detail.isPending && <p role="status">Loading investigation…</p>}
    {detail.isError && <p role="alert">{getErrorMessage(detail.error)}</p>}
    {row && <>
      <section className="space-y-2 rounded-lg border bg-card p-4">
        <p className="font-medium">{caseLabel(row.status)} · {caseLabel(row.priority)} priority {row.outcome && `· ${caseLabel(row.outcome)}`}</p>
        <p className="text-sm text-muted-foreground">{caseLabel(row.category)} · {row.incidentDate} · {row.locationId === null ? "Business-wide" : locations.find((location) => location.id === row.locationId)?.name ?? `Location #${row.locationId}`}</p>
        <p className="whitespace-pre-wrap">{row.description}</p>
        <p className="text-sm">Reviewer {row.reviewerUserId === null ? "unassigned" : reviewers.data?.find((person) => person.id === row.reviewerUserId)?.name ?? `#${row.reviewerUserId}`}</p>
        {row.potentialExposure !== null && <p className="text-sm">Potential exposure estimate {formatCurrency(Number(row.potentialExposure))}</p>}
        {row.preventedExposure !== null && <p className="text-sm">Prevented exposure estimate {formatCurrency(Number(row.preventedExposure))}</p>}
      </section>
      {notice && <p role="status">{notice}</p>}
      {canManage && <CaseActions key={`${row.id}:${row.version}`} row={row} busy={busy} canConfirm={canConfirm}
        reviewers={reviewers.data ?? []} error={errors.actions ?? ""} submit={(payload) => save("actions", "actions", payload)} />}
      {canSeeEvidence && <section className="space-y-4 rounded-lg border p-4">
        <h2 className="text-lg font-semibold">Evidence and source records</h2>
        {(links.isError || files.isError) && <p role="alert">Unable to load case evidence.</p>}
        <ul className="space-y-1 text-sm">
          {links.data?.alerts.map(({ alertId, rule }) => <li key={alertId}><Link className="text-primary underline" to={`/loss-prevention/alerts?alertId=${alertId}`}>Alert #{alertId}</Link> · {caseLabel(rule)}</li>)}
          {links.data?.sources.map((source) => <li key={source.id}>
            {source.sourceType === "transaction_audit" ? <Link className="text-primary underline" to={`/audit-logs?auditEventId=${source.sourceId}`}>Transaction audit event #{source.sourceId}</Link>
              : <>{sourceTypes[source.sourceType]} #{source.sourceId}{source.reference && ` · ${source.reference}`}</>}
            {source.sourceType === "sale" && <Button variant="link" size="sm" disabled={busy} onClick={() => void perform("links", async () => {
              setReceipt(await caseGet<SaleReceiptData>(`${base}/sources/${source.id}/receipt`));
            }, "")}>View receipt</Button>}
            {source.journal && <> · <Link className="text-primary underline" to={`/finance/journal?entryId=${source.journal.id}`}>Journal #{source.journal.id}</Link> ({source.journal.status})</>}
          </li>)}
        </ul>
        {canManage && <div className="grid gap-3 md:grid-cols-2">
          <form className="flex items-end gap-2" onSubmit={(event) => {
            event.preventDefault(); const form = event.currentTarget; const values = new FormData(form);
            save("links", "alerts", { version: row.version, alertId: Number(values.get("alertId")) }, () => form.reset());
          }}><label className="text-sm">Alert ID<Input name="alertId" type="number" min={1} required /></label><Button type="submit" disabled={busy}>Link alert</Button></form>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault(); const form = event.currentTarget; const values = new FormData(form);
            save("links", "sources", { version: row.version, sourceType: values.get("sourceType"), sourceId: Number(values.get("sourceId")) }, () => form.reset());
          }}><label className="text-sm">Source type<select name="sourceType" className={caseSelect}>
            {Object.entries(sourceTypes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="text-sm">Record ID<Input name="sourceId" type="number" min={1} required /></label><Button type="submit" disabled={busy}>Link record</Button></form>
        </div>}
        {errors.links && <p role="alert">{errors.links}</p>}
        <ul className="divide-y">
          {files.data?.map((file) => <li className="flex flex-wrap items-center gap-2 py-2" key={file.id}>
            <span className="mr-auto break-all text-sm">{file.fileName}</span>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void perform("files", async () => {
              const { downloadUrl, fileName } = await casePost<{ downloadUrl: string; fileName: string }>(`${base}/evidence/${file.id}/download`);
              const response = await fetch(downloadUrl, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
              if (!response.ok) throw new Error("Unable to download the private file.");
              const objectUrl = URL.createObjectURL(await response.blob());
              const link = document.createElement("a");
              link.href = objectUrl;
              link.download = fileName;
              link.click();
              setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
            }, "Evidence downloaded.")}>Download</Button>
            {canManage && <Button variant="outline" size="sm" disabled={busy} onClick={() => {
              if (window.confirm(`Withdraw access to ${file.fileName}? The evidence and its audit history are retained.`)) {
                void perform("files", async () => { await api.delete(`${base}/evidence/${file.id}`); }, "Evidence withdrawn.");
              }
            }}>Withdraw</Button>}
          </li>)}
        </ul>
        {canManage && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault(); const form = event.currentTarget; const file = new FormData(form).get("file");
          if (!(file instanceof File) || !file.size) return;
          void perform("files", async () => {
            const reservation = await casePost<{ id: number; uploadUrl: string; headers: Record<string, string> }>(`${base}/evidence`,
              { fileName: file.name, bytes: file.size, contentType: file.type });
            const uploaded = await fetch(reservation.uploadUrl, { method: "PUT", headers: reservation.headers, body: file, referrerPolicy: "no-referrer" });
            if (!uploaded.ok) throw new Error("The private upload failed.");
            await casePost(`${base}/evidence/${reservation.id}/register`);
            form.reset();
          }, "Evidence registered.");
        }}><label className="text-sm">Add evidence file<Input name="file" type="file" accept="application/pdf,image/jpeg,image/png,image/webp" required /></label>
          <Button type="submit" disabled={busy}>Upload privately</Button></form>}
        {errors.files && <p role="alert">{errors.files}</p>}
      </section>}
      <section className="space-y-3 rounded-lg border p-4">
        <h2 className="text-lg font-semibold">Loss and recovery history</h2>
        {row.financials.length === 0 ? <p className="text-sm">No amounts recorded.</p> : <ul className="space-y-1 text-sm">
          {row.financials.map((entry) => <li key={entry.id}>#{entry.id} · {caseLabel(entry.kind)} · {formatCurrency(Number(entry.amount))} · {entry.effectiveDate}
            {entry.originalAmountId ? ` · reverses #${entry.originalAmountId}` : ""}</li>)}
        </ul>}
        {canManage && canSeeEvidence && canConfirm && row.status !== "open" && <FinancialDecision key={`${row.id}:${row.version}`} row={row}
          sources={links.data?.sources ?? []} busy={busy} error={errors.amounts ?? ""} submit={(payload) => save("amounts", "amounts", payload)} />}
      </section>
      <section className="space-y-3 rounded-lg border p-4">
        <h2 className="text-lg font-semibold">Investigation history</h2>
        <ol className="space-y-2 text-sm">{row.audit.map((event) => {
          const record = row.timeline.find((item) => item.id === event.metadata.recordId);
          const change = event.metadata.previousStatus !== event.metadata.status && typeof event.metadata.status === "string" ? ` · ${caseLabel(event.metadata.status)}` : "";
          return <li key={event.id} className="border-l-2 pl-3">
            <p className="font-medium">{caseLabel(event.action.slice("loss_prevention.case.".length))}{change}</p>
            <p className="text-muted-foreground">{formatDateTime(event.createdAt)}{event.actorUserId === null ? "" : ` · User #${event.actorUserId}`}</p>
            {record && <p className="whitespace-pre-wrap">{record.body}</p>}
          </li>;
        })}</ol>
      </section>
    </>}
    {receipt && <ReceiptPrintDialog receipt={receipt} open onOpenChange={(open) => { if (!open) setReceipt(null); }} />}
    {approvalDialog}
  </PageContainer>;
}

function CaseActions({ row, busy, canConfirm, reviewers, error, submit }: { row: CaseDetail; busy: boolean; canConfirm: boolean;
  reviewers: { id: number; name: string }[]; error: string; submit: (input: Record<string, unknown>) => void }) {
  const [action, setAction] = useState("note");
  const pendingActions = row.timeline.filter((record) => record.kind === "corrective_action" && !row.timeline.some((item) => item.previousId === record.id));
  const actions = ["note", ...transitions[row.status], "corrective_action", ...(pendingActions.length ? ["corrective_action_completed"] : []),
    ...(row.status === "closed" ? [] : ["assign", "priority"])];
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const payload: Record<string, unknown> = { action, version: row.version, reason: values.get("reason") };
    if (action === "close") payload.outcome = values.get("outcome");
    if (action === "assign") payload.reviewerUserId = values.get("reviewer") ? Number(values.get("reviewer")) : null;
    if (action === "priority") payload.priority = values.get("priority");
    if (action === "corrective_action_completed") payload.recordId = Number(values.get("recordId"));
    submit(payload);
  }
  return <form onSubmit={save} className="space-y-3 rounded-lg border p-4">
    <h2 className="text-lg font-semibold">Review case</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Case action<select className={caseSelect} value={action} onChange={(event) => setAction(event.target.value)}>
        {actions.map((value) => <option key={value} value={value}>{actionNames[value] ?? caseLabel(value)}</option>)}</select></label>
      {action === "close" && <label className="text-sm">Outcome<select className={caseSelect} name="outcome" defaultValue="insufficient_evidence">
        {caseOutcomes.filter((value) => canConfirm || value !== "confirmed_fraud").map((value) => <option key={value} value={value}>{caseLabel(value)}</option>)}</select></label>}
      {action === "assign" && <label className="text-sm">Reviewer<select name="reviewer" className={caseSelect} defaultValue={row.reviewerUserId ?? ""}>
        <option value="">Unassigned</option>{reviewers.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>}
      {action === "priority" && <label className="text-sm">Priority<select name="priority" defaultValue={row.priority} className={caseSelect}>
        {casePriorities.map((value) => <option key={value} value={value}>{caseLabel(value)}</option>)}</select></label>}
      {action === "corrective_action_completed" && <label className="text-sm">Corrective action<select name="recordId" className={caseSelect}>
        {pendingActions.map((record) => <option key={record.id} value={record.id}>{record.body}</option>)}</select></label>}
    </div>
    <label className="block text-sm">Reason or note<Textarea name="reason" required minLength={3} maxLength={2000} /></label>
    {error && <p role="alert">{error}</p>}
    <Button disabled={busy} type="submit">Save review</Button>
  </form>;
}

function FinancialDecision({ row, sources, busy, error, submit }: { row: CaseDetail; sources: CaseLinks["sources"]; busy: boolean;
  error: string; submit: (input: Record<string, unknown>) => void }) {
  const [kind, setKind] = useState(row.status === "closed" ? "recovery" : "confirmed_loss");
  const eligible = sources.filter((source) => kind === "recovery" ? (source.sourceType === "sale_payment" || source.cashRecovery) && source.journal?.status === "posted"
    : source.stockAdjustment || !["sale_payment", "transaction_audit", "inventory_movement"].includes(source.sourceType));
  const reversible = row.financials.filter((entry) => entry.kind !== "reversal" && !row.financials.some((candidate) => candidate.originalAmountId === entry.id));
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const input = { kind, version: row.version, reason: values.get("reason"), effectiveDate: values.get("effectiveDate"), idempotencyKey: crypto.randomUUID() };
    submit(kind === "reversal" ? { ...input, originalAmountId: Number(values.get("original")) }
      : { ...input, amount: values.get("amount"), sourceLinkId: Number(values.get("source")) });
  }
  return <form className="space-y-3" onSubmit={save}>
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="text-sm">Decision<select className={caseSelect} value={kind} onChange={(event) => setKind(event.target.value)}>
        {row.status !== "closed" && <option value="confirmed_loss">Confirm loss</option>}<option value="recovery">Record recovery</option>
        <option value="reversal">Reverse a case amount</option></select></label>
      <label className="text-sm">Effective date<Input required name="effectiveDate" type="date" min={row.incidentDate} /></label>
      {kind !== "reversal" && <label className="text-sm">Amount (BDT)<Input required name="amount" inputMode="decimal" /></label>}
    </div>
    {kind === "reversal" ? <label className="block text-sm">Original amount<select name="original" className={caseSelect} required>
      <option value="">Select original amount</option>{reversible.map((entry) => <option key={entry.id} value={entry.id}>#{entry.id} · {caseLabel(entry.kind)} · {entry.amount}</option>)}</select></label>
      : <label className="block text-sm">Linked source<select name="source" className={caseSelect} required>
        <option value="">Select linked source</option>{eligible.map((source) => <option key={source.id} value={source.id}>{sourceTypes[source.sourceType]} #{source.sourceId}</option>)}</select></label>}
    <label className="block text-sm">Decision reason<Textarea name="reason" required minLength={3} maxLength={2000} /></label>
    {error && <p role="alert">{error}</p>}
    <Button type="submit" disabled={busy}>Request approval</Button>
  </form>;
}
