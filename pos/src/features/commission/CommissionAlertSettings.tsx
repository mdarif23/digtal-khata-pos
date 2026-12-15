import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";

type Settings = { employees: boolean; owners: boolean; targetPercent: number; pendingCount: number; expirationDays: number; cooldownHours: number };
const numberFields = [
  { name: "targetPercent", label: "Target milestone (%)", min: 1, max: 99 },
  { name: "pendingCount", label: "Pending entries before alert", min: 1, max: 10_000 },
  { name: "expirationDays", label: "Days before rule expiry", min: 1, max: 90 },
  { name: "cooldownHours", label: "Repeat alert cooldown (hours)", min: 1, max: 720 },
] as const;

export function CommissionAlertSettings() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const client = useQueryClient();
  const queryKey = ["commission-alert-settings", businessId, userId];
  const query = useQuery({ queryKey, queryFn: async () => (await api.get<{ data: Settings }>("/commission/alert-settings")).data.data });
  const save = useMutation({
    mutationFn: async (settings: Settings) => (await api.put<{ data: Settings }>("/commission/alert-settings", settings)).data.data,
    onSuccess: (settings) => {
      client.setQueryData(queryKey, settings);
      toast.add({ title: "Commission alerts saved.", type: "success" });
    },
    onError: () => toast.add({ title: "Unable to save commission alerts.", type: "error" }),
  });
  const evaluate = useMutation({
    mutationFn: async () => (await api.post<{ data: { created: number } }>("/commission/alerts/evaluate")).data.data,
    onSuccess: ({ created }) => toast.add({ title: `${created} new commission alerts.`, type: "success" }),
    onError: () => toast.add({ title: "Unable to evaluate commission alerts.", type: "error" }),
  });
  const settings = query.data;
  return <details className="rounded border p-3">
    <summary>Commission alert settings</summary>
    {query.isError && <p role="alert">Alert settings could not be loaded.</p>}
    {settings && <form className="mt-3 grid gap-3" onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      save.mutate({ employees: values.has("employees"), owners: values.has("owners"),
        targetPercent: Number(values.get("targetPercent")), pendingCount: Number(values.get("pendingCount")),
        expirationDays: Number(values.get("expirationDays")), cooldownHours: Number(values.get("cooldownHours")) });
    }}>
      <label className="text-sm"><input type="checkbox" name="employees" defaultChecked={settings.employees} /> Employees receive their own target alerts</label>
      <label className="text-sm"><input type="checkbox" name="owners" defaultChecked={settings.owners} /> Owners receive approval and rule expiry alerts</label>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {numberFields.map(({ name, label, min, max }) => <label key={name} className="grid gap-1 text-sm">
          {label}<Input name={name} type="number" min={min} max={max} defaultValue={settings[name]} required />
        </label>)}
      </div>
      <p className="text-sm text-muted-foreground">Alerts appear in the recipient’s notification center. Target alerts use non-profit targets.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending}>Save alert settings</Button>
        <Button type="button" variant="outline" disabled={save.isPending || evaluate.isPending} onClick={() => evaluate.mutate()}>Evaluate saved settings</Button>
      </div>
    </form>}
  </details>;
}
