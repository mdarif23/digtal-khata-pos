import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";

type Recommendation = { type: string; subject: string; evidence: string; current: string; suggestion: string;
  priority: string; sufficiency: string; from: string; to: string };

export function CommissionRecommendations() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const allowed = hasPermission("commission.view") && hasPermission("products.view_cost");
  const [open, setOpen] = useState(false);
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const query = useQuery({ queryKey: ["commission-recommendations", businessId, userId, from, to], enabled: allowed && open,
    queryFn: async () => (await api.get<{ data: Recommendation[] }>("/commission/recommendations", { params: { from, to } })).data.data });
  if (!allowed) return null;
  return <details className="rounded border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Incentive recommendations</summary>
    {open && <div className="mt-2 grid gap-2">
      <p>{from} to {to}</p>
      {query.isPending && <p role="status">Loading recommendations…</p>}
      {query.isError && <p role="alert">Recommendations could not be loaded.</p>}
      {query.data?.length === 0 && <p>No review recommendations for this period.</p>}
      {query.data?.map((row, index) => <article className="rounded border p-2" key={`${row.type}:${row.subject}:${index}`}>
        <h3 className="font-medium">{row.subject}{row.priority === "high" ? " · High priority" : ""}</h3>
        <p>{row.current} · {row.evidence}</p><p>{row.sufficiency} · Awaiting review</p><p>{row.suggestion}</p>
      </article>)}
    </div>}
  </details>;
}
