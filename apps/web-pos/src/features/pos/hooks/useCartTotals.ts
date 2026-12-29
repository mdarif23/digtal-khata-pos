import { useEffect, useMemo, useState } from "react";
import { useWatch } from "react-hook-form";
import { isAxiosError } from "axios";
import { getCartTotals, money } from "@ezpos/pos-core";
import type { ShowCustomerInfoProps } from "@/types/customers.types.js";
import { useSessionStore } from "@/auth/sessionStore.js";
import { useCustomerStore } from "@/store/useCustomerStore.js";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { useCartStore } from "../stores/useCartStore.js";
import { quoteSaleApi, type QuoteTotals } from "../quote.api.js";
import { useCounterDeliveryZones } from "../offline/deliveryZones.js";
import { useOfflineStore } from "../offline/offlineStore.js";

// ---------- shared totals (used by every cart component) ----------
// Server-authoritative: the backend computes the same totals createSale will
// charge, including product tax rules the client cannot know. Local math
// fills the gap instantly and keeps working offline / on quote failure.

/** View shape: local getCartTotals fields plus the quote-only coupon/group fields. */
export interface CartTotalsView {
  itemsBase: number;
  itemDiscount: number;
  itemsTotal: number;
  cartDiscountAmount: number;
  afterDiscount: number;
  vatPercent: number;
  vat: number;
  /** P3 Phase 1 (F1): named sale-level charges (post-VAT additive). */
  charges: { label: string; amount: number }[];
  chargesTotal: number;
  deliveryFee?: number | undefined;
  cachedDeliveryFee?: boolean;
  deliveryQuoteError?: boolean;
  retryDeliveryQuote?: () => void;
  finalTotal: number;
  usesTaxRules?: boolean;
  coupon?: { code: string; discountAmount: number; description: string | null } | null;
  couponError?: string | null;
  group?: { id: number; name: string; discountAmount: number } | null;
  promotions?: { applied: { id: number; name: string; amount: number }[]; total: number } | null;
  nearMisses?: { id: number; name: string; reason: string }[] | null;
  warnings?: QuoteTotals["warnings"] | null;
  componentShortage?: string | undefined;
  marginProtection?: QuoteTotals["marginProtection"];
  prices?: QuoteTotals["prices"];
  quoteCurrent?: boolean;
  quotePending?: boolean;
  offerError?: string;
  retryQuote?: () => void;
}

