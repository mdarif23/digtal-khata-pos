import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import type { CommissionEntryRow } from "./commission.api";

type DisputeState = "submitted" | "under_review" | "information_required" | "approved" | "rejected" | "resolved";
type ReviewAction = "start_review" | "request_information" | "approve" | "reject" | "resolve" | "respond";
const states: Record<DisputeState, string> = { submitted: "Submitted", under_review: "Under review",
  information_required: "Information required", approved: "Approved", rejected: "Rejected", resolved: "Resolved" };
const actionLabels: Record<ReviewAction, string> = { start_review: "Start review", request_information: "Request information",
  approve: "Approve dispute", reject: "Reject dispute", resolve: "Resolve dispute", respond: "Send information" };
const reviewActions: Record<DisputeState, ReviewAction[]> = {
  submitted: ["start_review"], under_review: ["request_information", "approve", "reject"],
  information_required: [], approved: ["resolve"], rejected: ["resolve"], resolved: [],
};
const reasons = { attribution: "Missing attribution", rate: "Incorrect rate", missing_earning: "Missing commission", refund: "Refund adjustment",
  target: "Target calculation", payment: "Payment allocation", bonus: "Missing bonus", split: "Incorrect split", other: "Other" } as const;
interface DisputeRow {
  dispute: { id: number; entryId: number | null; userId: number; description: string; resolution: string | null; resolvedAt: string | null;
    state: DisputeState; reviewerUserId: number | null; reasonCode: keyof typeof reasons | null; supportingInformation: string | null;
    adjustmentEntryId: number | null; reviewHistory: { state: DisputeState; author: "employee" | "reviewer"; note: string; at: string }[] };
  saleId: number;
  invoiceNumber?: string | null;
}

