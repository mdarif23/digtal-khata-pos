import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const metrics = { revenue: "Revenue against benchmark", margin: "Margin against benchmark", targets: "Target achievement", salesQuality: "Sales without refunds" };
type Metric = keyof typeof metrics;
type Policy = { id: number; name: string; jobTitle: string | null; minimumTransactions: number };
type Snapshot = { id: number; policyId: number; startOn: string; endOn: string;
  results: { userId: number; name: string; score: number | null; availableWeight: number; transactions: number;
    metrics: { key: Metric; weight: number; score: number | null }[] }[] };
const defaultWeights = { revenue: 0, margin: 0, targets: 0, salesQuality: 0 };

export function ConfigurableScorecards() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const permitted = hasPermission("reports.profit.view");
  const manage = hasPermission("commission.manage");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [policy, setPolicy] = useState({ name: "", jobTitle: "", minimumTransactions: "", revenueBenchmark: "", marginBenchmark: "" });
  const [weights, setWeights] = useState(defaultWeights);
  const [selection, setSelection] = useState({ policyId: "", from: "", to: "" });
  const query = useQuery({ queryKey: ["commission-scorecard-policies", businessId, userId], enabled: permitted && open,
    queryFn: async () => (await api.get<{ data: { policies: Policy[]; snapshots: Snapshot[] } }>("/commission/scorecards")).data.data });

  async function save(path: string, body: object) {
    setBusy(true);
    setMessage("");
    try {
      await api.post(path, body);
      await query.refetch();
      setMessage("Saved.");
    } catch (cause) {
      const detail = (cause as { response?: { data?: { message?: string } } }).response?.data?.message;
      setMessage(detail ?? "The scorecard could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  if (!permitted) return null;
  return <details className="rounded border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Scorecard policies and snapshots</summary>
    {open && <div className="mt-3 grid gap-4">
      {query.isError && <p role="alert">Scorecard policies are unavailable.</p>}
      {manage && <>
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); void save("/commission/scorecards/policies", {
          name: policy.name, jobTitle: policy.jobTitle.trim() || null, minimumTransactions: Number(policy.minimumTransactions),
          revenueBenchmark: Number(policy.revenueBenchmark), marginBenchmark: Number(policy.marginBenchmark), weights,
        }); }}>
          <div className="grid gap-2 sm:grid-cols-2">
            <label>Policy name <Input required maxLength={120} value={policy.name} onChange={(event) => setPolicy({ ...policy, name: event.target.value })} /></label>
            <label>Job title <Input maxLength={100} value={policy.jobTitle} onChange={(event) => setPolicy({ ...policy, jobTitle: event.target.value })} /></label>
            {(["minimumTransactions", "revenueBenchmark", "marginBenchmark"] as const).map((key) => <label key={key}>
              {{ minimumTransactions: "Minimum transactions", revenueBenchmark: "Revenue benchmark", marginBenchmark: "Gross margin benchmark (%)" }[key]}
              <Input required type="number" min={key === "minimumTransactions" ? 1 : 0.01} step={key === "minimumTransactions" ? 1 : 0.01}
                value={policy[key]} onChange={(event) => setPolicy({ ...policy, [key]: event.target.value })} />
            </label>)}
          </div>
          <fieldset className="grid gap-2 sm:grid-cols-2"><legend>Metric weights (%)</legend>
            {(Object.keys(metrics) as Metric[]).map((metric) => <label key={metric}>{metrics[metric]}
              <Input type="number" required min={0} max={100} value={weights[metric]}
                onChange={(event) => setWeights({ ...weights, [metric]: Number(event.target.value) })} /></label>)}
          </fieldset>
          <p className="text-sm">Weights total {Object.values(weights).reduce((sum, value) => sum + value, 0)}%. Available metrics share the weight when evidence is missing.</p>
          <div><Button type="submit" size="sm" disabled={busy || Object.values(weights).reduce((sum, value) => sum + value, 0) !== 100}>Save policy</Button></div>
        </form>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void save(
          `/commission/scorecards/policies/${selection.policyId}/snapshot`, { from: selection.from, to: selection.to }); }}>
          <label className="grid gap-1">Scorecard policy <select required className="rounded border bg-background p-2" value={selection.policyId}
            onChange={(event) => setSelection({ ...selection, policyId: event.target.value })}>
            <option value="">Choose a policy</option>{query.data?.policies.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>From <Input type="date" required value={selection.from} onChange={(event) => setSelection({ ...selection, from: event.target.value })} /></label>
          <label>To <Input type="date" required min={selection.from} value={selection.to} onChange={(event) => setSelection({ ...selection, to: event.target.value })} /></label>
          <Button type="submit" size="sm" disabled={busy}>Save scorecard snapshot</Button>
        </form>
      </>}
      {message && <p role="status">{message}</p>}
      {query.data?.snapshots.map((snapshot) => <details className="rounded border p-2" key={snapshot.id}>
        <summary>{query.data?.policies.find((row) => row.id === snapshot.policyId)?.name ?? "Scorecard"} · {snapshot.startOn} to {snapshot.endOn}</summary>
        {snapshot.results.map((result) => <div key={result.userId} className="mt-2 border-t p-2 text-sm">
          <p className="font-medium">{result.name} · {result.score === null ? "Insufficient evidence" : `${result.score}/100`}</p>
          <p>{result.transactions} transactions · {result.availableWeight}% of configured weights available</p>
          <ul className="list-disc pl-4">{result.metrics.map((metric) => <li key={metric.key}>{metrics[metric.key]} ({metric.weight}%) · {metric.score ?? "Unavailable"}</li>)}</ul>
        </div>)}
      </details>)}
    </div>}
  </details>;
}
