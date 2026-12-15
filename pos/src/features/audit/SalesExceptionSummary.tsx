import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api, { getActiveBusinessId } from "@/api/axios";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const events = {
  void: "Voided sales",
  refund: "Refunds and exchanges",
  override: "Manual price overrides",
  discount_limit: "Discount limit exceptions",
  below_minimum: "Sales below minimum price or margin",
  zero_value: "Zero-value sales",
};

type ExceptionRow = {
  actorUserId: number;
  actorName: string | null;
  locationId: number | null;
  locationName: string | null;
  count: number;
};

export function SalesExceptionSummary() {
  const [open, setOpen] = useState(false);
  const [event, setEvent] = useState<keyof typeof events>("void");
  const [days, setDays] = useState(7);
  const [minimum, setMinimum] = useState("3");
  const validMinimum = Number.isInteger(Number(minimum)) && Number(minimum) >= 1 && Number(minimum) <= 1000;
  const report = useQuery({
    queryKey: ["audit", "sales-exceptions", getActiveBusinessId(), event, days, minimum],
    queryFn: async ({ signal }) => (await api.get<{ data: ExceptionRow[] }>("/audit-log/sales-exceptions", {
      params: { event, days, minimum }, signal,
    })).data.data,
    enabled: open && validMinimum,
  });
  const selectClass = "h-9 w-full rounded-md border bg-background px-2 text-sm";
  return (
    <details className="rounded-md border p-3" onToggle={(change) => setOpen(change.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">Sales exceptions</summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="exception-event">Event</Label>
          <select id="exception-event" className={selectClass} value={event} onChange={(change) => setEvent(change.target.value as keyof typeof events)}>
            {Object.entries(events).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="exception-period">Lookback</Label>
          <select id="exception-period" className={selectClass} value={days} onChange={(change) => setDays(Number(change.target.value))}>
            {[1, 7, 30, 90].map((day) => <option key={day} value={day}>{day} {day === 1 ? "day" : "days"}</option>)}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="exception-minimum">Minimum events per employee and location</Label>
          <Input id="exception-minimum" type="number" min={1} max={1000} value={minimum} onChange={(change) => setMinimum(change.target.value)} />
        </div>
      </div>
      {open && (
        !validMinimum ? <p className="mt-3 text-sm">Enter a whole number from 1 to 1,000.</p>
          : report.isError ? <p role="alert" className="mt-3 text-sm">Unable to load sales exceptions.</p>
          : report.isPending ? <p role="status" className="mt-3 text-sm">Loading sales exceptions…</p>
          : report.data.length === 0 ? <p className="mt-3 text-sm text-muted-foreground">No employees met the threshold.</p>
          : (
            <div className="mt-3 rounded-md border">
              <Table>
                <TableHeader><TableRow><TableHead>Employee</TableHead><TableHead>Location</TableHead><TableHead className="text-right">Events</TableHead></TableRow></TableHeader>
                <TableBody>
                  {report.data.map((row) => (
                    <TableRow key={`${row.actorUserId}:${row.locationId}`}>
                      <TableCell>{row.actorName ?? `Employee #${row.actorUserId}`}</TableCell>
                      <TableCell>{row.locationName ?? "Location unavailable"}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.count}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )
      )}
    </details>
  );
}
