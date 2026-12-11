import { Link } from "react-router";
import { usePermissions } from "@/hooks/usePermissions";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { ContactListLayout } from "../components/ContactListLayout";
import { CustomersTable } from "../components/customers/CustomersTable";
import { ContactImportExportButtons } from "../components/ContactImportExportButtons";
import { CustomerDialog } from "../components/customers/CustomerDialog";
import { useCustomersQuery } from "@/features/customers/hooks/useCustomers.js";
import { getCustomerDueSummaryApi } from "@/api/customer.api";
import { formatCurrency } from "@/lib/format";
import type { CustomerDue } from "@/types/customers.types";

export function CustomersPage() {
  const { hasPermission } = usePermissions();
  const canViewIntelligence = hasPermission("reports.sales.view");
  const [search, setSearch] = useState("");
  const [dues, setDues] = useState<CustomerDue[]>([]);
  const [dueError, setDueError] = useState("");
  const [loadingDues, setLoadingDues] = useState(true);
  const customersQuery = useCustomersQuery();
  const customers = customersQuery.data ?? [];
  const loading = customersQuery.isPending;
  const error = customersQuery.error
    ? customersQuery.error instanceof Error
      ? customersQuery.error.message
      : String(customersQuery.error)
    : null;

  const loadDues = useCallback(async () => {
    setLoadingDues(true);
    setDueError("");
    try {
      const customerDues = await getCustomerDueSummaryApi();
      setDues(
        customerDues.map((due) => ({
          ...due,
          totalAmount: Number(due.totalAmount),
          totalDue: Number(due.totalDue),
          totalPaid: Number(due.totalPaid),
        })),
      );
    } catch (loadError: unknown) {
      setDueError(
        loadError instanceof Error ? loadError.message : String(loadError),
      );
    } finally {
      setLoadingDues(false);
    }
  }, []);

  useEffect(() => {
    void loadDues();
  }, [loadDues]);

  const filteredCustomers = useMemo(() => {
    const query = search.trim().toLowerCase();
    return customers.filter(
      (customer) =>
        !query ||
        [customer.name, customer.phone, customer.address]
          .filter(Boolean)
          .some((value) => value.toLowerCase().includes(query)),
    );
  }, [customers, search]);

  const dueByCustomer = useMemo(
    () => new Map(dues.map((due) => [due.customerId, due.totalDue])),
    [dues],
  );
  const totalOutstanding = dues.reduce((total, due) => total + due.totalDue, 0);

  return (
    <ContactListLayout
      title="Customers"
      description="Manage customer contacts and keep an eye on outstanding balances."
      action={
        <div className="flex flex-wrap items-center gap-2">
          {canViewIntelligence && <Link to="/customer/intelligence" className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted">Customer intelligence</Link>}
          <ContactImportExportButtons entity="customers" />
          <CustomerDialog />
        </div>
      }
      metrics={[
        {
          label: "Total customers",
          value: error ? "—" : loading ? "…" : String(customers.length),
          description: "Customers in your directory",
        },
        {
          label: "Customers with due",
          value: dueError ? "—" : loadingDues ? "…" : String(dues.length),
          description: "Customers with an outstanding balance",
        },
        {
          label: "Total outstanding",
          value: dueError
            ? "—"
            : loadingDues
              ? "…"
              : formatCurrency(totalOutstanding),
          description: "Unpaid customer balances",
        },
      ]}
      search={search}
      onSearchChange={setSearch}
      searchPlaceholder="Search customers by name, phone, or address"
      resultCount={
        error ? "—" : loading ? "…" : filteredCustomers.length
      }
    >
      {error ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="text-sm text-destructive">
            Could not load customers. {error}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void customersQuery.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : (
        <CustomersTable
          canViewIntelligence={canViewIntelligence}
          customers={filteredCustomers}
          dueByCustomer={dueByCustomer}
          loading={loading}
          dueStatus={dueError ? "error" : loadingDues ? "loading" : "loaded"}
        />
      )}
      {dueError ? (
        <div
          role="alert"
          className="mt-3 flex flex-col gap-3 rounded-lg border border-warning/30 bg-warning/5 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="text-sm text-muted-foreground">
            Outstanding balances could not be loaded. {dueError}
          </p>
          <Button variant="outline" size="sm" onClick={() => void loadDues()}>
            Retry balances
          </Button>
        </div>
      ) : null}
    </ContactListLayout>
  );
}
