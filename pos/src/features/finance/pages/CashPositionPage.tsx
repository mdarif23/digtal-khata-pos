import { Banknote, Landmark, LockKeyhole } from "lucide-react";
import { Link } from "react-router";
import { usePermissions } from "@/hooks/usePermissions";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { SummaryCard } from "@/components/common/SummaryCard";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import { useCashPosition } from "../hooks/useFinance";
import type { CashPositionReport } from "../finance.types";

type Account = CashPositionReport["accounts"][number];

const checkLabels = {
  unverified: "No reconciliation evidence",
  matched: "Matched at last check",
  difference: "Difference at last check",
  ledger_changed: "Ledger changed since last check",
};

export function CashPositionPage() {
  const position = useCashPosition();
  const { hasPermission } = usePermissions();
  const data = position.data;
  const format = (value: string | null, currency = data?.currency) =>
    value === null ? "—" : currency
      ? new Intl.NumberFormat("en-BD", { style: "currency", currency }).format(Number(value))
      : value;
  const columns: ReportColumn<Account>[] = [
    { key: "name", header: "Account", render: (row) => <>
      <strong>{row.name}</strong>
      {row.attribution === "shared_gl" && <div className="text-muted-foreground">{row.linkedAccountNames.join(", ")}</div>}
      {row.active === false && <div className="text-muted-foreground">Inactive</div>}
    </> },
    { key: "recordedBalance", header: "Recorded", render: (row) => format(row.recordedBalance, row.currency ?? undefined), className: "tabular-nums" },
    { key: "restrictedBalance", header: "Restricted", render: (row) => format(row.restrictedBalance, row.currency ?? undefined), className: "tabular-nums" },
    { key: "availableBalance", header: "Available", render: (row) => format(row.availableBalance, row.currency ?? undefined), className: "tabular-nums" },
    { key: "checkStatus", header: "Data quality", render: (row) => (
      <ul className="space-y-0.5 text-sm">
        {row.attribution === "shared_gl" && <li>Shared GL · individual balances unresolved</li>}
        {row.attribution === "unmapped_gl" && <li>GL has no payment account</li>}
        {row.checkStatus && <li>{checkLabels[row.checkStatus]}{row.checkDate ? ` · ${row.checkDate}` : ""}</li>}
        {!row.openingEvidence && row.attribution === "individual" && <li>Opening evidence unavailable</li>}
        {row.flags.unknownRestriction && <li>Restriction unreviewed</li>}
        {row.flags.restrictionExceedsBalance && <li>Restriction exceeds recorded funds</li>}
        {row.flags.negativeBalance && <li>Negative recorded balance</li>}
        {row.flags.currencyMismatch && <li>Currency differs from business currency</li>}
      </ul>
    ) },
  ];

  return <PageContainer>
    <PageHeader title="Cash Position" description={data ? `Consolidated ledger balances through ${data.asOf}` : "Consolidated business ledger balances"}
      actions={<Link to="/finance/cash-flow" className="text-sm font-medium underline underline-offset-4">Actual cash flow</Link>} />
    {position.isPending && <p role="status">Loading cash position…</p>}
    {position.isError && <p role="alert">Cash position could not be loaded.</p>}
    {data?.status === "unavailable" && <p role="status">Cash position becomes available after the Finance ledger has a posted opening balance.</p>}
    {data?.status === "recorded" && <>
      <div className="grid gap-4 sm:grid-cols-3">
        <SummaryCard title="Recorded cash" value={format(data.recordedCash)} icon={<Landmark className="size-4" />} />
        <SummaryCard title="Restricted cash" value={format(data.restrictedCash)} icon={<LockKeyhole className="size-4" />} />
        <SummaryCard title="Available from ledger" value={format(data.availableCash)} icon={<Banknote className="size-4" />} />
      </div>
      <p className="text-sm text-muted-foreground">
        Ledger coverage starts {data.openingDate}. Available cash uses reviewed restrictions on active accounts.
        {" "}{data.availableCash === null && "Resolve the account issues below to calculate consolidated availability."}
      </p>
      {data.clearing.length > 0 && <Card>
        <CardHeader><CardTitle className="text-base">Funds in clearing</CardTitle></CardHeader>
        <CardContent>
          <dl className="space-y-2 text-sm">
            {data.clearing.map((row) => <div key={row.code} className="flex justify-between gap-3">
              <dt>{row.name}</dt><dd className="tabular-nums">{format(row.netBalance)}</dd>
            </div>)}
          </dl>
          <p className="mt-2 text-sm text-muted-foreground">These are net balances from posted clearing journals, separate from recorded cash.</p>
        </CardContent>
      </Card>}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Account balances</CardTitle>
          {hasPermission("finance.journal.view") && <Link to="/finance/journal" className="text-sm underline underline-offset-4">Manage payment accounts</Link>}
        </CardHeader>
        <CardContent>
          <ReportTable data={data.accounts} columns={columns} keyExtractor={(row) => String(row.glAccountId)} emptyMessage="No cash accounts are recorded." />
        </CardContent>
      </Card>
    </>}
  </PageContainer>;
}
