import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getErrorMessage } from "@/utils/getErrorMessage";

type Rate = { count: number; sample: number; percentage: number | null };
type Report = {
  from: string; to: string; minimumSample: number; hasNext: boolean;
  rows: {
    employeeId: number; employee: string; locationId: number; location: string; role: string | null;
    channel: "pos" | "offline"; completedSales: number; manualDiscounts: Rate; priceOverrides: Rate;
    approvedBelowMinimum: number;
  }[];
};

export default function EmployeeExceptionsPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const scope = `${businessId}:${version}`;
  return <EmployeeExceptionsReport key={scope} scope={scope} />;
}

function EmployeeExceptionsReport({ scope }: { scope: string }) {
  const locations = useSessionStore((state) => state.locations);
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const report = useQuery({
    queryKey: ["loss-prevention", scope, "employee-exceptions", filters, page],
    queryFn: async () => (await api.get<{ data: Report }>("/loss-prevention/employee-exceptions", {
      params: { ...filters, page },
    })).data.data,
  });
  const data = report.data;

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const params: Record<string, string> = {};
    for (const name of ["from", "to", "locationId", "role"]) {
      const value = String(values.get(name) ?? "").trim();
      if (value) params[name] = value;
    }
    setFilters(params);
    setPage(1);
  }

  return <PageContainer>
    <PageHeader title="Employee checkout exceptions"
      actions={<Button variant="outline" nativeButton={false} render={<Link to="/loss-prevention/alerts" />}>Alerts</Button>}
      description="Review authorization and assigned duties before taking any action. Manual adjustments can be part of normal checkout work." />
    <form className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-5" onSubmit={applyFilters}>
      <label className="text-sm">From<Input type="date" name="from" /></label>
      <label className="text-sm">To<Input type="date" name="to" /></label>
      <label className="text-sm">Location
        <select name="locationId" className="h-9 w-full rounded-md border border-input bg-background px-2">
          <option value="">All accessible locations</option>
          {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select>
      </label>
      <label className="text-sm">Role at checkout<Input name="role" maxLength={60} /></label>
      <Button type="submit">Apply filters</Button>
    </form>
    {report.isPending && <p role="status">Loading checkout exceptions…</p>}
    {report.isError && <p role="alert">{getErrorMessage(report.error)}</p>}
    {data && <section className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {data.from} to {data.to}. Rates require a recorded role and at least {data.minimumSample} checkouts with the relevant audit fields.
      </p>
      {data.rows.length === 0 ? <p>No recorded checkouts match these filters.</p> :
        <div className="overflow-x-auto rounded-lg border"><Table>
          <TableHeader><TableRow>
            <TableHead>Employee</TableHead><TableHead>Role at checkout</TableHead><TableHead>Location</TableHead><TableHead>Channel</TableHead>
            <TableHead>Completed sales</TableHead><TableHead>Manual discounts</TableHead><TableHead>Price overrides</TableHead>
            <TableHead>Approved below minimum</TableHead>
          </TableRow></TableHeader>
          <TableBody>{data.rows.map((row) => <TableRow key={JSON.stringify([row.employeeId, row.locationId, row.role, row.channel])}>
            <TableCell>{row.employee}</TableCell><TableCell>{row.role ?? "Unrecorded"}</TableCell><TableCell>{row.location}</TableCell>
            <TableCell>{row.channel === "pos" ? "POS" : "Offline"}</TableCell><TableCell>{row.completedSales}</TableCell>
            <TableCell><CheckoutRate rate={row.manualDiscounts} /></TableCell><TableCell><CheckoutRate rate={row.priceOverrides} /></TableCell>
            <TableCell>{row.approvedBelowMinimum}</TableCell>
          </TableRow>)}</TableBody>
        </Table></div>}
      {(page > 1 || data.hasNext) && <div className="flex items-center gap-2">
        <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span className="text-sm">Page {page}</span>
        <Button variant="outline" disabled={!data.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </section>}
  </PageContainer>;
}

function CheckoutRate({ rate }: { rate: Rate }) {
  return <span>{rate.count} / {rate.sample}{rate.percentage !== null && ` (${rate.percentage.toFixed(1)}%)`}</span>;
}
