import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Range = { startOn: string; endOn?: string };
type PeriodMode = "monthly" | "daily" | "weekly" | "biweekly" | "custom";
type PeriodCheck = Required<Range> & {
  state: "open" | "ready_for_review" | "under_review" | "approved" | "closed";
  requiresReview: boolean;
  canClose: boolean;
  requestedBy: number | null;
  summary: { entries: number; pending: number; calculated: number; holds: number; disputes: number; programs: number };
  blockers: string[];
};

const stateLabels: Record<PeriodCheck["state"], string> = {
  open: "Open", ready_for_review: "Ready for review", under_review: "Under review", approved: "Approved", closed: "Closed",
};

export function CommissionPeriodReview() {
  const businessId = useSessionStore((state) => state.businessId);
  const viewer = useSessionStore((state) => state.user?.id);
  const owner = useSessionStore((state) => state.roleSlug === "owner");
  const [mode, setMode] = useState<PeriodMode>("monthly");
  const [checked, setChecked] = useState<Range | null>(null);
  const [message, setMessage] = useState("");
  const queryClient = useQueryClient();
  const allowed = hasPermission("commission.period.review");
  const key = ["commission-period-preview", businessId, viewer, checked];
  const policyKey = ["commission-period-policy", businessId, viewer];
  const preview = useQuery({
    queryKey: key, enabled: allowed && checked !== null, staleTime: 0,
    queryFn: async () => (await api.get<{ data: PeriodCheck }>("/commission/periods/preview", { params: checked })).data.data,
  });
  const policy = useQuery({
    queryKey: policyKey, enabled: owner,
    queryFn: async () => (await api.get<{ data: { requiresReview: boolean } }>("/commission/periods/close-policy")).data.data,
  });
  const mutation = useMutation({
    mutationFn: async (action: "request" | "approve" | "close" | boolean) => {
      if (typeof action === "boolean") {
        await api.put("/commission/periods/close-policy", { requiresReview: action });
      } else if (checked) {
        if (action === "close") await api.post("/commission/periods/close", checked);
        else await api.post("/commission/periods/review", { ...checked, action });
      }
    },
    onSuccess: (_, action) => {
      setMessage(action === "close" ? "Commission period closed." : "Commission review updated.");
      void queryClient.invalidateQueries({ queryKey: key });
      void queryClient.invalidateQueries({ queryKey: policyKey });
    },
    onError: (error) => {
      const request = error as { response?: { data?: { message?: string } } };
      setMessage(request.response?.data?.message ?? "The commission period could not be updated.");
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  if (!allowed) return null;

  function checkPeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const startOn = String(form.get("startOn")) + (mode === "monthly" ? "-01" : "");
    const duration = { monthly: undefined, daily: 0, weekly: 6, biweekly: 13, custom: undefined }[mode];
    const endOn = mode === "custom" ? String(form.get("endOn")) : duration === undefined ? undefined
      : new Date(Date.parse(startOn) + duration * 86_400_000).toISOString().slice(0, 10);
    if (checked?.startOn === startOn && checked.endOn === endOn) void preview.refetch();
    else setChecked({ startOn, ...(endOn ? { endOn } : {}) });
    setMessage("");
  }

  const check = preview.data;
  return <section className="grid gap-3 rounded-md border p-4">
    <h2 className="font-medium">Commission period closing</h2>
    {owner && policy.data && <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={policy.data.requiresReview} disabled={mutation.isPending}
        onChange={(event) => mutation.mutate(event.target.checked)} />
      Require a second authorized reviewer before closing
    </label>}
    <form className="flex flex-wrap items-end gap-2" onSubmit={checkPeriod}
      onChange={() => { setChecked(null); setMessage(""); }}>
      <label className="grid gap-1 text-sm">Commission period
        <select aria-label="Commission period" className="rounded border bg-background p-2" value={mode}
          onChange={(event) => setMode(event.target.value as PeriodMode)}>
          <option value="monthly">Monthly</option><option value="daily">Daily</option><option value="weekly">Weekly</option>
          <option value="biweekly">Biweekly</option><option value="custom">Custom dates</option>
        </select>
      </label>
      <label className="grid gap-1 text-sm">{mode === "monthly" ? "Commission month" : "First day"}
        <Input key={mode} name="startOn" type={mode === "monthly" ? "month" : "date"} required />
      </label>
      {mode === "custom" && <label className="grid gap-1 text-sm">Last day<Input type="date" name="endOn" required /></label>}
      <Button type="submit" variant="outline" disabled={preview.isFetching || mutation.isPending}>Check period</Button>
    </form>
    {preview.isError && <p role="alert">The period could not be checked. Verify the dates.</p>}
    {check && <div className="grid gap-2 rounded border p-3 text-sm">
      <p>{check.startOn} to {check.endOn} · {stateLabels[check.state]}</p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
        {Object.entries({ Entries: check.summary.entries, "Pending approval": check.summary.pending,
          "Awaiting eligibility": check.summary.calculated, Holds: check.summary.holds, Disputes: check.summary.disputes,
          "Unreconciled incentives": check.summary.programs }).map(([label, count]) =>
          <div key={label}><dt>{label}</dt><dd className="font-medium">{count}</dd></div>)}
      </dl>
      {check.state !== "closed" && check.blockers.length > 0 && <ul className="list-disc pl-4">
        {check.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
      </ul>}
      <div className="flex flex-wrap gap-2">
        {check.state === "ready_for_review" && <Button variant="outline" disabled={mutation.isPending}
          onClick={() => mutation.mutate("request")}>Request review</Button>}
        {check.state === "under_review" && (viewer !== check.requestedBy
          ? <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate("approve")}>Approve review</Button>
          : <p>Waiting for another authorized reviewer.</p>)}
        {owner && check.canClose && <Button disabled={mutation.isPending} onClick={() => mutation.mutate("close")}>Close period</Button>}
      </div>
    </div>}
    {message && <p role={mutation.isError ? "alert" : "status"}>{message}</p>}
  </section>;
}
