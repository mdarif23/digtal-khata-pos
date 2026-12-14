import { useEffect, useMemo, useRef, useState } from "react";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { isAxiosError } from "axios";
import { useWatch, type UseFormReturn } from "react-hook-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { createExchangeApi, type ExchangePayload } from "../../sales.api.js";
import { ManagerApprovalDialog } from "@/features/cashRegisters/components/ManagerApprovalDialog";
import { createRequestUuid } from "@/lib/createRequestUuid";
import { quoteSaleApi } from "../../quote.api.js";
import { refreshStockAfterTransaction } from "../../stores/useSalesStore.js";
import { saleKeys } from "../../hooks/useSales.js";
import { queryClient } from "@/lib/queryClient.js";
import { useProductsQuery } from "@/features/products/hooks/useProducts.js";
import type { ProductType } from "@/features/products/product.types.js";

const EMPTY_PRODUCT_LIST: ProductType[] = [];
import type {
  AllSoldProduct,
  SalesStoreType,
} from "../../types/sales.types.js";
import { buildVariantName } from "@/lib/variantDisplay";
import type { LookupMatch } from "@/features/barcodes/barcode.api.js";
import { useBarcodeScanner } from "@/features/barcodes/scanning/useBarcodeScanner.js";
import { BarcodeScannerInput } from "@/features/barcodes/scanning/BarcodeScannerInput.js";
import { BarcodeScanFeedback } from "@/features/barcodes/scanning/BarcodeScanFeedback.js";

const tk = (n: number) => `৳${n.toFixed(2)}`;

const EXCHANGE_REASONS = [
  "customer_request",
  "wrong_item",
  "damaged",
  "quality_issue",
  "other",
] as const;

/**
 * Exchange flow (Module 5): return selected items of a completed sale and
 * sell replacements in one atomic transaction. The difference is computed
 * live via the server quote for the replacement side; the returned-value
 * side is an ESTIMATE (sum of line totals) — the backend settles the exact
 * numbers and any mismatch is surfaced with the required amount.
 */
