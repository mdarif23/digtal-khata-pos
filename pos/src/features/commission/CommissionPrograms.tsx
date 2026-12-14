import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import { useCommissionAttributionMode, type AttributionMode } from "./commission.api";
import { CommissionAlertSettings } from "./CommissionAlertSettings";

type Program = { id: number; name: string; startOn: string; endOn: string; reconciledAt: string | null };
type Preview = { revenue: string; payout: string; metric: string; measured: string | null; profitAfterIncentive: string | null; insight: string | null };
type Member = { membershipId: number; userId: number; fullName: string; eligible: boolean; status: string };
type Team = { id: number; name: string };
type Roster = { effectiveOn: string; members: { userId: number; weight: number }[] };

export function CommissionPrograms() {
  const [metric, setMetric] = useState("revenue");
  const [teamId, setTeamId] = useState("");
  const [rosterTeamId, setRosterTeamId] = useState("");
  const businessId = useSessionStore((state) => state.businessId);
  const isOwner = useSessionStore((state) => state.roleSlug === "owner");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [tiers, setTiers] = useState([{ threshold: "0", rate: "0" }]);
  const queryClient = useQueryClient();
  const key = ["commission-incentives", businessId];
  const mode = useCommissionAttributionMode();
  const attribution = useMutation({
    mutationFn: (value: AttributionMode) => api.patch("/commission/attribution-settings", { mode: value }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["commission-attribution-mode", businessId] }),
    onError: () => toast.add({ title: "Unable to update checkout attribution.", type: "error" }),
  });
  const memberKey = ["commission-members", businessId];
  const teamKey = ["commission-teams", businessId];
  const rosterKey = [...teamKey, rosterTeamId];
  const teams = useQuery({ queryKey: teamKey,
    queryFn: async () => (await api.get<{ data: Team[] }>("/commission/teams")).data.data });
  const rosters = useQuery({ queryKey: rosterKey, enabled: !!rosterTeamId,
    queryFn: async () => (await api.get<{ data: Roster[] }>(`/commission/teams/${rosterTeamId}/rosters`)).data.data });
  const members = useQuery({ queryKey: memberKey, enabled: isOwner,
    queryFn: async () => (await api.get<{ data: Member[] }>("/commission/members")).data.data,
  });
  const eligibility = useMutation({
    mutationFn: (member: Member) => api.patch(`/commission/members/${member.membershipId}`, { eligible: !member.eligible }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: memberKey });
      void queryClient.invalidateQueries({ queryKey: ["commission-salespeople", businessId] });
    },
    onError: () => toast.add({ title: "Unable to change commission eligibility.", type: "error" }),
  });
  const programs = useQuery({
    queryKey: key, queryFn: async () => (await api.get<{ data: Program[] }>("/commission/incentives")).data.data,
  });

  const mutation = useMutation({
    mutationFn: async ({ data, path }: { data: unknown; path: string }) => (await api.post(path, data)).data,
    onSuccess: (response, { path }) => {
      if (path.endsWith("/preview")) setPreview(response.data as Preview);
      else {
        void queryClient.invalidateQueries({ queryKey: key });
        if (path.startsWith("/commission/teams")) void queryClient.invalidateQueries({ queryKey: teamKey });
        toast.add({ title: "Commission program updated.", type: "success" });
      }
    },
    onError: (error) => {
      const response = error as { response?: { data?: { message?: string } } };
      toast.add({ title: response.response?.data?.message ?? "Unable to update the program.", type: "error" });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const data = {
      name: String(form.get("name")),
      startOn: String(form.get("startOn")), endOn: String(form.get("endOn")),
      teamId: Number(teamId) || null,
      distribution: form.get("distribution") || "contribution",
      memberUserIds: teamId ? [] : String(form.get("participants")).split(",").map((item) => item.trim()).filter(Boolean).map(Number),
      recipientUserId: Number(form.get("recipient")) || null,
      target: Number(form.get("target")), bonus: Number(form.get("bonus")),
      tierMode: String(form.get("mode")),
      metric,
      tiers: tiers.map((tier) => ({ threshold: Number(tier.threshold), rate: Number(tier.rate) })),
    };
    setPreview(null);
    mutation.mutate({ data, path: submitter?.value === "create" ? "/commission/incentives" : "/commission/incentives/preview" });
  }

  return <section className="grid gap-4 rounded-md border p-4">
    <h2 className="font-medium">Sales incentives</h2>
    {isOwner && <CommissionAlertSettings />}
    {isOwner && mode.data && <div className="grid max-w-xs gap-1">
      <Label htmlFor="commission-attribution-mode">Checkout attribution</Label>
      <select id="commission-attribution-mode" className="rounded border bg-background p-2"
        value={mode.data} disabled={attribution.isPending}
        onChange={(event) => attribution.mutate(event.target.value as AttributionMode)}>
        <option value="selected_optional">Salesperson selection optional</option>
        <option value="selected_required">Salesperson selection required</option>
        <option value="cashier">Assign eligible cashier</option>
        <option value="disabled">Disable sale attribution</option>
      </select>
    </div>}
    {members.data?.length ? <details className="rounded border p-3">
      <summary>Employee eligibility</summary>
      <ul className="mt-2 grid gap-2">
        {members.data.map((member) => <li className="flex items-center justify-between gap-2 text-sm" key={member.membershipId}>
          <span>{member.fullName} · User #{member.userId}</span>
          <label className="flex gap-2"><input type="checkbox" checked={member.eligible}
            aria-label={`${member.fullName} commission eligibility`} disabled={eligibility.isPending || member.status !== "active"}
            onChange={() => eligibility.mutate(member)} /> Eligible</label>
        </li>)}
      </ul>
    </details> : null}
    <details className="rounded border p-3">
      <summary>Commission teams and rosters</summary>
      <div className="mt-3 grid gap-3">
        {teams.isError && <p role="alert">Teams could not be loaded.</p>}
        {isOwner && <form className="grid max-w-sm gap-2" onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          mutation.mutate({ path: "/commission/teams", data: { name: data.get("name") } });
        }}>
          <Label htmlFor="commission-team-name">Team name</Label>
          <Input id="commission-team-name" name="name" required maxLength={120} />
          <Button type="submit" variant="outline" disabled={mutation.isPending}>Create team</Button>
        </form>}
        <Label htmlFor="commission-roster-team">Team roster</Label>
        <select id="commission-roster-team" className="rounded border bg-background p-2" value={rosterTeamId}
          onChange={(event) => setRosterTeamId(event.target.value)}>
          <option value="">Select a team</option>
          {teams.data?.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
        {rosters.isError && <p role="alert">Roster history could not be loaded.</p>}
        {rosters.data?.map((roster) => <p key={roster.effectiveOn} className="text-sm">
          {roster.effectiveOn} · {roster.members.map((member) => {
            const name = members.data?.find((person) => person.userId === member.userId)?.fullName;
            return `${name ?? `Employee #${member.userId}`} (weight ${member.weight})`;
          }).join(", ") || "No members"}
        </p>)}
        {isOwner && rosterTeamId && <form key={rosterTeamId} className="grid gap-2" onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const roster = members.data?.filter((member) => data.has(`include-${member.userId}`))
            .map((member) => ({ userId: member.userId, weight: Number(data.get(`weight-${member.userId}`)) })) ?? [];
          mutation.mutate({ path: `/commission/teams/${rosterTeamId}/rosters`, data: { effectiveOn: data.get("effectiveOn"), members: roster } });
        }}>
          <Label htmlFor="commission-roster-date">Effective date for the complete new roster</Label>
          <Input id="commission-roster-date" className="max-w-xs" type="date" name="effectiveOn" required />
          {members.data?.filter((member) => member.status === "active").map((member) => <div key={member.userId} className="flex flex-wrap items-center gap-2 text-sm">
            <label className="min-w-48"><input type="checkbox" name={`include-${member.userId}`} /> {member.fullName}</label>
            <Input className="w-24" type="number" name={`weight-${member.userId}`} min={1} max={10_000}
              defaultValue={rosters.data?.[0]?.members.find((person) => person.userId === member.userId)?.weight ?? 1}
              aria-label={`Payout weight for ${member.fullName}`} required />
          </div>)}
          <Button type="submit" variant="outline" className="w-fit" disabled={mutation.isPending || !members.data || !rosters.data}>Schedule roster</Button>
        </form>}
      </div>
    </details>
    {programs.isError && <p role="alert">Programs could not be loaded.</p>}
    {programs.data?.map((program) => <div key={program.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3 text-sm">
      <div><p>{program.name}</p><p className="text-muted-foreground">{program.startOn} to {program.endOn}</p></div>
      <Button variant="outline" disabled={mutation.isPending}
        onClick={() => mutation.mutate({ path: `/commission/incentives/${program.id}/reconcile`, data: {} })}>
        {program.reconciledAt ? "Recalculate period" : "Reconcile period"}</Button>
    </div>)}
    <form className="grid gap-3" onSubmit={submit}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {(["name", "startOn", "endOn", "participants", "recipient", "target", "bonus"] as const).map((key) => {
          const label = { name: "Program name", startOn: "Start date", endOn: "End date", participants: "Participant user IDs, comma-separated",
            recipient: "Optional manager recipient ID", target: "Metric target", bonus: "Target bonus" }[key];
          const type = key.endsWith("On") ? "date" : ["recipient", "target", "bonus"].includes(key) ? "number" : "text";
          return <div className="grid gap-1.5" key={key}><Label htmlFor={`program-${key}`}>{label}</Label>
            <Input id={`program-${key}`} name={key} type={type} required={key !== "recipient" && !(key === "participants" && teamId)}
              disabled={key === "participants" && !!teamId} min={type === "number" ? 0 : undefined}
              step={key === "target" || key === "bonus" ? "0.01" : undefined} defaultValue={key === "target" || key === "bonus" ? "0" : undefined} />
          </div>;
        })}
        <div className="grid gap-1.5"><Label htmlFor="program-team">Named team</Label>
          <select id="program-team" className="rounded-md border bg-background p-2" value={teamId}
            onChange={(event) => setTeamId(event.target.value)}>
            <option value="">Use individual participants</option>
            {teams.data?.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select>
        </div>
        {teamId && <div className="grid gap-1.5"><Label htmlFor="program-distribution">Team distribution</Label>
          <select id="program-distribution" className="rounded-md border bg-background p-2" name="distribution">
            <option value="contribution">Measured contribution</option>
            <option value="roster_days">Eligible calendar days</option>
            <option value="weighted_days">Weighted eligible calendar days</option>
          </select>
        </div>}
        <div className="grid gap-1.5"><Label htmlFor="program-mode">Tier method</Label>
          <select className="rounded-md border bg-background p-2" id="program-mode" name="mode">
            <option value="progressive">Progressive</option><option value="all_units">All units</option>
          </select>
        </div>
        <div className="grid gap-1.5"><Label htmlFor="program-metric">Measured outcome</Label>
          <select id="program-metric" className="rounded-md border bg-background p-2" value={metric} onChange={(event) => setMetric(event.target.value)}>
            <option value="revenue">Net merchandise revenue</option><option value="gross_profit">Gross profit</option>
            <option value="quantity">Net units</option><option value="transactions">Transactions</option>
            <option value="collections">Customer collections</option>
          </select>
        </div>
      </div>
      {tiers.map((tier, index) => <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2" key={index}>
        <div className="grid gap-1"><Label htmlFor={`threshold-${index}`}>Threshold</Label>
          <Input id={`threshold-${index}`} type="number" min="0" step="0.01" required value={tier.threshold}
            onChange={(event) => setTiers(tiers.map((row, i) => i === index ? { ...row, threshold: event.target.value } : row))} />
        </div>
        <div className="grid gap-1"><Label htmlFor={`rate-${index}`}>
          {metric === "quantity" || metric === "transactions" ? "Amount per unit" : "Rate (%)"}
        </Label>
          <Input id={`rate-${index}`} type="number" min="0" max="100" step="0.0001" required value={tier.rate}
            onChange={(event) => setTiers(tiers.map((row, i) => i === index ? { ...row, rate: event.target.value } : row))} />
        </div>
        <Button type="button" variant="outline" onClick={() => setTiers(tiers.filter((_, i) => i !== index))}>Remove</Button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={tiers.length >= 20}
          onClick={() => setTiers([...tiers, { threshold: "", rate: "" }])}>Add tier</Button>
        <Button type="submit" variant="outline" value="preview" disabled={mutation.isPending}>Simulate</Button>
        <Button type="submit" value="create" disabled={mutation.isPending}>Create program</Button>
      </div>
    </form>
    {preview && <dl className="grid grid-cols-2 gap-2 rounded border p-3 text-sm">
      <dt>Attributed net revenue</dt><dd>{formatCurrency(Number(preview.revenue))}</dd>
      <dt>Measured outcome</dt><dd>{preview.measured ?? "Unavailable"}</dd>
      <dt>Projected incentive</dt><dd>{formatCurrency(Number(preview.payout))}</dd>
      <dt>Gross profit after incentive</dt><dd>{preview.profitAfterIncentive === null ? "Unavailable" : formatCurrency(Number(preview.profitAfterIncentive))}</dd>
      {preview.insight && <dd className="col-span-2">{preview.insight}</dd>}
    </dl>}
  </section>;
}
