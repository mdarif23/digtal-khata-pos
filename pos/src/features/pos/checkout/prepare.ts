import { prepareCheckout, type CheckoutMode, type Preparation } from "@ezpos/pos-core";

export function checkoutMode(): CheckoutMode {
  const value = (window as { ezposConfig?: { checkoutMode?: string } }).ezposConfig?.checkoutMode
    ?? import.meta.env.VITE_CHECKOUT_MODE;
  return value === "shared" || value === "legacy" ? value : "compare";
}

// Keep the previous web mapper available for rollback and side-effect-free
// comparisons. Both paths use the same key, cart snapshot and clock.
export function legacyCheckout(input: Preparation) {
  const { data, totals, cart, idempotencyKey, reason, pricingApprovalToken, discountApproval,
    creditApprovalToken, offline, useSelectedAttribution, itemSalespeople, salespersonUserId,
    splitEnabled, secondarySalespersonId, primaryShare } = input;
  return {
    ...data,
    ...(data.delivery && { delivery: { ...data.delivery, quotedFee: totals.deliveryFee } }),
    idempotencyKey,
    // Phase 6: mandatory approval reason when a line lands below its floor.
    belowMinimumReason: reason || undefined,
    pricingApprovalToken,
    discountApprovalToken: discountApproval?.token,
    creditApprovalToken,
    discountApprovalReason: discountApproval?.reason,
    reviewedTotal: !offline && totals.quoteCurrent ? totals.finalTotal : undefined,
    items: cart.map((item) => ({
      variantId: item.variants[0]?.id ?? 0,
      salespersonUserId: useSelectedAttribution
        ? itemSalespeople[(item.variants[0]?.id ?? 0) + ":" + (item.uomConversionId ?? 0)] ?? undefined : undefined,
      // Quantity is in the SELECTED unit (2 = two boxes); unitPrice is per
      // selected unit — both advisory, the server re-resolves them.
      quantity: item.quantity,
      unitPrice: item.unitPrice ?? item.variants[0]?.sellingPrice ?? 0,
      discount: item.discount ?? null,
      serialNumbers:
        item.trackingType === "serial" ? item.serialNumbers : undefined,
      // P3 Phase 2 (F.2): manual batch selection (null = FEFO default) —
      // the server re-validates ownership, availability and expiry policy.
      batchId: item.trackingType === "batch" ? item.batchId : undefined,
      ...(item.batchScan ? { batchScan: item.batchScan } : {}),
      ...(item.markdownId ? { markdownId: item.markdownId } : {}),
      uomConversionId: item.uomConversionId ?? null,
      ...(item.uomConversionId && (item.batchId || item.serialNumbers?.length) && window.ezposDesktop &&
        {trackedPackSize:item.conversionFactor}),
      priceOverride: item.priceOverride ?? null,
    })),
    salespersonUserId: useSelectedAttribution ? salespersonUserId : null,
    commissionSplit: useSelectedAttribution && splitEnabled && salespersonUserId != null && secondarySalespersonId != null
      ? [{ userId: salespersonUserId, shareBps: Math.round(Number(primaryShare) * 100) },
        { userId: secondarySalespersonId, shareBps: 10_000 - Math.round(Number(primaryShare) * 100) }]
      : undefined,
  };
}

export function webCheckout(input: Preparation, mode: CheckoutMode) {
  if (mode === "shared") return prepareCheckout(input);
  const original = legacyCheckout(input);
  if (mode === "compare" && JSON.stringify(original) !== JSON.stringify(prepareCheckout(input))) {
    // Never log a customer's cart or approval evidence.
    console.warn("Checkout preparation differs. Using the existing web request.");
  }
  return original;
}
