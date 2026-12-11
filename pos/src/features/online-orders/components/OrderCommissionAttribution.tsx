import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Share = { userId: number; shareBps: number };
type Attribution = { attribution: Share[]; editable: boolean; members: { userId: number; fullName: string }[] };

export function OrderCommissionAttribution({ orderId }: { orderId: number }) {
  const session = useSessionStore((state) => state.version);
  const client = useQueryClient();
  const path = `/commission/online-orders/${orderId}/attribution`;
  const key = ["online-commission-attribution", session, orderId];
  const order = useQuery({ queryKey: key, queryFn: async () => (await api.get<{ data: Attribution }>(path)).data.data });
  const [draft, setDraft] = useState<Share[] | null>(null);
  const shares = draft ?? order.data?.attribution ?? [];
  const total = shares.reduce((sum, share) => sum + share.shareBps, 0);
  const save = useMutation({
    mutationFn: () => api.put(path, { shares }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: key }); setDraft(null); },
  });
  return <section className="grid gap-3 rounded-lg border bg-card p-4">
    <h2 className="font-medium">Order commission attribution</h2>
    {order.isPending && <p role="status">Loading eligible salespeople…</p>}
    {order.isError && <p role="alert">Commission attribution is unavailable for this order.</p>}
    {order.data && !order.data.editable && <p>{shares.length ? "Attribution recorded." : "The attribution window has closed."}</p>}
    {order.data?.editable && <>
      {shares.map((share, index) => <div key={index} className="flex flex-wrap items-center gap-2">
        <select aria-label={`Salesperson ${index + 1}`} className="rounded border bg-background p-2"
          value={share.userId === 0 ? "" : share.userId} onChange={(event) => {
            setDraft(shares.map((item, i) => i === index ? { ...item, userId: Number(event.target.value) } : item));
          }}>
          <option value="">Select a salesperson</option>
          {order.data?.members.map((member) => <option key={member.userId} value={member.userId}>{member.fullName}</option>)}
        </select>
        <Input aria-label={`Attribution percentage ${index + 1}`} type="number" min="0.01" max="100" step="0.01"
          className="w-24" value={share.shareBps / 100} onChange={(event) => {
            setDraft(shares.map((item, i) => i === index ? { ...item, shareBps: Math.round(Number(event.target.value) * 100) } : item));
          }} />
        <Button variant="ghost" onClick={() => setDraft(shares.filter((_, i) => i !== index))}>Remove</Button>
      </div>)}
      <div className="flex gap-2">
        <Button variant="outline" disabled={shares.length >= 10}
          onClick={() => setDraft([...shares, { userId: 0, shareBps: Math.max(0, 10_000 - total) }])}>Add salesperson</Button>
        <Button disabled={draft === null || save.isPending || (shares.length > 0
          && (total !== 10_000 || shares.some((share) => share.userId <= 0 || share.shareBps <= 0)
            || new Set(shares.map((share) => share.userId)).size !== shares.length))}
          onClick={() => save.mutate()}>Save attribution</Button>
      </div>
      {save.isError && <p role="alert">The assignment could not be saved. Check the order status and location.</p>}
    </>}
  </section>;
}