export function ExchangeDialog({
  sale,
  website,
  open,
  onOpenChange,
}: {
  sale: Pick<AllSoldProduct,"id"|"invoiceNumber"|"totalAmount"> & {
    items: Pick<SalesStoreType,"returnedQuantity"|"saleItemsId"|"lineTotal"|"productName"|"variantName"|"soldQuantity">[];
  };
  website?: {
    websiteExchangeId:string;
    reason: ExchangePayload["reason"];
    returns:{saleItemId:number}[];
    replacements:{variantId:number;quantity:number;name:string;unitPrice:number}[];
  };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const products = useProductsQuery().data ?? EMPTY_PRODUCT_LIST;
  // Sales-list refresh — Phase 6: invalidate the query cache (the old store
  // getSales caught internally; the invalidate is wrapped the same way below).
  const refreshSales = () =>
    queryClient.invalidateQueries({ queryKey: saleKeys.list() });
  const [selectedReturnIds, setSelectedReturnIds] = useState<number[]>(()=>website?.returns.map(row=>row.saleItemId)??[]);
  const [replacements, setReplacements] = useState<
    { variantId: number; name: string; quantity: number; unitPrice: number }[]
  >(()=>website?.replacements??[]);
  const [search, setSearch] = useState("");
  const [reason, setReason] = useState<(typeof EXCHANGE_REASONS)[number]>(website?.reason??"customer_request");
  const [notes, setNotes] = useState("");
  const [disposition, setDisposition] = useState<"restock" | "inspection" | "damaged">(website?"inspection":"restock");
  const [busy, setBusy] = useState(false);
  const requestKey = useRef<string | null>(website?.websiteExchangeId??null);
  const [approvalDraft, setApprovalDraft] = useState<ExchangePayload | null>(null);
  const [approvalToken, setApprovalToken] = useState<string | null>(null);
  const [discountReviewKey, setDiscountReviewKey] = useState<string | null>(null);
  const [discountApproval, setDiscountApproval] = useState<{
    discountApprovalToken: string;
    discountApprovalReason: string;
  } | null>(null);
  const [replacementTotal, setReplacementTotal] = useState<number | null>(null);
  const [settlementCorrection, setSettlementCorrection] = useState<{ selection: string; difference: number } | null>(null);
  // Settlement inputs (E1-001): the backend requires unequal exchanges to
  // fully settle — collect the difference (cash/QR/card, no due) or choose
  // how the surplus goes back. Even exchanges (|diff| ≤ 0.01) skip this.
  const [payMethod, setPayMethod] = useState<"cash" | "bangla_qr" | "card">("cash");
  const [payAmount, setPayAmount] = useState<number | null>(null);
  const [payReference, setPayReference] = useState("");
  const [refundMethod, setRefundMethod] = useState<"cash" | "original_payment">("cash");

  const returnableItems = useMemo(
    () =>
      sale.items.filter(
        (item) => item.returnedQuantity === 0,
      ),
    [sale],
  );

  const selectedReturnValue = useMemo(() => {
    const lineTotal = sale.items.reduce((sum, item) => sum + Number(item.lineTotal), 0);
    const selected = returnableItems.filter((item) => selectedReturnIds.includes(item.saleItemsId));
    if (selected.length === sale.items.length) return sale.totalAmount;
    if (lineTotal <= 0) return 0;
    return selected.reduce((sum, item) => sum + Number((sale.totalAmount * Number(item.lineTotal) / lineTotal).toFixed(2)), 0);
  }, [sale.items, sale.totalAmount, returnableItems, selectedReturnIds]);

  // Live quote of the replacement cart (server-authoritative totals).
  useEffect(() => {
    if (replacements.length === 0) {
      setReplacementTotal(null);
      return;
    }
    let ignore = false;
    const timer = setTimeout(() => {
      quoteSaleApi({
        items: replacements.map((r) => ({
          variantId: r.variantId,
          quantity: r.quantity,
          discount: null,
        })),
        cartDiscount: null,
        vatPercent: null,
      })
        .then((totals) => {
          if (!ignore) setReplacementTotal(totals.finalTotal);
        })
        .catch(() => {
          if (!ignore) {
            if (website) { setReplacementTotal(null); return; }
            setReplacementTotal(
              replacements.reduce(
                (sum, r) => sum + r.unitPrice * r.quantity,
                0,
              ),
            );
          }
        });
    }, 250);
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [replacements,website]);

  const searchResults = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (query.length < 2) return [];
    return products
      .filter(
        (p) =>
          p.status !== "inactive" &&
          (p.name.toLowerCase().includes(query) ||
            (p.variants ?? []).some(
              (v) =>
                (v.sku ?? "").toLowerCase().includes(query) ||
                (v.barcode ?? "").toLowerCase().includes(query),
            )),
      )
      .slice(0, 6);
  }, [products, search]);

  const selection = JSON.stringify([selectedReturnIds, replacements]);
  const estimatedDifference = settlementCorrection?.selection === selection
    ? settlementCorrection.difference
    : replacementTotal === null ? null : Number((replacementTotal - selectedReturnValue).toFixed(2));

  const collectDue = estimatedDifference !== null && estimatedDifference > 0;
  const refundDue = estimatedDifference !== null && estimatedDifference < 0;
  // Confirm stays locked until the collected amount matches the quoted
  // difference (the backend requires the exact sum; a stale estimate that
  // diverges surfaces as a 400 with the amount to collect).
  const settlementValid =
    estimatedDifference === null
      ? false
      : collectDue
        ? Number((Number(payAmount) || 0).toFixed(2)) === estimatedDifference
        : true;

  // Keep the collected amount in lockstep with the quoted difference; a
  // manual edit survives until the replacement cart changes again.
  useEffect(() => {
    if (estimatedDifference !== null && estimatedDifference > 0) {
      setPayAmount(Number(estimatedDifference.toFixed(2)));
    }
  }, [estimatedDifference]);

  /**
   * Module scan handler — the scanner service only IDENTIFIES a barcode;
   * the exchange rule (add the scanned variant as a replacement line, same
   * as picking it from search) lives here. Scanning never refunds anything.
   * Throwing surfaces the failure as an error scan.
   */
  const handleResolved = (match: LookupMatch) => {
    const row = products
      .flatMap((product) =>
        (product.variants ?? []).map((variant) => ({ product, variant })),
      )
      .find(({ variant }) => variant.id === match.variantId);
    if (!row) {
      throw new Error(`${match.productName} is not in the loaded catalog.`);
    }
    if (row.product.status === "inactive") {
      throw new Error(`${row.product.name} is inactive.`);
    }
    const variantLabel = buildVariantName(
      row.product.name,
      row.variant.options,
    );
    setReplacements((current) => {
      const existing = current.find((r) => r.variantId === match.variantId);
      if (existing) {
        return current.map((r) =>
          r.variantId === match.variantId
            ? { ...r, quantity: r.quantity + 1 }
            : r,
        );
      }
      return [
        ...current,
        {
          variantId: match.variantId,
          name: variantLabel,
          quantity: 1,
          unitPrice: Number(row.variant.sellingPrice),
        },
      ];
    });
  };

  // Wedge capture only while the dialog is up.
  const { scanner, state: scanState } = useBarcodeScanner({
    capture: "window",
    enabled: open && !website,
    onResolve: handleResolved,
  });

  // Scan outcome → toast (spec §16: never silently ignore failed scans).
  const lastHandledEventId = useRef(0);
  useEffect(() => {
    const event = scanState.last;
    if (!event || event.id <= lastHandledEventId.current) return;
    lastHandledEventId.current = event.id;
    if (event.status === "not_found") {
      toast.add({
        type: "error",
        description: "No product matches that barcode.",
      });
    } else if (event.status === "ambiguous") {
      toast.add({
        type: "error",
        description:
          event.detail ?? "That barcode matches more than one product.",
        priority: "high",
      });
    } else if (event.status === "error") {
      toast.add({
        type: "error",
        description: event.detail ?? "Scan failed.",
        priority: "high",
      });
    }
  }, [scanState.last]);

  async function submit() {
    if (selectedReturnIds.length === 0 || replacements.length === 0) return;
    setBusy(true);
    const request: ExchangePayload = {
        ...(website && { websiteExchangeId: website.websiteExchangeId }),
        returns: selectedReturnIds.map((saleItemId) => ({ saleItemId })),
        replacements: replacements.map((r) => ({
          variantId: r.variantId,
          quantity: r.quantity,
        })),
        // Settlement (E1-001): unequal exchanges must settle both directions.
        ...(collectDue && (Number(payAmount) || 0) > 0
          ? {
              additionalPayments: [
                {
                  method: payMethod,
                  amount: Number((Number(payAmount) || 0).toFixed(2)),
                  reference: payReference.trim() || null,
                },
              ],
            }
          : {}),
        ...(refundDue ? { refundMethod } : {}),
        reason,
        ...(notes.trim() && { notes: notes.trim() }),
        disposition,
        // Idempotent replay (E1-019): a network retry can never record the
        // exchange twice.
        idempotencyKey: requestKey.current ??= createRequestUuid(),
    };
    try {
      const result = await createExchangeApi(sale.id, {
        ...request,
        ...discountApproval,
        ...(approvalToken && { approvalToken }),
      });
      const providerReview = result.providerPayout?.paid === false;
      toast.add({
        type: providerReview ? "error" : "success",
        description: providerReview
          ? result.providerPayout?.reason ?? "Exchange recorded. Check the provider refund."
          : `Exchange recorded: ${result.sale.invoiceNumber} (difference ${tk(result.difference)})`,
        priority: "high",
      });
      // The exchange is COMMITTED at this point — refresh failures must never
      // present it as failed (the invalidate rejects only on refetch failure;
      // the try/catch below preserves the old swallow).
      try {
        await refreshSales();
        await refreshStockAfterTransaction();
      } catch {
        // Swallow: the sales list / grid refetch on their next trigger.
      }
      onOpenChange(false);
      setSelectedReturnIds([]);
      setReplacements([]);
      setSearch("");
      setNotes("");
      setDiscountApproval(null);
    } catch (err) {
      const message = getErrorMessage(err);
      const settlement = isAxiosError<{ code?: string; difference?: number; details?: { reviewKey?: string } }>(err)
        ? err.response?.data : undefined;
      if (settlement?.code === "DISCOUNT_APPROVAL_REQUIRED" && settlement.details?.reviewKey) {
        setDiscountApproval(null);
        setDiscountReviewKey(settlement.details.reviewKey);
        return;
      }
      if (settlement?.code === "EXCHANGE_SETTLEMENT_CHANGED" && typeof settlement.difference === "number") {
        setSettlementCorrection({ selection, difference: settlement.difference });
        setApprovalToken(null);
      }
      if (/manager approval is required|approval was minted for different operation details/i.test(message)) {
        setApprovalToken(null);
        setApprovalDraft(request);
        return;
      }
      toast.add({
        type: "error",
        description: message,
        priority: "high",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Exchange — {sale.invoiceNumber}</DialogTitle>
          <DialogDescription>
            Return items and sell replacements in one step. The difference is
            settled exactly; the backend confirms the final numbers.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Step 1 — returns */}
          <div>
            <div className="mb-1 text-sm font-medium">1. Items to return</div>
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
              {returnableItems.length === 0 && (
                <div className="text-sm text-muted-foreground">
                  Nothing left to return on this sale.
                </div>
              )}
              {returnableItems.map((item) => (
                <label
                  key={item.saleItemsId}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    disabled={!!website}
                    checked={selectedReturnIds.includes(item.saleItemsId)}
                    onChange={(e) =>
                      setSelectedReturnIds((current) =>
                        e.target.checked
                          ? [...current, item.saleItemsId]
                          : current.filter((id) => id !== item.saleItemsId),
                      )
                    }
                  />
                  <span className="flex-1">
                    {item.variantName || item.productName} × {item.soldQuantity}
                  </span>
                  <span className="font-mono">
                    {tk(Number(item.lineTotal))}
                  </span>
                </label>
              ))}
            </div>
          </div>

          {/* Step 2 — replacements */}
          <div>
            <div className="mb-1 text-sm font-medium">2. Replacement items</div>
            {!website&&<><div className="space-y-2">
              <BarcodeScannerInput
                scanner={scanner}
                placeholder="Scan a barcode to add the replacement…"
                aria-label="Scan barcode to add an exchange replacement"
              />
              <BarcodeScanFeedback state={scanState} />
            </div>
            <Input
              placeholder="Search products to add (name, SKU, barcode)…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="mt-2"
            />
            {searchResults.length > 0 && (
              <div className="mt-1 max-h-32 space-y-1 overflow-y-auto rounded-md border p-2">
                {searchResults.flatMap((product) =>
                  (product.variants ?? []).map((variant) => {
                    const variantId = variant.id;
                    if (variantId === undefined) return null;
                    const variantLabel = buildVariantName(
                      product.name,
                      variant.options,
                    );
                    return (
                      <button
                        key={variantId}
                        type="button"
                        className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-sm hover:bg-muted"
                        onClick={() => {
                          setReplacements((current) => {
                            const existing = current.find(
                              (r) => r.variantId === variantId,
                            );
                            if (existing) {
                              return current.map((r) =>
                                r.variantId === variantId
                                  ? { ...r, quantity: r.quantity + 1 }
                                  : r,
                              );
                            }
                            return [
                              ...current,
                              {
                                variantId,
                                name: variantLabel,
                                quantity: 1,
                                unitPrice: Number(variant.sellingPrice),
                              },
                            ];
                          });
                          setSearch("");
                        }}
                      >
                        <span>{variantLabel}</span>
                        <span className="font-mono">
                          {tk(Number(variant.sellingPrice))}
                        </span>
                      </button>
                    );
                  }),
                )}
              </div>
            )}
            </>}
            {website&&replacementTotal===null&&<p role="status">Waiting for the replacement quote. If unavailable, check stock and reopen this request.</p>}
            {replacements.length > 0 && (
              <div className="mt-2 space-y-1">
                {replacements.map((r) => (
                  <div
                    key={r.variantId}
                    className="flex items-center gap-2 text-sm"
                  >
                    <span className="flex-1">{r.name}</span>
                    <Input
                      type="number"
                      min={1}
                      className="h-8 w-20"
                      disabled={!!website}
                      value={r.quantity}
                      onChange={(e) =>
                        setReplacements((current) =>
                          current.map((row) =>
                            row.variantId === r.variantId
                              ? {
                                  ...row,
                                  quantity: Math.max(1, Number(e.target.value) || 1),
                                }
                              : row,
                          ),
                        )
                      }
                    />
                    <Button
                      disabled={!!website}
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setReplacements((current) =>
                          current.filter((row) => row.variantId !== r.variantId),
                        )
                      }
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Step 3 — reason / disposition */}
          <div className="grid grid-cols-2 gap-2">
            <label className="text-sm">
              <span className="mb-1 block font-medium">Reason</span>
              <select
                className="w-full rounded-md border bg-background p-2 text-sm"
                disabled={!!website}
                value={reason}
                onChange={(e) =>
                  setReason(e.target.value as (typeof EXCHANGE_REASONS)[number])
                }
              >
                {EXCHANGE_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-medium">Returned stock</span>
              <select
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={disposition}
                onChange={(e) =>
                  setDisposition(
                    e.target.value as "restock" | "inspection" | "damaged",
                  )
                }
              >
                {(!website||reason!=="damaged")&&<option value="restock">Restock</option>}
                <option value="inspection">Inspection</option>
                <option value="damaged">Damaged</option>
              </select>
            </label>
          </div>
          <Input
            placeholder="Notes (optional)"
            maxLength={500}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />

          {/* Settlement summary */}
          <div className="rounded-md border p-3 text-sm">
            <div className="flex justify-between">
              <span>Returned value (estimated)</span>
              <span className="font-mono">{tk(selectedReturnValue)}</span>
            </div>
            <div className="flex justify-between">
              <span>Replacement total</span>
              <span className="font-mono">
                {replacementTotal === null ? "—" : tk(replacementTotal)}
              </span>
            </div>
            <div className="mt-1 flex justify-between border-t pt-1 font-semibold">
              <span>
                {estimatedDifference === null
                  ? "Difference"
                  : estimatedDifference > 0
                    ? "Customer pays"
                    : estimatedDifference < 0
                      ? "Refund to customer"
                      : "Even exchange"}
              </span>
              <span className="font-mono">
                {estimatedDifference === null
                  ? "—"
                  : tk(Math.abs(estimatedDifference))}
              </span>
            </div>
            {estimatedDifference !== null && estimatedDifference !== 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {estimatedDifference > 0
                  ? "Collect the difference now — the backend confirms the exact amount."
                  : "Choose how the surplus goes back to the customer."}
              </p>
            )}
          </div>

          {/* Step 4 — settlement (only for unequal exchanges) */}
          {collectDue && (
            <div className="rounded-md border p-3 text-sm">
              <div className="mb-2 text-sm font-medium">
                Collect difference — {tk(Math.abs(estimatedDifference ?? 0))}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <select
                  aria-label="Difference payment method"
                  className="rounded-md border bg-background p-2 text-sm"
                  value={payMethod}
                  onChange={(e) =>
                    setPayMethod(e.target.value as "cash" | "bangla_qr" | "card")
                  }
                >
                  <option value="cash">Cash</option>
                  <option value="bangla_qr">Bangla QR</option>
                  <option value="card">Card</option>
                </select>
                <Input
                  aria-label="Difference amount"
                  type="number"
                  min={0}
                  step="0.01"
                  className="text-right"
                  value={payAmount ?? ""}
                  onChange={(e) => setPayAmount(Number(e.target.value))}
                />
                {payMethod !== "cash" && (
                  <Input
                    aria-label="Transaction ID"
                    placeholder="Transaction ID"
                    maxLength={100}
                    value={payReference}
                    onChange={(e) => setPayReference(e.target.value)}
                  />
                )}
              </div>
              {payMethod === "cash" ? null : (
                <p className="mt-1 text-xs text-muted-foreground">
                  Exchange payments settle immediately — due is not allowed.
                </p>
              )}
            </div>
          )}
          {refundDue && (
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Refund surplus via</span>
              <select
                aria-label="Refund method for the surplus"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={refundMethod}
                onChange={(e) =>
                  setRefundMethod(e.target.value as "cash" | "original_payment")
                }
              >
                <option value="cash">Cash</option>
                <option value="original_payment">Original payment method</option>
              </select>
            </label>
          )}

          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={
                busy ||
                selectedReturnIds.length === 0 ||
                replacements.length === 0 ||
                !settlementValid
              }
              onClick={() => void submit()}
            >
              {busy ? "Recording exchange…" : "Record exchange"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
    <ManagerApprovalDialog
      open={approvalDraft !== null}
      onOpenChange={(visible) => { if (!visible) setApprovalDraft(null); }}
      opType="sale.refund"
      opLabel="Approve this exchange"
      entityType="sale"
      entityId={sale.id}
      {...(approvalDraft && { payload: { exchange: approvalDraft } })}
      onApproved={(token) => {
        setApprovalToken(token);
        setApprovalDraft(null);
      }}
    />
    {discountReviewKey && (
      <ManagerApprovalDialog
        open
        onOpenChange={(visible) => { if (!visible) setDiscountReviewKey(null); }}
        opType="pricing.discount_limit"
        opLabel="Discount above the allowed limit"
        reviewKey={discountReviewKey}
        onApproved={(token, reason) => {
          setDiscountApproval({ discountApprovalToken: token, discountApprovalReason: reason });
        }}
      />
    )}
    </>
  );
}
