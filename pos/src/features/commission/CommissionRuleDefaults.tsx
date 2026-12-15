import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import type { CommissionRule } from "./commission.api";

type Defaults = {
  calcMethod: CommissionRule["calcMethod"]; rate: number; draft: boolean; stack: boolean;
  eligibility: "at_sale" | "paid_at_checkout" | "full_payment" | "installments";
  minMarginPercent: number | null; maxAmount: number | null; monthlyLimit: number | null;
};

export function useCommissionRuleDefaults() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const role = useSessionStore((state) => state.roleSlug);
  return useQuery({
    queryKey: ["commission-rule-defaults", businessId, userId], enabled: role === "owner",
    queryFn: async () => (await api.get<{ data: Defaults | null }>("/commission/rule-defaults")).data.data,
  });
}

export function CommissionRuleDefaults() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const owner = useSessionStore((state) => state.roleSlug === "owner");
  const defaults = useCommissionRuleDefaults();
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: async (values: Defaults | null) => (await api.put<{ data: Defaults | null }>("/commission/rule-defaults", { defaults: values })).data.data,
    onSuccess: async (values) => {
      const queryKey = ["commission-rule-defaults", businessId, userId];
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, values);
      toast.add({ title: values ? "Commission rule defaults saved." : "Commission rule defaults cleared.", type: "success" });
    },
    onError: (error) => {
      const response = error as { response?: { data?: { message?: string } } };
      toast.add({ title: response.response?.data?.message ?? "Commission rule defaults could not be saved.", type: "error" });
    },
  });
  if (!owner || !hasPermission("payroll.approve")) return null;
  const values = defaults.data;
  return <details className="rounded-md border p-3">
    <summary>Commission rule defaults</summary>
    {defaults.isError && <p role="alert">Defaults could not be loaded.</p>}
    {!defaults.isPending && !defaults.isError && <form className="mt-3 grid gap-3" key={JSON.stringify(values)} onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const optional = (key: string) => form.get(key) === "" ? null : Number(form.get(key));
      save.mutate({
        calcMethod: form.get("calcMethod") as Defaults["calcMethod"], rate: Number(form.get("rate")),
        eligibility: form.get("eligibility") as Defaults["eligibility"], draft: form.has("draft"), stack: form.has("stack"),
        minMarginPercent: optional("minMarginPercent"), maxAmount: optional("maxAmount"), monthlyLimit: optional("monthlyLimit"),
      });
    }}>
      <p className="text-sm text-muted-foreground">New sales rules start with these values. Edit the values in the rule before saving.</p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="grid gap-1 text-sm">Calculation method
          <select name="calcMethod" defaultValue={values?.calcMethod ?? "percentage_of_sales"} className="rounded border bg-background p-2">
            <option value="percentage_of_sales">Percentage of net sales</option><option value="percentage_of_profit">Percentage of gross profit</option>
            <option value="percentage_of_contribution">Percentage of contribution</option><option value="fixed_per_sale">Fixed per sale</option>
            <option value="fixed_per_unit">Fixed per unit</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">Rate or fixed amount
          <Input type="number" step="0.0001" min={0} name="rate" defaultValue={values?.rate ?? 5} required />
        </label>
        <label className="grid gap-1 text-sm">Payment eligibility
          <select name="eligibility" defaultValue={values?.eligibility ?? "at_sale"} className="rounded border bg-background p-2">
            <option value="at_sale">At sale</option><option value="paid_at_checkout">Fully paid at checkout</option>
            <option value="full_payment">After full invoice payment</option><option value="installments">With each payment</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">Minimum gross margin (%)
          <Input type="number" name="minMarginPercent" step="0.01" min={0} max={100} defaultValue={values?.minMarginPercent ?? ""} />
        </label>
        <label className="grid gap-1 text-sm">Maximum per earning
          <Input type="number" name="maxAmount" step="0.01" min={0} defaultValue={values?.maxAmount ?? ""} />
        </label>
        <label className="grid gap-1 text-sm">Monthly limit per employee
          <Input type="number" name="monthlyLimit" step="0.01" min={0} defaultValue={values?.monthlyLimit ?? ""} />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="draft" defaultChecked={values?.draft} /> Start new rules as drafts</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="stack" defaultChecked={values?.stack} /> Stack new rules with other rules</label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending}>Save defaults</Button>
        {values && <Button type="button" variant="outline" disabled={save.isPending} onClick={() => save.mutate(null)}>Clear defaults</Button>}
      </div>
    </form>}
  </details>;
}
