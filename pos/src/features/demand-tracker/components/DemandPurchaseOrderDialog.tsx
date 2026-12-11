import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { formatCurrency } from "@/lib/format";
import { useProductSelectOptionsQuery } from "@/features/products/hooks/useProductOptions.js";
import { useProductsQuery } from "@/features/products/hooks/useProducts.js";
import {
  useCreateDemandPurchaseOrder,
  useDemandDetail,
} from "../hooks/useDemand.js";
import type { DemandListRow } from "../types/demand.types.js";

/**
 * "Create Purchase Order" from an approved demand (Phase 3). Everything
 * above the submit line is ADVISORY: what customers asked for, what is on
 * the shelf, what is already on order, and the last prices suppliers
 * actually charged. The owner chooses the variant, supplier, quantity and
 * price — nothing is auto-ordered. The PO + the demand's ordered status
 * commit atomically server-side.
 */
export function DemandPurchaseOrderDialog({
  demand,
  open,
  onOpenChange,
}: {
  demand: DemandListRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const detailQuery = useDemandDetail(demand?.id ?? 0, open && demand !== null);
  const options = useProductSelectOptionsQuery();
  const products = useProductsQuery().data ?? [];
  const createPo = useCreateDemandPurchaseOrder();

  const [variantId, setVariantId] = useState<number | null>(null);
  const [supplierId, setSupplierId] = useState<string>("none");
  const [quantity, setQuantity] = useState("0");
  const [purchasePrice, setPurchasePrice] = useState("0");
  const [notes, setNotes] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const detail = detailQuery.data;
  const linkedProductId = detail?.demand.productId ?? null;

  const product = useMemo(
    () => products.find((p) => p.id === linkedProductId) ?? null,
    [products, linkedProductId],
  );
  const variants = product?.variants ?? [];

  const hints = detail?.supplierHints ?? [];
  const suggestion = detail?.purchaseSuggestion ?? null;

  // Prefill from the advisory data each time the dialog opens.
  useEffect(() => {
    if (open && detail) {
      setVariantId(detail.demand.variantId ?? variants[0]?.id ?? null);
      const lastPrice = hints[0]?.lastPurchasePrice ?? 0;
      setPurchasePrice(lastPrice > 0 ? String(lastPrice) : "0");
      const suggested =
        suggestion && suggestion.suggestedQuantity > 0
          ? suggestion.suggestedQuantity
          : suggestion?.potentialQuantity ?? 0;
      setQuantity(String(Math.max(suggested, 1)));
      setSupplierId(hints[0]?.supplierId ? String(hints[0].supplierId) : "none");
      setNotes("");
      setValidationError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detailQuery.dataUpdatedAt]);

  const submit = async () => {
    if (!demand || variantId === null) return;
    const qty = Number(quantity);
    const price = Number(purchasePrice);
    if (!Number.isFinite(qty) || qty < 1) {
      setValidationError("Quantity must be at least 1.");
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      setValidationError("Purchase price cannot be negative.");
      return;
    }
    setValidationError(null);
    try {
      const result = await createPo.mutateAsync({
        id: demand.id,
        payload: {
          variantId,
          supplierId: supplierId === "none" ? null : Number(supplierId),
          quantity: qty,
          purchasePrice: price,
          ...(notes.trim() && { notes: notes.trim() }),
        },
      });
      toast.add({
        type: "success",
        title: `Purchase order ${result.purchaseOrderNumber} created`,
        description:
          "Receive the goods from Purchases — the demand flips to Available when stock arrives.",
      });
      onOpenChange(false);
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not create the purchase order",
        description: getErrorMessage(error),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-hotkey-ignore className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Create purchase order</DialogTitle>
          <DialogDescription>
            For “{demand?.name}”. The suggestion below is advisory — you
            choose the final quantity and supplier.
          </DialogDescription>
        </DialogHeader>

        {detailQuery.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : !detail ? (
          <p className="text-sm text-destructive">
            {getErrorMessage(detailQuery.error)}
          </p>
        ) : !product ? (
          <p className="text-sm text-muted-foreground">
            Link or create the product first — purchase orders are placed per
            catalog variant.
          </p>
        ) : (
          <div className="space-y-4">
            {/* Advisory panel — never a recommendation to auto-order. */}
            <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-4">
              {[
                { label: "Customers asked", value: suggestion?.potentialQuantity ?? 0 },
                { label: "In stock now", value: suggestion?.stockNow ?? 0 },
                { label: "On order", value: suggestion?.outstandingOnOrder ?? 0 },
                { label: "Sold (30d)", value: suggestion?.soldLast30Days ?? 0 },
              ].map((item) => (
                <div key={item.label}>
                  <p className="text-xs text-muted-foreground">{item.label}</p>
                  <p className="text-lg font-semibold tabular-nums">{item.value}</p>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Variant</Label>
                <Select
                  value={variantId !== null ? String(variantId) : undefined}
                  onValueChange={(value) => setVariantId(Number(value))}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Pick a variant" />
                  </SelectTrigger>
                  <SelectContent>
                    {variants.map((variant) => (
                      <SelectItem key={variant.id} value={String(variant.id)}>
                        {variant.sku}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Supplier</Label>
                <Select value={supplierId} onValueChange={(value) => setSupplierId(value ?? "none")}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No supplier yet</SelectItem>
                    {options.data?.suppliers.map((supplier) => (
                      <SelectItem key={supplier.value} value={String(supplier.value)}>
                        {supplier.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="po-quantity">Order quantity</Label>
                <Input
                  id="po-quantity"
                  type="number"
                  min={1}
                  value={quantity}
                  onChange={(event) => setQuantity(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="po-price">Purchase price (৳/unit)</Label>
                <Input
                  id="po-price"
                  type="number"
                  min={0}
                  step="0.01"
                  value={purchasePrice}
                  onChange={(event) => setPurchasePrice(event.target.value)}
                />
                {(hints[0]?.lastPurchasePrice ?? 0) > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {hints[0]!.supplierName} charged{" "}
                    {formatCurrency(hints[0]!.lastPurchasePrice)} last time
                    {hints[0]!.leadTimeDays !== null
                      ? ` · ~${hints[0]!.leadTimeDays}d lead`
                      : ""}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="po-notes">Notes (optional)</Label>
              <Textarea
                id="po-notes"
                rows={2}
                className="resize-none"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Recorded on the purchase order"
              />
            </div>

            {validationError ? (
              <p className="text-sm text-destructive" role="alert">
                {validationError}
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            disabled={
              createPo.isPending ||
              detailQuery.isPending ||
              !product ||
              variantId === null
            }
          >
            {createPo.isPending ? "Creating…" : "Create purchase order"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