export function CommissionDisputes({ personal = false, entries = [] }: { personal?: boolean; entries?: CommissionEntryRow[] }) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const owner = useSessionStore((state) => state.roleSlug === "owner");
  const [selected, setSelected] = useState("");
  const [note, setNote] = useState("");
  const queryClient = useQueryClient();
  const queryKey = ["commission-disputes", businessId, userId, personal];
  const disputes = useQuery({ queryKey, queryFn: async () => {
    const { data } = await api.get<{ data: DisputeRow[] }>(personal ? "/commission/me/disputes" : "/commission/disputes");
    return data.data;
  }});
  const mutation = useMutation({
    mutationFn: async ({ path, payload }: { path: string; payload: object }) => {
      await api.post(path, payload);
    },
    onSuccess: () => {
      setNote("");
      setSelected("");
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      const request = error as { response?: { data?: { message?: string } } };
      toast.add({ title: request.response?.data?.message ?? "The dispute could not be saved.", type: "error" });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const reasonCode = String(form.get("reasonCode") ?? "");
    const supportingInformation = String(form.get("supportingInformation") ?? "").trim();
    if (selected && note.trim().length >= 5) mutation.mutate({ path: `/commission/me/entries/${selected}/disputes`,
      payload: { description: note, ...(reasonCode ? { reasonCode } : {}), ...(supportingInformation ? { supportingInformation } : {}) } });
  }

  const rows = disputes.data ?? [];
  const options = personal ? entries.filter((entry) => !rows.some(({ dispute }) => dispute.entryId === entry.id && !dispute.resolvedAt))
    .map((entry) => ({ id: entry.id, label: `Entry #${entry.id} · Sale #${entry.saleId} · ${entry.ruleName}` })) : [];

  return <section className="grid gap-3 rounded-md border p-4">
    <h2 className="font-medium">Commission disputes</h2>
    {disputes.isError && <p role="alert">Disputes could not be loaded.</p>}
    {!disputes.isPending && !disputes.isError && rows.length === 0 && <p className="text-sm text-muted-foreground">No disputes.</p>}
    {rows.map(({ dispute, saleId, invoiceNumber }) => {
      const actions: ReviewAction[] = personal ? (dispute.state === "information_required" ? ["respond"] : [])
        : hasPermission("commission.manage") && userId !== dispute.userId &&
          (owner || dispute.reviewerUserId === null || dispute.reviewerUserId === userId) ? reviewActions[dispute.state] : [];
      return <details className="rounded border p-2 text-sm" key={dispute.id}>
        <summary>{invoiceNumber || `Sale #${saleId}`} · {dispute.entryId === null ? "Missing earning" : `Entry #${dispute.entryId}`} · {states[dispute.state]}</summary>
        {dispute.reasonCode && <p>{reasons[dispute.reasonCode]}</p>}
        <p>{dispute.description}</p>
        {dispute.supportingInformation && <p>{dispute.supportingInformation}</p>}
        {!personal && dispute.reviewerUserId !== null && <p>Reviewer #{dispute.reviewerUserId}</p>}
        {dispute.adjustmentEntryId !== null && <p>Linked adjustment #{dispute.adjustmentEntryId}</p>}
        <ul className="grid gap-1 py-2">
          {dispute.reviewHistory.map((event, index) => <li key={`${event.at}-${index}`}>
            {states[event.state]} · {event.author === "employee" ? "Employee" : "Reviewer"} · {event.note}
          </li>)}
          {dispute.resolution && dispute.reviewHistory.length === 0 && <li>{dispute.resolution}</li>}
        </ul>
        {actions.length > 0 && <form key={dispute.state} className="grid gap-2" onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const action = String(form.get("action"));
          const reviewNote = String(form.get("note")).trim();
          const adjustment = String(form.get("adjustmentEntryId") ?? "").trim();
          const award = String(form.get("awardAmount") ?? "").trim();
          if (reviewNote.length < 5) return;
          mutation.mutate({ path: personal ? `/commission/me/disputes/${dispute.id}/respond` : `/commission/disputes/${dispute.id}/review`,
            payload: personal ? { note: reviewNote } : { action, note: reviewNote,
              ...(adjustment ? { adjustmentEntryId: Number(adjustment) } : {}),
              ...(award ? { awardAmount: Number(award) } : {}) } });
        }}>
          <label className="grid gap-1">Dispute action
            <select name="action" className="rounded border bg-background p-2">
              {actions.map((action) => <option key={action} value={action}>{actionLabels[action]}</option>)}
            </select>
          </label>
          <label className="grid gap-1">{personal ? "Additional information" : "Review note"}
            <textarea name="note" minLength={5} maxLength={1000} required className="rounded border bg-background p-2" />
          </label>
          {dispute.state === "approved" && <label className="grid gap-1">Adjustment entry ID, if applicable
            <input name="adjustmentEntryId" type="number" min={1} max={2147483647} className="rounded border bg-background p-2" />
          </label>}
          {dispute.entryId === null && dispute.state === "approved" && hasPermission("payroll.approve") &&
            <label className="grid gap-1">New award amount for approval
              <input name="awardAmount" type="number" min="0.01" step="0.01" className="rounded border bg-background p-2" />
            </label>}
          <Button type="submit" className="justify-self-start" disabled={mutation.isPending}>{personal ? "Send information" : "Save review"}</Button>
        </form>}
      </details>;
    })}
    {personal && <details className="rounded border p-2 text-sm">
      <summary>Report a missing earning</summary>
      <form className="mt-2 grid gap-2" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        mutation.mutate({ path: "/commission/me/missing-earnings", payload: {
          invoiceNumber: String(form.get("invoiceNumber")), description: String(form.get("description")),
        } });
      }}>
        <label className="grid gap-1">Invoice number<input name="invoiceNumber" required maxLength={120}
          className="rounded border bg-background p-2" /></label>
        <label className="grid gap-1">What is missing?<textarea name="description" required minLength={5} maxLength={1000}
          className="rounded border bg-background p-2" /></label>
        <Button type="submit" disabled={mutation.isPending} className="justify-self-start">Submit missing earning</Button>
      </form>
    </details>}
    {options.length > 0 && <form className="grid gap-2" onSubmit={submit}>
      <Label htmlFor="commission-dispute-entry">Commission entry</Label>
      <select id="commission-dispute-entry" className="rounded-md border bg-background p-2" required
        value={selected} onChange={(event) => setSelected(event.target.value)}>
        <option value="">Select an entry</option>
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
      <label className="grid gap-1 text-sm">Reason category
        <select name="reasonCode" className="rounded-md border bg-background p-2">
          <option value="">Choose a category</option>
          {Object.entries(reasons).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <Label htmlFor="commission-dispute-note">Reason for dispute</Label>
      <textarea id="commission-dispute-note" className="rounded-md border bg-background p-2" required
        value={note} minLength={5} maxLength={1000} onChange={(event) => setNote(event.target.value)} />
      <label className="grid gap-1 text-sm">Supporting information, if available
        <textarea name="supportingInformation" maxLength={2000} className="rounded border bg-background p-2" />
      </label>
      <Button type="submit" className="justify-self-start" disabled={mutation.isPending}>Submit dispute</Button>
    </form>}
  </section>;
}
