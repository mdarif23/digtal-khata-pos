import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReportTable } from "@/features/reports/components/ReportTable";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { fetchFinancing, updateFinancing, type FinancingInstallment, type FinancingLoan } from "../finance.intelligence.api";

const amountPattern = "[0-9]{1,12}(\\.[0-9]{1,2})?";
const money = (amount: string | null, currency: string) => amount === null ? "—" : `${currency} ${amount}`;

function EditSchedule({ loan, currency, onClose }: { loan: FinancingLoan; currency: string; onClose: () => void }) {
  const [reference, setReference] = useState(loan.reference ?? "");
  const [installments, setInstallments] = useState<FinancingInstallment[]>(loan.schedule.length ? loan.schedule : [
    { date: loan.dueDate ?? "", principal: loan.principal, interest: "0.00" },
  ]);
  const queryClient = useQueryClient();
  const save = useMutation({ mutationFn: () => updateFinancing(loan.id, { revision: loan.revision, reference, installments }),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ["finance"] }); onClose(); } });

  function update(index: number, changes: Partial<FinancingInstallment>) {
    setInstallments((rows) => rows.map((row, i) => i === index ? { ...row, ...changes } : row));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate();
  }

  return <Card><CardHeader><CardTitle>{loan.lenderName} repayment schedule</CardTitle></CardHeader><CardContent>
    <form className="space-y-3" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">Enter the full contracted principal of {money(loan.principal, currency)} and any interest by due date. Include installments already paid so posted principal and interest can offset their scheduled amounts.</p>
      <fieldset disabled={save.isPending} className="space-y-3">
        <label className="grid max-w-96 gap-1 text-sm">Agreement reference<Input value={reference} onChange={(event) => setReference(event.target.value)} required maxLength={120} /></label>
        {installments.map((row, index) => <div key={index} className="flex flex-wrap items-end gap-2 rounded-md border p-3">
          <label className="grid gap-1 text-sm">Due date<Input type="date" value={row.date} min={loan.loanDate} max={loan.dueDate ?? undefined} required
            onChange={(event) => update(index, { date: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">Principal ({currency})<Input inputMode="decimal" pattern={amountPattern} required value={row.principal}
            onChange={(event) => update(index, { principal: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">Interest ({currency})<Input inputMode="decimal" pattern={amountPattern} required value={row.interest}
            onChange={(event) => update(index, { interest: event.target.value })} /></label>
          <Button variant="ghost" disabled={installments.length <= 1} onClick={() => setInstallments(installments.filter((_, i) => i !== index))}>Remove installment</Button>
        </div>)}
        <Button variant="outline" disabled={installments.length >= 240} onClick={() => setInstallments([...installments, { date: "", principal: "0.00", interest: "0.00" }])}>Add installment</Button>
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save schedule"}</Button>
        <Button variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
        {save.isError && <p className="text-sm text-destructive" role="alert">{getErrorMessage(save.error)}</p>}
      </div>
    </form>
  </CardContent></Card>;
}

export function FinancingSchedulesPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const [params] = useSearchParams();
  return <FinancingWorkspace key={`${businessId}:${params.get("loanId")}`} businessId={businessId} initialLoan={Number(params.get("loanId")) || null} />;
}

function FinancingWorkspace({ businessId, initialLoan }: { businessId: number | null; initialLoan: number | null }) {
  const { hasPermission } = usePermissions();
  const [selected, setSelected] = useState(initialLoan);
  const [edit, setEdit] = useState<FinancingLoan | null>(null);
  const list = useQuery({ queryKey: ["finance", "financing", businessId], queryFn: fetchFinancing });
  const data = list.data;
  const loan = data?.loans.find((row) => row.id === selected) ?? data?.loans[0];
  const fmt = (amount: string | null) => money(amount, data?.currency ?? "");
  return <PageContainer>
    <PageHeader title="Financing Schedules" description="Compare contractual installments with recorded principal and interest payments."
      actions={<Link className="text-sm underline underline-offset-4" to="/finance/loans">Recorded loans and repayments</Link>} />
    {list.isPending && <p role="status">Loading financing schedules…</p>}
    {list.isError && <p role="alert" className="text-destructive">{getErrorMessage(list.error)}</p>}
    {data && <Card><CardHeader><CardTitle>Loan balances as of {data.asOf}</CardTitle></CardHeader><CardContent>
      <ReportTable data={data.loans} keyExtractor={(row) => row.id} emptyMessage="No recorded loans." columns={[
        { key: "lender", header: "Lender", render: (row) => <Button variant="link" onClick={() => { setSelected(row.id); setEdit(null); }}>{row.lenderName}</Button> },
        { key: "principal", header: "Original principal", render: (row) => fmt(row.principal) },
        { key: "outstanding", header: "Outstanding principal", render: (row) => fmt(row.principalOutstanding) },
        { key: "paid", header: "Recorded interest paid", render: (row) => fmt(row.repaidInterest) },
        { key: "maturity", header: "Recorded maturity", render: (row) => row.dueDate ?? "—" },
        { key: "schedule", header: "Schedule", render: (row) => row.revision ? `${row.schedule.length} installments` : "Dates needed" },
      ]} />
    </CardContent></Card>}
    {loan && <Card><CardHeader><CardTitle>{loan.lenderName} installments</CardTitle></CardHeader><CardContent className="space-y-3">
      {loan.reference && <p className="text-sm">Agreement reference {loan.reference}</p>}
      {loan.revision > 0 && !loan.effective && <p className="text-sm text-muted-foreground">Installment reconciliation requires an effective disbursement entry.</p>}
      <ReportTable data={loan.installments} keyExtractor={(row) => row.date} emptyMessage="No installments available for reconciliation." columns={[
        { key: "date", header: "Due date", render: (row) => row.date },
        { key: "principal", header: "Scheduled principal", render: (row) => fmt(row.principal) },
        { key: "interest", header: "Scheduled interest", render: (row) => fmt(row.interest) },
        { key: "principalDue", header: "Principal due", render: (row) => fmt(row.principalDue) },
        { key: "interestDue", header: "Interest due", render: (row) => fmt(row.interestDue) },
        { key: "balance", header: "Total due", render: (row) => fmt(row.remaining) },
        { key: "status", header: "Status", className: "capitalize", render: (row) => row.status },
      ]} />
      {hasPermission("loans.manage") && loan.status !== "written_off" && <Button variant="outline" onClick={() => setEdit(loan)}>{loan.revision ? "Edit schedule" : "Add schedule"}</Button>}
    </CardContent></Card>}
    {edit && data && <EditSchedule key={`${edit.id}:${edit.revision}`} loan={edit} currency={data.currency} onClose={() => setEdit(null)} />}
  </PageContainer>;
}
