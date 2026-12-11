import { type FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getTransferExpensesApi, getTransferLanesApi, linkTransferExpenseApi, saveTransferLaneApi,
  type TransferLane } from "./stockTransfers.api";

const selectClass = "w-full rounded-md border bg-background p-2 text-sm";

export function TransferLanesPanel({ businessId, locations }: { businessId: number | null; locations: { id: number; name: string }[] }) {
  const [open, setOpen] = useState(false);
  const [edited, setEdited] = useState<TransferLane | null>(null);
  const client = useQueryClient();
  const queryKey = ["transfer-lanes", businessId];
  const lanes = useQuery({ queryKey, queryFn: getTransferLanesApi, enabled: open });
  const save = useMutation({ mutationFn: saveTransferLaneApi, onSuccess: async () => {
    setEdited(null);
    await client.invalidateQueries({ queryKey });
  } });
  const nameOf = (id: number) => locations.find((location) => location.id === id)?.name ?? `Location ${id}`;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save.mutate({ sourceId: Number(form.get("source")), destinationId: Number(form.get("destination")),
      enabled: form.has("enabled"), autoDraft: form.has("autoDraft"), leadDays: Number(form.get("leadDays")),
      autoReserve: form.has("autoReserve"), reservationHours: form.get("reservationHours") ? Number(form.get("reservationHours")) : null,
      fixedCost: Number(form.get("fixedCost")), variableCost: Number(form.get("variableCost")),
      minimumQuantity: Number(form.get("minimum")), maximumQuantity: form.get("maximum") ? Number(form.get("maximum")) : null });
  }

  return <details className="rounded-md border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">Transfer routes and automation</summary>
    {open && <div className="mt-3 grid gap-3 text-sm">
      {lanes.isLoading && <p role="status">Loading routes…</p>}
      {lanes.isError && <p role="alert">{getErrorMessage(lanes.error)}</p>}
      {lanes.data?.map((lane) => <div className="flex items-center justify-between gap-2" key={`${lane.sourceId}:${lane.destinationId}`}>
        <span>{nameOf(lane.sourceId)} → {nameOf(lane.destinationId)} · {lane.enabled ? "Enabled" : "Disabled"}
          {lane.enabled && lane.autoDraft && " · Scheduled drafts"}{lane.enabled && lane.autoReserve && " · Automatic reservation"}</span>
        <Button size="sm" variant="outline" onClick={() => setEdited(lane)}>Edit route</Button>
      </div>)}
      <form key={edited ? `${edited.sourceId}:${edited.destinationId}` : "new"} className="grid gap-2 sm:grid-cols-2" onSubmit={submit}>
        <label>Source<select name="source" className={selectClass} required defaultValue={edited?.sourceId ?? ""}>
          <option value="">Choose source</option>{locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select></label>
        <label>Destination<select name="destination" className={selectClass} required defaultValue={edited?.destinationId ?? ""}>
          <option value="">Choose destination</option>{locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select></label>
        <label>Lead days<Input name="leadDays" type="number" min={0} max={90} defaultValue={edited?.leadDays ?? 0} required /></label>
        <label>Fixed shipment cost<Input name="fixedCost" type="number" min={0} step={0.01} defaultValue={edited?.fixedCost ?? 0} required /></label>
        <label>Cost per base unit<Input name="variableCost" type="number" min={0} step={0.0001} defaultValue={edited?.variableCost ?? 0} required /></label>
        <label>Minimum base units<Input name="minimum" type="number" min={0} step={0.001} defaultValue={edited?.minimumQuantity ?? 0} required /></label>
        <label>Maximum base units<Input name="maximum" type="number" min={0.001} step={0.001} defaultValue={edited?.maximumQuantity ?? ""} /></label>
        <label>Reservation duration (hours)<Input name="reservationHours" type="number" min={1} max={720}
          defaultValue={edited?.reservationHours ?? ""} placeholder="No automatic expiry" /></label>
        <div className="grid gap-1">
          <label className="flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={edited?.enabled ?? true} /> Enable route</label>
          <label className="flex items-center gap-2"><input name="autoDraft" type="checkbox" defaultChecked={edited?.autoDraft ?? false} /> Allow scheduled drafts</label>
          <label className="flex items-center gap-2"><input name="autoReserve" type="checkbox" defaultChecked={edited?.autoReserve ?? false} /> Reserve stock on scheduled drafts</label>
        </div>
        {save.isError && <p role="alert" className="sm:col-span-2">{getErrorMessage(save.error)}</p>}
        <Button type="submit" disabled={save.isPending}>Save route</Button>
        {edited && <Button variant="ghost" type="button" onClick={() => setEdited(null)}>Clear form</Button>}
      </form>
    </div>}
  </details>;
}

export function TransferExpensesPanel({ transferId, canLink }: { transferId: number; canLink: boolean }) {
  const [open, setOpen] = useState(false);
  const [expenseId, setExpenseId] = useState("");
  const key = ["transfer-expenses", transferId];
  const client = useQueryClient();
  const query = useQuery({ queryKey: key, queryFn: () => getTransferExpensesApi(transferId), enabled: open, retry: false });
  const link = useMutation({ mutationFn: (id: number) => linkTransferExpenseApi(transferId, id), onSuccess: (updated) => {
    client.setQueryData(key, updated);
    setExpenseId("");
  } });

  return <details className="rounded-md border p-3 text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">Transfer expenses</summary>
    {open && query.isLoading && <p role="status">Loading expenses…</p>}
    {open && query.isError && <p role="alert">{getErrorMessage(query.error)}</p>}
    {open && query.data && <div className="mt-2 grid gap-3">
      <p>Booked {query.data.totals.booked.toFixed(2)} · Paid {query.data.totals.paid.toFixed(2)}</p>
      {query.data.linked.length > 0 && <ul className="divide-y">{query.data.linked.map((expense) =>
        <li className="py-1" key={expense.id}>{expense.title} · {expense.expenseDate} · {expense.amount.toFixed(2)}</li>)}</ul>}
      {canLink && query.data.candidates.length > 0 && <div className="flex gap-2">
        <select className={selectClass} aria-label="Operating expense" value={expenseId} onChange={(event) => setExpenseId(event.target.value)}>
          <option value="">Choose an operating expense</option>
          {query.data.candidates.map((expense) => <option key={expense.id} value={expense.id}>
            {expense.title} · {expense.expenseDate} · {expense.amount.toFixed(2)}
          </option>)}
        </select>
        <Button disabled={!expenseId || link.isPending} onClick={() => link.mutate(Number(expenseId))}>Link</Button>
      </div>}
      {link.isError && <p role="alert">{getErrorMessage(link.error)}</p>}
    </div>}
  </details>;
}
