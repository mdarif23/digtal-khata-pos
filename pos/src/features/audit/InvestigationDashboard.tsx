import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { employeeExceptionPermissions } from "./audit.api";
import { caseCategories, caseGet, caseLabel, caseOutcomes, casePost, casePriorities, caseSelect, casesApi, exportCases, type CaseReport } from "./investigations.api";

export default function InvestigationDashboard() {
  const key = useSessionStore((state) => `${state.businessId}:${state.version}`);
  return <Dashboard key={key} scope={key} />;
}

function Dashboard({ scope }: { scope: string }) {
  const locations = useSessionStore((state) => state.locations);
  const { hasPermission, hasAllPermissions } = usePermissions();
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [exportError, setExportError] = useState("");
  const report = useQuery({ queryKey: ["investigations", scope, "list", filters, page], queryFn: () => caseGet<CaseReport>(casesApi, { ...filters, page }) });

  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const next: Record<string, string> = {};
    for (const name of ["from", "to", "locationId", "category", "outcome"]) {
      const value = String(values.get(name) ?? "");
      if (value) next[name] = value;
    }
    setPage(1);
    setFilters(next);
  }

  async function exportReport() {
    setExportError("");
    try { await exportCases(filters); } catch (error) { setExportError(getErrorMessage(error)); }
  }

  const data = report.data;
  const summary = data?.summary;
  const metrics = summary ? [
    ["Potential exposure (estimate)", summary.potentialExposure], ["Confirmed loss", summary.confirmedLoss], ["Recoveries", summary.recovered],
    ["Net confirmed loss", summary.netConfirmedLoss], ["Prevented exposure (estimate)", summary.preventedExposure],
  ] : [];
  return <PageContainer>
    <PageHeader title="Loss prevention dashboard" actions={<>
      <Button variant="outline" nativeButton={false} render={<Link to="/loss-prevention/alerts" />}>Alerts</Button>
      {hasAllPermissions(employeeExceptionPermissions) && <Button variant="outline" nativeButton={false}
        render={<Link to="/loss-prevention/employee-exceptions" />}>Employee exceptions</Button>}
      {hasPermission("audit.export") && <Button variant="outline" onClick={exportReport}>Export cases</Button>}
      {hasPermission("loss_prevention.case_manage") && <Button onClick={() => setCreating(!creating)} aria-expanded={creating}>{creating ? "Cancel" : "Open case"}</Button>}
    </>} />
    {exportError && <p role="alert">{exportError}</p>}
    {creating && <CaseCreate />}
    <form onSubmit={filter} className="grid items-end gap-3 rounded-lg border p-4 sm:grid-cols-2 xl:grid-cols-6">
      <label className="text-sm">Incident from<Input name="from" type="date" /></label>
      <label className="text-sm">Incident to<Input name="to" type="date" /></label>
      <label className="text-sm">Location<select className={caseSelect} name="locationId"><option value="">All accessible locations</option>
        {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label>
      <label className="text-sm">Category<select className={caseSelect} name="category"><option value="">All categories</option>
        {caseCategories.map((value) => <option key={value} value={value}>{caseLabel(value)}</option>)}</select></label>
      <label className="text-sm">Outcome<select className={caseSelect} name="outcome"><option value="">All outcomes</option>
        {caseOutcomes.map((value) => <option key={value} value={value}>{caseLabel(value)}</option>)}</select></label>
      <Button type="submit">Apply filters</Button>
    </form>
    {report.isPending && <p role="status">Loading investigations…</p>}
    {report.isError && <p role="alert">{getErrorMessage(report.error)}</p>}
    {data && <>
      <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">{metrics.map(([label, amount]) => <div className="rounded-lg border bg-card p-4" key={label}>
        <dt className="text-sm text-muted-foreground">{label}</dt><dd className="mt-1 text-xl font-semibold tabular-nums">{formatCurrency(Number(amount))}</dd>
      </div>)}</dl>
      <section aria-labelledby="cases-heading" className="space-y-3">
        <h2 id="cases-heading" className="text-lg font-semibold">Investigation cases ({summary?.incidents ?? 0})</h2>
        {data.rows.length === 0 ? <p>No cases match these filters.</p> : <div className="overflow-x-auto rounded-lg border"><Table>
          <TableHeader><TableRow><TableHead>Case</TableHead><TableHead>Incident</TableHead><TableHead>Location</TableHead><TableHead>Category</TableHead>
            <TableHead>Status</TableHead><TableHead>Outcome</TableHead><TableHead>Confirmed loss</TableHead><TableHead>Net loss</TableHead></TableRow></TableHeader>
          <TableBody>{data.rows.map((row) => <TableRow key={row.id}>
            <TableCell><Link className="font-medium text-primary underline-offset-4 hover:underline" to={casePathForPage(row.id)}>LP-{row.id} · {row.title}</Link></TableCell>
            <TableCell>{row.incidentDate}</TableCell><TableCell>{row.locationId === null ? "Business-wide" : locations.find((location) => location.id === row.locationId)?.name ?? `#${row.locationId}`}</TableCell>
            <TableCell>{caseLabel(row.category)}</TableCell><TableCell>{caseLabel(row.status)}</TableCell><TableCell>{row.outcome ? caseLabel(row.outcome) : "Pending"}</TableCell>
            <TableCell>{formatCurrency(Number(row.confirmedLoss))}</TableCell><TableCell>{formatCurrency(Number(row.netConfirmedLoss))}</TableCell>
          </TableRow>)}</TableBody></Table></div>}
        {(page > 1 || data.hasNext) && <div className="flex gap-2">
          <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <Button variant="outline" disabled={!data.hasNext || page === 1000} onClick={() => setPage(page + 1)}>Next</Button>
        </div>}
      </section>
    </>}
  </PageContainer>;
}

