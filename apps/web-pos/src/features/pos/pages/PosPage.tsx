import { WindowsRecovery } from "../components/pos/WindowsRecovery.js";
import { useDesktopDraft } from "../offline/desktopDraft.js";
import { WindowsCustomer } from "../components/pos/WindowsCustomer";
import { findCatalogVariant } from "@/features/products/public/register-catalog.js";
import { PosCustomerAssistant } from "@/features/customers/public/checkout-assistant";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { LanguageToggle } from "@/i18n/LanguageToggle.js";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { ProductList } from "@/features/pos/components/pos/ProductList.js";
import { BundleCards } from "@/features/pos/components/pos/BundleCards.js";
import { WindowsOfflineCash } from "../components/pos/WindowsOfflineCash.js";
import { shortageMessage } from "../checkout/stockConflict.js";
import { refreshStockAfterTransaction } from "../stores/useSalesStore.js";
import { WindowsBasketEditor } from "../components/pos/WindowsBasketEditor.js";
import { SpeedKeyGrid } from "@/features/pos/speedKeys/SpeedKeyGrid";
import { CartHeader } from "@/features/pos/components/pos/CartHeader.js";
import CartItems, {
  CartCalculation,
} from "@/features/pos/components/pos/CartItems.js";
import { useCartTotals } from "../hooks/useCartTotals.js";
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
import { QuickRequestToolbarButton } from "@/features/demand-tracker/public/quick-request.js";
import { usePrintReceipt } from "../hooks/usePrintReceipt";
import { RegisterDesk } from "../components/pos/RegisterDesk";
import { CfdManageDialog } from "../cfd/CfdManageDialog";
import { SalespersonSelect } from "../components/pos/SalespersonSelect";
import { useCommissionAttributionMode } from "@/features/commission";
import { pushCfdPayloadApi } from "../cfd/cfd.api";
import { buildCfdCartPayload, buildCfdPaidPayload } from "../cfd/cfdPayload";
import { useCartStore } from "@/features/pos/stores/useCartStore.js";
import { queryClient } from "@/lib/queryClient.js";
import { customerKeys } from "@/features/customers/public/queries.js";
import { productCatalogActions, productKeys } from "@/features/products/public/catalog.js";
import {
  Card,
  CardContent,
  CardHeader,
} from "@/components/ui/card.js";
import { toast } from "@/components/ui/toast.js";
import { useSalesStore } from "../stores/useSalesStore.js";
import { checkoutDecision, offlineDemand, rejectedCheckout, type CheckoutStatus } from "@ezpos/pos-core";
import { checkoutMode, webCheckout } from "../checkout/prepare.js";
import { OfficeDialog } from "../components/pos/OfficeDialog.js";
import { StockDialog } from "../components/pos/StockDialog.js";
import { TradeDialog } from "../components/pos/TradeDialog.js";
import { RegisterActions } from "../components/pos/RegisterActions.js";
import { BasketDialog } from "../components/pos/BasketDialog.js";
import { CounterBaskets } from "../components/pos/CounterBaskets.js";
import { browserCheckout, preflightOffline, session } from "../checkout/browser.js";
import { withSender } from "../offline/sender.js";
import { useCustomerStore } from "@/store/useCustomerStore.js";
import type { SaleReceiptData } from "../types/receipt.types.js";
import { SaleSuccessDialog } from "../components/receipt/SaleSuccessDialog.js";
import {
  OfflineSaleRecordedDialog,
  type OfflineSaleRecord,
} from "../components/receipt/OfflineSaleRecordedDialog.js";
import { LocationBadge } from "@/components/common/LocationBadge";
import { RegisterDialog } from "@/features/cashRegisters/public/register-dialog";
import { ManagerApprovalDialog } from "@/features/cashRegisters/public/approval";
import { useFinancialApproval } from "@/features/finance/public/approval";
import { usePermissions } from "@/hooks/usePermissions";
import { SyncStatusIndicator } from "@/features/pos/components/pos/SyncStatus.js";
import { NotificationBell } from "@/features/pos/components/pos/NotificationBell.js";
import { useHardwareStore } from "@/hardware/deviceManager.js";
import { requestDrawerOpen, saleDrawerNotice } from "@/features/hardware/public/drawer";
import { currentTerminalId } from "@/auth/terminalBinding";
import { useOfflineStore } from "@/features/pos/offline/offlineStore.js";
import { useRealtimeStore } from "@/features/pos/offline/realtime.js";
import { TerminalBindingDialog } from "@/features/pos/components/pos/TerminalBindingDialog.js";
import api, { onStoreServer } from "../../../api/axios.js";
import { buildOfflineReceipt } from "../offlineReceipt.js";
import { loadOnlineCheckout, onlineCheckoutScope, writeCheckout, type SavedCheckout } from "../offline/cartPersistence.js";
import { Button } from "@/components/ui/button.js";
import { isAxiosError } from "axios";
import {
  getCardCheckoutAvailability, refreshCardCheckout, startCardCheckout, type CardCheckout,
} from "../cardCheckout.api.js";
import { BanglaQrPaymentCode } from "../components/pos/BanglaQrPaymentCode.js";
import { buildPayments } from "../components/pos/paymentHelpers.js";

