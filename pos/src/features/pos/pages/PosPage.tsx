import { findCatalogVariant } from "@/features/products/hooks/useCatalogPage.js";
import { PosCustomerAssistant } from "@/features/customers/intelligence/PosCustomerAssistant";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { LanguageToggle } from "@/i18n/LanguageToggle.js";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { ProductList } from "@/features/pos/components/pos/ProductList.js";
import { BundleCards } from "@/features/pos/components/pos/BundleCards.js";
import { SpeedKeyGrid } from "@/features/pos/speedKeys/SpeedKeyGrid";
import { CartHeader } from "@/features/pos/components/pos/CartHeader.js";
import CartItems, {
  CartCalculation,
  useCartTotals,
} from "@/features/pos/components/pos/CartItems.js";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  cartSchema,
  CartSchemaType,
  CreateSalePayload,
  createSalePayloadSchema,
} from "../schemas/cart.schema.js";
import { useHotkeyAction } from "../hotkeys/hotkeyBus";
import { PosHotkeyManager } from "../hotkeys/PosHotkeyManager";
import { QuickRequestToolbarButton } from "@/features/demand-tracker/components/QuickRequestToolbarButton.js";
import { usePrintReceipt } from "../hooks/usePrintReceipt";
import { CfdManageDialog } from "../cfd/CfdManageDialog";
import { SalespersonSelect } from "../components/pos/SalespersonSelect";
import { useCommissionAttributionMode } from "@/features/commission/commission.api";
import { pushCfdPayloadApi } from "../cfd/cfd.api";
import { buildCfdCartPayload, buildCfdPaidPayload } from "../cfd/cfdPayload";
import { useCartStore } from "@/features/pos/stores/useCartStore.js";
import { queryClient } from "@/lib/queryClient.js";
import { customerKeys } from "@/features/customers/hooks/useCustomers.js";
import { productCatalogActions, productKeys } from "@/features/products/hooks/useProducts.js";
import {
  Card,
  CardContent,
  CardHeader,
} from "@/components/ui/card.js";
import { toast } from "@/components/ui/toast.js";
import { useSalesStore } from "../stores/useSalesStore.js";
import { createEntityPromiseToast } from "@/lib/toast-utils.js";
import { useCustomerStore } from "@/store/useCustomerStore.js";
import type { SaleReceiptData } from "../types/receipt.types.js";
import { SaleSuccessDialog } from "../components/receipt/SaleSuccessDialog.js";
import {
  OfflineSaleRecordedDialog,
  type OfflineSaleRecord,
} from "../components/receipt/OfflineSaleRecordedDialog.js";
import { LocationBadge } from "@/components/common/LocationBadge";
import { RegisterDialog } from "@/features/cashRegisters/components/RegisterDialog";
import { ManagerApprovalDialog } from "@/features/cashRegisters/components/ManagerApprovalDialog";
import { useFinancialApproval } from "@/features/finance/components/useFinancialApproval";
import { usePermissions } from "@/hooks/usePermissions";
import { SyncStatusIndicator } from "@/features/pos/components/pos/SyncStatus.js";
import { NotificationBell } from "@/features/pos/components/pos/NotificationBell.js";
import { useHardwareStore } from "@/hardware/deviceManager.js";
import { requestDrawerOpen } from "@/features/hardware/drawerCommands";
import { useOfflineStore } from "@/features/pos/offline/offlineStore.js";
import { useRealtimeStore } from "@/features/pos/offline/realtime.js";
import { TerminalBindingDialog } from "@/features/pos/components/pos/TerminalBindingDialog.js";
import { onStoreServer } from "../../../api/axios.js";
import { buildOfflineReceipt } from "../offlineReceipt.js";
import { clearOnlineCheckout, loadOnlineCheckout, onlineCheckoutScope, persistCartNow, saveOnlineCheckout } from "../offline/cartPersistence.js";
import { Button } from "@/components/ui/button.js";
import { isAxiosError } from "axios";
import {
  getCardCheckoutAvailability, refreshCardCheckout, startCardCheckout, type CardCheckout,
} from "../cardCheckout.api.js";
import { BanglaQrPaymentCode } from "../components/pos/BanglaQrPaymentCode.js";

type ClearanceHandoff = { businessId: number; locationId: number; variantId: number; quantity: number; unitPrice: number };

type DiscountApproval = { token: string; reason: string };