const casePathForPage = (id: number) => `/loss-prevention/cases/${id}`;

function CaseCreate() {
  const navigate = useNavigate();
  const locations = useSessionStore((state) => state.locations);
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const { permissions } = usePermissions();
  const [state, setState] = useState({ busy: false, error: "" });

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setState({ busy: true, error: "" });
    try {
      const location = values.get("locationId");
      const row = await casePost<{ id: number }>(casesApi, {
        locationId: location ? Number(location) : null, incidentDate: values.get("incidentDate"), title: values.get("title"),
        description: values.get("description"), category: values.get("category"), priority: values.get("priority"),
        potentialExposure: values.get("potentialExposure") || null, preventedExposure: values.get("preventedExposure") || null,
      });
      navigate(casePathForPage(row.id));
    } catch (error) { setState({ busy: false, error: getErrorMessage(error) }); }
  }

  return <form onSubmit={save} className="space-y-3 rounded-lg border bg-card p-4">
    <h2 className="text-lg font-semibold">Open investigation</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Case title<Input name="title" minLength={3} maxLength={160} required /></label>
      <label className="text-sm">Incident date<Input name="incidentDate" type="date" required /></label>
      <label className="text-sm">Location<select className={caseSelect} name="locationId" defaultValue={activeLocationId ?? undefined}>
        {permissions.includes("*") && <option value="">Business-wide</option>}
        {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label>
      <label className="text-sm">Category<select className={caseSelect} name="category" defaultValue="other">
        {caseCategories.map((value) => <option value={value} key={value}>{caseLabel(value)}</option>)}</select></label>
      <label className="text-sm">Priority<select className={caseSelect} name="priority" defaultValue="normal">
        {casePriorities.map((value) => <option value={value} key={value}>{caseLabel(value)}</option>)}</select></label>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-sm">Potential exposure (estimate)<Input name="potentialExposure" inputMode="decimal" /></label>
        <label className="text-sm">Prevented exposure (estimate)<Input name="preventedExposure" inputMode="decimal" /></label>
      </div>
    </div>
    <label className="block text-sm">Description<Textarea name="description" minLength={3} maxLength={2000} required /></label>
    {state.error && <p role="alert">{state.error}</p>}
    <Button disabled={state.busy} type="submit">Create case</Button>
  </form>;
}