type ClearanceHandoff = { businessId: number; locationId: number; variantId: number; quantity: number; unitPrice: number };

type DiscountApproval = { token: string; reason: string };

function Pos() {
  const { t, i18n } = useTranslation();
  const bn = i18n?.language?.startsWith("bn") ?? false;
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
  const [savedCheckout, setSavedCheckout] = useState<SavedCheckout | null>(null);
  const [checkoutStatus, setCheckoutStatus] = useState<CheckoutStatus | null>(null);
  const [checkoutStorageBlocked, setStorageBlocked] = useState(false);
  const draftStatus=useDesktopDraft();
  const storageBlocked=checkoutStorageBlocked || draftStatus==="failed";
  const [retryingCheckout, setRetryingCheckout] = useState(false);
  const saved = savedCheckout?.scope === recoveryScope ? savedCheckout : null;
  const pendingCheckout = saved?.kind === "sale" ? saved : null;
  const cardCheckoutId = saved?.kind === "card" ? saved.payload.idempotencyKey : params.get("cardCheckout");
  useEffect(() => {
    let active = true;
    void loadOnlineCheckout(recoveryScope).then(record => {
      if (active) {
        setSavedCheckout(record);
        setStorageBlocked(false);
        if (record) setCheckoutStatus("unknown");
      }
    }).catch(() => { if (active) setStorageBlocked(true); });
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
  const [drawerWarning, setDrawerWarning] = useState<{ saleId: number; message: string } | null>(null);
  const [isSuccessDialogOpen, setIsSuccessDialogOpen] = useState(false);
  const [refreshingStock, setRefreshingStock] = useState(false);
  async function refreshDesktopStock() {
    setRefreshingStock(true);
    try {
      const key = productKeys.catalog();
      await queryClient.invalidateQueries({ queryKey: key }, { throwOnError: true });
      const pages = queryClient.getQueriesData<{ fromCache: boolean }>({
        queryKey: [...key, "page", true], type: "active",
      });
      if (!pages.length || pages.some(([, data]) => data?.fromCache !== false))
        throw Error("No live stock");
      toast.add({ type: "success", title: "Stock refreshed" });
    } catch {
      toast.add({ type: "warning", title: "Stock may be out of date. Reconnect and refresh." });
    } finally {
      setRefreshingStock(false);
    }
  }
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
    if (window.ezposDesktop) return;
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
  const useSelectedAttribution = !window.ezposDesktop && attributionMode !== "cashier" && attributionMode !== "disabled";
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
  const [shortage, setShortage] = useState<{cart: typeof cart; scope: string; message: string}>();
  const conflict = shortage?.scope === recoveryScope && shortage?.cart === cart ? shortage : undefined;
  useEffect(() => {
    if (!shortage || conflict) return;
    setShortage(undefined);
    // Cart edits restore local quantities. Replace them with the authoritative count.
    if (shortage.scope === recoveryScope) void refreshStockAfterTransaction();
  }, [shortage, conflict, recoveryScope]);
  const pendingScan = useRef<(() => boolean) | null>(null);

  // F5 belongs to the cart's customer input. F6 and F7 use the page's checkout state.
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
  function cartReadyForPayment() {
    if (!pendingScan.current?.() && cart === useCartStore.getState().cart) return true;
    toast.add({ type: "warning", title: "Wait for scanning to finish and check the cart before payment." });
    return false;
  }
  async function togglePayment(next: React.SetStateAction<boolean>) {
    const open = typeof next === "function" ? next(isPaymentDialogOpen) : next;
    if (!open) return setIsPaymentDialogOpen(false);
    if (conflict) { toast.add({ type: "warning", title: conflict.message }); return; }
    if (storageBlocked || cardCheckoutId || pendingCheckout || checkoutInFlight.current) return;
    if (!cartReadyForPayment()) return;
    if (window.ezposDesktop) {
      try {
        const {data:{data:shift}} = await api.get<{data:{status:string;terminalId:number|null}|null}>("/sessions/current",{timeout:5000});
        if (shift?.status !== "open" || shift.terminalId !== window.ezposDesktop.terminalId) throw Error();
      } catch {
        toast.add({type:"warning",title:"Reconnect and open your shift on this counter before taking cash."});
        return;
      }
      if (!cartReadyForPayment()) return;
    }
    if (useOfflineStore.getState().online && !totals.cachedDeliveryFee) return setIsPaymentDialogOpen(true);
    void preflightOffline(cart).then(() => {
      if (session().scope === recoveryScope && cartReadyForPayment()) setIsPaymentDialogOpen(true);
    }).catch(error => toast.add({ type: "error", title: error instanceof Error ? error.message : t("pos:checkoutStorageUnavailable") }));
  }
  useHotkeyAction("payment", () => {
    if (pendingCheckout || isPaymentDialogOpen || cart.length === 0) return;
    // F6 opens the controlled dialog directly, bypassing DialogTrigger.
    form.setValue("payments", buildPayments("cash", totals.finalTotal));
    togglePayment(true);
  });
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

  const settleCard = useCallback(async (result: CardCheckout) => {
    const original = await loadOnlineCheckout(recoveryScope);
    if (original?.kind !== "card" || original.payload.idempotencyKey !== result.checkoutId) return;
    if (result.status === "completed" && result.receipt || ["failed", "cancelled", "refunded"].includes(result.status)) {
      await writeCheckout(original, result.status === "completed" ? "applied" : "rejected");
      setSavedCheckout(null);
    }
  }, [recoveryScope]);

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
      let result: CardCheckout;
      try {
        result = await refreshCardCheckout(id);
      } catch (error) {
        if (!isAxiosError(error) || error.response?.status !== 404) throw error;
        const original = await loadOnlineCheckout(recoveryScope);
        if (original?.kind !== "card" || original.payload.idempotencyKey !== id) {
          clearCardCheckout();
          return;
        }
        // The browser may have closed after saving but before starting.
        // Only an explicit user action can restart the same checkout.
        if (!resume || session().scope !== recoveryScope) throw error;
        result = await startCardCheckout(original.payload);
      }
      if (result.checkoutId !== id || session().scope !== recoveryScope) return;
      await settleCard(result);
      showCardResult(result);
      if (resume && result.status === "pending" && result.gatewayUrl) {
        window.location.assign(result.gatewayUrl);
      }
    } catch {
      setCardError(t("payment:cardStatusUnavailable", {
        defaultValue: "The payment status is unavailable. Check again before charging the customer.",
      }));
    } finally {
      setCardInProgress(false);
    }
  }, [clearCardCheckout, showCardResult, settleCard, recoveryScope, t]);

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
    if (checkoutInFlight.current || storageBlocked || conflict) return;
    checkoutInFlight.current = true;
    try {
      const started = await withSender(recoveryScope, async () => {
        const pending = await loadOnlineCheckout(recoveryScope);
        if (session().scope !== recoveryScope || cart !== useCartStore.getState().cart) return false;
        if (pending) {
          setSavedCheckout(pending);
          setIsPaymentDialogOpen(false);
          return true;
        }
        await submitCheckout(...args);
        return true;
      });
      if (started === undefined) toast.add({ type: "error", title: "Another tab is checking this register." });
    } catch {
      toast.add({ type: "error", title: t("pos:checkoutStorageUnavailable") });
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
    if(window.ezposDesktop && cart.some(i=>(i.trackingType==="batch" || i.trackingType==="serial") &&
      (!window.ezposDesktop?.tracking || (i.uomConversionId && !window.ezposDesktop.advanced) || (i.trackingType==="batch"?!i.batchId:i.serialNumbers?.length!==i.quantity*(i.conversionFactor??1))))){
      toast.add({type:"error", title:"Select a batch or one serial per piece before payment."});
      return;
    }
    const offline = !useOfflineStore.getState().online || !!totals.cachedDeliveryFee;
    if(window.ezposDesktop && data.delivery && (!window.ezposDesktop.delivery || offline || !totals.quoteCurrent)){
      toast.add({type:"error",title:"Reconnect and review the delivery fee before taking cash."});
      return;
    }
    const reason = useCartStore.getState().belowMinimumReason.trim();
    const protection = totals.marginProtection;
    const decision = checkoutDecision({
      data, cart, offline, reason, pricingApprovalToken, quote: totals, verified: verifiedCheckout,
      store: onStoreServer(), canOverride: hasPermission("pricing.below_minimum_override"),
    });
    if (decision === "approval" && protection?.reviewKey) {
      setMarginApproval({ reviewKey: protection.reviewKey, reason, data, verifiedCheckout, discountApproval });
      return;
    }
    if (decision !== "ready") {
      if (decision === "stale") totals.retryQuote?.();
      const title = {
        storeCoupon: "Use cloud checkout to redeem coupons.",
        storeCash: "Use cash on this store server. Reconnect to cloud checkout for other tenders.",
        batchScan: "Scanned batches require live direct checkout.",
        batchOffer: "Use a direct payment for a batch offer or select the regular price.",
        clearance: "Clearance pricing requires online checkout.",
        tracked: "Reconnect to verify holds and recalls before selling tracked stock.",
        offlineCash: "Offline sales require cash. Reconnect for credit or electronic payments.",
        stale: t("pos:reviewUpdatedQuote", { defaultValue: "Wait for the updated cart total, then review it before taking payment." }),
        permission: t("pos:managerApprovalRequired", { defaultValue: "A manager must approve this below-minimum sale." }),
        approval: t("pos:managerApprovalRequired", { defaultValue: "A manager must approve this below-minimum sale." }),
        reason: t("pos:belowMinimumReasonPlaceholder", { defaultValue: "Enter a reason for selling below the minimum." }),
        delivery: t("payment:delivery.feeRequired"),
      }[decision];
      toast.add({ type: "error", title, priority: "high" });
      return;
    }
    // Claim the checkout key before anything else: every retry of THIS
    // checkout (double-click, network failure, resubmit) reuses it, so the
    // backend replays the original sale instead of creating a duplicate.
    const idempotencyKey = useCartStore.getState().beginCheckout();
    const rawPayload = webCheckout({
      data, totals, cart, idempotencyKey, reason, pricingApprovalToken, discountApproval,
      creditApprovalToken, offline, useSelectedAttribution, itemSalespeople, salespersonUserId,
      splitEnabled, secondarySalespersonId, primaryShare,
    }, checkoutMode());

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
    if (session().scope !== recoveryScope) return;
    const record: SavedCheckout = { ...session(), payload, kind: verifiedCheckout ? "card" : "sale", version: 1 };
    const requestDiscountApproval = (error: unknown) => {
      if (!isAxiosError<{ code?: string; details?: { reviewKey?: string } }>(error)) return false;
      const response = error.response?.data;
      if (response?.code !== "DISCOUNT_APPROVAL_REQUIRED" || !response.details?.reviewKey) return false;
      if (!hasPermission("pricing.below_minimum_override")) return false;
      setDiscountReview({ reviewKey: response.details.reviewKey, data, verifiedCheckout, pricingApprovalToken });
      return true;
    };
    if (verifiedCheckout) {
      await writeCheckout(record, "save", cart);
      if (session().scope !== recoveryScope) return;
      setCardInProgress(true);
      setIsPaymentDialogOpen(false);
      // Persist recovery in the address bar before the network request.
      // A hard reload or SSLCommerz return can recover by the same checkout ID.
      const location = new URL(window.location.href);
      location.searchParams.set("cardCheckout", idempotencyKey);
      window.history.replaceState(window.history.state, "", location);
      try {
        const checkout = await startCardCheckout(payload);
        if (session().scope !== recoveryScope || checkout.checkoutId !== idempotencyKey) return;
        await settleCard(checkout);
        if (checkout.gatewayUrl && checkout.status === "pending") {
          window.location.assign(checkout.gatewayUrl);
          return;
        }
        showCardResult(checkout);
        if (checkout.status !== "completed") setParams(location.searchParams, { replace: true });
      } catch (error) {
        if (isAxiosError(error) && [400, 403, 409, 422].includes(error.response?.status ?? 0)) {
          await writeCheckout(record, "rejected");
          clearCardCheckout();
          if (requestDiscountApproval(error)) return;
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
      const clientSaleId = await workflow.offline({
          demand: offlineDemand(cart),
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
      if (!clientSaleId) return;
      setCheckoutStatus(null);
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

    if (offline) {
      try {
        await recordOffline();
      } catch (err) {
        toast.add({ type: "error", priority: "high", title: err instanceof Error ? err.message : t("pos:checkoutStorageUnavailable") });
      }
      return;
    }

    try {
      if (checkoutMode() === "shared") await workflow.submit(record);
      else await workflow.legacy(record);
    } catch (error) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (rejectedCheckout(status, false)) {
        if (checkoutMode() !== "shared") await writeCheckout(record, "rejected");
        setCheckoutStatus("rejected");
        const message = shortageMessage(error, cart, bn);
        if (message && session().scope === recoveryScope) {
          setIsPaymentDialogOpen(false);
          setShortage({cart, scope: recoveryScope, message});
          void refreshStockAfterTransaction();
          totals.retryQuote?.();
          return;
        }
        if (requestDiscountApproval(error)) return;
        if (creditApproval.requestApproval(error, "customer credit exception", (token) => {
          void onSubmit(data, false, pricingApprovalToken, discountApproval, token);
        })) return;
        totals.retryQuote?.();
        return;
      }

      // A lost response may already have committed. Keep the original online
      // request and key, even if the browser has since lost connectivity.
      const original = await loadOnlineCheckout(recoveryScope);
      if (!original) {
        setCheckoutStatus(null);
        toast.add({ type: "error", title: t("pos:checkoutStorageUnavailable") });
        return;
      }
      setCheckoutStatus("unknown");
      setSavedCheckout(original);
      setIsPaymentDialogOpen(false);
    }
  }

  async function retryOnlineCheckout() {
    if (!pendingCheckout || checkoutInFlight.current || !online) return;
    checkoutInFlight.current = true;
    setRetryingCheckout(true);
    try {
      const resumed = await withSender(recoveryScope, async () => {
        await workflow.submit(pendingCheckout, true);
        return true;
      });
      if (!resumed) toast.add({ type: "info", title: "Another tab is checking this register." });
    } catch {
      setSavedCheckout(await loadOnlineCheckout(recoveryScope).catch(() => pendingCheckout));
    } finally {
      setRetryingCheckout(false);
      checkoutInFlight.current = false;
    }
  }

  const [tradeRequest,requestTrade]=useState(0);
  const [counterOpen,setCounterOpen]=useState(false);
  // Realtime is unavailable on Windows. Also cover a missed web event.
  useEffect(() => {
    if (!online || cart.length || pendingCheckout || storageBlocked || counterOpen ||
        isPaymentDialogOpen || isSuccessDialogOpen || cardCheckoutId || refreshingStock) return;
    const refresh = () => {
      const key = productKeys.catalog();
      if (document.visibilityState !== "visible" || checkoutInFlight.current ||
          useCartStore.getState().cart.length || session().scope !== recoveryScope ||
          queryClient.isFetching({queryKey: key})) return;
      void queryClient.invalidateQueries({queryKey: key, type: "active"});
    };
    const timer = window.setInterval(refresh, 20000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [online, cart.length, pendingCheckout, storageBlocked, counterOpen, isPaymentDialogOpen,
      isSuccessDialogOpen, cardCheckoutId, refreshingStock, recoveryScope]);
  const getWorkflow = (counter=false)=>browserCheckout({
    cart, createSale,
    errorMessage: error => shortageMessage(error, cart, bn),
    current: () => (counter?cart.length===0:totals.quoteCurrent !== false) && cart === useCartStore.getState().cart,
    status(state) {
      setCheckoutStatus(state);
      if (state !== "applied") return;
      setSavedCheckout(null);
      resetCart();
      void queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
      setIsPaymentDialogOpen(false);
      setShowCustomerInfo(null);
      form.reset();
    },
    drawer(saleId) {
      const enabled = window.ezposDesktop ? window.ezposDesktop.autoDrawer : useHardwareStore.getState().autoDrawerKick;
      if (!enabled || !currentTerminalId() || !hasPermission("cash_drawer.open")) return;
      setDrawerWarning({ saleId, message: "" });
      void requestDrawerOpen({ saleId }).then(result => {
        const notice = saleDrawerNotice(saleId, result);
        if (!notice) return;
        // A slow acknowledgement must never replace the next sale's warning.
        if (notice.type === "warning") {
          setDrawerWarning(current => current?.saleId === saleId ? { saleId, message: notice.description } : current);
        }
        toast.add(notice);
      }).catch(() => undefined);
    },
    present(receipt) {
      setLastReceipt(receipt);
      setIsSuccessDialogOpen(true);
      if (cfdDisplayIds.length > 0) {
        void pushCfdPayloadApi(buildCfdPaidPayload(receipt.items, receipt), cfdDisplayIds).catch(() => undefined);
      }
    },
  });

  const workflow=getWorkflow();
  async function payCounter(payload:CreateSalePayload){
    if(!window.ezposDesktop||checkoutInFlight.current||pendingCheckout||!online||session().scope!==recoveryScope||cart.length)
      throw Error("Check this counter.");
    checkoutInFlight.current=true;
    try{
      await getWorkflow(true).submit({...session(),version:1,kind:"sale",payload});
    }catch(e){
      const pending=await loadOnlineCheckout(recoveryScope);
      if(pending){setSavedCheckout(pending);setCounterOpen(false)}
      throw e;
    }finally{checkoutInFlight.current=false}
  }
  return (
    <main data-pos-register="" className="min-h-dvh bg-muted/40 p-3 sm:p-4 lg:h-dvh lg:min-h-0 lg:overflow-hidden">
      <div className="mx-auto flex min-h-[calc(100dvh-1.5rem)] max-w-[1800px] flex-col gap-3 sm:min-h-[calc(100dvh-2rem)] lg:grid lg:h-full lg:min-h-0 lg:grid-cols-[minmax(0,1.55fr)_minmax(380px,0.9fr)] lg:gap-4">
        <div className="col-span-full flex flex-wrap items-center justify-between gap-2">
          {window.ezposDesktop && <WindowsRecovery/>}
          {checkoutStorageBlocked && <p role="alert">Verify local storage and the original checkout destination before collecting payment.</p>}
          {checkoutStatus === "pending" && !pendingCheckout && <p role="status">Awaiting sale confirmation…</p>}
          {pendingCheckout && (
            <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border bg-background p-3">
              <p role="status" className="text-sm">{t("pos:checkoutAwaitingConfirmation")}</p>
              <Button type="button" disabled={retryingCheckout || !online} onClick={() => void retryOnlineCheckout()}>
                {retryingCheckout ? t("pos:checkingCheckout") : t("pos:retryCheckout")}
              </Button>
            </div>
          )}
          <LocationBadge />
          {(window.ezposDesktop?.counter?.handoff||window.ezposDesktop?.counter?.scanner)&&
            <Button size="sm" variant="outline" disabled={!!cart.length||!!saved||!online||storageBlocked||!!cardCheckoutId||isPaymentDialogOpen}
              onClick={()=>setCounterOpen(true)}>Phone baskets</Button>}
          {counterOpen&&<CounterBaskets close={()=>setCounterOpen(false)} pay={payCounter}/>}
          {/* Commercial toolbar pattern: same controls, grouped into scannable
              clusters (status · work · preferences) with hairline dividers. */}
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end">
            <div className="flex items-center gap-2">
              {window.ezposDesktop ? <span role="status" className="text-sm font-medium">
                Windows pilot · Counter {window.ezposDesktop.terminalId} · {!online ? "Offline" : window.ezposDesktop.tradeTools?"Connected":"Connected cash only"}
              </span> : <><NotificationBell revision={notificationRevision} /><SyncStatusIndicator /></>}
            </div>
            <div className="hidden h-5 w-px bg-border sm:block" />
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              {/* Demand Tracker Phase 1: record what customers ask for when
                  the shop doesn't have it — F9, never blocks checkout. */}
              {!window.ezposDesktop && <QuickRequestToolbarButton />}
              {window.ezposDesktop?.deskTools && <RegisterDesk disabled={!online || storageBlocked || !!cardCheckoutId || isPaymentDialogOpen || isSuccessDialogOpen}
                total={cart.length && totals.quoteCurrent && !totals.cachedDeliveryFee && !totals.marginProtection?.reviewKey ? totals.finalTotal : 0}/> }
              {window.ezposDesktop && <Button type="button" size="sm" variant="outline"
                disabled={refreshingStock || !!cart.length || !!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen || isSuccessDialogOpen}
                onClick={() => void refreshDesktopStock()}>
                {refreshingStock ? "Refreshing…" : "Refresh stock"}
              </Button>}
              {window.ezposDesktop?.offlineEnabled && <WindowsOfflineCash
                online={online}
                blocked={!!saved || !!cardCheckoutId || storageBlocked || isPaymentDialogOpen || isSuccessDialogOpen || counterOpen}
                adjusted={!!form.watch("delivery") || !!form.watch("charges")?.length || !!form.watch("vatPercent") || !!form.watch("customerId") || !!form.watch("discount")?.value || !!form.watch("couponCode")}
                reset={()=>{resetCart({restoreStock:true});form.reset();setShowCustomerInfo(null);}}
                refresh={()=>void queryClient.invalidateQueries({queryKey:productKeys.catalog()})}
              />}
              {window.ezposDesktop?.pricing && !!cart.length && <WindowsBasketEditor
                blocked={!!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen || isSuccessDialogOpen || counterOpen}
                allowed={hasPermission("pos.apply_discount")}
                discount={form.watch("discount")} coupon={form.watch("couponCode")}
                apply={pricing=>{
                  form.setValue("discount",pricing.discount ?? null);
                  form.setValue("couponCode",pricing.couponCode);
                }}/>}
              {window.ezposDesktop?.baskets && <BasketDialog
                blocked={!!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen || isSuccessDialogOpen || counterOpen}
                customerId={form.watch("customerId") || null}
                unsupported={!!form.watch("vatPercent")}
                extras={{
                  ...(form.watch("delivery") && {delivery:form.getValues("delivery")!}),
                  ...(form.watch("charges")?.length && {charges:form.getValues("charges")!}),
                }}
                pricing={{
                  ...(form.watch("discount")?.value && {discount:form.getValues("discount")!}),
                  ...(form.watch("couponCode") && {couponCode:form.getValues("couponCode")!}),
                }}
                restore={pricing=>{
                  if(pricing.customer){
                    form.setValue("customerId",pricing.customer.id);
                    setShowCustomerInfo({id:pricing.customer.id,name:pricing.customer.name,phone:"",address:""});
                  }
                  if(pricing.charges) form.setValue("charges",pricing.charges);
                  if(pricing.delivery) form.setValue("delivery",{...pricing.delivery,instructions:pricing.delivery.instructions??""});
                  form.setValue("discount",pricing.discount ?? null);
                  form.setValue("couponCode",pricing.couponCode);
                }}
                reset={()=>{ resetCart({restoreStock:true});form.reset();setShowCustomerInfo(null);void queryClient.invalidateQueries({queryKey:productKeys.catalog()}); }}
              />}
              {window.ezposDesktop?.officeTools && <OfficeDialog blocked={!!cart.length || !!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen}/>}
              {window.ezposDesktop?.stockTools && <StockDialog blocked={!!cart.length || !!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen}/>}
              {window.ezposDesktop?.tradeTools && <TradeDialog lineNames={cart.map(i=>i.name)} requested={tradeRequest} reviewRequired={!!totals.marginProtection?.reviewKey} blocked={!!saved || !!cardCheckoutId || storageBlocked || !online || isPaymentDialogOpen || (!!cart.length && totals.quoteCurrent===false)} basket={()=>{
                const values=form.getValues();
                if(totals.couponError) throw Error(totals.couponError);
                if(cart.some(i=>i.markdownId) && cart.length !== 1)
                  throw Error("Review one batch offer at a time.");
                if(cart.some(i=>i.priceOverride?.clearance) && cart.some(i=>i.priceOverride && !i.priceOverride.clearance))
                  throw Error("Review clearance and regular price overrides separately.");
                if(cart.some(i=> (i.trackingType==="batch" || i.trackingType==="serial") &&
                  (!window.ezposDesktop?.tracking || !window.ezposDesktop.advanced || !totals.quoteCurrent ||
                    (i.trackingType==="batch" ? !i.batchId : i.serialNumbers?.length!==i.quantity*(i.conversionFactor??1)))))
                  throw Error("Review the replacement batch or serial numbers on a connected register.");
                if(values.delivery || values.charges?.length || cart.some(i=>i.priceOverride || !Number.isInteger(i.quantity))){
                  if(!window.ezposDesktop?.advanced || !totals.quoteCurrent || totals.cachedDeliveryFee ||
                     (values.delivery && totals.deliveryFee==null))
                    throw Error("Review the current price and delivery fee on a connected register.");
                }
                return {items:cart.map(i=>({variantId:i.variants[0]!.id!,quantity:i.quantity,uomConversionId:i.uomConversionId??null,
                      ...(i.uomConversionId && (i.batchId || i.serialNumbers?.length) && {trackedPackSize:i.conversionFactor!}),
                      ...(i.batchId && {batchId:i.batchId}),
                      ...(i.batchScan && {batchScan:i.batchScan}),
                      ...(i.markdownId && {markdownId:i.markdownId}),
                      ...(i.serialNumbers?.length && {serialNumbers:i.serialNumbers}),
                      ...(i.priceOverride && {priceOverride:{unitPrice:i.priceOverride.unitPrice,reason:i.priceOverride.reason??"",
                        ...(i.priceOverride.clearance && {clearance:true})}}),
                      ...(i.discount?.value && {discount:i.discount})})),
                    ...(values.vatPercent && {vatPercent:Number(values.vatPercent)}),
                    ...(values.delivery && {delivery:{...values.delivery,quotedFee:totals.deliveryFee!}}),
                    ...(values.charges?.length && {charges:values.charges}),
                    ...(values.discount?.value && {discount:values.discount}),
                    ...(values.couponCode && {couponCode:values.couponCode}),
                    customerId:values.customerId||null,total:totals.finalTotal};
              }} finish={()=>{resetCart();form.reset();setShowCustomerInfo(null);void queryClient.invalidateQueries();}}/>}
              {window.ezposDesktop?.cashTools ? <RegisterActions blocked={!!cart.length || !!saved || !!cardCheckoutId || storageBlocked}
                onCustomerSaved={()=>void queryClient.invalidateQueries({queryKey:customerKeys.all})}/> : <RegisterDialog />}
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
              {!window.ezposDesktop && <CfdManageDialog />}
            </div>
            <div className="hidden h-5 w-px bg-border sm:block" />
            <div className="flex items-center gap-2">
              {showClearance && <div role="status" className="fixed bottom-4 left-4 z-40 flex flex-wrap items-center gap-2 rounded-md border bg-background p-3 shadow-md">
        <span className="text-sm">{cart.length ? "Finish or hold the current cart before adding clearance stock."
          : online ? "Add the clearance scenario and review the updated checkout quote." : "Connect to preview clearance checkout."}</span>
        <Button size="sm" onClick={addClearance} disabled={Boolean(cart.length) || !online}>Add clearance stock</Button>
        <Button size="sm" variant="ghost" onClick={() => navigate(route.pathname + route.search, { replace: true, state: null })}>Dismiss</Button>
      </div>}
      {!pendingCheckout && !storageBlocked && <PosHotkeyManager canDiscount={hasPermission("pos.apply_discount")} />}
              <LanguageToggle />
              <ThemeToggle />
            </div>
          </div>
        </div>
        {/* Bundle & Combo Phase 2: live fixed bundles with one-tap add.
            Self-hiding — absent offline, while loading, or with no live
            bundles — so scanning and the grid keep their rhythm. */}
        {(!window.ezposDesktop || (window.ezposDesktop.pricing && online && !storageBlocked && !counterOpen &&
          !isPaymentDialogOpen && !isSuccessDialogOpen)) && !pendingCheckout && <BundleCards />}
        <section inert={Boolean(pendingCheckout || storageBlocked)} className="flex h-[60dvh] min-h-[420px] shrink-0 flex-col overflow-hidden rounded-xl border bg-background shadow-sm lg:h-full lg:min-h-0 lg:shrink">
          {/* Page-scoped wedge capture pauses while checkout/receipt dialogs
              are up — scans must never edit the cart mid-payment. */}
          <SpeedKeyGrid />
          <ProductList
            pendingScanRef={pendingScan}
            scannerEnabled={!storageBlocked && !counterOpen && !pendingCheckout && !cardCheckoutId &&
              !isPaymentDialogOpen && !isSuccessDialogOpen && !isOfflineDialogOpen}
          />
        </section>

        <form
          id="cart-form"
          inert={Boolean(pendingCheckout || storageBlocked)}
          onSubmit={form.handleSubmit((data) => onSubmit(data))}
          className="flex min-h-[620px] flex-col lg:min-h-0"
        >
          <Card className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden py-0 shadow-sm [--card-spacing:--spacing(2)]">
            <CardHeader className="shrink-0 border-b bg-muted/20 px-3 py-2">
              <CartHeader form={form} cartItemCount={cart.length} />
              {conflict && <p role="alert" className="rounded-md border border-amber-500 bg-amber-50 p-2 text-sm text-amber-950">
                {conflict.message} {bn ? "বিক্রয়টি সংরক্ষিত হয়নি।" : "Sale not recorded."}
              </p>}
              {window.ezposDesktop?.customerLookup && online && !cardCheckoutId && !isPaymentDialogOpen && !pendingCheckout &&
                <WindowsCustomer add={addBuyAgain}/>}
              {!window.ezposDesktop && <PosCustomerAssistant online={online && !cardCheckoutId && !isPaymentDialogOpen} add={addBuyAgain} />}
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
                    {((cardCheckout?.status === "pending" && cardCheckout.gatewayUrl) || (cardError && saved?.kind === "card")) && (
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
            <CardContent className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden p-0">
              <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
                <CartItems prices={totals.prices} />
              </div>
              <div className="shrink-0 border-t bg-background px-3 py-2">
                <CartCalculation
                  stockBlocked={!!conflict}
                  isPaymentDialogOpen={isPaymentDialogOpen}
                  setIsPaymentDialogOpen={togglePayment}
                  onMorePayments={window.ezposDesktop?.advanced && window.ezposDesktop.tradeTools ? ()=>{
                    setIsPaymentDialogOpen(false);
                    requestTrade(n=>n+1);
                  }:undefined}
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
        drawerWarning={drawerWarning && drawerWarning.saleId === lastReceipt?.saleId ? drawerWarning.message : undefined}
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
