import { createRequestUuid } from "@/lib/createRequestUuid";
import {createFullReturnApi} from "@/features/pos/sales.api";
import { useState } from "react";
import { isAxiosError } from "axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { formatCurrency } from "@/lib/format";
import { ManagerApprovalDialog } from "@/features/cashRegisters/components/ManagerApprovalDialog";
import { refreshStockAfterTransaction } from "@/features/pos/stores/useSalesStore";
import type { SaleRefundRequest } from "@/features/pos/types/sales.types";
import { recordSteadfastReturnApi } from "../api/onlineOrders.api";
import { useOrderMutation } from "../hooks/useOnlineOrders";
import type { OrderDetail } from "../types/onlineOrders.types";

export function SteadfastReturnDialog({ order, onClose, hosted=false }: { hosted?:boolean; order: OrderDetail; onClose: () => void }) {
  const [requestKey] = useState(() => createRequestUuid());
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [disposition, setDisposition] = useState<SaleRefundRequest["disposition"]>("inspection");
  const [refundMethod, setRefundMethod] = useState<NonNullable<SaleRefundRequest["refundMethod"]>>(hosted && order.gatewayExpiresAt?"original_payment":"cash");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [approvalToken, setApprovalToken] = useState<string | null>(null);
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [refundReviewKey, setRefundReviewKey] = useState<string | null>(null);
  const mutation = useOrderMutation(async (input:Parameters<typeof recordSteadfastReturnApi>[0])=>hosted?(await createFullReturnApi(order.id,{...input.options,idempotencyKey:input.requestKey})).data:recordSteadfastReturnApi(input));
  const returnable = order.items
    .map((item) => ({ ...item, remaining: Number((item.quantity - (item.returnedQuantity ?? 0)).toFixed(3)) }))
    .filter((item) => item.remaining > 0);
  const selected = returnable.flatMap((item) => {
    const quantity = Number(quantities[item.id] ?? 0);
    return quantity > 0 ? [{ saleItemId: item.id, quantity }] : [];
  });
  const invalid = returnable.some((item) => {
    const quantity = Number(quantities[item.id] ?? 0);
    return !Number.isFinite(quantity) || quantity < 0 || quantity > item.remaining || Number(quantity.toFixed(3)) !== quantity;
  });

  async function submit() {
    setError(null);
    try {
      const result = await mutation.mutateAsync({
        orderId: order.id, requestKey,
        options: {
          reason: "other", quantities: selected, disposition, refundMethod,
          ...(notes.trim() && { notes: notes.trim() }),
          ...(approvalToken && { approvalToken }),
        },
      });
      const details = [
        result.receivableReduction > 0 ? `Balance reduced by ${formatCurrency(result.receivableReduction)}.` : "",
        result.payoutAmount > 0 && refundMethod === "cash" ? `Cash refund ${formatCurrency(result.payoutAmount)}.` : "",
        result.payoutAmount > 0 && refundMethod === "store_credit" ? `Store credit ${formatCurrency(result.payoutAmount)}.` : "",
      ];
      toast.add({
        title: result.providerPayout?.paid === false ? "Return recorded. Provider refund needs review." : hosted?"Return recorded":"Steadfast return recorded",
        ...(result.providerPayout?.paid === false ? { type: "error" as const } : {}),
        description: result.providerPayout?.reason ?? details.filter(Boolean).join(" "),
      });
      void refreshStockAfterTransaction().catch(() => undefined);
      onClose();
    } catch (err) {
      const response = isAxiosError<{ message?: string; details?: { refundReviewKey?: string } }>(err) ? err.response?.data : undefined;
      const message = response?.message ?? (err instanceof Error ? err.message : "Unable to record the return.");
      if (/manager approval is required/i.test(message)) {
        setRefundReviewKey(response?.details?.refundReviewKey ?? null);
        setApprovalToken(null);
        setApprovalOpen(true);
      } else {
        setError(message);
      }
    }
  }

  const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";
  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open && !mutation.isPending && !approvalOpen) onClose(); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{hosted?"Reverse or return items":"Inspect Steadfast return"}</DialogTitle>
            <DialogDescription>
              Enter the quantities you received in base units. The return clears the outstanding balance first.
            </DialogDescription>
          </DialogHeader>
          {(order.dueAmount ?? 0) > 0 && <p className="text-sm text-muted-foreground">Outstanding balance {formatCurrency(order.dueAmount)}</p>}
          {hosted && Number(order.deliveryFee) > 0 && (
            <p className="text-sm text-muted-foreground">
              The order includes {formatCurrency(Number(order.deliveryFee))} for delivery.
              {" "}{order.refundDeliveryOnFullReturn
                ? "Delivery is refunded in full when all items are returned. Discounts remain proportional."
                : "Each refund includes a proportional share of delivery and discounts."}
            </p>
          )}
          {returnable.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-4">
              <Label htmlFor={`return-item-${item.id}`}>{item.variantName || item.productName} ({item.remaining} available)</Label>
              {item.trackingType === "serial" ? (
                <input id={`return-item-${item.id}`} type="checkbox" checked={Number(quantities[item.id]) > 0}
                  onChange={(e) => setQuantities({ ...quantities, [item.id]: e.target.checked ? String(item.remaining) : "0" })} />
              ) : (
                <Input id={`return-item-${item.id}`} className="w-24" type="number" min={0} max={item.remaining} step="0.001"
                  value={quantities[item.id] ?? ""} onChange={(e) => setQuantities({ ...quantities, [item.id]: e.target.value })} />
              )}
            </div>
          ))}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="return-disposition">Stock disposition</Label>
              <select id="return-disposition" className={selectClass} value={disposition}
                onChange={(e) => setDisposition(e.target.value as typeof disposition)}>
                <option value="inspection">Keep out of sellable stock</option>
                <option value="restock">Restock sellable items</option>
                <option value="damaged">Record as damaged</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="return-payout">Remaining refund method</Label>
              <select id="return-payout" className={selectClass} value={refundMethod}
                onChange={(e) => setRefundMethod(e.target.value as typeof refundMethod)}>
                <option value="cash">Cash</option>
                <option value="store_credit">Store credit</option>
                <option value="original_payment">Verified original payment</option>
              </select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="return-note">Inspection note (optional)</Label>
            <Input id="return-note" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
          {approvalToken && <p className="text-sm text-muted-foreground">Manager approval recorded. Submit the return to continue.</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={mutation.isPending} onClick={onClose}>Cancel</Button>
            <Button type="button" disabled={mutation.isPending || invalid || selected.length === 0}
              onClick={() => void submit()}>Record return</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ManagerApprovalDialog open={approvalOpen} onOpenChange={setApprovalOpen} opType="sale.refund"
        opLabel={hosted?"Record order return":"Record a Steadfast return"} entityType="sale" entityId={order.id}
        {...(notes.trim() && { reason: notes.trim() })}
        {...(refundReviewKey && { payload: { refundReviewKey } })}
        onApproved={(token) => { setApprovalToken(token); setApprovalOpen(false); }} />
    </>
  );
}
