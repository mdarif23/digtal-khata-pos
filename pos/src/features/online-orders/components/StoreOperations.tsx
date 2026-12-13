import { useState } from "react";
import { Link } from "react-router";
import { useQuery, useMutation } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";

type Issue = {
  id: number;
  invoice: string;
  kind: string;
  deadline: string | null;
  reference: string | null;
  total: string;
  escalation: string | null;
  assignee: number | null;
};
type Stock = {
  locationId: number;
  branch: string;
  variantId: number;
  physical: number;
  held: number;
  available: number;
};
const labels: Record<string, string> = {
  confirmation: "Awaiting confirmation",
  stale_hold: "Expired or missing reservation",
  capture_review: "Captured after release",
  paid_unconfirmed: "Paid but unconfirmed",
  expired_pickup: "Pickup expired",
  failed_reversal: "Refund needs review",
  totals_mismatch: "Totals disagree",
};
export function StoreExceptions() {
  const business = useSessionStore((s) => s.businessId);
  const { hasPermission } = usePermissions();
  const [selected, setSelected] = useState("");
  const [note, setNote] = useState("");
  const query = useQuery({
    queryKey: ["store-exceptions", business],
    enabled: !!business,
    refetchInterval: 30000,
    queryFn: async () =>
      (await api.get<{ data: Issue[] }>("/businesses/" + business + "/orders/exceptions")).data.data,
  });
  const save = useMutation({
    mutationFn: async ({ row, action }: { row: Issue; action: string }) => {
      await api.post("/businesses/" + business + "/orders/" + row.id + "/exceptions", {
        kind: row.kind,
        action,
        note,
      });
    },
    onSuccess: () => {
      setNote("");
      setSelected("");
      void query.refetch();
    },
  });
  const canReview = hasPermission("orders.mark_paid") && hasPermission("sales.return");
  return (
    <details className="rounded-lg border bg-card p-4 text-sm" open={!!query.data?.length}>
      <summary className="cursor-pointer font-medium">
        Storefront actions · all accessible branches ({query.data?.length ?? "…"})
      </summary>
      {query.isError && <p role="alert">Could not load order actions.</p>}
      <button className="underline" onClick={() => void query.refetch()}>
        Refresh
      </button>
      <div className="max-h-96 overflow-auto">
        {query.data?.map((row) => {
          const key = business + "-" + row.id + row.kind;
          return (
            <div key={key} className="border-t py-3">
              <div className="flex flex-wrap items-center gap-3">
                <Link to={"/online-orders/" + row.id} className="font-semibold underline">
                  {row.invoice}
                </Link>
                <span>{labels[row.kind]}</span>
                <span>{formatCurrency(Number(row.total))}</span>
                {row.deadline && row.kind === "confirmation" && (
                  <span>
                    Due {new Date(row.deadline).toLocaleString()} ·{" "}
                    {row.assignee ? "Assigned" : "Unassigned"}
                  </span>
                )}
                {row.reference && <span>Reference {row.reference}</span>}
                {canReview && (
                  <button
                    className="underline"
                    onClick={() => {
                      setSelected(selected === key ? "" : key);
                      setNote("");
                      save.reset();
                    }}
                  >
                    Review
                  </button>
                )}
              </div>
              {row.escalation && <p>Escalated · {row.escalation}</p>}
              {selected === key && canReview && (
                <fieldset disabled={save.isPending} className="space-y-2 py-2">
                  {row.kind === "capture_review" && (
                    <p>
                      Verify the external refund with finance first. Recording a reference does not send
                      money.
                    </p>
                  )}
                  <input
                    className="w-full rounded border p-2"
                    value={note}
                    maxLength={450}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Review note or verified refund receipt"
                    aria-label="Review note or refund receipt"
                  />
                  <button
                    className="mr-4 underline"
                    disabled={note.trim().length < 5}
                    onClick={() => save.mutate({ row, action: "escalate" })}
                  >
                    Escalate
                  </button>
                  {["expired_pickup", "capture_review"].includes(row.kind) && (
                    <button
                      disabled={note.trim().length < 5}
                      className="underline"
                      onClick={() =>
                        save.mutate({
                          row,
                          action: row.kind === "expired_pickup" ? "acknowledge" : "refund_verified",
                        })
                      }
                    >
                      {row.kind === "expired_pickup"
                        ? "Acknowledge expiry"
                        : "Record verified external refund"}
                    </button>
                  )}
                  {save.isError && (
                    <p role="alert">Could not save. Refresh and verify the current status.</p>
                  )}
                </fieldset>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}

export function BranchStock({ orderId }: { orderId: number }) {
  const business = useSessionStore((s) => s.businessId);
  const query = useQuery({
    queryKey: ["order-branch-stock", business, orderId],
    enabled: !!business,
    refetchInterval: 30000,
    queryFn: async () =>
      (
        await api.get<{ data: Stock[] }>(
          "/businesses/" + business + "/orders/" + orderId + "/branch-stock",
        )
      ).data.data,
  });
  return (
    <details className="rounded-lg border p-4 text-sm">
      <summary className="cursor-pointer font-medium">Branch stock and reservations</summary>
      {query.isError && <p role="alert">Branch stock unavailable</p>}
      <button onClick={() => void query.refetch()} className="underline">
        Refresh
      </button>
      <div className="overflow-auto">
        <table className="w-full text-left">
          <thead>
            <tr>
              {["Branch", "Variant", "Physical", "Held", "Available"].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {query.data?.map((r) => (
              <tr key={r.locationId + "-" + r.variantId}>
                <td>{r.branch}</td>
                <td>#{r.variantId}</td>
                <td>{r.physical}</td>
                <td>{r.held}</td>
                <td>{r.available}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Held includes online orders, pickup, card payments and transfers. Available also excludes
        ineligible batches.
      </p>
    </details>
  );
}
