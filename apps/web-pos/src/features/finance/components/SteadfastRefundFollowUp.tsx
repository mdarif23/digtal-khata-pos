import { useState } from "react";
import { isAxiosError } from "axios";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { formatDate, formatDateTime } from "@/lib/format";
import {
  completeSteadfastRefundFollowUp, getSteadfastRefundFollowUp, listSteadfastRefundStaff,
  steadfastCodRefundQueueKey, updateSteadfastRefundFollowUp,
  type CodRefundFollowUp, type CodRefundFollowUpChange,
} from "../sslcommerzPayouts.api";

function useFollowUpKey(lineId: number) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  return ["finance", "steadfast-refund-follow-up", businessId, userId, lineId] as const;
}

function FollowUpForm({ lineId, followUp, assignedOnly, onSaved, refresh }: {
  lineId: number; followUp: CodRefundFollowUp; assignedOnly: boolean; onSaved: () => void; refresh: () => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const businessId = useSessionStore((state) => state.businessId);
  const queryKey = useFollowUpKey(lineId);
  const [version] = useState(followUp.version);
  const [assignee, setAssignee] = useState(followUp.assigneeUserId?.toString() ?? "none");
  const [date, setDate] = useState(followUp.nextFollowUpDate ?? "");
  const [note, setNote] = useState("");
  const staff = useQuery({
    queryKey: ["finance", "steadfast-refund-staff", businessId],
    queryFn: listSteadfastRefundStaff,
    enabled: !assignedOnly,
  });
  const save = useMutation({
    mutationFn: (change: CodRefundFollowUpChange | { complete: true; version: number; note?: string }) =>
      "complete" in change
        ? completeSteadfastRefundFollowUp(lineId, { version: change.version, ...(change.note && { note: change.note }) })
        : updateSteadfastRefundFollowUp(lineId, change),
    onSuccess: (result, change) => {
      queryClient.setQueryData([...queryKey, assignedOnly], { pages: [result], pageParams: [null] });
      void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      toast.add({ type: "success", title: "complete" in change ? "Follow-up completed" : "Refund follow-up saved" });
      onSaved();
    },
    onError: (error) => {
      if (assignedOnly && isAxiosError(error) && error.response?.status === 404) {
        void queryClient.invalidateQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      }
    },
  });
  const error = isAxiosError<{ message?: string }>(save.error) ? save.error.response?.data?.message : undefined;
  const stale = version !== followUp.version || (isAxiosError(save.error) && save.error.response?.status === 409);
  const currentAssigneeMissing = followUp.assigneeUserId !== null && !staff.data?.some(({ id }) => id === followUp.assigneeUserId);
  const dateChanged = date !== (followUp.nextFollowUpDate ?? "");
  const dateCleared = assignedOnly && dateChanged && !date;
  const changed = (!assignedOnly && assignee !== (followUp.assigneeUserId?.toString() ?? "none")) || dateChanged || Boolean(note.trim());
  const fields = { version, ...(note.trim() && { note: note.trim() }) };

  return (
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault();
      if (stale || !changed || dateCleared) return;
      save.mutate(assignedOnly
        ? { ...fields, scope: "assigned", ...(dateChanged && { nextFollowUpDate: date }) }
        : { ...fields, scope: "finance", assigneeUserId: assignee === "none" ? null : Number(assignee), nextFollowUpDate: date || null });
    }}>
      <div className="grid gap-3 sm:grid-cols-2">
        {!assignedOnly && <div className="space-y-1">
          <Label htmlFor={`refund-staff-${lineId}`}>Assigned to</Label>
          <Select value={assignee} onValueChange={(value) => setAssignee(value ?? "none")}>
            <SelectTrigger id={`refund-staff-${lineId}`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Unassigned</SelectItem>
              {currentAssigneeMissing && <SelectItem value={String(followUp.assigneeUserId)}>
                {followUp.assigneeName ?? `Staff #${followUp.assigneeUserId}`}
              </SelectItem>}
              {staff.data?.map(({ id, name }) => <SelectItem key={id} value={String(id)}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
          {staff.isError && <p role="alert" className="text-xs text-destructive">Unable to load staff.</p>}
        </div>}
        <div className="space-y-1">
          <Label htmlFor={`refund-next-follow-up-${lineId}`}>Next follow-up</Label>
          <Input id={`refund-next-follow-up-${lineId}`} type="date" value={date} required={assignedOnly && followUp.nextFollowUpDate !== null}
            onChange={(event) => setDate(event.target.value)} />
          {dateCleared && <p className="text-xs text-destructive">Choose a new date to reschedule this follow-up.</p>}
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`refund-follow-up-note-${lineId}`}>Add follow-up note</Label>
        <Textarea id={`refund-follow-up-note-${lineId}`} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
      </div>
      {save.isError && <p role="alert" className="text-sm text-destructive">{error ?? "Unable to save this follow-up."}</p>}
      {stale && <Button variant="outline" type="button" onClick={() => void refresh()}>Reload saved follow-up</Button>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending || !changed || stale || dateCleared}>
          {save.isPending && save.variables && !("complete" in save.variables) ? "Saving…" : "Save follow-up"}
        </Button>
        {assignedOnly && !followUp.completedAt && <Button type="button" variant="outline" disabled={save.isPending || stale || dateChanged}
          onClick={() => save.mutate({ ...fields, complete: true })}>
          {save.isPending && save.variables && "complete" in save.variables ? "Completing…" : "Mark follow-up complete"}
        </Button>}
      </div>
    </form>
  );
}

function FollowUpDetails({ lineId, assignedOnly, onSaved }: { lineId: number; assignedOnly: boolean; onSaved: () => void }) {
  const [formKey, setFormKey] = useState(0);
  const queryKey = useFollowUpKey(lineId);
  const history = useInfiniteQuery({
    queryKey: [...queryKey, assignedOnly],
    queryFn: ({ pageParam }) => getSteadfastRefundFollowUp(lineId, pageParam, assignedOnly),
    ...(assignedOnly && { gcTime: 0 }),
    initialPageParam: null as number | null,
    getNextPageParam: (page) => page.nextNoteCursor,
  });
  if (assignedOnly && isAxiosError(history.error) && history.error.response?.status === 404) {
    return <p role="alert">This refund is no longer in your assigned follow-ups.</p>;
  }
  const followUp = history.data?.pages[0];
  if (!followUp) return history.isError
    ? <div className="space-y-2"><p role="alert">Unable to load this follow-up.</p>
      <Button variant="outline" onClick={() => void history.refetch()}>Retry</Button></div>
    : <p role="status" className="text-sm">Loading follow-up…</p>;
  const notes = history.data?.pages.flatMap((page) => page.notes) ?? [];
  return (
    <>
      {followUp.completedAt && <p className="text-sm text-muted-foreground">
        Follow-up completed {formatDateTime(followUp.completedAt)}
      </p>}
      {followUp.outstanding ? <FollowUpForm key={formKey} lineId={lineId} followUp={followUp} assignedOnly={assignedOnly}
        onSaved={onSaved} refresh={async () => {
        const result = await history.refetch();
        if (!result.isError) setFormKey((value) => value + 1);
      }} /> : <dl className="grid grid-cols-2 gap-2 text-sm">
        <div><dt className="text-muted-foreground">Assigned to</dt><dd>{followUp.assigneeName ?? "Unassigned"}</dd></div>
        <div><dt className="text-muted-foreground">Next follow-up</dt>
          <dd>{followUp.nextFollowUpDate ? formatDate(`${followUp.nextFollowUpDate}T00:00:00`) : "—"}</dd></div>
      </dl>}
      <section className="space-y-2 border-t pt-3">
        <h3 className="text-sm font-medium">Follow-up notes</h3>
        {!notes.length && <p className="text-sm text-muted-foreground">No follow-up notes</p>}
        {notes.map((item) => <article key={item.id} className="rounded-md border p-2 text-sm">
          <p className="text-xs text-muted-foreground">{item.authorName ?? "Staff"} · {formatDateTime(item.createdAt)}</p>
          <p className="whitespace-pre-wrap break-words">{item.note}</p>
        </article>)}
        {history.isFetchNextPageError && <p role="alert" className="text-sm text-destructive">Unable to load older notes.</p>}
        {history.hasNextPage && <Button variant="outline" size="sm" disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}>Load older notes</Button>}
      </section>
    </>
  );
}

export function SteadfastRefundFollowUp({ lineId, reference, assignedOnly = false }: { lineId: number; reference: string; assignedOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger aria-label={`Follow-up for consignment ${reference}`} render={<Button size="sm" variant="outline" />}>Follow-up</DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Refund follow-up</DialogTitle>
          <DialogDescription>Consignment {reference}</DialogDescription>
        </DialogHeader>
        {open && <FollowUpDetails lineId={lineId} assignedOnly={assignedOnly} onSaved={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  );
}
