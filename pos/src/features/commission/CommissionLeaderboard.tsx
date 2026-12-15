import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Label } from "@/components/ui/label";
import { formatCurrency } from "@/features/reports/utils/reportUtils";

type Metric = "disabled" | "transactions" | "revenue";
type Leaderboard = { metric: Metric; rows: { userId: number; name: string; score: string }[] };

export function CommissionLeaderboard({ settings = false }: { settings?: boolean }) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const client = useQueryClient();
  const key = ["commission-leaderboard", businessId, userId];
  const canEdit = settings && hasPermission("commission.manage");
  const leaderboard = useQuery({ queryKey: key, enabled: !settings || canEdit,
    queryFn: async () => (await api.get<{ data: Leaderboard }>("/commission/leaderboard")).data.data });
  const save = useMutation({ mutationFn: (metric: Metric) => api.patch("/commission/leaderboard", { metric }),
    onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  if (settings) return canEdit && leaderboard.data ? <div className="grid gap-1 rounded border p-3">
    <Label htmlFor="commission-leaderboard-visibility">Employee leaderboard visibility</Label>
    <select id="commission-leaderboard-visibility" className="rounded border bg-background p-2" value={leaderboard.data.metric}
      disabled={save.isPending} onChange={(event) => save.mutate(event.target.value as Metric)}>
      <option value="disabled">Hidden</option><option value="transactions">Show transaction counts</option><option value="revenue">Show net sales</option>
    </select>
    {save.isError && <p role="alert">Could not change leaderboard visibility.</p>}
  </div> : null;
  if (!leaderboard.data || leaderboard.data.metric === "disabled") return null;
  const revenue = leaderboard.data.metric === "revenue";
  return <section className="grid gap-2 rounded border p-3">
    <h2 className="font-medium">{revenue ? "Net sales leaderboard" : "Sales leaderboard"}</h2>
    {leaderboard.data.rows.length === 0 && <p>No qualifying sales this month.</p>}
    <ol className="list-decimal pl-6">{leaderboard.data.rows.map((row) => <li key={row.userId}>
      {row.name} · {revenue ? formatCurrency(Number(row.score)) : `${row.score} transactions`}
    </li>)}</ol>
  </section>;
}
