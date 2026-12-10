import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import api, { getActiveBusinessId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { extractApiError } from "./RuleDialog";

type DiscountLimit = { percent?: number | undefined; amount?: number | undefined };
type MethodChanges = "allow" | "approval" | "block";
type SalesPolicies = {
  discountPolicy: {
    version: 1;
    defaultLimit?: DiscountLimit | undefined;
    roles?: Record<string, DiscountLimit> | undefined;
    categories?: Record<string, DiscountLimit> | undefined;
    products?: Record<string, DiscountLimit> | undefined;
  } | null;
  refundPolicy: {
    version: 1;
    returnWindowDays?: number | undefined;
    approvalAmount?: number | undefined;
    methodChanges?: MethodChanges;
  } | null;
};

const path = "/sales/control-policies";

export function SalesControlPolicies() {
  const query = useQuery({
    queryKey: ["sales-control-policies", getActiveBusinessId()],
    queryFn: async ({ signal }) => (await api.get<{ data: SalesPolicies }>(path, { signal })).data.data,
  });
  const [saving, setSaving] = useState(false);
  const policies = query.data;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policies || saving) return;
    const fields = new FormData(event.currentTarget);
    const optionalNumber = (name: string) => {
      const value = fields.get(name);
      return typeof value === "string" && value !== "" ? Number(value) : undefined;
    };
    const percent = optionalNumber("discountPercent");
    const amount = optionalNumber("discountAmount");
    const { roles, categories, products } = policies.discountPolicy ?? {};
    const defaultLimit = percent === undefined && amount === undefined ? undefined : { percent, amount };
    const returnWindowDays = optionalNumber("returnWindowDays");
    const approvalAmount = optionalNumber("approvalAmount");
    const methodChanges = fields.get("methodChanges") as MethodChanges;
    const body: SalesPolicies = {
      discountPolicy: defaultLimit || roles || categories || products
        ? { version: 1, defaultLimit, roles, categories, products } : null,
      refundPolicy: returnWindowDays !== undefined || approvalAmount !== undefined || methodChanges !== "allow"
        ? { version: 1, returnWindowDays, approvalAmount, methodChanges } : null,
    };
    setSaving(true);
    try {
      await api.put(path, body);
      await query.refetch();
      toast.add({ type: "success", description: "Sales controls saved." });
    } catch (error) {
      toast.add({ type: "error", description: extractApiError(error, "Could not save sales controls.") });
    } finally {
      setSaving(false);
    }
  }

  const limits = [
    { name: "discountPercent", label: "Default discount limit (%)", min: 0, max: 100, step: 0.01, value: policies?.discountPolicy?.defaultLimit?.percent },
    { name: "discountAmount", label: "Default discount limit (৳)", min: 0, max: 10_000_000, step: 0.01, value: policies?.discountPolicy?.defaultLimit?.amount },
    { name: "returnWindowDays", label: "Return window (days)", min: 1, max: 3650, step: 1, value: policies?.refundPolicy?.returnWindowDays },
    { name: "approvalAmount", label: "Require approval for refunds from (৳)", min: 0, max: 10_000_000, step: 0.01, value: policies?.refundPolicy?.approvalAmount },
  ];
  return (
    <Card>
      <CardContent className="space-y-4">
        <h2 className="font-semibold">Sales controls</h2>
        {query.isError ? (
          <Button type="button" variant="outline" onClick={() => void query.refetch()}>Retry loading sales controls</Button>
        ) : policies ? (
          <form className="space-y-4" onSubmit={(event) => void save(event)}>
            <p className="text-sm text-muted-foreground">Leave a limit blank to disable it.</p>
            <fieldset disabled={saving} className="grid gap-3 sm:grid-cols-2">
              {limits.map(({ name, label, value, min, max, step }) => (
                <div className="space-y-1" key={name}>
                  <Label htmlFor={name}>{label}</Label>
                  <Input type="number" id={name} name={name} min={min} max={max} step={step} defaultValue={value} />
                </div>
              ))}
              <div className="space-y-1">
                <Label htmlFor="methodChanges">Changing a refund method</Label>
                <select id="methodChanges" name="methodChanges" defaultValue={policies.refundPolicy?.methodChanges ?? "allow"}
                  className="w-full rounded-md border bg-background p-2 text-sm">
                  <option value="allow">Allow</option>
                  <option value="approval">Require manager approval</option>
                  <option value="block">Require original tenders</option>
                </select>
              </div>
            </fieldset>
            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>Save sales controls</Button>
            </div>
          </form>
        ) : (
          <p className="text-sm text-muted-foreground">Loading sales controls…</p>
        )}
      </CardContent>
    </Card>
  );
}
