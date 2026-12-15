import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { getExpenseCategoriesApi } from "@/api/expenses.api";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";

const mainFields = [
  ["supplierPaymentApprovalAmount", "Supplier payment approval at or above"],
  ["purchasePriceVariancePercent", "Purchase price change to review (%)"],
  ["expenseApprovalAmount", "Expense approval at or above"],
  ["expenseDocumentationAmount", "Expense documentation at or above"],
  ["creditOverdueDays", "Overdue age that blocks new credit (days)"],
] as const;
const tolerances = [
  ["quantity", "Quantity"], ["unitPrice", "Unit price"], ["tax", "Tax"], ["freight", "Freight"], ["total", "Total and rounding"],
] as const;
const toggles = [
  ["requireSupplierReference", "Require a reference for noncash supplier payments"],
  ["requireReviewedInvoice", "Require reviewed invoices before settling supplier payables"],
  ["cashExpenseApproval", "Require approval for cash expenses"],
  ["creditOverrideEnabled", "Allow manager-approved credit exceptions"],
] as const;

type Policy = Partial<Record<typeof mainFields[number][0], number>> & Partial<Record<typeof toggles[number][0], boolean>> & {
  expenseCategoryIds?: number[];
  invoiceMatching?: Partial<Record<typeof tolerances[number][0], number>>;
};

export function FinancialLossSettings() {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const { hasPermission } = usePermissions();
  const businessId = useSessionStore((state) => state.businessId);
  const canEdit = hasPermission("settings.edit");
  const policy = useQuery({
    queryKey: ["financial-loss-policy", businessId], enabled: open && canEdit,
    queryFn: async () => (await api.get<{ data: { financialLossPolicy: Policy | null } }>("/pos-settings")).data.data.financialLossPolicy,
  });
  const categories = useQuery({
    queryKey: ["financial-loss-expense-categories", businessId], enabled: open && canEdit && hasPermission("expenses.view"),
    queryFn: () => getExpenseCategoriesApi(),
  });
  if (!canEdit) return null;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next: Policy = {};
    const invoiceMatching: NonNullable<Policy["invoiceMatching"]> = {};
    for (const [key] of mainFields) {
      const value = form.get(key);
      if (typeof value === "string" && value !== "") next[key] = Number(value);
    }
    for (const [key] of tolerances) {
      const value = form.get(key);
      if (typeof value === "string" && value !== "") invoiceMatching[key] = Number(value);
    }
    for (const [key] of toggles) if (form.has(key)) next[key] = true;
    if (Object.keys(invoiceMatching).length) next.invoiceMatching = invoiceMatching;
    const categoryIds = categories.data ? form.getAll("expenseCategoryIds").map(Number) : policy.data?.expenseCategoryIds;
    if (categoryIds?.length) next.expenseCategoryIds = categoryIds;
    setSaving(true);
    try {
      await api.patch("/pos-settings", { financialLossPolicy: Object.keys(next).length ? next : null });
      await policy.refetch();
      toast.add({ type: "success", description: "Financial loss controls saved." });
    } catch (error) {
      toast.add({ type: "error", description: getErrorMessage(error) });
    } finally { setSaving(false); }
  }

  return <details className="rounded-lg border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Financial loss controls</summary>
    {open && (policy.isPending ? <p role="status">Loading controls…</p>
      : policy.isError ? <p role="alert">Unable to load financial loss controls.</p>
      : <form className="mt-3 space-y-4 text-sm" key={policy.dataUpdatedAt} onSubmit={(event) => { void save(event); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          {mainFields.map(([key, label]) => <label key={key} className="block space-y-1">{label}
            <Input name={key} type="number" min={key === "creditOverdueDays" ? 1 : 0.01} step={key === "creditOverdueDays" ? 1 : 0.01}
              max={key === "creditOverdueDays" ? 365 : key === "purchasePriceVariancePercent" ? 1000 : 99_999_999} defaultValue={policy.data?.[key]} />
          </label>)}
        </div>
        <fieldset className="space-y-2">
          {toggles.map(([key, label]) => <label key={key} className="flex items-center gap-2">
            <input name={key} type="checkbox" defaultChecked={policy.data?.[key]} />{label}
          </label>)}
        </fieldset>
        {!!categories.data?.length && <fieldset className="flex flex-wrap gap-3">
          <legend className="font-medium">Expense categories requiring approval</legend>
          {categories.data.map((category) => <label key={category.id} className="flex items-center gap-2">
            <input type="checkbox" name="expenseCategoryIds" value={category.id}
              defaultChecked={policy.data?.expenseCategoryIds?.includes(category.id)} />{category.categoryName}
          </label>)}
        </fieldset>}
        <fieldset className="grid gap-2 sm:grid-cols-3">
          <legend className="font-medium">Invoice matching tolerances</legend>
          {tolerances.map(([key, label]) => <label key={key}>{label}
            <Input name={key} type="number" min="0" step={key === "quantity" ? "0.001" : key === "unitPrice" ? "0.000001" : "0.01"}
              placeholder={key === "quantity" || key === "unitPrice" ? "0" : "0.01"} defaultValue={policy.data?.invoiceMatching?.[key]} />
          </label>)}
        </fieldset>
        <Button type="submit" disabled={saving}>Save controls</Button>
      </form>)}
  </details>;
}