function Pos() {
  const { t } = useTranslation();
  const { hasPermission } = usePermissions();
  const [marginApproval, setMarginApproval] = useState<{
    reviewKey: string;
    reason: string;
    data: CartSchemaType;
    verifiedCheckout: boolean;
    discountApproval: DiscountApproval | undefined;
  } | null>(null);
  const [discountReview, setDiscountReview] = useState<{
    reviewKey: string;
    data: CartSchemaType;
    verifiedCheckout: boolean;
    pricingApprovalToken: string | undefined;
  } | null>(null);
  const [params, setParams] = useSearchParams();
  const cardCheckoutId = params.get("cardCheckout");
  const [verifiedMethods, setVerifiedMethods] = useState({ enabled: false, banglaQr: false });
  const [cardCheckout, setCardCheckout] = useState<CardCheckout | null>(null);
  const [cardError, setCardError] = useState("");
  const [cardInProgress, setCardInProgress] = useState(false);
  const checkoutInFlight = useRef(false);
  // P3-002: selectors — the whole POS page must not subscribe to every
  // cart mutation (actions are stable references in zustand).
  const cart = useCartStore((s) => s.cart);
  const route = useLocation();
  const navigate = useNavigate();
  const clearance = (route.state as { clearance?: ClearanceHandoff } | null)?.clearance;
  const sessionBusiness = useSessionStore((s) => s.businessId);
  const sessionLocation = useSessionStore((s) => s.activeLocationId);
  const recoveryScope = onlineCheckoutScope(sessionLocation);
  const [savedCheckout, setSavedCheckout] = useState<{ scope: string; payload: CreateSalePayload } | null>(null);
  const [retryingCheckout, setRetryingCheckout] = useState(false);
  const pendingCheckout = savedCheckout?.scope === recoveryScope ? savedCheckout.payload : null;
  useEffect(() => {
    let active = true;
    void loadOnlineCheckout(recoveryScope).then((payload) => {
      if (active && payload) setSavedCheckout({ scope: recoveryScope, payload });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [recoveryScope]);
  const online = useOfflineStore((s) => s.online);
  const showClearance = !pendingCheckout && clearance && clearance.businessId === sessionBusiness && clearance.locationId === sessionLocation
    && hasPermission("pricing.price_override");

  async function addBuyAgain(variantId: number) {
    if (pendingCheckout || !online || !navigator.onLine) return;
    const product = await findCatalogVariant(variantId).catch(() => undefined);
    const variant = product?.variants.find((row) => row.id === variantId);
    if (!product || !variant || product.trackingType === "serial" || !productCatalogActions.tryTakeVariantStock(variantId, 1)) {
      toast.add({ type: "error", title: "This product is unavailable for quick add." });
      return;
    }
    useCartStore.getState().addToCart({ ...product, variants: [variant] }, undefined, 1);
  }

  async function addClearance() {
    if (!clearance || !showClearance || !navigator.onLine || !online) return;
    const store = useCartStore.getState();
    if (store.cart.length) return;
    const product = await findCatalogVariant(clearance.variantId).catch(() => undefined);
    if (useCartStore.getState().cart.length) return;
    const variant = product?.variants.find((row) => row.id === clearance.variantId);
    if (!product || !variant || product.trackingType === "serial" ||
      !productCatalogActions.tryTakeVariantStock(clearance.variantId, clearance.quantity)) {
      toast.add({ type: "error", title: "The clearance quantity is unavailable for quick add." });
      return;
    }
    store.addToCart({ ...product, variants: [variant] }, undefined, clearance.quantity);
    store.setLinePriceOverride(clearance.variantId, null, { unitPrice: clearance.unitPrice, clearance: true, reason: "Inventory clearance" });
    store.setBelowMinimumReason("Inventory clearance");
    navigate(route.pathname + route.search, { replace: true, state: null });
  }
  const resetCart = useCartStore((s) => s.resetCart);
  const setShowCustomerInfo = useCustomerStore((s) => s.setShowCustomerInfo);
  const createSale = useSalesStore((s) => s.createSale);
  const [lastReceipt, setLastReceipt] = useState<SaleReceiptData | null>(null);
  const [isSuccessDialogOpen, setIsSuccessDialogOpen] = useState(false);
  // Offline twin of the success dialog: the cashier gets the same
  // sale-is-done confirmation for outbox-recorded sales.
  const [lastOfflineRecord, setLastOfflineRecord] =
    useState<OfflineSaleRecord | null>(null);
  const [lastOfflineReceipt, setLastOfflineReceipt] =
    useState<SaleReceiptData | null>(null);
  const [isOfflineDialogOpen, setIsOfflineDialogOpen] = useState(false);

  // Real-time register updates (Module 11): server-pushed signals bump
  // revision counters; the affected stores refresh through their normal
  // APIs (revalidated server-side). Other registers selling at this
  // location update this register's stock view within seconds.
  const stockRevision = useRealtimeStore((s) => s.stockRevision);
  const holdsRevision = useRealtimeStore((s) => s.holdsRevision);
  const notificationRevision = useRealtimeStore((s) => s.notificationRevision);
  // Multi-terminal: catalog edits and customer creates from OTHER terminals
  // refresh this register's caches within seconds.
  const productRevision = useRealtimeStore((s) => s.productRevision);
  const customerRevision = useRealtimeStore((s) => s.customerRevision);
  useEffect(() => {
    useRealtimeStore.getState().start();
    return () => useRealtimeStore.getState().stop();
  }, []);
  useEffect(() => {
    if (stockRevision > 0 || productRevision > 0) {
      void queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
    }
  }, [stockRevision, productRevision]);
  useEffect(() => {
    if (customerRevision > 0) {
      void queryClient.invalidateQueries({ queryKey: customerKeys.all });
    }
  }, [customerRevision]);
  useEffect(() => {
    if (holdsRevision > 0) {
      void import("../stores/useCartStore.js").then((m) =>
        m.useHoldCartStore.getState().refreshHolds(),
      );
    }
  }, [holdsRevision]);

  const [salespersonUserId, setSalespersonUserId] = useState<number | null>(null);
  const [secondarySalespersonId, setSecondarySalespersonId] = useState<number | null>(null);
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [primaryShare, setPrimaryShare] = useState("50");
  const [itemSalespeople, setItemSalespeople] = useState<Record<string, number | null>>({});
  const attributionMode = useCommissionAttributionMode().data;
  const useSelectedAttribution = attributionMode !== "cashier" && attributionMode !== "disabled";
  useEffect(() => {
    setSalespersonUserId(null);
    setSecondarySalespersonId(null);
    setSplitEnabled(false);
    setItemSalespeople({});
  }, [sessionBusiness, sessionLocation]);
  useEffect(() => {
    if (cart.length === 0) setItemSalespeople({});
  }, [cart.length]);

  const form = useForm<CartSchemaType>({
    resolver: zodResolver(cartSchema),
    defaultValues: {
      saleDate: new Date(),
      customerId: null,
      salespersonUserId: salespersonUserId ?? null,
      payments: [],
      discount: null,
      vatPercent: null,
      couponCode: undefined,
      // P3 Phase 1 (F1): named sale-level charges (post-VAT additive).
      charges: [],
    },
  });
  const [isPaymentDialogOpen, setIsPaymentDialogOpen] = useState(false);

  // Phase 3 hotkeys: F6 payment, F7 reprint last receipt, F5 customer
  // search focus. The manager component renders the ? cheatsheet.
  useHotkeyAction("payment", () => {
    if (!pendingCheckout) setIsPaymentDialogOpen(true);
  });
  useHotkeyAction("customer", () => {
    document
      .querySelector<HTMLElement>('[data-hotkey-target="customer-search"]')
      ?.focus();
  });
  const { printReceipt } = usePrintReceipt();
  useHotkeyAction("print-receipt", () => {
    // F7 reprints the last receipt — online (server receipt) or the last
    // offline slip while its dialog is around.
    const receipt = lastReceipt ?? lastOfflineReceipt;
    if (receipt) void printReceipt(receipt,{reprint:true});
  });

  // ---- Customer-facing display push (Phase 3) ----------------------------
  // Totals come from the SAME useCartTotals instance the cart panel uses —
  // server-quoted when available (tax rules, group pricing, promotions,
  // coupon), local fallback otherwise. The display must never disagree with
  // what checkout will charge.
  const cartValue = useCartStore((state) => state.cart);
  const cfdDisplayIds = useCfdDisplayIds();
  const totals = useCartTotals(form);
  const cartKey = JSON.stringify(
    cartValue.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discount: item.discount ?? null,
    })),
  );
  // Money signature of the totals view: covers cart discount, group pricing,
  // promotions, coupon and VAT — changes the display even when the items
  // themselves did not change.
  const totalsKey = [
    totals.itemDiscount,
    totals.cartDiscountAmount,
    totals.group?.discountAmount ?? 0,
    totals.promotions?.total ?? 0,
    totals.coupon?.discountAmount ?? 0,
    totals.vat,
    totals.chargesTotal ?? 0,
    totals.deliveryFee ?? 0,
    totals.finalTotal,
  ].join("|");
  useEffect(() => {
    if (cfdDisplayIds.length === 0) return;
    // The completed sale pushes its own "paid" screen with the receipt's
    // authoritative numbers — suppress the cart-clearing "idle" push while
    // the success dialog is up so the thank-you is never overwritten.
    if (isSuccessDialogOpen) return;
    const timer = setTimeout(() => {
      const payload = buildCfdCartPayload(cartValue, totals);
      // P3 Phase 4: fan the payload out to every selected display (one call
      // carries the list; the backend ownership-checks each target).
      void pushCfdPayloadApi(payload, cfdDisplayIds).catch(() => undefined);
    }, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- totalsKey stands in for the totals object (identity changes every render)
  }, [cfdDisplayIds, cartKey, cartValue, totalsKey, isSuccessDialogOpen]);

  useEffect(() => {
    let active = true;
    void getCardCheckoutAvailability().then((methods) => {
      if (active) setVerifiedMethods(methods);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const clearCardCheckout = useCallback(() => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("cardCheckout");
      return next;
    }, { replace: true });
    setCardCheckout(null);
    setCardError("");
  }, [setParams]);

  const showCardResult = useCallback((result: CardCheckout) => {
    setCardError("");
    setCardCheckout(result);
    if (result.status === "completed" && result.receipt) {
      if (useCartStore.getState().checkoutIdempotencyKey === result.checkoutId) {
        resetCart();
        void queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
        setShowCustomerInfo(null);
        form.reset();
      }
      setLastReceipt(result.receipt);
      setIsSuccessDialogOpen(true);
      clearCardCheckout();
    }
  }, [clearCardCheckout, form, resetCart, setShowCustomerInfo]);

  const checkCardPayment = useCallback(async (id: string, resume = false) => {
    setCardInProgress(true);
    try {
      const result = await refreshCardCheckout(id);
      showCardResult(result);
      if (resume && result.status === "pending" && result.gatewayUrl) {
        window.location.assign(result.gatewayUrl);
      }
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 404) {
        clearCardCheckout();
      } else {
        setCardError(t("payment:cardStatusUnavailable", {
          defaultValue: "The payment status is unavailable. Check again before charging the customer.",
        }));
      }
    } finally {
      setCardInProgress(false);
    }
  }, [clearCardCheckout, showCardResult, t]);

  useEffect(() => {
    if (cardCheckoutId) void checkCardPayment(cardCheckoutId);
  }, [cardCheckoutId, checkCardPayment]);

  useEffect(() => {
    if (!cardCheckoutId || cardInProgress || cardCheckout?.paymentMethod !== "bangla_qr"
      || cardCheckout.status !== "pending" || cardCheckout.holdExpired) return;
    const poll = window.setTimeout(() => void checkCardPayment(cardCheckoutId), 6_000);
    return () => window.clearTimeout(poll);
  }, [cardCheckoutId, cardCheckout, cardInProgress, checkCardPayment]);

  useEffect(() => {
    const recoverAfterBack = (event: PageTransitionEvent) => {
      const restored = new URLSearchParams(window.location.search);
      if (event.persisted && restored.has("cardCheckout")) setParams(restored, { replace: true });
    };
    window.addEventListener("pageshow", recoverAfterBack);
    return () => window.removeEventListener("pageshow", recoverAfterBack);
  }, [setParams]);

  const creditApproval = useFinancialApproval();

  async function onSubmit(
    ...args: Parameters<typeof submitCheckout>
  ) {
    if (checkoutInFlight.current) return;
    checkoutInFlight.current = true;
    try {
      let saved;
      try{saved=await loadOnlineCheckout(recoveryScope);}
      catch{
        toast.add({type:"error",title:"Verify local storage and the original checkout destination before collecting payment."});
        return;
      }
      if (saved) {
        setSavedCheckout({ scope: recoveryScope, payload: saved });
        setIsPaymentDialogOpen(false);
        return;
      }
      await submitCheckout(...args);
    } finally {
      checkoutInFlight.current = false;
    }
  }

  async function submitCheckout(
    data: CartSchemaType,
    verifiedCheckout = false,
    pricingApprovalToken?: string,
    discountApproval?: DiscountApproval,
    creditApprovalToken?: string,
  ) {
    if (cardCheckoutId || cardInProgress || new URLSearchParams(window.location.search).has("cardCheckout")) return;
    const offline = !useOfflineStore.getState().online || totals.cachedDeliveryFee;
    if(onStoreServer() && data.couponCode){
      toast.add({type:"error",title:"Use cloud checkout to redeem coupons."});
      return;
    }
    if (onStoreServer() && data.payments.some(p=>p.method!=="cash")) {
      toast.add({type:"error",title:"Use cash on this store server. Reconnect to cloud checkout for other tenders.",priority:"high"});
      return;
    }
    const batchOffer = useCartStore.getState().cart.some((item) => item.markdownId);
    if ((offline || verifiedCheckout) && useCartStore.getState().cart.some(item => item.batchScan)) {
      toast.add({ type: "error", title: "Scanned batches require live direct checkout." });
      return;
    }
    if (batchOffer && verifiedCheckout) {
      toast.add({ type: "error", title: "Use a direct payment for a batch offer or select the regular price." });
      return;
    }
    if (offline && (batchOffer || useCartStore.getState().cart.some((item) => item.priceOverride?.clearance))) {
      toast.add({ type: "error", title: "Clearance pricing requires online checkout." });
      return;
    }
    const offlineEligible = !batchOffer && data.payments.every(payment => payment.method === "cash");
    if (offline && (!offlineEligible || verifiedCheckout)) {
      toast.add({type:"error",title:"Offline sales require cash. Reconnect for credit or electronic payments.",priority:"high"});
      return;
    }
    if (!offline && totals.quoteCurrent === false) {
      totals.retryQuote?.();
      toast.add({ type: "error", title: t("pos:reviewUpdatedQuote", { defaultValue: "Wait for the updated cart total, then review it before taking payment." }) });
      return;
    }
    const reason = useCartStore.getState().belowMinimumReason.trim();
    const protection = totals.marginProtection;
    if (!offline && protection?.reviewKey && !pricingApprovalToken) {
      if (!hasPermission("pricing.below_minimum_override")) {
        toast.add({ type: "error", title: t("pos:managerApprovalRequired", { defaultValue: "A manager must approve this below-minimum sale." }) });
        return;
      }
      if (!reason) {
        toast.add({ type: "error", title: t("pos:belowMinimumReasonPlaceholder", { defaultValue: "Enter a reason for selling below the minimum." }) });
        return;
      }
      if (protection.approvalRequired) {
        setMarginApproval({ reviewKey: protection.reviewKey, reason, data, verifiedCheckout, discountApproval });
        return;
      }
    }
    if (data.delivery) {
      if (totals.deliveryFee === undefined) {
        toast.add({ type: "error", title: t("payment:delivery.feeRequired") });
        return;
      }
    }
    // Claim the checkout key before anything else: every retry of THIS
    // checkout (double-click, network failure, resubmit) reuses it, so the
    // backend replays the original sale instead of creating a duplicate.
    const idempotencyKey = useCartStore.getState().beginCheckout();
    const rawPayload = {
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
        priceOverride: item.priceOverride ?? null,
      })),
      salespersonUserId: useSelectedAttribution ? salespersonUserId : null,
      commissionSplit: useSelectedAttribution && splitEnabled && salespersonUserId != null && secondarySalespersonId != null
        ? [{ userId: salespersonUserId, shareBps: Math.round(Number(primaryShare) * 100) },
          { userId: secondarySalespersonId, shareBps: 10_000 - Math.round(Number(primaryShare) * 100) }]
        : undefined,
    };

    if (useSelectedAttribution && splitEnabled && (!rawPayload.commissionSplit || salespersonUserId === secondarySalespersonId
      || !(Number(primaryShare) >= 0.01 && Number(primaryShare) <= 99.99))) {
      toast.add({ type: "error", title: "Choose two salespeople and a primary share between 0 and 100%." });
      return;
    }
    if (attributionMode === "selected_required" && salespersonUserId === null
      && rawPayload.items.some((item) => item.salespersonUserId === undefined)) {
      toast.add({ type: "error", title: "Choose a salesperson for this sale or assign every item." });
      return;
    }

    const result = createSalePayloadSchema.safeParse(rawPayload);
    if (!result.success) {
      console.error("Payload validation failed:", result.error.flatten());
      toast.add({
        type: "error",
        description: t("pos:cartInvalid", {
          defaultValue: "Cart data is invalid. Please refresh and try again.",
        }),
        priority: "high",
      });
      return;
    }

    const payload: CreateSalePayload = result.data;
    const requestDiscountApproval = (error: unknown) => {
      if (!isAxiosError<{ code?: string; details?: { reviewKey?: string } }>(error)) return false;
      const response = error.response?.data;
      if (response?.code !== "DISCOUNT_APPROVAL_REQUIRED" || !response.details?.reviewKey) return false;
      if (!hasPermission("pricing.below_minimum_override")) return false;
      setDiscountReview({ reviewKey: response.details.reviewKey, data, verifiedCheckout, pricingApprovalToken });
      return true;
    };
    if (verifiedCheckout) {
      setCardInProgress(true);
      setIsPaymentDialogOpen(false);
      // Persist recovery in the address bar before the network request.
      // A hard reload or SSLCommerz return can recover by the same checkout ID.
      const location = new URL(window.location.href);
      location.searchParams.set("cardCheckout", idempotencyKey);
      window.history.replaceState(window.history.state, "", location);
      try {
        await persistCartNow(cart, idempotencyKey).catch(() => undefined);
        const checkout = await startCardCheckout(payload);
        if (checkout.gatewayUrl && checkout.status === "pending") {
          window.location.assign(checkout.gatewayUrl);
          return;
        }
        showCardResult(checkout);
        if (checkout.status !== "completed") setParams(location.searchParams, { replace: true });
      } catch (error) {
        if (requestDiscountApproval(error)) {
          clearCardCheckout();
        } else if (isAxiosError<{ message?: string }>(error) && [400, 403, 409].includes(error.response?.status ?? 0)) {
          clearCardCheckout();
          totals.retryQuote?.();
          toast.add({ type: "error", title: error.response?.data.message ?? "Unable to start verified checkout." });
        } else {
          setParams(location.searchParams, { replace: true });
        }
      } finally {
        setCardInProgress(false);
      }
      return;
    }
    // Offline sales (Module 10): cash sales can be recorded without
    // connectivity — the payload (with its claimed idempotency key) goes to
    // the durable outbox and replays safely when the connection returns.
    const recordOffline = async () => {
      if (cart.some(item => item.trackingType === "batch" || item.trackingType === "serial")) {
        toast.add({ type: "error", title: "Reconnect to verify holds and recalls before selling tracked stock.", priority: "high" });
        return;
      }
      const total = payload.payments.reduce(
        (sum, payment) => sum + Number(payment.amount ?? 0),
        0,
      );
      const clientSaleId = await useOfflineStore
        .getState()
        .recordOfflineSale({
          demand: cart.map(item => ({
            variantId: item.variants[0]!.id!,
            baseQty: item.quantity * (item.conversionFactor ?? 1),
          })),
          opId: idempotencyKey,
          payload:{...payload,browserQuote:{
            total:totals.finalTotal,vat:totals.vat,subtotal:totals.itemsBase,
            lines:cart.map(item=>({variantId:item.variants[0]!.id!,quantity:item.quantity,
              unitPrice:item.unitPrice ?? Number(item.variants[0]?.sellingPrice ?? 0)})),
          }},
          summary: {
            total,
            itemCount: payload.items.length,
            customerName: null,
          },
        });
      // Same confirmation UX as the online receipt dialog — honest about
      // the offline state (no invoice number yet, cash only). The
      // printable slip is built from the SAME local totals the cashier
      // confirmed (the server quote is unavailable offline).
      const paid = payload.payments
        .filter((payment) => payment.method === "cash")
        .reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0);
      const offlineCustomer = useCustomerStore.getState().showCustomerInfo;
      const offlineReceipt = buildOfflineReceipt({
        cart,
        totals,
        payments: payload.payments,
        clientSaleId,
        customer:
          offlineCustomer && offlineCustomer.id > 0
            ? {
                id: offlineCustomer.id,
                name: offlineCustomer.name,
                phone: offlineCustomer.phone ?? null,
                address: offlineCustomer.address ?? null,
              }
            : null,
      });
      setLastOfflineRecord({
        reference: clientSaleId,
        total,
        paid,
        due: Math.max(total - paid, 0),
        itemCount: payload.items.length,
        customerName: null,
      });
      setLastOfflineReceipt(offlineReceipt);
      setIsOfflineDialogOpen(true);
      // Clear checkout inputs and modal
      resetCart();
      setIsPaymentDialogOpen(false);
      setShowCustomerInfo(null);
      form.reset();
    };

    if (offline && offlineEligible) {
      try {
        await recordOffline();
      } catch (err) {
        toast.add({ type: "error", priority: "high", title: err instanceof Error ? err.message : t("pos:checkoutStorageUnavailable") });
      }
      return;
    }

    try {
      await persistCartNow(cart, idempotencyKey);
      await saveOnlineCheckout(recoveryScope, payload);
    } catch {
      toast.add({ type: "error", title: t("pos:checkoutStorageUnavailable") });
      return;
    }

    try {
      await completeOnlineCheckout(payload, recoveryScope);
    } catch (error) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (status !== undefined && status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status)) {
        await forgetOnlineCheckout(recoveryScope);
        if (requestDiscountApproval(error)) return;
        if (creditApproval.requestApproval(error, "customer credit exception", (token) => {
          void onSubmit(data, false, pricingApprovalToken, discountApproval, token);
        })) return;
        totals.retryQuote?.();
        return;
      }

      // A lost response may already have committed. Keep the original online
      // request and key, even if the browser has since lost connectivity.
      setSavedCheckout({ scope: recoveryScope, payload });
      setIsPaymentDialogOpen(false);
    }
  }

  async function forgetOnlineCheckout(scope: string) {
    await clearOnlineCheckout(scope).catch(() => undefined);
    setSavedCheckout((saved) => saved?.scope === scope ? null : saved);
  }

  async function retryOnlineCheckout() {
    if (!pendingCheckout || checkoutInFlight.current || !online) return;
    checkoutInFlight.current = true;
    setRetryingCheckout(true);
    try {
      await completeOnlineCheckout(pendingCheckout, recoveryScope, true);
    } catch (error) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (status === 400 || status === 422) await forgetOnlineCheckout(recoveryScope);
    } finally {
      setRetryingCheckout(false);
      checkoutInFlight.current = false;
    }
  }

  async function completeOnlineCheckout(payload: CreateSalePayload, scope: string, recovery = false) {
    if (scope !== onlineCheckoutScope(useSessionStore.getState().activeLocationId)) return;
    const response = await createEntityPromiseToast({
      data: payload,
      apiCall: createSale,
      entityName: "Create Sale",
      getSuccessMessage: (res) =>
        `${res.data.sale.invoiceNumber} ${res.message}`,
    });

    if (scope !== onlineCheckoutScope(useSessionStore.getState().activeLocationId)) {
      await forgetOnlineCheckout(scope);
      return;
    }

    // Clear the persisted cart before removing the pending request so a
    // refresh between writes can still recover the confirmed sale.
    resetCart();
    // Reconcile after the purchased lines have left the register. A quote or
    // realtime refresh during submission still deducted those held units.
    void queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
    const cartCleared = await persistCartNow([], null).then(() => true, () => false);
    if (cartCleared) await forgetOnlineCheckout(scope);
    setIsPaymentDialogOpen(false);
    setShowCustomerInfo(null);
    form.reset();

    // Auto-open the drawer after cash sales (Module 9): fire-and-forget —
    // a drawer/printer problem never touches the completed sale. The
    // backend limits automatic requests to one per completed cash sale.
    if (
      !recovery && payload.payments.some((payment) => payment.method === "cash")
    ) {
      const hardware = useHardwareStore.getState();
      if (hardware.autoDrawerKick && response?.data?.sale?.id) {
        void requestDrawerOpen({ saleId: response?.data?.sale?.id }).then(
          (result) => {
            if (!result.opened && result.error) {
              toast.add({
                title: "Check the cash drawer",
                description: result.error,
                type: "info",
              });
            }
          },
        );
      }
    }

    // Open professional receipt confirmation dialog if receipt exists
    if (response?.data?.receipt) {
      setLastReceipt(response.data.receipt);
      setIsSuccessDialogOpen(true);
    }

    // Customer display: the authoritative post-payment screen (receipt
    // numbers, not the cart's running estimate). Fire-and-forget — a
    // display problem never touches the completed sale.
    if (cfdDisplayIds.length > 0 && response?.data?.receipt) {
      void pushCfdPayloadApi(
        buildCfdPaidPayload(response.data.receipt.items, response.data.receipt),
        cfdDisplayIds,
      ).catch(() => undefined);
    }
  }

  return (
    <main className="min-h-dvh bg-muted/40 p-3 sm:p-4 lg:h-dvh lg:min-h-0 lg:overflow-hidden">
      <div className="mx-auto flex min-h-[calc(100dvh-1.5rem)] max-w-[1800px] flex-col gap-3 sm:min-h-[calc(100dvh-2rem)] lg:grid lg:h-full lg:min-h-0 lg:grid-cols-[minmax(0,1.55fr)_minmax(380px,0.9fr)] lg:gap-4">
        <div className="col-span-full flex flex-wrap items-center justify-between gap-2">
          {pendingCheckout && (
            <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border bg-background p-3">
              <p role="status" className="text-sm">{t("pos:checkoutAwaitingConfirmation")}</p>
              <Button type="button" disabled={retryingCheckout || !online} onClick={() => void retryOnlineCheckout()}>
                {retryingCheckout ? t("pos:checkingCheckout") : t("pos:retryCheckout")}
              </Button>
            </div>
          )}
          <LocationBadge />
          {/* Commercial toolbar pattern: same controls, grouped into scannable
              clusters (status · work · preferences) with hairline dividers. */}
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end">
            <div className="flex items-center gap-2">
              <NotificationBell revision={notificationRevision} />
              <SyncStatusIndicator />
            </div>
            <div className="hidden h-5 w-px bg-border sm:block" />
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              {/* Demand Tracker Phase 1: record what customers ask for when
                  the shop doesn't have it — F9, never blocks checkout. */}
              <QuickRequestToolbarButton />
              <RegisterDialog />
              {useSelectedAttribution && <SalespersonSelect value={salespersonUserId} onChange={setSalespersonUserId} />}
              {useSelectedAttribution && salespersonUserId != null && !splitEnabled && <Button size="sm" variant="outline"
                onClick={() => setSplitEnabled(true)}>Split</Button>}
              {useSelectedAttribution && splitEnabled && <>
                <SalespersonSelect value={secondarySalespersonId} onChange={setSecondarySalespersonId}
                  label="Additional salesperson" excludedId={salespersonUserId} />
                <input type="number" min="0.01" max="99.99" step="0.01" className="w-20 rounded border bg-background p-1 text-xs"
                  aria-label="Primary salesperson commission percent" value={primaryShare}
                  onChange={(event) => setPrimaryShare(event.target.value)} />
                <Button size="sm" variant="ghost" onClick={() => {
                  setSplitEnabled(false);
                  setSecondarySalespersonId(null);
                }}>Remove split</Button>
              </>}
              {useSelectedAttribution && cart.length > 0 && <details className="relative text-sm">
                <summary className="cursor-pointer rounded border px-2 py-1">Item salespeople</summary>
                <div className="absolute right-0 z-30 grid max-h-72 w-72 gap-2 overflow-auto rounded-md border bg-popover p-3 shadow-md">
                  {cart.map((item) => {
                    const key = (item.variants[0]?.id ?? 0) + ":" + (item.uomConversionId ?? 0);
                    return <div className="grid gap-1" key={key}>
                      <span>{item.name}{item.unitName ? " · " + item.unitName : ""}</span>
                      <SalespersonSelect label={"Salesperson for " + item.name} value={itemSalespeople[key] ?? null}
                        onChange={(userId) => setItemSalespeople((current) => ({ ...current, [key]: userId }))} />
                    </div>;
                  })}
                </div>
              </details>}
              <CfdManageDialog />
            </div>
            <div className="hidden h-5 w-px bg-border sm:block" />
            <div className="flex items-center gap-2">
              {showClearance && <div role="status" className="fixed bottom-4 left-4 z-40 flex flex-wrap items-center gap-2 rounded-md border bg-background p-3 shadow-md">
        <span className="text-sm">{cart.length ? "Finish or hold the current cart before adding clearance stock."
          : online ? "Add the clearance scenario and review the updated checkout quote." : "Connect to preview clearance checkout."}</span>
        <Button size="sm" onClick={addClearance} disabled={Boolean(cart.length) || !online}>Add clearance stock</Button>
        <Button size="sm" variant="ghost" onClick={() => navigate(route.pathname + route.search, { replace: true, state: null })}>Dismiss</Button>
      </div>}
      {!pendingCheckout && <PosHotkeyManager />}
              <LanguageToggle />
              <ThemeToggle />
            </div>
          </div>
        </div>
        {/* Bundle & Combo Phase 2: live fixed bundles with one-tap add.
            Self-hiding — absent offline, while loading, or with no live
            bundles — so scanning and the grid keep their rhythm. */}
        {!pendingCheckout && <BundleCards />}
        <section inert={Boolean(pendingCheckout)} className="flex h-[60dvh] min-h-[420px] shrink-0 flex-col overflow-hidden rounded-xl border bg-background shadow-sm lg:h-full lg:min-h-0 lg:shrink">
          {/* Page-scoped wedge capture pauses while checkout/receipt dialogs
              are up — scans must never edit the cart mid-payment. */}
          <SpeedKeyGrid />
          <ProductList
            scannerEnabled={!pendingCheckout && !isPaymentDialogOpen && !isSuccessDialogOpen}
          />
        </section>

        <form
          id="cart-form"
          inert={Boolean(pendingCheckout)}
          onSubmit={form.handleSubmit((data) => onSubmit(data))}
          className="flex min-h-[620px] flex-col lg:min-h-0"
        >
          <Card className="flex min-h-0 flex-1 flex-col overflow-hidden shadow-sm">
            <CardHeader className="shrink-0 border-b bg-muted/20 p-3">
              <CartHeader form={form} cartItemCount={cart.length} />
              <PosCustomerAssistant online={online && !cardCheckoutId && !isPaymentDialogOpen} add={addBuyAgain} />
              {cardCheckoutId && (
                <div role="status" className="space-y-2 rounded-md border bg-background p-3 text-sm">
                  <p>
                    {cardError || (cardCheckout?.status === "refunded"
                      ? t("payment:cardRefundRecorded", { defaultValue: "Finance recorded a completed refund for this payment." })
                      : cardCheckout?.status === "review"
                      ? t("payment:cardReview", { defaultValue: "SSLCommerz reported a payment that needs review. Do not charge again." })
                      : cardCheckout?.status === "failed" || cardCheckout?.status === "cancelled"
                        ? t("payment:cardStopped", { defaultValue: "The payment did not complete." })
                        : cardCheckout?.holdExpired
                          ? t("payment:cardHoldExpired", { defaultValue: "The stock hold expired. Check the existing payment before charging again." })
                          : t("payment:cardPending", { defaultValue: "Waiting for SSLCommerz to verify the payment." }))}
                  </p>
                  {cardCheckout?.qrPayload && (
                    <BanglaQrPaymentCode key={cardCheckout.qrPayload} payload={cardCheckout.qrPayload} amount={cardCheckout.amount} />
                  )}
                  {cardCheckout && <p className="font-mono text-xs">{cardCheckout.transactionId}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={cardInProgress}
                      onClick={() => void checkCardPayment(cardCheckoutId)}>
                      {t("payment:checkCardStatus", { defaultValue: "Check payment status" })}
                    </Button>
                    {cardCheckout?.status === "pending" && cardCheckout.gatewayUrl && (
                      <Button type="button" size="sm" disabled={cardInProgress}
                        onClick={() => void checkCardPayment(cardCheckoutId, true)}>
                        {t("payment:resumeCard", { defaultValue: "Resume card payment" })}
                      </Button>
                    )}
                    {(cardCheckout?.status === "failed" || cardCheckout?.status === "cancelled" || cardCheckout?.status === "refunded") && (
                      <Button type="button" size="sm" disabled={cardInProgress} onClick={() => {
                        useCartStore.getState().clearCheckoutIdempotency();
                        clearCardCheckout();
                      }}>
                        {t("payment:backToCheckout", { defaultValue: "Back to checkout" })}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
              <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
                <CartItems prices={totals.prices} />
              </div>
              <div className="shrink-0 border-t bg-background p-3 sm:p-4">
                <CartCalculation
                  isPaymentDialogOpen={isPaymentDialogOpen}
                  setIsPaymentDialogOpen={setIsPaymentDialogOpen}
                  form={form}
                  totals={totals}
                  onVerifiedCard={verifiedMethods.enabled && !cardCheckoutId && !cardInProgress
                    ? () => void onSubmit({
                      ...form.getValues(),
                      payments: [{ method: "card", amount: Math.round(totals.finalTotal * 100) / 100 }],
                    }, true)
                    : undefined}
                  onVerifiedBanglaQr={verifiedMethods.banglaQr && !cardCheckoutId && !cardInProgress
                    ? () => void onSubmit({
                      ...form.getValues(),
                      payments: [{ method: "bangla_qr", amount: Math.round(totals.finalTotal * 100) / 100 }],
                    }, true)
                    : undefined}
                />
              </div>
            </CardContent>
          </Card>
        </form>
      </div>

      {/* Multi-terminal: ask once whether this PC is a registered terminal. */}
      <TerminalBindingDialog />
      {creditApproval.approvalDialog}

      {/* Post-sale confirmation and receipt printing */}
      {marginApproval && (
        <ManagerApprovalDialog
          open
          onOpenChange={(open) => { if (!open) setMarginApproval(null); }}
          opType="pricing.below_minimum"
          opLabel={t("pos:approveBelowMinimum", { defaultValue: "sale below the minimum price or margin" })}
          payload={{ reviewKey: marginApproval.reviewKey, reason: marginApproval.reason }}
          reason={marginApproval.reason}
          onApproved={(token) => {
            if (totals.marginProtection?.reviewKey !== marginApproval.reviewKey
              || useCartStore.getState().belowMinimumReason.trim() !== marginApproval.reason) {
              toast.add({ type: "error", title: t("pos:reviewNewApproval", { defaultValue: "The cart changed. Review it and request approval again." }) });
              return;
            }
            void onSubmit(marginApproval.data, marginApproval.verifiedCheckout, token, marginApproval.discountApproval);
          }}
        />
      )}
      {discountReview && (
        <ManagerApprovalDialog
          open
          onOpenChange={(open) => { if (!open) setDiscountReview(null); }}
          opType="pricing.discount_limit"
          opLabel={t("pos:approveDiscountLimit", { defaultValue: "discount above the allowed limit" })}
          reviewKey={discountReview.reviewKey}
          onApproved={(token, reason) => {
            void onSubmit(discountReview.data, discountReview.verifiedCheckout, discountReview.pricingApprovalToken, { token, reason });
          }}
        />
      )}
      <SaleSuccessDialog
        receipt={lastReceipt}
        open={isSuccessDialogOpen}
        onOpenChange={setIsSuccessDialogOpen}
        onNewSale={() => {
          setLastReceipt(null);
          setIsSuccessDialogOpen(false);
        }}
      />

      {/* Offline twin: outbox-recorded sales get the same confirmation UX */}
      <OfflineSaleRecordedDialog
        record={lastOfflineRecord}
        receipt={lastOfflineReceipt}
        open={isOfflineDialogOpen}
        onOpenChange={setIsOfflineDialogOpen}
        onNewSale={() => {
          setLastOfflineRecord(null);
          setLastOfflineReceipt(null);
          setIsOfflineDialogOpen(false);
        }}
      />
    </main>
  );
}

export default function Counter() {
  const location = useSessionStore(s => s.activeLocationId);
  const shop = useSessionStore(s => s.businessName ?? ("#" + s.businessId));
  if (location !== null) return <Pos />;
  return (
    <main className="mx-auto mt-16 max-w-lg space-y-4 rounded-xl border p-8">
      <p className="font-medium">{shop}</p>
      <h1 className="text-xl font-semibold">Choose a location before selling</h1>
      <p>Create your first location or ask the owner for access to a counter.</p>
      <a className="mr-6 underline" href="/locations">Manage locations</a>
      <a className="underline" href="/dashboard">Dashboard</a>
    </main>
  );
}

/** Locally-persisted target display for the POS cart push (Phase 3). */
/** P3 Phase 4 (N1-08): the register may push to SEVERAL authorized displays
 * (localStorage `ezpos.cfd.pushDisplayIds`, migrated from the single-id key).
 * Empty list = no display push (the old null behavior). */
function useCfdDisplayIds(): number[] {
  const [displayIds, setDisplayIds] = useState<number[]>([]);
  useEffect(() => {
    const read = () => {
      const multi = localStorage.getItem("ezpos.cfd.pushDisplayIds");
      if (multi !== null) {
        try {
          const parsed: unknown = JSON.parse(multi);
          setDisplayIds(
            Array.isArray(parsed)
              ? parsed.filter(
                  (id): id is number =>
                    typeof id === "number" && Number.isInteger(id) && id > 0,
                )
              : [],
            );
          return;
        } catch {
          // fall through to the legacy key
        }
      }
      const legacy = localStorage.getItem("ezpos.cfd.pushDisplayId");
      setDisplayIds(legacy ? [Number(legacy)] : []);
    };
    read();
    const onChange = (event: StorageEvent) => {
      if (
        event.key === "ezpos.cfd.pushDisplayIds" ||
        event.key === "ezpos.cfd.pushDisplayId"
      ) {
        read();
      }
    };
    window.addEventListener("storage", onChange);
    return () => window.removeEventListener("storage", onChange);
  }, []);
  return displayIds;
}
