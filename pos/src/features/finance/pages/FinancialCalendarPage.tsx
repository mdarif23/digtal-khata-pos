import { useScopedFinanceKey } from "../hooks/useFinance";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { usePermissions } from "@/hooks/usePermissions";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { calendarLabels, getCalendar, linkCalendarExpense, updateCalendarDate, type CalendarEvent } from "../finance.calendar.api";
import { useInvalidateFinance } from "../hooks/useFinance";

type View = "day" | "week" | "month";
type Edit = { event: CalendarEvent; action: "date" | "link" };
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const statusLabel = {
  open: "Open", partial: "Partially reconciled", settled: "Reconciled",
  cancelled: "Cancelled", planned: "Planned", review: "Needs review", reversed: "Reversed",
};
const fieldClass = "min-h-9 w-full rounded-md border border-input bg-background px-2 text-sm";

function shift(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0,10);
}

function weekday(date: string) {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

function rangeFor(date: string, view: View) {
  if (view === "day") return { from: date, to: date };
  if (view === "week") {
    const from = shift(date, -weekday(date));
    return { from, to: shift(from, 6) };
  }
  const from = `${date.slice(0,7)}-01`;
  const end = new Date(`${from}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { from, to: end.toISOString().slice(0,10) };
}

function amount(value: string, currency: string) {
  return new Intl.NumberFormat("en-BD", { style: "currency", currency }).format(Number(value));
}

function sourceLink(event: CalendarEvent): [string, string] {
  switch (event.source) {
    case "sale": return [`/due-management?q=${encodeURIComponent(event.reference)}${event.status === "settled" ? "&status=paid" : ""}`, "customers.view_ledger"];
    case "purchase": return [`/purchases-list?q=${encodeURIComponent(event.reference)}`, "purchases.view"];
    case "expense": return [`/expense?expenseId=${event.sourceId}`, "expenses.view"];
    case "template": return ["/expense?recurring=1", "expenses.view"];
    case "payroll": return [`/payroll?periodId=${event.sourceId}`, "payroll.view"];
    case "sslcommerz": return [`/finance/sslcommerz-payouts?payoutId=${event.sourceId}`, "finance.reconcile.manage"];
    case "steadfast": return [`/finance/steadfast-payouts?payoutId=${event.sourceId}`, "finance.reconcile.manage"];
    case "loan": return [`/finance/financing?loanId=${event.sourceId}`, "loans.view"];
  }
}

export function FinancialCalendarPage() {
  const [params] = useSearchParams();
  const date = params.get("date") ?? "";
  const parsed = new Date(`${date}T00:00:00Z`);
  const initialDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : "";
  return <CalendarView key={initialDate} initialDate={initialDate} />;
}

function CalendarView({ initialDate }: { initialDate: string }) {
  const [anchor, setAnchor] = useState(initialDate);
  const [view, setView] = useState<View>(initialDate ? "day" : "month");
  const [kind, setKind] = useState("");
  const [location, setLocation] = useState("");
  const [account, setAccount] = useState("");
  const [edit, setEdit] = useState<Edit | null>(null);
  const invalidateFinance = useInvalidateFinance();
  const { hasPermission } = usePermissions();
  const range = anchor ? rangeFor(anchor,view) : {};
  const params = { ...range, ...(kind && { kind }), ...(location && { locationId: location }), ...(account && { paymentAccountId: account }) };
  const calendar = useQuery({ queryKey: useScopedFinanceKey(["finance", "calendar", params]), queryFn: () => getCalendar(params) });
  const data = calendar.data;
  const anchorDate = anchor || data?.today || "";
  const saved = useMutation({
    mutationFn: async (form: FormData) => {
      if (!edit) return;
      if (edit.action === "link") await linkCalendarExpense(edit.event, Number(form.get("expenseId")));
      else await updateCalendarDate(edit.event, String(form.get("date") || "") || null, String(form.get("evidence") || ""));
    },
    onSuccess: async () => { setEdit(null); await invalidateFinance(); },
  });

  function navigate(direction: number) {
    if (!anchorDate) return;
    if (view === "month") {
      const first = new Date(`${anchorDate.slice(0,7)}-01T00:00:00Z`);
      first.setUTCMonth(first.getUTCMonth()+direction);
      setAnchor(first.toISOString().slice(0,10));
    } else setAnchor(shift(anchorDate, direction * (view === "week" ? 7 : 1)));
  }

  function openEditor(event: CalendarEvent, action: Edit["action"]) {
    saved.reset();
    setEdit({ event, action });
  }

  const columns: ReportColumn<CalendarEvent>[] = [
    { key: "dueDate", header: "Date", render: (row) => row.dueDate ?? "Undated" },
    { key: "title", header: "Event", render: (row) => {
      const [href, permission] = sourceLink(row);
      const branch = data?.locations.find((item) => item.id === row.locationId);
      const cashAccount = data?.accounts.find((item) => item.id === row.paymentAccountId);
      return <div className="min-w-36 space-y-0.5">
        <div className="font-medium">{row.title}</div>
        {hasPermission(permission) && (row.source !== "payroll" || data?.canOpenPayroll) ? <Link to={href} className="text-sm underline underline-offset-4">{row.reference}</Link> :
          <div className="text-sm text-muted-foreground">{row.reference}</div>}
        {(branch || cashAccount) && <div className="text-sm text-muted-foreground">{[branch?.name, cashAccount?.name].filter(Boolean).join(" · ")}</div>}
        {row.note && <div className="max-w-64 text-sm text-muted-foreground">{row.note}</div>}
      </div>;
    } },
    { key: "total", header: "Amount", render: (row) => <span className="tabular-nums">{row.direction === "in" ? "+" : "−"}{amount(row.total,row.currency)}</span> },
    { key: "applied", header: "Applied", render: (row) => amount(row.applied,row.currency) },
    { key: "remaining", header: "Remaining", render: (row) => amount(row.remaining,row.currency) },
    { key: "status", header: "Status", render: (row) => <div>
      <div>{statusLabel[row.status]}{row.overdue ? " · Overdue" : ""}</div>
      <div className="capitalize text-sm text-muted-foreground">{row.confidence === "review" ? "Pending verification" : row.confidence}</div>
    </div> },
    { key: "actions", header: "Actions", render: (row) => {
      const dateAllowed = (row.kind === "receivable" || row.kind === "payroll" ||
        (row.kind === "settlement" && row.id.startsWith("settlement:batch:"))) && data?.editable[row.kind];
      if (dateAllowed && Number(row.remaining)>0) return <Button variant="outline" size="sm" onClick={() => openEditor(row,"date")}>Set date</Button>;
      if (row.source === "template" && data?.editable.recurrence) return <Button variant="outline" size="sm" onClick={() => openEditor(row,"link")}>Link expense</Button>;
      return null;
    } },
  ];
  const groups = new Map<string, CalendarEvent[]>();
  for (const event of data?.dated ?? []) {
    if (!event.dueDate) continue;
    const group = groups.get(event.dueDate) ?? [];
    group.push(event);
    groups.set(event.dueDate,group);
  }
  const calendarDays: string[] = [];
  if (data && view !== "day") {
    for (let day = data.range.from; day <= data.range.to; day = shift(day,1)) calendarDays.push(day);
  }

  return <PageContainer>
    <PageHeader title="Financial Calendar" description="Review scheduled and undated obligations, then open their source records for payment and reconciliation." />
    <Card>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="icon" aria-label="Previous period" onClick={() => navigate(-1)} disabled={!anchorDate}><ChevronLeft /></Button>
            <Button type="button" variant="outline" size="icon" aria-label="Next period" onClick={() => navigate(1)} disabled={!anchorDate}><ChevronRight /></Button>
            <Button type="button" variant="ghost" onClick={() => data && setAnchor(data.today)} disabled={!data}>Today</Button>
            {data && <strong>{data.range.from}{data.range.to !== data.range.from && ` – ${data.range.to}`}</strong>}
          </div>
          <div className="flex gap-1" aria-label="Calendar view">
            {(["day","week","month"] as const).map((value) => <Button key={value} type="button" className="capitalize" size="sm"
              aria-pressed={view === value} variant={view === value ? "secondary" : "ghost"}
              disabled={!anchorDate} onClick={() => { setAnchor(anchorDate); setView(value); }}>{value}</Button>)}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="text-sm">Event type<select className={fieldClass} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All event types</option>
            {Object.entries(calendarLabels).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="text-sm">Location<select className={fieldClass} value={location} onChange={(e) => setLocation(e.target.value)}>
            <option value="">All accessible locations</option>
            {data?.locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label className="text-sm">Recorded payment account<select className={fieldClass} value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">All accounts</option>
            {data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
        </div>
        {kind === "settlement" && data && !data.showSettlements && <p className="text-sm text-muted-foreground">Provider settlements are shared and require business-wide reconciliation access.</p>}
        {kind === "payroll" && data && !data.showPayroll && <p className="text-sm text-muted-foreground">Approved payroll is recorded as a business-wide obligation.</p>}
        {calendar.isPending && <p role="status">Loading financial calendar…</p>}
        {calendar.isError && <p role="alert">{getErrorMessage(calendar.error)}</p>}
        {calendarDays.length > 0 && <div className="hidden grid-cols-7 gap-px overflow-hidden rounded-lg border bg-border sm:grid">
          {weekdays.map((day) => <div key={day} className="bg-muted p-2 text-xs font-medium">{day}</div>)}
          {Array.from({ length: weekday(calendarDays[0]!) }, (_,i) => <div key={i} className="bg-muted/40" />)}
          {calendarDays.map((day) => <button type="button" key={day} aria-label={`Open ${day}`} aria-current={day === data?.today ? "date" : undefined}
            className="min-h-20 min-w-0 bg-background p-2 text-left align-top hover:bg-muted focus-visible:outline-2"
            onClick={() => { setAnchor(day); setView("day"); }}>
            <div className={day === data?.today ? "font-bold text-primary" : "font-medium"}>{day.slice(-2)}</div>
            {(groups.get(day) ?? []).slice(0,2).map((event) => <div key={event.id} className="truncate text-xs text-muted-foreground">{event.title}</div>)}
            {(groups.get(day)?.length ?? 0)>2 && <div className="text-xs text-muted-foreground">+{groups.get(day)!.length-2} more</div>}
          </button>)}
        </div>}
      </CardContent>
    </Card>
    {data && ([
      ["dated","Events in this period"], ["earlier","Earlier open obligations"], ["undated","Open obligations without a date"],
    ] as const).map(([key,title]) => (key === "dated" || data[key].length > 0) && <Card key={key}>
      <CardHeader><CardTitle className="text-base">{title}</CardTitle></CardHeader>
      <CardContent>
        {data.counts[key] > data[key].length && <p className="mb-2 text-sm text-muted-foreground">Showing {data[key].length} of {data.counts[key]}. Narrow the filters to see more.</p>}
        <ReportTable columns={columns} data={data[key]} keyExtractor={(row) => row.id} emptyMessage="No events in this view." />
      </CardContent>
    </Card>)}
    <Dialog open={edit !== null} onOpenChange={(open) => { if (!open) setEdit(null); }}>
      {edit && <DialogContent>
        <DialogHeader>
          <DialogTitle>{edit.action === "date" ? "Set expected date" : "Link existing expense"}</DialogTitle>
          <DialogDescription>{edit.event.title} · {edit.event.reference}</DialogDescription>
        </DialogHeader>
        <form key={edit.event.id} className="space-y-3" onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault(); saved.mutate(new FormData(event.currentTarget));
        }}>
          {edit.action === "date" ? <>
            <label className="block text-sm">Expected date<Input name="date" type="date" defaultValue={edit.event.dueDate ?? ""} /></label>
            <p className="text-sm text-muted-foreground">Leave blank to clear the date.</p>
            <label className="block text-sm">Evidence reference<Input name="evidence" required minLength={3} maxLength={500} /></label>
          </> : <label className="block text-sm">Expense ID<Input name="expenseId" type="number" min={1} step={1} required /></label>}
          {saved.isError && <p role="alert">{getErrorMessage(saved.error)}</p>}
          <Button type="submit" disabled={saved.isPending}>{saved.isPending ? "Saving…" : "Save"}</Button>
        </form>
      </DialogContent>}
    </Dialog>
  </PageContainer>;
}
