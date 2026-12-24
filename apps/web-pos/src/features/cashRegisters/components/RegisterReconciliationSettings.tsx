import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api, { getActiveBusinessId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";

type Policy = { blindClose: boolean; shortageThreshold: number; overageThreshold: number };

export function RegisterReconciliationSettings() {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["register-reconciliation-policy", getActiveBusinessId()],
    queryFn: async ({ signal }) => (await api.get<{ data: { registerReconciliationPolicy: Policy | null } }>("/pos-settings", { signal })).data.data,
    enabled: open,
  });
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const policy: Policy = {
      blindClose: data.has("blindClose"),
      shortageThreshold: Number(data.get("shortageThreshold")),
      overageThreshold: Number(data.get("overageThreshold")),
    };
    setSaving(true);
    try {
      await api.patch("/pos-settings", { registerReconciliationPolicy: policy });
      await Promise.all([settings.refetch(), qc.invalidateQueries({ queryKey: ["register"] })]);
      toast.add({ type: "success", title: "Register reconciliation settings saved." });
    } catch {
      toast.add({ type: "error", title: "Unable to save register reconciliation settings." });
    } finally {
      setSaving(false);
    }
  }
  const policy = settings.data?.registerReconciliationPolicy;
  return (
    <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">Register reconciliation settings</summary>
      {open && (settings.isError ? <p role="alert">Unable to load register settings.</p>
        : settings.isPending ? <p role="status">Loading register settings…</p>
        : <form className="mt-3 grid max-w-lg gap-3" onSubmit={(event) => void save(event)}>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="blindClose" defaultChecked={policy?.blindClose ?? false} /> Hide expected cash until the drawer is counted and closed
          </label>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1">
              <Label htmlFor="register-shortage">Shortage alert from (৳)</Label>
              <Input id="register-shortage" name="shortageThreshold" type="number" required min={0} max={10_000_000} step={0.01}
                defaultValue={policy?.shortageThreshold ?? 0.02} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="register-overage">Overage alert from (৳)</Label>
              <Input id="register-overage" name="overageThreshold" type="number" required min={0} max={10_000_000} step={0.01}
                defaultValue={policy?.overageThreshold ?? 0.02} />
            </div>
          </div>
          <Button className="justify-self-start" type="submit" disabled={saving}>Save register settings</Button>
        </form>)}
    </details>
  );
}
