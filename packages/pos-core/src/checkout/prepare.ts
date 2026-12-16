// Advisory request preparation only. Pricing, approvals, inventory and
// settlement remain authoritative on the API.
export interface CheckoutLine {
  variants: readonly { id?: number | undefined; sellingPrice?: number | string | null | undefined }[];
  quantity: number;
  unitPrice?: number;
  trackingType?: string | null | undefined;
  uomConversionId?: number | null;
  conversionFactor?: number;
  discount?: unknown;
  serialNumbers?: string[];
  batchId?: number | null;
  batchScan?: string | null;
  markdownId?: number | null;
  priceOverride?: { clearance?: boolean; unitPrice?: number; reason?: string } | null;
}

export interface Preparation {
  data: { delivery?: object | undefined; payments: readonly { method: string; amount?: number | undefined }[]; couponCode?: string | undefined };
  cart: readonly CheckoutLine[];
  idempotencyKey: string;
  totals: { quoteCurrent?: boolean; finalTotal: number; deliveryFee?: number | undefined };
  offline: boolean;
  reason: string;
  pricingApprovalToken: string | undefined;
  discountApproval: { token: string; reason: string } | undefined;
  creditApprovalToken: string | undefined;
  useSelectedAttribution: boolean;
  salespersonUserId: number | null;
  itemSalespeople: Record<string, number | null>;
  splitEnabled: boolean;
  secondarySalespersonId: number | null;
  primaryShare: string;
}

export function prepareCheckout(input: Preparation) {
  const { cart, data, totals, salespersonUserId, secondarySalespersonId, useSelectedAttribution } = input;
  const primary = Math.round(Number(input.primaryShare) * 100);
  const split = useSelectedAttribution && input.splitEnabled && salespersonUserId != null && secondarySalespersonId != null;
  const items = cart.map(line => {
    const variantId = line.variants[0]?.id ?? 0;
    const unit = line.uomConversionId ?? null;
    return {
      variantId,
      salespersonUserId: useSelectedAttribution ? input.itemSalespeople[variantId + ":" + (unit ?? 0)] ?? undefined : undefined,
      quantity: line.quantity,
      unitPrice: line.unitPrice ?? line.variants[0]?.sellingPrice ?? 0,
      discount: line.discount ?? null,
      serialNumbers: line.trackingType === "serial" ? line.serialNumbers : undefined,
      batchId: line.trackingType === "batch" ? line.batchId : undefined,
      ...(line.batchScan && { batchScan: line.batchScan }),
      ...(line.markdownId && { markdownId: line.markdownId }),
      uomConversionId: unit,
      priceOverride: line.priceOverride ?? null,
    };
  });
  return {
    ...data,
    ...(data.delivery ? { delivery: { ...data.delivery, quotedFee: totals.deliveryFee } } : {}),
    idempotencyKey: input.idempotencyKey,
    belowMinimumReason: input.reason || undefined,
    pricingApprovalToken: input.pricingApprovalToken,
    discountApprovalToken: input.discountApproval?.token,
    creditApprovalToken: input.creditApprovalToken,
    discountApprovalReason: input.discountApproval?.reason,
    reviewedTotal: !input.offline && totals.quoteCurrent ? totals.finalTotal : undefined,
    items,
    salespersonUserId: useSelectedAttribution ? salespersonUserId : null,
    commissionSplit: split ? [
      { userId: salespersonUserId, shareBps: primary },
      { userId: secondarySalespersonId, shareBps: 10_000 - primary },
    ] : undefined,
  };
}

export function offlineDemand(cart: readonly CheckoutLine[]) {
  return cart.map(line => ({
    variantId: line.variants[0]?.id ?? 0,
    baseQty: line.quantity * (line.conversionFactor ?? 1),
  }));
}

export function checkoutDecision(input: Pick<Preparation, "cart" | "data" | "offline" | "reason" | "pricingApprovalToken"> & {
  store: boolean;
  verified: boolean;
  quote: Preparation["totals"] & { marginProtection?: { reviewKey?: string | null; approvalRequired?: boolean } | null | undefined };
  canOverride: boolean;
}) {
  const { cart, data, store, offline, verified, quote } = input;
  const cash = data.payments.every(row => row.method === "cash");
  if (store && data.couponCode) return "storeCoupon";
  if (store && !cash) return "storeCash";
  if ((offline || verified) && cart.some(line => line.batchScan)) return "batchScan";
  if (verified && cart.some(line => line.markdownId)) return "batchOffer";
  if (offline) {
    if (cart.some(line => line.trackingType === "batch" || line.trackingType === "serial")) return "tracked";
    if (cart.some(line => line.markdownId || line.priceOverride?.clearance)) return "clearance";
    if (!cash || verified) return "offlineCash";
  } else {
    if (quote.quoteCurrent === false) return "stale";
    if (quote.marginProtection?.reviewKey && !input.pricingApprovalToken) {
      if (!input.canOverride) return "permission";
      if (!input.reason) return "reason";
      if (quote.marginProtection.approvalRequired) return "approval";
    }
  }
  if (data.delivery && quote.deliveryFee === undefined) return "delivery";
  return "ready";
}
