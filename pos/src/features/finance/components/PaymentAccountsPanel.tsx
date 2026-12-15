import { useScopedFinanceKey } from "../hooks/useFinance";
import { useRef, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";
import api from "@/api/axios";
import { useInvalidateFinance } from "../hooks/useFinance";
import type { PaymentAccount } from "../finance.types";

interface BalanceCheck {
  asOf: string;
  kind: "opening" | "reconciliation";
  evidenceReference: string;
  observedBalance: string;
  recordedBalance: string;
}

interface AccountBalance extends PaymentAccount {
  recordedBalance: string | null;
  attribution: "individual" | "shared_gl";
  lastCheck: BalanceCheck | null;
}

const methods = [
  ["cash", "Cash"],
  ["bank_transfer", "Bank transfer"],
  ["mobile", "Mobile wallet"],
  ["card", "Card"],
  ["bangla_qr", "Bangla QR"],
  ["cheque", "Cheque"],
  ["other", "Other"],
  ["woocommerce", "WooCommerce"],
] as const;

const selectStyle = "min-h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

export function PaymentAccountsPanel() {
  const { hasPermission } = usePermissions();
  const manage = hasPermission("finance.accounts.manage");
  const reconcile = hasPermission("finance.reconcile.manage");
  const transfer = manage && hasPermission("finance.journal.post");
  const invalidate = useInvalidateFinance();
  const transferRequest = useRef<{ fingerprint: string; id: string }>(null);

  const balances = useQuery({
    queryKey: useScopedFinanceKey(["finance", "payment-account-balances"]),
    queryFn: async () => (await api.get<{
      asOf: string;
      openingDate: string | null;
      rows: AccountBalance[];
      sharedGlBalances: { glAccountId: number; recordedBalance: string }[];
    }>("/finance/payment-account-balances")).data,
  });
  const mappings = useQuery({
    queryKey: useScopedFinanceKey(["finance", "payment-method-mappings"]),
    queryFn: async () => (await api.get<{ rows: { method: string; paymentAccountId: number }[] }>("/finance/payment-method-mappings")).data.rows,
    enabled: manage,
  });
  const action = useMutation({
    mutationFn: async ({ method, path, data }: { method: "post" | "put" | "patch"; path: string; data: object }) =>
      (await api.request<{ matched?: boolean }>({ method, url: path, data })).data,
    onSuccess: invalidate,
  });

  function submit(event: FormEvent<HTMLFormElement>, operation: "create" | "map" | "transfer" | "reconcile" | "restriction") {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const input = (key: string) => String(values.get(key) ?? "").trim();
    const accountId = Number(input("account"));
    switch (operation) {
      case "create":
        action.mutate({ method: "post", path: "/finance/payment-accounts", data: { name: input("name"), type: input("type") } },
          { onSuccess: () => form.reset() });
        break;
      case "map":
        action.mutate({ method: "put", path: "/finance/payment-method-mappings", data: { method: input("method"), paymentAccountId: accountId || null } });
        break;
      case "restriction":
        action.mutate({
          method: "patch",
          path: `/finance/payment-accounts/${accountId}`,
          data: { restrictedAmount: input("restricted") === "" ? null : Number(input("restricted")) },
        });
        break;
      case "transfer": {
        const data = {
          fromAccountId: Number(input("from")), toAccountId: Number(input("to")),
          amount: Number(input("amount")), entryDate: input("date"), reference: input("reference"),
        };
        const fingerprint = JSON.stringify(data);
        if (transferRequest.current?.fingerprint !== fingerprint) {
          transferRequest.current = { fingerprint, id: crypto.randomUUID() };
        }
        action.mutate({ method: "post", path: "/finance/account-transfers", data: { ...data, requestId: transferRequest.current.id } },
          { onSuccess: () => { transferRequest.current = null; form.reset(); } });
        break;
      }
      case "reconcile":
        action.mutate({
          method: "post", path: `/finance/payment-accounts/${accountId}/reconciliations`,
          data: {
            asOf: input("date"), observedBalance: Number(input("amount")),
            evidence: {
              type: balances.data?.rows.find((account) => account.id === accountId)?.type === "cash" ? "cash_count" : "statement",
              reference: input("reference"),
            },
          },
        });
        break;
    }
  }

  const data = balances.data;
  const individual = data?.rows.filter((account) => account.attribution === "individual") ?? [];
  const active = individual.filter((account) => account.isActive);
  const options = (accounts: AccountBalance[]) => accounts.map((account) => (
    <option key={account.id} value={account.id}>{account.name}</option>
  ));
  const error = action.error as { response?: { data?: { message?: string } }; message?: string } | null;

  return (
    <Card>
      <CardHeader><CardTitle>Payment accounts</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {balances.isPending && <p>Loading payment accounts…</p>}
        {balances.isError && <p role="alert">Payment account balances could not be loaded.</p>}
        {data && !data.openingDate && <p>Activate the Finance ledger to start recording account balances.</p>}
        {data?.openingDate && <>
          <p className="text-sm text-muted-foreground">Recorded through {data.asOf}</p>
          <ul className="divide-y text-sm">
            {data.rows.map((account) => (
              <li className="flex flex-wrap items-start justify-between gap-2 py-2" key={account.id}>
                <span>{account.name}{!account.isActive && " (inactive)"}</span>
                <div className="text-right">
                  <div>{account.recordedBalance === null ? "Shared GL · balance unresolved" : formatCurrency(Number(account.recordedBalance))}</div>
                  {account.lastCheck && <div className="text-muted-foreground">
                    {account.lastCheck.observedBalance === account.lastCheck.recordedBalance ? "Matched at check" : "Difference at check"} · {account.lastCheck.asOf} · {account.lastCheck.evidenceReference}
                  </div>}
                </div>
              </li>
            ))}
            {data.sharedGlBalances.map((group) => <li key={group.glAccountId} className="flex justify-between gap-2 py-2">
              <span>Shared GL · {data.rows.filter((account) => account.glAccountId === group.glAccountId).map((account) => account.name).join(", ")}</span>
              <span>{formatCurrency(Number(group.recordedBalance))}</span>
            </li>)}
          </ul>
          {error && <p className="text-destructive" role="alert">{error.response?.data?.message ?? error.message}</p>}
          {action.isSuccess && <p role="status">{action.data.matched === false ? "Difference recorded. The journal balance is unchanged." : "Saved."}</p>}
          {manage && active.length > 0 && <details>
            <summary className="cursor-pointer font-medium">Set restricted cash</summary>
            <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={(event) => submit(event, "restriction")}>
              <label className="text-sm">Account<select name="account" className={selectStyle} required>
                <option value="">Select account</option>
                {active.map((account) => <option key={account.id} value={account.id}>
                  {account.name} · {account.restrictedAmount == null ? "Unreviewed" : formatCurrency(account.restrictedAmount)}
                </option>)}
              </select></label>
              <label className="text-sm">Restricted amount<Input name="restricted" type="number" min="0" step="0.01" aria-describedby="cash-restriction-help" /></label>
              <Button type="submit" disabled={action.isPending}>Save restriction</Button>
              <p id="cash-restriction-help" className="text-sm text-muted-foreground sm:col-span-3">Enter zero for unrestricted cash. Leave blank to mark the restriction unreviewed.</p>
            </form>
          </details>}
          {manage && <details>
            <summary className="cursor-pointer font-medium">Add payment account</summary>
            <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={(event) => submit(event, "create")}>
              <label className="text-sm">Name<Input name="name" required maxLength={100} /></label>
              <label className="text-sm">Type<select name="type" className={selectStyle}>
                <option value="cash">Cash</option><option value="bank">Bank</option><option value="mfs">Mobile wallet</option>
              </select></label>
              <Button type="submit" disabled={action.isPending}>Add account</Button>
            </form>
          </details>}
          {manage && <details>
            <summary className="cursor-pointer font-medium">Payment method mappings</summary>
            {Boolean(mappings.data?.length) && <ul className="my-2 text-sm">
              {mappings.data?.map((mapping) => <li key={mapping.method}>
                {methods.find(([method]) => method === mapping.method)?.[1] ?? mapping.method} → {data.rows.find((account) => account.id === mapping.paymentAccountId)?.name ?? mapping.paymentAccountId}
              </li>)}
            </ul>}
            <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={(event) => submit(event, "map")}>
              <label className="text-sm">Method<select name="method" className={selectStyle}>
                {methods.map(([method, label]) => <option key={method} value={method}>{label}</option>)}
              </select></label>
              <label className="text-sm">Account<select name="account" className={selectStyle}>
                <option value="">Use account default</option>{options(active)}
              </select></label>
              <Button type="submit" disabled={action.isPending}>Save mapping</Button>
            </form>
          </details>}
          {transfer && active.length > 1 && <details>
            <summary className="cursor-pointer font-medium">Record completed transfer</summary>
            <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={(event) => submit(event, "transfer")}>
              <label className="text-sm">From<select name="from" className={selectStyle} required><option value="">Select account</option>{options(active)}</select></label>
              <label className="text-sm">To<select name="to" className={selectStyle} required><option value="">Select account</option>{options(active)}</select></label>
              <label className="text-sm">Amount<Input name="amount" type="number" min="0.01" step="0.01" required /></label>
              <label className="text-sm">Date<Input name="date" type="date" min={data.openingDate} max={data.asOf} defaultValue={data.asOf} required /></label>
              <label className="text-sm">Transfer reference<Input name="reference" minLength={3} maxLength={255} required /></label>
              <Button type="submit" disabled={action.isPending}>Record transfer</Button>
            </form>
          </details>}
          {reconcile && individual.length > 0 && <details>
            <summary className="cursor-pointer font-medium">Record reconciliation check</summary>
            <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={(event) => submit(event, "reconcile")}>
              <label className="text-sm">Account<select name="account" className={selectStyle} required><option value="">Select account</option>{options(individual)}</select></label>
              <label className="text-sm">Statement or count date<Input name="date" type="date" min={data.openingDate} max={data.asOf} defaultValue={data.asOf} required /></label>
              <label className="text-sm">Observed balance<Input name="amount" type="number" step="0.01" required /></label>
              <label className="text-sm">Statement or count reference<Input name="reference" minLength={3} maxLength={255} required /></label>
              <Button type="submit" disabled={action.isPending}>Compare and save</Button>
            </form>
          </details>}
        </>}
      </CardContent>
    </Card>
  );
}