// Exported so PosPage owns ONE totals instance — the customer-facing
// display push and the cart panel must never disagree (and two hook
// instances would double-fetch the server quote on every cart change).
export function useCartTotals(
  form: ShowCustomerInfoProps["form"],
): CartTotalsView {
  const cart = useCartStore((state) => state.cart);
  const discount = useWatch({ control: form.control, name: "discount" });
  const vatPercent =
    useWatch({ control: form.control, name: "vatPercent" }) ?? 0;
  const couponCode = useWatch({ control: form.control, name: "couponCode" });
  const delivery = useWatch({ control: form.control, name: "delivery" });
  const deliveryZoneId = delivery?.zoneId || undefined;
  const online = useOfflineStore((state) => state.online);
  const zones = useCounterDeliveryZones();
  const sessionVersion = useSessionStore((state) => state.version);
  // P3 Phase 1 (F1): named sale-level charges ride on the quote so the
  // displayed total is exactly what checkout will charge.
  const charges = useWatch({ control: form.control, name: "charges" });
  const chargesTotal = (charges ?? []).reduce(
    (sum, c) => sum + (Number(c.amount) || 0),
    0,
  );
  // Walk-in has id 0 in the store — never send it to the server (the quote
  // endpoint requires a positive customer id, so 0 would 400 every quote and
  // silently break coupons + server totals).
  const customerId =
    useCustomerStore((s) => {
      const id = s.showCustomerInfo?.id;
      return id != null && id > 0 ? id : null;
    });

  const localTotals = useMemo(
    () => getCartTotals(cart, discount, Number(vatPercent), chargesTotal),
    [cart, discount, vatPercent, chargesTotal],
  );

  const [quoteAttempt, setQuoteAttempt] = useState(0);
  const request = useMemo(() => ({
    items: cart.map((item) => ({
      variantId: item.variants[0]?.id ?? 0,
      quantity: item.quantity,
      discount: item.discount ?? null,
      uomConversionId: item.uomConversionId ?? null,
      priceOverride: item.priceOverride ?? null,
      batchId: item.batchId ?? null,
      ...(item.markdownId ? { markdownId: item.markdownId } : {}),
      serialNumbers: item.trackingType === "serial" ? item.serialNumbers : undefined,
    })),
    cartDiscount: discount,
    vatPercent: Number(vatPercent),
    couponCode: couponCode?.trim() || null,
    customerId,
    charges: charges ?? [],
    deliveryZoneId,
  }), [cart, discount, vatPercent, couponCode, customerId, charges, deliveryZoneId]);
  const retryDeliveryQuote = () => setQuoteAttempt((attempt) => attempt + 1);
  const [quote, setQuote] = useState<{
    request: typeof request;
    attempt: number;
    sessionVersion: number;
    totals: QuoteTotals | null;
    networkError?: boolean;
    message?: string;
  } | null>(null);

  useEffect(() => {
    if (request.items.length === 0 || !online) return;
    let ignore = false;
    const timer = setTimeout(() => {
      quoteSaleApi(request)
        .then((totals) => {
          if (!ignore) setQuote({ request, attempt: quoteAttempt, sessionVersion, totals });
        })
        .catch((error: unknown) => {
          if (!ignore) setQuote({
            request, attempt: quoteAttempt, sessionVersion, totals: null,
            networkError: isAxiosError(error) && !error.response,
            message: getErrorMessage(error),
          });
        });
    }, 250);
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [request, quoteAttempt, sessionVersion, online]);

  const isCurrentQuote = quote?.request === request && quote.attempt === quoteAttempt && quote.sessionVersion === sessionVersion;
  const hasZoneQuote = deliveryZoneId !== undefined || quote?.request.deliveryZoneId !== undefined;
  const useCachedFee = !online || (isCurrentQuote && quote.networkError);
  const quoted = online && cart.length > 0 && quote?.sessionVersion === sessionVersion && (isCurrentQuote || !hasZoneQuote)
    ? quote.totals
    : null;
  if (quoted === null) {
    const zone = useCachedFee && !zones.isError
      ? zones.data?.zones.find(({ id }) => id === deliveryZoneId)
      : undefined;
    const deliveryFee = zone
      ? (zone.freeThreshold !== null && localTotals.itemsBase >= zone.freeThreshold ? 0 : zone.rate)
      : undefined;
    return {
      ...localTotals,
      quoteCurrent: false,
      quotePending: online && cart.length > 0 && !isCurrentQuote,
      ...(cart.some((item) => item.markdownId) && isCurrentQuote && quote.message ? { offerError: quote.message } : {}),
      retryQuote: retryDeliveryQuote,
      charges: charges ?? [],
      chargesTotal: localTotals.chargesTotal,
      deliveryFee,
      finalTotal: money(localTotals.finalTotal + (deliveryFee ?? 0)),
      ...(deliveryFee !== undefined && { cachedDeliveryFee: true }),
      ...(deliveryZoneId !== undefined && {
        deliveryQuoteError: isCurrentQuote || (!online && !zones.isPending),
        retryDeliveryQuote,
      }),
    };
  }
  // Trust the server quote for every money field; keep the client shape.
  return {
    itemsBase: quoted.itemsBase,
    itemDiscount: quoted.itemDiscount,
    itemsTotal: quoted.itemsTotal,
    cartDiscountAmount: quoted.cartDiscountAmount,
    afterDiscount: quoted.afterDiscount,
    vatPercent: quoted.usesTaxRules ? 0 : quoted.vatPercent,
    vat: quoted.vat,
    charges: quoted.charges ?? charges ?? [],
    chargesTotal: quoted.chargesTotal ?? chargesTotal,
    deliveryFee: quoted.deliveryFee,
    ...(deliveryZoneId !== undefined && {
      deliveryQuoteError: quoted.deliveryFee === undefined,
      retryDeliveryQuote,
    }),
    finalTotal: quoted.finalTotal,
    usesTaxRules: quoted.usesTaxRules,
    coupon: quoted.coupon ?? null,
    couponError: quoted.couponError ?? null,
    group: quoted.group ?? null,
    promotions: quoted.promotions ?? null,
    nearMisses: quoted.nearMisses ?? null,
    warnings: isCurrentQuote ? quoted.warnings ?? null : null,
    componentShortage: isCurrentQuote ? quoted.componentShortage : undefined,
    marginProtection: isCurrentQuote ? quoted.marginProtection : undefined,
    prices: isCurrentQuote ? quoted.prices : undefined,
    quoteCurrent: isCurrentQuote,
    quotePending: !isCurrentQuote,
    retryQuote: retryDeliveryQuote,
  };
}
