import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import type { CommissionRule } from "./commission.api";

type Plan = { id: number; name: string };
type PlanVersion = { id: number; authoredBy: number; effectiveOn: string; state: "draft" | "in_review" | "published";
  configuration: { operation: "active" | "paused" | "archived"; rules: { name: string; rate: number; calcMethod: string }[];
    memberUserIds: number[]; teamId: number | null } };
type Member = { userId: number; fullName: string; eligible: boolean; status: string };

export function CommissionPlans({ rules, onPublish }: { rules: CommissionRule[]; onPublish: () => void }) {
  const businessId = useSessionStore((state) => state.businessId);
  const viewer = useSessionStore((state) => state.user?.id);
  const owner = useSessionStore((state) => state.roleSlug === "owner");
  const allowed = hasPermission("commission.plan.publish");
  const client = useQueryClient();
  const [planId, setPlanId] = useState("");
  const [operation, setOperation] = useState("active");
  const [assignment, setAssignment] = useState("employees");
  const [message, setMessage] = useState("");
  const root = ["commission-plans", businessId, viewer];
  const plans = useQuery({ queryKey: root, enabled: allowed,
    queryFn: async () => (await api.get<{ data: Plan[] }>("/commission/plans")).data.data });
  const versions = useQuery({ queryKey: [...root, planId], enabled: allowed && Boolean(planId),
    queryFn: async () => (await api.get<{ data: PlanVersion[] }>(`/commission/plans/${planId}/versions`)).data.data });
  const members = useQuery({ queryKey: ["commission-members", businessId], enabled: allowed && owner,
    queryFn: async () => (await api.get<{ data: Member[] }>("/commission/members")).data.data });
  const teams = useQuery({ queryKey: ["commission-teams", businessId], enabled: allowed && owner,
    queryFn: async () => (await api.get<{ data: Plan[] }>("/commission/teams")).data.data });
  const save = useMutation({
    mutationFn: async ({ url, data, method }: { url: string; data: object; method?: "put" }) =>
      (await api.request<{ data: { id: number } }>({ url, data, method: method ?? "post" })).data.data,
    onSuccess: (data, request) => {
      if (request.url === "/commission/plans") setPlanId(String(data.id));
      if ("action" in request.data && request.data.action === "publish") onPublish();
      setMessage("Commission plan saved.");
      void client.invalidateQueries({ queryKey: root });
    },
    onError: (error) => {
      const request = error as { response?: { data?: { message?: string } } };
      setMessage(request.response?.data?.message ?? "The commission plan could not be saved.");
    },
  });
  if (!allowed) return null;
  const latest = versions.data?.[0];
  const editable = owner && !!planId && versions.isSuccess && latest?.state !== "in_review" &&
    !(latest?.state === "published" && latest.configuration.operation === "archived");
  const eligible = members.data?.filter((member) => member.eligible && member.status === "active") ?? [];
  const actions = (version: PlanVersion, action: "submit" | "return" | "publish") =>
    save.mutate({ url: `/commission/plans/${planId}/versions/${version.id}/review`, data: { action } });

  return <section className="grid gap-3 rounded-md border p-4">
    <h2 className="font-medium">Reusable commission plans</h2>
    {owner && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      save.mutate({ url: "/commission/plans", data: { name: new FormData(event.currentTarget).get("name") } });
    }}>
      <label className="grid gap-1 text-sm">Plan name<Input name="name" required maxLength={120} /></label>
      <Button type="submit" variant="outline" disabled={save.isPending}>Create plan</Button>
    </form>}
    <label className="grid max-w-xs gap-1 text-sm">Commission plan
      <select aria-label="Commission plan" className="rounded border bg-background p-2" value={planId}
        onChange={(event) => { setPlanId(event.target.value); setMessage(""); }}>
        <option value="">Choose a plan</option>
        {plans.data?.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
      </select>
    </label>
    {(plans.isError || versions.isError) && <p role="alert">Commission plans could not be loaded.</p>}
    {versions.data?.map((version) => <details key={version.id} className="rounded border p-2 text-sm">
      <summary>Version #{version.id} · {version.state.replace("_", " ")} · {version.configuration.operation} from {version.effectiveOn}</summary>
      <ul className="my-2 list-disc pl-4">
        {version.configuration.rules.map((rule, index) => <li key={index}>
          {rule.name} · {rule.calcMethod.startsWith("fixed_") ? formatCurrency(rule.rate) : `${rule.rate}%`}
        </li>)}
      </ul>
      {version.configuration.memberUserIds.length > 0 && <p className="mb-2">Employees · {version.configuration.memberUserIds.map((id) =>
        eligible.find((member) => member.userId === id)?.fullName ?? `#${id}`).join(", ")}</p>}
      {version.state === "draft" && owner && <Button variant="outline" disabled={save.isPending}
        onClick={() => actions(version, "submit")}>Submit plan for review</Button>}
      {version.state === "in_review" && <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={save.isPending} onClick={() => actions(version, "return")}>Return plan to draft</Button>
        {viewer !== version.authoredBy && <Button disabled={save.isPending} onClick={() => actions(version, "publish")}>Publish plan</Button>}
      </div>}
    </details>)}
    {editable && <form key={planId} className="grid gap-2 border-t pt-3" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      save.mutate({ url: `/commission/plans/${planId}/draft`, method: "put", data: {
        effectiveOn: form.get("effectiveOn"), operation,
        sourceRuleIds: form.getAll("ruleId").map(Number), memberUserIds: form.getAll("memberId").map(Number),
        teamId: form.get("teamId") ? Number(form.get("teamId")) : null,
      } });
    }}>
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1 text-sm">Effective date<Input type="date" name="effectiveOn" defaultValue={latest?.state === "draft" ? latest.effectiveOn : undefined} required /></label>
        <label className="grid gap-1 text-sm">Plan change
          <select className="rounded border bg-background p-2" value={operation} onChange={(event) => setOperation(event.target.value)}>
            <option value="active">Activate or revise</option><option value="paused">Pause</option><option value="archived">Archive</option>
          </select>
        </label>
      </div>
      {operation === "active" && <>
        <fieldset className="grid max-h-48 gap-1 overflow-auto rounded border p-2 text-sm">
          <legend>Choose rule settings to include</legend>
          {rules.filter((rule) => rule.isActive && rule.reviewState !== "archived").map((rule) => <label key={rule.id}>
            <input type="checkbox" name="ruleId" value={rule.id} /> {rule.name} · #{rule.id}
          </label>)}
        </fieldset>
        <label className="grid max-w-xs gap-1 text-sm">Assignment
          <select className="rounded border bg-background p-2" value={assignment} onChange={(event) => setAssignment(event.target.value)}>
            <option value="employees">Employees</option><option value="team">Named team</option>
          </select>
        </label>
        {assignment === "team" ? <label className="grid max-w-xs gap-1 text-sm">Named team
          <select className="rounded border bg-background p-2" name="teamId" required>
            <option value="">Choose a team</option>
            {teams.data?.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select>
        </label> : <fieldset className="grid max-h-48 gap-1 overflow-auto rounded border p-2 text-sm">
          <legend>Eligible employees</legend>
          {eligible.map((member) => <label key={member.userId}>
            <input type="checkbox" name="memberId" value={member.userId} /> {member.fullName}
          </label>)}
        </fieldset>}
      </>}
      <Button type="submit" variant="outline" disabled={save.isPending} className="justify-self-start">Save plan draft</Button>
    </form>}
    {message && <p role={save.isError ? "alert" : "status"}>{message}</p>}
  </section>;
}
