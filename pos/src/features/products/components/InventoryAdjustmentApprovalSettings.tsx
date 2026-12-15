import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import api, { getActiveBusinessId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { useSessionStore } from "@/auth/sessionStore";

const fields = [
  { key: "recountQuantity", label: "Independent recount from (quantity)" },
  { key: "approvalQuantity", label: "Approval from (quantity)" },
  { key: "approvalCost", label: "Approval from (inventory cost in ৳)" },
  { key: "cycleCountDays", label: "Cycle count every (days)" },
] as const;
type Thresholds = Partial<Record<(typeof fields)[number]["key"], number>>;
type Policy = { defaults?: Thresholds; locations?: Record<string, Thresholds>; categories?: Record<string, Thresholds> };

export function InventoryAdjustmentApprovalSettings() {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scope, setScope] = useState("default");
  const locations = useSessionStore((state) => state.locations);
  const settings = useQuery({
    queryKey: ["inventory", "adjustment-approval", getActiveBusinessId()],
    enabled: open,
    queryFn: async ({ signal }) => (await api.get<{ data: { approvalRequired: { inventory_adjustment?: boolean }; inventoryLossPolicy: Policy | null } }>(
      "/pos-settings", { signal },
    )).data.data,
  });
  const categories = useQuery({
    queryKey: ["inventory", "approval-categories", getActiveBusinessId()],
    enabled: open,
    queryFn: async ({ signal }) => (await api.get<{ categories: { id: number; name: string }[] }>("/product/select-options", { signal })).data.categories,
  });
  const policy = settings.data?.inventoryLossPolicy ?? {};
  const [scopeType, scopeId] = scope.split(":");
  const overrides = scopeType === "location" ? policy.locations : policy.categories;
  const active = scopeId ? overrides?.[scopeId] : policy.defaults;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const enabled = data.has("approval");
    const values: Thresholds = {};
    for (const field of fields) {
      const raw = data.get(field.key);
      if (typeof raw === "string" && raw.trim()) values[field.key] = Number(raw);
    }
    const nextPolicy: Policy = { ...policy };
    if (scopeId) {
      const key = scopeType === "location" ? "locations" : "categories";
      const nextOverrides = { ...overrides };
      if (Object.keys(values).length) nextOverrides[scopeId] = values;
      else delete nextOverrides[scopeId];
      nextPolicy[key] = nextOverrides;
    } else {
      nextPolicy.defaults = values;
    }
    setSaving(true);
    try {
      await api.patch("/pos-settings", { approvalRequired: { inventory_adjustment: enabled }, inventoryLossPolicy: nextPolicy });
      await settings.refetch();
      toast.add({ type: "success", title: "Stock approval settings saved." });
    } catch {
      toast.add({ type: "error", title: "Unable to save stock approval settings." });
    } finally {
      setSaving(false);
    }
  }
  return (
    <details className="mb-4 rounded-md border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">Stock approval settings</summary>
      {open && (settings.isError ? <p role="alert">Unable to load approval settings.</p>
        : settings.isPending ? <p role="status">Loading approval settings…</p>
        : <form className="mt-3 grid gap-3" onSubmit={(event) => void save(event)}>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="approval" defaultChecked={settings.data.approvalRequired.inventory_adjustment ?? false} /> Require approval for all stock adjustments and count variances
          </label>
          <Label htmlFor="stock-policy-scope">Threshold scope</Label>
          <select id="stock-policy-scope" className="rounded-md border bg-background p-2 text-sm"
            value={scope} onChange={(event) => setScope(event.target.value)}>
            <option value="default">Business defaults</option>
            <optgroup label="Locations">{locations.map((location) =>
              <option key={location.id} value={`location:${location.id}`}>{location.name}</option>)}</optgroup>
            <optgroup label="Categories">{(categories.data ?? []).map((category) =>
              <option key={category.id} value={`category:${category.id}`}>{category.name}</option>)}</optgroup>
          </select>
          <p className="text-xs text-muted-foreground">Blank fields add no threshold at this scope. The lowest matching threshold applies.</p>
          <div key={scope} className="grid gap-3">
            {fields.map(({ key, label }) => <div key={key} className="grid gap-1">
              <Label htmlFor={`stock-policy-${key}`}>{label}</Label>
              <Input type="number" min={key === "cycleCountDays" ? 1 : 0.0001} max={key === "cycleCountDays" ? 3650 : 1_000_000_000}
                step={key === "cycleCountDays" ? 1 : 0.0001}
                id={`stock-policy-${key}`} name={key} defaultValue={active?.[key]} />
            </div>)}
          </div>
          <Button type="submit" disabled={saving} className="justify-self-start">Save approval settings</Button>
        </form>)}
    </details>
  );
}
