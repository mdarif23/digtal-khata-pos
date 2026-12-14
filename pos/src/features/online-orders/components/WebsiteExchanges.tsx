import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { ExchangeDialog } from "@/features/pos/components/pos/ExchangeDialog";
import type { ExchangePayload } from "@/features/pos/sales.api";
import type { OrderDetail } from "../types/onlineOrders.types";
import { getErrorMessage } from "@/utils/getErrorMessage";

type Request = {
  websiteExchangeId: string;
  reason: ExchangePayload["reason"];
  status: "requested" | "declined" | "exchanged";
  replacementSaleId: number | null;
  returns: { saleItemId: number }[];
  replacements: { variantId: number; name: string; quantity: number; unitPrice: number }[];
};
type Order = Pick<OrderDetail, "id" | "invoiceNumber" | "items" | "finalTotal">;

export function WebsiteExchanges({ order, refresh }: { order: Order; refresh: () => void }) {
  const business = useSessionStore((s) => s.businessId);
  const path = `/businesses/${business}/orders/${order.id}/exchanges`;
  const requests = useQuery({
    queryKey: ["website-exchanges", business, order.id],
    enabled: !!business,
    queryFn: async () => (await api.get<{ data: Request[] }>(path)).data.data,
  });
  const [review, setReview] = useState<string>();
  const [decision, setDecision] = useState("");
  function reload() {
    setReview(undefined);
    setDecision("");
    void requests.refetch();
    refresh();
  }
  const decline = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api.post(path + "/" + id + "/decline", { reason }),
    onSuccess: reload,
  });
  if (requests.isError)
    return (
      <div role="alert">
        Could not check website exchanges. <Button onClick={() => void requests.refetch()}>Retry</Button>
      </div>
    );
  if (!requests.data?.length) return null;
  const sale = {
    id: order.id,
    invoiceNumber: order.invoiceNumber,
    totalAmount: Number(order.finalTotal),
    items: order.items.map((item) => ({
      saleItemsId: item.id,
      soldQuantity: item.quantity,
      productName: item.productName,
      variantName: item.variantName,
      lineTotal: Number(item.lineTotal),
      returnedQuantity: item.returnedQuantity ?? 0,
    })),
  };
  return (
    <section className="rounded-lg border bg-card p-4 text-sm">
      <h2 className="font-semibold">Website exchanges</h2>
      {requests.data.map((entry) => {
        const id = entry.websiteExchangeId;
        const lines = entry.returns.map((r) => sale.items.find((i) => i.saleItemsId === r.saleItemId));
        const conflict = lines.some((i) => !i || i.returnedQuantity > 0);
        return (
          <div key={id} className="mt-3 space-y-2 border-t pt-3">
            <p className="font-medium capitalize">
              {entry.reason.replaceAll("_", " ")} · {entry.status}
              {entry.replacementSaleId ? " · Replacement #" + entry.replacementSaleId : ""}
            </p>
            <p>
              Return ·{" "}
              {lines
                .map((i) =>
                  i ? (i.variantName || i.productName) + " × " + i.soldQuantity : "Missing line",
                )
                .join(", ")}
            </p>
            <p>Replace with · {entry.replacements.map((r) => r.name + " × " + r.quantity).join(", ")}</p>
            {entry.status === "requested" && (
              <>
                <p>
                  {conflict
                    ? "Check previous returns before proceeding."
                    : "Inspect the returned items before settling the difference. The replacement is not reserved."}
                </p>
                <Button disabled={conflict || decline.isPending} onClick={() => setReview(id)}>
                  Review exchange
                </Button>
                <details>
                  <summary className="cursor-pointer">Decline request</summary>
                  <form
                    className="mt-2 flex flex-wrap gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (decision.trim().length >= 3) decline.mutate({ id, reason: decision.trim() });
                    }}
                  >
                    <input
                      className="rounded border p-2"
                      aria-label="Reason for declining"
                      placeholder="Reason for declining"
                      value={decision}
                      onChange={(e) => setDecision(e.target.value)}
                      minLength={3}
                      maxLength={300}
                      required
                    />
                    <Button
                      type="submit"
                      variant="outline"
                      disabled={decline.isPending || decision.trim().length < 3}
                    >
                      Confirm decline
                    </Button>
                  </form>
                  {decline.isError && <p role="alert">{getErrorMessage(decline.error)}</p>}
                </details>
                {review === id && (
                  <ExchangeDialog
                    key={id}
                    open
                    sale={sale}
                    website={entry}
                    onOpenChange={(visible) => {
                      if (!visible) reload();
                    }}
                  />
                )}
              </>
            )}
          </div>
        );
      })}
    </section>
  );
}
