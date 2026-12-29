import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { ChevronDown, Ellipsis, Minus, Plus, ShoppingCart, Trash2 } from "lucide-react";
import { CartAdjustments } from "./CartAdjustments.js";
import { ClearCartDialog } from "./ClearCartDialog.js";
import type { DiscountType } from "../../types/cart.types.js";
import {
  productCatalogActions,
  useRegisterProducts,
} from "@/features/products/public/catalog.js";
import { useCartStore } from "@/features/pos/stores/useCartStore.js";
import { BundleCompleteButton } from "./BundleCards.js";
import type {
  CustomerDue,
  ShowCustomerInfoProps,
} from "@/types/customers.types.js";
import axios from "../../../../api/axios.js";
import { useCustomerStore } from "@/store/useCustomerStore.js";
import { PaymentModal } from "./PaymentModal.js";
import { DiscountModal } from "./DiscountModal.js";
import { useHotkeyAction } from "../../hotkeys/hotkeyBus";
import { HoldDropdownMenu } from "./HoldDropdownMenu.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import { getLinePricing, money } from "../../cartPricing.js";
import type { QuoteTotals } from "../../quote.api.js";
import type { CartTotalsView } from "../../hooks/useCartTotals.js";
import { SerialPickerDialog } from "./SerialPickerDialog.js";
import { BatchPickerDialog, type BatchOption } from "./BatchPickerDialog.js";
import { SaveQuotationDialog } from "./SaveQuotationDialog.js";
import { toast } from "@/components/ui/toast.js";
import { Button } from "@/components/ui/button.js";
import { ProductImage } from "@/components/common/ProductCard.js";
import { EmptyState } from "@/components/common/EmptyState.js";
import { ShortcutsHint } from "../../hotkeys/ShortcutsHint.js";
import { formatCurrency, formatNumber } from "@/lib/format.js";
import { usePermissions } from "@/hooks/usePermissions.js";
import {
  useSellUnits,
  type SellUnitOption,
} from "../../hooks/useSellUnits.js";
import { UnitSwitcher } from "./UnitSwitcher.js";

type CartItem = ReturnType<typeof useCartStore.getState>["cart"][number];

// Canonical money presentation (was a local `৳${n.toFixed(2)}` helper).
const tk = formatCurrency;

// ---------- customer info ----------
function CartCustomerInfo() {
  const { t } = useTranslation();
  const showCustomerInfo = useCustomerStore((state) => state.showCustomerInfo);
  const canReadDues = usePermissions().hasPermission("customers.view_ledger");
  const [dues, setDues] = useState<{ customer: number; rows: CustomerDue[] } | null>(null);
  const { name, phone, address, id } = showCustomerInfo || {};

  const [loyaltyBalance, setLoyaltyBalance] = useState<number | null>(null);
  const [storeCreditBalance, setStoreCreditBalance] = useState<number | null>(null);
  const [creditSummary, setCreditSummary] = useState<{
    creditLimit: number | null;
    outstanding: number;
    available: number | null;
  } | null>(null);

  // reload when the customer changes, so the due is never stale
  useEffect(() => {
    let ignore = false;
    setDues(null);
    if (!window.ezposDesktop && id != null && id > 0) {
      if (canReadDues) {
        axios.get<CustomerDue[]>("due_by_customers").then(res => {
          if (!ignore && Array.isArray(res.data)) setDues({ customer: id, rows: res.data });
        }).catch(() => { /* Unknown balance. Never display this as zero. */ });
      }
      axios
        .get(`/customers/${id}/loyalty`)
        .then((res) => {
          if (!ignore) setLoyaltyBalance(Number(res.data?.data?.balance ?? 0));
        })
        .catch(() => !ignore && setLoyaltyBalance(null));
      axios
        .get(`/customers/${id}/store-credit`)
        .then((res) => {
          if (!ignore) setStoreCreditBalance(Number(res.data?.data?.balance ?? 0));
        })
        .catch(() => !ignore && setStoreCreditBalance(null));
      // P3 Phase 1 (F2): credit limit context for due sales (display only —
      // the backend re-checks authoritatively at checkout).
      axios
        .get(`/customers/${id}/credit-summary`)
        .then((res) => {
          if (!ignore) setCreditSummary(res.data?.data ?? null);
        })
        .catch(() => !ignore && setCreditSummary(null));
    } else {
      setLoyaltyBalance(null);
      setStoreCreditBalance(null);
      setCreditSummary(null);
    }
    return () => {
      ignore = true;
    };
  }, [id, canReadDues]);

  if (!name && !phone) return null;

  const knownDues = canReadDues && dues !== null && dues.customer === id;
  const customerDue = knownDues && dues.rows.find((c) => c.customerId === id);

  return (
    <details key={id} className="group mb-2 rounded-lg border bg-muted/30 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5">
        <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
        <span className="max-w-[35%] truncate text-xs text-muted-foreground" title={phone}>{phone}</span>
        {knownDues && (customerDue ? (
          <span className="text-xs font-semibold tabular-nums text-destructive">
            {t("pos:totalDue")} {formatCurrency(customerDue.totalDue)}
          </span>
        ) : <span className="text-xs text-success">{t("pos:noDue")}</span>)}
        <ChevronDown aria-hidden className="size-4 shrink-0 group-open:rotate-180" />
      </summary>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 border-t p-2">
        <p className="break-words">{name}</p>
        <p className="break-words">{phone}</p>
        {address ? (
          <div className="col-span-2 min-w-0">
            <span className="text-xs text-muted-foreground">
              {t("common:address", { defaultValue: "Address" })}
            </span>
            <p className="break-words">{address}</p>
          </div>
        ) : null}
        {customerDue && (
          <div className="col-span-2 rounded-md bg-muted/50 px-3 py-2">
            <div className="mt-0.5 flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {t("pos:billed", {
                  defaultValue: "Billed {{amount}}",
                  amount: formatCurrency(Number(customerDue.totalAmount ?? 0)),
                })}
              </span>
              <span>
                {t("pos:paid", {
                  defaultValue: "Paid {{amount}}",
                  amount: formatCurrency(Number(customerDue.totalPaid ?? 0)),
                })}
              </span>
            </div>
          </div>
        )}
        {loyaltyBalance !== null && (
          <div className="col-span-2 flex items-center justify-between text-xs text-muted-foreground">
            <span>{t("pos:loyaltyPoints", { defaultValue: "Loyalty points" })}</span>
            <span className="font-medium text-foreground">
              {formatNumber(loyaltyBalance)}
            </span>
          </div>
        )}
        {storeCreditBalance !== null && (
          <div className="col-span-2 flex items-center justify-between text-xs text-muted-foreground">
            <span>{t("pos:storeCredit", { defaultValue: "Store credit" })}</span>
            <span className="font-medium text-foreground">
              {formatCurrency(storeCreditBalance)}
            </span>
          </div>
        )}
        {creditSummary?.creditLimit != null && (
          <div
            className={`col-span-2 flex items-center justify-between text-xs ${
              creditSummary.available != null && creditSummary.available <= 0
                ? "text-destructive"
                : "text-muted-foreground"
            }`}
          >
            <span>{t("pos:creditAvailable", { defaultValue: "Credit available" })}</span>
            <span className="font-medium tabular-nums">
              {formatCurrency(Math.max(0, creditSummary.available ?? 0))}
              <span className="ml-1 text-muted-foreground">
                / {formatCurrency(creditSummary.creditLimit)}
              </span>
            </span>
          </div>
        )}
      </div>
    </details>
  );
}

// ---------- cart list ----------
export default function CartItems({ prices }: { prices?: QuoteTotals["prices"] } = {}) {
    const { t } = useTranslation();
    const cart = useCartStore((state) => state.cart);

  return (
    <>
      <CartCustomerInfo />
      {cart.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center">
          <EmptyState
            icon={ShoppingCart}
            title={t("pos:cartEmpty", { defaultValue: "Cart is empty" })}
            description={t("pos:cartEmptyHint", {
              defaultValue: "Scan a barcode or click products to start a sale.",
            })}
            className="border-none bg-transparent"
          />
          {/* First-time guidance — only ever visible while the cart is
              empty, so it never sits between a cashier and checkout. */}
          <ShortcutsHint />
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {cart.map((item) => (
            <CartItemRow
              // Lines are keyed by (variant, unit): a Box line and a Pcs line
              // of the same variant must not share a React key.
              key={`${item.variants[0]?.id ?? item.id}:${item.uomConversionId ?? "base"}`}
              item={item}
              quotedPrice={prices?.find((price) => price.variantId === item.variants[0]?.id && price.unitId === (item.uomConversionId ?? null))}
            />
          ))}
        </div>
      )}
    </>
  );
}

// ---------- one cart row ----------
function CartItemRow({ item, quotedPrice }: { item: CartItem; quotedPrice?: NonNullable<QuoteTotals["prices"]>[number] | undefined }) {
  const { t } = useTranslation();
  // P2: stock returns/units now adjust the CANONICAL catalog's variant
  // quantity — the same store the POS grid reads (fixes the store-drift bug).
  // Packaging lines convert entered units to BASE deltas with the line's
  // conversionFactor (adding 1 Box takes 12 pcs from the pool).
  const {
    returnVariantStock,
    takeVariantStock,
    tryTakeVariantStock,
  } = productCatalogActions;

  const addCartQuantity = useCartStore((s) => s.addCartQuantity);
  const removeCartQuantity = useCartStore((s) => s.removeCartQuantity);
  const removeCartItem = useCartStore((s) => s.removeCartItem);
  const addCustomCartQuantity = useCartStore((s) => s.addCustomCartQuantity);
  const switchLineUnit = useCartStore((s) => s.switchLineUnit);
  const replaceLineUnit = useCartStore((s) => s.replaceLineUnit);
  const addDiscount = useCartStore((s) => s.addDiscount);
  const { hasPermission } = usePermissions();
  const addSerialItem = useCartStore((s) => s.addSerialItem);
  const catalogProducts = useRegisterProducts() ?? [];

  const variant = item.variants[0];
  if (!variant || variant.id === undefined) return null;
  const variantId = variant.id;
  const availableStock =
    catalogProducts
      .flatMap((product) => product.variants)
      .find((catalogVariant) => catalogVariant.id === variantId)?.quantity ??
    variant.quantity;
  // Sold-by-weight lines carry fractional base-unit quantities (kg) — scale
  // scans and the quantity input write decimals; the server re-enforces the
  // per-variant rule at checkout.
  const isWeightLine = variant.soldByWeight === true;
  const cartSerials =
    useCartStore(
      (state) =>
        state.cart
          .find(
            (p) =>
              p.variants.some((v) => v.id === variantId) &&
              (p.uomConversionId ?? null) === (item.uomConversionId ?? null),
          )
          ?.serialNumbers,
    ) ?? [];

  const quantity = Number(item.quantity);
  const lineUnit = item.uomConversionId ?? null;
  // Base unit when the field is absent (legacy/persisted lines, serials).
  const conversionFactor =
    item.conversionFactor && item.conversionFactor > 0
      ? item.conversionFactor
      : 1;
  const isUomLine = lineUnit !== null;
  const unitPrice = quotedPrice?.enteredUnitPrice ?? item.unitPrice ?? Number(variant.sellingPrice);
  const line = getLinePricing(unitPrice, quantity, item.discount);
  const isSerial = item.trackingType === "serial";
  // P3 Phase 2 (F.1): manual batch selection surface for batch-tracked lines.
  const isBatchLine = item.trackingType === "batch";
  const [isSerialOpen, setIsSerialOpen] = useState(false);
  const [isBatchOpen, setIsBatchOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const setLineBatch = useCartStore((s) => s.setLineBatch);
  const showStockError = () =>
    toast.add({
      type: "error",
      description: t("pos:insufficientStock", {
        defaultValue: "Not enough stock available.",
      }),
      priority: "high",
    });

  // Sell units for the switcher chip — lazily fetched per cart line and
  // cached; single-unit products never render any of this UI.
  const trackedUnits=!!(window.ezposDesktop?.advanced && window.ezposDesktop.tracking && (isSerial || isBatchLine));
  const { data: sellUnits } = useSellUnits(variantId, !isSerial || trackedUnits);
  const units = (sellUnits?.units ?? []).filter(u=>!trackedUnits ||
    (Number.isSafeInteger(u.conversionFactor) && u.conversionFactor>0 && (!isSerial || u.conversionFactor<=100)));
  const hasPackagingUnits = units.length > 1;
  const baseUnitLabel =
    sellUnits?.baseUnit?.abbreviation ?? sellUnits?.baseUnit?.name ?? null;
  const chipLabel =
    (isUomLine ? item.unitAbbreviation ?? item.unitName : null) ??
    (hasPackagingUnits ? baseUnitLabel : null);

  const handleSwitchUnit = (unit: SellUnitOption) => {
    if (trackedUnits && isSerial && cartSerials.length % unit.conversionFactor !== 0) {
      toast.add({type:"error",description:"Select serials for complete packs of "+unit.conversionFactor+" pieces."});
      return;
    }
    const result = switchLineUnit(variantId, lineUnit, unit);
    if (!result.ok) {
      if (result.reason === "below-one-package") {
        // "Make this line that unit": the cashier picking Box on a sub-
        // package line means "sell a box" — re-ring THE SAME LINE as 1 of
        // the picked unit (no second line). A line discount / price
        // override belonged to the old unit's line and is cleared.
        // ORDER MATTERS: release THIS line's reservation FIRST — the pool
        // only holds free stock, not what the line already took (12 in
        // stock, 1 Pcs reserved: taking 12 before releasing 1 fails even
        // though the switch frees exactly enough). If the new unit still
        // doesn't fit, restore the old reservation and leave the line as is.
        returnVariantStock(variantId, quantity * conversionFactor);
        if (!tryTakeVariantStock(variantId, unit.conversionFactor)) {
          takeVariantStock(variantId, quantity * conversionFactor);
          showStockError();
          return;
        }
        replaceLineUnit(variantId, lineUnit, unit);
        toast.add({
          type: "info",
          description: t("pos:unitSwitchReset", {
            defaultValue: "Switched to {{unit}} — quantity reset to 1.",
            unit: unit.unitName,
          }),
        });
        return;
      }
      toast.add({
        type: "error",
        description: t("pos:unitSwitchFailed", {
          defaultValue: "Could not switch the unit.",
        }),
      });
      return;
    }
    // Keep the stock pool consistent: release the old base amount, reserve
    // the converted one (the floored remainder stays sellable).
    returnVariantStock(variantId, quantity * conversionFactor);
    takeVariantStock(variantId, result.convertedQuantity * unit.conversionFactor);
  };

  return (
    <Card data-testid="cart-line" className="overflow-hidden rounded-lg py-0 shadow-none">
      <CardContent className="gap-1.5 px-2 py-1.5">
        <div className={trackedUnits ? "flex flex-wrap items-center gap-2" : "flex flex-wrap items-center gap-2 sm:flex-nowrap"}>
          <div className="size-9 shrink-0 overflow-hidden rounded-md bg-muted/40">
            <ProductImage src={item.variants[0]?.imageUrl??item.imageUrl ?? null} alt={item.name} />
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate font-medium" title={item.name}>{item.name}</span>
            <span className="text-xs text-muted-foreground">
              {unitPrice.toFixed(2)} × {quantity}
              {isUomLine && item.unitAbbreviation ? ` ${item.unitAbbreviation}` : ""}{" "}
              ={" "}
              <span className="font-semibold text-foreground">
                {line.discountAmount > 0 && <s className="mr-1 font-normal">{line.base.toFixed(2)}</s>}
                {line.total.toFixed(2)}
              </span>
              {isUomLine && (
                <span className="ml-1.5 text-xs">
                  = {money(quantity * conversionFactor)}
                  {baseUnitLabel ? ` ${baseUnitLabel}` : ""}
                </span>
              )}
            </span>

            <div className="flex flex-wrap items-center gap-1 empty:hidden">
              {(isUomLine || hasPackagingUnits) && (!isSerial || trackedUnits) && (
                <UnitSwitcher
                  units={units}
                  currentUomConversionId={lineUnit}
                  currentLabel={chipLabel}
                  onSwitch={handleSwitchUnit}
                />
              )}

              {quotedPrice?.source && <span className="text-xs text-muted-foreground">{quotedPrice.source.name}</span>}
            </div>
          </div>
          {!window.ezposDesktop && (
            <Button type="button" size="icon-sm" variant={pricingOpen ? "secondary" : "ghost"}
              aria-label={t("pos:linePricing", { name: item.name })}
              title={t("pos:linePricing", { name: item.name })}
              aria-expanded={pricingOpen} onClick={() => setPricingOpen(!pricingOpen)}>
              <Ellipsis />
            </Button>
          )}

          {isSerial ? (
            <>
              <SerialPickerDialog
                serialDialogOpen={isSerialOpen}
                setSerialDialogOpen={setIsSerialOpen}
                variantId={variantId}
                selected={cartSerials}
                onConfirm={(serials) => {
                  if (isUomLine && serials.length % conversionFactor !== 0) {
                    toast.add({type:"error",description:"Select complete packs of "+conversionFactor+" serials."});
                    return false;
                  }
                  if (
                    !addSerialItem(
                      { ...item, name: item.name },
                      variantId,
                      serials,
                    )
                  ) {
                    showStockError();
                    return false;
                  }
                  toast.add({
                    description: t("pos:serialAdded", {
                      defaultValue: "{{name}} added to cart!",
                      name: item.name,
                    }),
                  });
                  return true;
                }}
              />
              <div className={`ml-auto flex w-full items-center justify-end gap-2 ${trackedUnits ? "" : "sm:w-auto"}`}>
                <Button
                  type="button"
                  onClick={() => {
                    setIsSerialOpen(true);
                  }}
                >
                  {" "}
                  {t("pos:serialsCount", {
                    defaultValue: "Serials ({{count}})",
                    count: item.serialNumbers?.length ?? 0,
                  })}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("pos:removeItem", { defaultValue: "Remove item" })}
                  onClick={() => {
                    returnVariantStock(variantId, quantity * conversionFactor);
                    removeCartItem(variantId, lineUnit);
                  }}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 />
                </Button>
              </div>
            </>
          ) : (
            <>
              {isBatchLine && (
                <BatchPickerDialog
                  dialogOpen={isBatchOpen}
                  setDialogOpen={setIsBatchOpen}
                  variantId={variantId}
                  selectedBatchId={item.batchId ?? null}
                  allowOffer={item.uomConversionId == null}
                  onConfirm={(batch) => {
                    setLineBatch(variantId, batch, item.uomConversionId ?? null);
                    if (batch) {
                      toast.add({
                        description: t("pos:batchSelected", {
                          defaultValue: "{{name}} ← batch {{batch}}",
                          name: item.name,
                          batch: batch.batchNumber,
                        }),
                      });
                    }
                  }}
                />
              )}
              <div
                className={`ml-auto flex w-full items-center justify-end gap-1 ${trackedUnits ? "" : "sm:w-auto"} ${
                  isBatchLine ? "flex-wrap" : ""
                }`}
              >
                {isBatchLine && (
                  <Button
                    type="button"
                    variant={item.batchId ? "default" : "outline"}
                    onClick={() => {
                      setIsBatchOpen(true);
                    }}
                  >
                    {item.markdownId ? "Offer · " : ""}{t("pos:batchLabel", {
                      defaultValue: "Batch: {{batch}}",
                      batch: item.batchNumber ?? (window.ezposDesktop ? "Choose batch" : "FEFO"),
                    })}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("pos:decreaseQuantity", {
                    defaultValue: "Decrease quantity",
                  })}
                  disabled={!isWeightLine && quantity <= 1}
                  onClick={() => {
                    // Weight lines: −1 kg with exact pool adjustment; below the
                    // minimum weight the line comes off the cart entirely.
                    if (isWeightLine) {
                      const next =
                        Math.round((quantity - 1) * 1000) / 1000;
                      if (next < 0.001) {
                        returnVariantStock(variantId, quantity * conversionFactor);
                        removeCartItem(variantId, lineUnit);
                      } else {
                        returnVariantStock(
                          variantId,
                          (quantity - next) * conversionFactor,
                        );
                        addCustomCartQuantity(variantId, next, lineUnit);
                      }
                      return;
                    }
                    // Steps in ENTERED units (±1 box); the pool moves in base.
                    returnVariantStock(variantId, conversionFactor);
                    removeCartQuantity(variantId, lineUnit);
                  }}
                >
                  <Minus />
                </Button>

                <CartQuantityInput
                  itemId={variantId}
                  uomConversionId={lineUnit}
                  quantity={quantity}
                  allowDecimals={isWeightLine}
                  addCustomCartQuantity={(id, newQty) => {
                    const deltaBase = (newQty - quantity) * conversionFactor;
                    if (deltaBase > 0) {
                      if (!tryTakeVariantStock(variantId, deltaBase)) {
                        showStockError();
                        return;
                      }
                    } else if (deltaBase < 0) {
                      returnVariantStock(variantId, -deltaBase);
                    }
                    addCustomCartQuantity(id, newQty, lineUnit);
                  }}
                />

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("pos:increaseQuantity", {
                    defaultValue: "Increase quantity",
                  })}
                  disabled={availableStock < conversionFactor}
                  onClick={() => {
                    if (!tryTakeVariantStock(variantId, conversionFactor)) {
                      showStockError();
                      return;
                    }
                    addCartQuantity(variantId, lineUnit);
                  }}
                >
                  <Plus />
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("pos:removeItem", { defaultValue: "Remove item" })}
                  onClick={() => {
                    returnVariantStock(variantId, quantity * conversionFactor);
                    removeCartItem(variantId, lineUnit);
                  }}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 />
                </Button>
              </div>
            </>
          )}
        </div>
        {(pricingOpen || window.ezposDesktop) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-1.5 empty:hidden">
            {(!window.ezposDesktop || (window.ezposDesktop.pricing && hasPermission("pos.apply_discount"))) && (
              <CartItemDiscount variantId={variantId} discount={item.discount}
                lineBase={line.base} lineTotal={line.total} hasDiscount={line.discountAmount > 0}
                addDiscount={(id, value, type) => addDiscount(id, value, type, lineUnit)} />
            )}
            <PriceOverrideDialog item={item} variantId={variantId} lineUnit={lineUnit} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------- totals + action buttons ----------
// `totals` comes from PosPage (which owns the single useCartTotals instance
// shared with the customer-facing display push).
export function CartCalculation({
  stockBlocked = false,
  form,
  isPaymentDialogOpen,
  setIsPaymentDialogOpen,
  totals,
  onMorePayments,
  onVerifiedCard,
  onVerifiedBanglaQr,
}: ShowCustomerInfoProps & {
  stockBlocked?: boolean;
  totals: CartTotalsView;
  onMorePayments?: (() => void) | undefined;
  onVerifiedCard?: (() => void) | undefined;
  onVerifiedBanglaQr?: (() => void) | undefined;
}) {
  // Quotation button gates on cart emptiness — the selector was missing, so
  // any user with quotations.create hit a ReferenceError on render.
  const cart = useCartStore((state) => state.cart);
  const [discountSignal, setDiscountSignal] = useState(0);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const { hasPermission } = usePermissions();
  const { t } = useTranslation();
  const desktop = !!window.ezposDesktop;
  const quoteShown = !desktop && hasPermission("quotations.create") && !cart.some((item) => item.markdownId);
  const actionWidth = desktop ? "col-span-6" : quoteShown ? "col-span-3" : "col-span-4";
  // Phase 3 hotkey: F4 opens the discount dialog.
  useHotkeyAction("discount", () => setDiscountSignal((n) => n + 1));

  return (
    <div className="space-y-1.5">
      <CartTextModal totals={totals} />
      {totals.offerError && <p role="alert" className="text-sm text-destructive">{totals.offerError} Select the batch again to change its price.</p>}
      {/* The installed register cannot access held sales or quotation routes. */}
      <div className="grid grid-cols-12 gap-1 py-1">
        <div className={actionWidth}>
          <ClearCartDialog />
        </div>
        {!desktop && <div className={actionWidth}>
          <HoldDropdownMenu restorePricing={pricing=>{
            form.setValue("discount",pricing.discount ?? null);
            form.setValue("couponCode",pricing.couponCode);
          }}/>
        </div>}
        <div className={actionWidth}>
          {/* discount is applied on the amount after item discounts */}
          {(!desktop || (window.ezposDesktop?.pricing && hasPermission("pos.apply_discount"))) &&
            <DiscountModal form={form} subTotal={totals.itemsTotal} openSignal={discountSignal} />}
        </div>
        {quoteShown && (
          <div className="col-span-3">
            {/* E1-002: capture the cart as a quotation draft */}
            <SaveQuotationDialog open={quoteOpen} onOpenChange={setQuoteOpen} totals={totals} />
            <Button
              type="button"
              variant="outline"
              className="h-8 w-full text-xs"
              disabled={cart.length === 0}
              onClick={() => setQuoteOpen(true)}
            >
              {t("pos:saveAsQuotation", { defaultValue: "Save as quotation" })}
            </Button>
          </div>
        )}
        {desktop ? (
          <CartAdjustments form={form} showCoupon={!!window.ezposDesktop?.pricing} hasItems={cart.length > 0} />
        ) : (
          <details className="group col-span-12">
            <summary className="flex cursor-pointer list-none items-center justify-between py-1 text-xs font-medium">
              {t("pos:couponAndCharges")}
              <ChevronDown aria-hidden className="size-4 group-open:rotate-180" />
            </summary>
            <div className="grid grid-cols-2 items-center gap-2 pb-1 [&>div]:col-span-1">
              <CartAdjustments form={form} showCoupon hasItems={cart.length > 0} />
            </div>
          </details>
        )}
        {totals.componentShortage && (
          <div className="col-span-12 flex items-center gap-2 rounded-md border border-amber-500 bg-amber-50 p-2 text-sm text-amber-950">
            <p role="alert" className="min-w-0 break-words">{totals.componentShortage}</p>
            <Button type="button" variant="outline" size="sm" onClick={totals.retryQuote}>
              {t("pos:recheckStock", { defaultValue: "Recheck stock" })}
            </Button>
          </div>
        )}
        <fieldset disabled={stockBlocked || !!totals.componentShortage} className="col-span-12 min-w-0">
          {/* payment charges the authoritative quote total — it already
              includes the coupon discount and the inclusive/exclusive tax
              split; deriving it from afterDiscount + vat double-counts */}
          <PaymentModal
            isPaymentDialogOpen={isPaymentDialogOpen}
            setIsPaymentDialogOpen={setIsPaymentDialogOpen}
            form={form}
            finalTotal={totals.finalTotal}
            quotePending={totals.quotePending}
            deliveryFee={totals.deliveryFee}
            cachedDeliveryFee={totals.cachedDeliveryFee}
            deliveryQuoteError={totals.deliveryQuoteError}
            retryDeliveryQuote={totals.retryDeliveryQuote}
            onMorePayments={onMorePayments}
            onVerifiedCard={onVerifiedCard}
            onVerifiedBanglaQr={onVerifiedBanglaQr}
          />
        </fieldset>
      </div>
    </div>
  );
}

function CartTextModal({
  totals,
}: {
  totals: CartTotalsView;
}) {
  const { t } = useTranslation();
  const cart = useCartStore((state) => state.cart);
  const totalItemsCount = cart.length;
  const totalQuantityCount = cart.reduce(
    (total, item) => total + (Number(item.quantity) || 0),
    0,
  );

  return (
    <>
      <div className="max-h-[18dvh] overflow-y-auto">
      <div className="flex justify-between border-b pb-1 text-sm text-muted-foreground">
        <span>
          {totalItemsCount === 1
            ? t("pos:lineItemOne", { defaultValue: "1 line item" })
            : t("pos:lineItemsCount", {
                defaultValue: "{{count}} line items",
                count: totalItemsCount,
              })}
        </span>
        {/* Neutral label: mixed Box/Pcs lines make "units" ambiguous. */}
        <span>
          {t("pos:qtyLabel", { defaultValue: "Qty:" })} {totalQuantityCount}
        </span>
      </div>
      <div className="flex justify-between py-1 text-sm">
        <span>{t("common:subtotal", { defaultValue: "Subtotal" })}</span>
        <span>{tk(totals.itemsBase)}</span>
      </div>
      {totals.deliveryFee !== undefined && (
        <div className="flex justify-between py-1 text-sm">
          <span>{t("payment:delivery.fee")}</span>
          <span>{tk(totals.deliveryFee)}</span>
        </div>
      )}
      {totals.itemDiscount > 0 && (
        <div className="flex justify-between py-1 text-sm text-success">
          <span>{t("pos:itemDiscounts", { defaultValue: "Item discounts" })}</span>
          <span>-{tk(totals.itemDiscount)}</span>
        </div>
      )}
      {totals.cartDiscountAmount > 0 && (
        <div className="flex justify-between py-1 text-sm text-success">
          <span>{t("common:discount", { defaultValue: "Discount" })}</span>
          <span>-{tk(totals.cartDiscountAmount)}</span>
        </div>
      )}
      {"group" in totals && totals.group && totals.group.discountAmount > 0 && (
        <div className="flex justify-between py-1 text-sm text-success">
          <span>
            {t("pos:groupPricing", {
              defaultValue: "{{name}} pricing",
              name: totals.group.name,
            })}
          </span>
          <span>-{tk(totals.group.discountAmount)}</span>
        </div>
      )}
      {"promotions" in totals && totals.promotions && totals.promotions.total > 0 && (
        <div className="flex justify-between py-1.5 text-sm text-success">
          <span>
            {totals.promotions.applied.length === 1
              ? totals.promotions.applied[0]!.name
              : t("pos:promotionsCount", {
                  defaultValue: "{{count}} promotions",
                  count: totals.promotions.applied.length,
                })}
          </span>
          <span>-{tk(totals.promotions.total)}</span>
        </div>
      )}
      {"nearMisses" in totals && totals.nearMisses && totals.nearMisses.length > 0 && (
        <div className="grid gap-0.5 py-1">
          {totals.nearMisses.slice(0, 3).map((offer) => (
            <div key={offer.id} className="flex items-center justify-between gap-2 text-xs text-warning">
              <span className="font-medium">{offer.name}</span>
              <span className="flex items-center gap-1.5">
                <span>{offer.reason}</span>
                <BundleCompleteButton promotionId={offer.id} />
              </span>
            </div>
          ))}
        </div>
      )}
      {"coupon" in totals && totals.coupon && (
        <div className="flex justify-between py-1.5 text-sm text-success">
          <span>
            {t("pos:couponLabel", {
              defaultValue: "Coupon {{code}}",
              code: totals.coupon.code,
            })}
          </span>
          <span>-{tk(totals.coupon.discountAmount)}</span>
        </div>
      )}
      {"couponError" in totals && totals.couponError && (
        <div className="py-1 text-xs text-destructive">{totals.couponError}</div>
      )}
      {totals.marginProtection?.maxAdditionalCartDiscount != null && (
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{t("pos:safeAdditionalDiscount", { defaultValue: "Safe additional cart discount" })}</span>
          <span>{tk(totals.marginProtection.maxAdditionalCartDiscount)}</span>
        </div>
      )}
      {!totals.componentShortage && totals.marginProtection?.stockCostVerified === false && (
        <p className="text-xs text-warning">
          {t("pos:stockCostUnverified", { defaultValue: "The selected stock cost could not be verified yet." })}
        </p>
      )}
      {"warnings" in totals && totals.warnings && totals.warnings.length > 0 && (
        <div role="status" className="space-y-1.5 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-warning">
          {totals.warnings.map((w, i) => {
            const label = cart.find((item) => item.variants[0]?.id === w.variantId)?.name;
            return (
              <div key={`${w.variantId}-${i}`}>
                {label && <strong>{label} · </strong>}{w.message}
                {w.grossProfit !== undefined && (
                  <p>{t("pos:lineGrossProfit", { defaultValue: "Line gross profit {{amount}}", amount: tk(w.grossProfit) })}</p>
                )}
              </div>
            );
          })}
          <BelowMinimumReasonInput />
        </div>
      )}
      {totals.vat > 0 && (
        <div className="flex justify-between py-1 text-sm">
          <span>
            {"usesTaxRules" in totals && totals.usesTaxRules
              ? t("pos:vatProductRules", {
                  defaultValue: "VAT / Tax (product rules)",
                })
              : t("pos:vatPercent", {
                  defaultValue: "VAT: {{percent}}%",
                  percent: totals.vatPercent,
                })}
          </span>
          <span>{tk(totals.vat)}</span>
        </div>
      )}
      {/* P3 Phase 1 (F1): named sale-level charges (post-VAT additive). */}
      {(totals.charges ?? []).map((charge, i) => (
        <div
          key={`${charge.label}-${i}`}
          className="flex justify-between py-1 text-sm"
        >
          <span className="truncate pr-2">{charge.label}</span>
          <span className="tabular-nums">{tk(Number(charge.amount) || 0)}</span>
        </div>
      ))}
      </div>
      <div className="flex items-center justify-between border-t pt-1 font-semibold">
        <span>{t("pos:totalDue", { defaultValue: "Total due" })}</span>
        <span className="text-base tracking-tight tabular-nums">
          {tk(totals.finalTotal)}
        </span>
      </div>
    </>
  );
}

// ---------- per-line price override (Phase 6) ----------
function PriceOverrideDialog({
  item,
  variantId,
  lineUnit,
}: {
  item: CartItem;
  variantId: number;
  lineUnit: number | null;
}) {
  const { hasPermission } = usePermissions();
  const { t } = useTranslation();
  const setOverride = useCartStore((s) => s.setLinePriceOverride);
  const current = item.priceOverride ?? null;
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState(current ? String(current.unitPrice) : "");
  const [reason, setReason] = useState(current?.reason ?? "");
  const [clearance, setClearance] = useState(current?.clearance ?? false);

  useEffect(() => {
    setPrice(current ? String(current.unitPrice) : "");
    setReason(current?.reason ?? "");
    setClearance(current?.clearance ?? false);
  }, [current?.unitPrice, current?.reason, current?.clearance, open]);

  if (!hasPermission("pricing.price_override")) return null;

  const commit = () => {
    const value = Number(price);
    if(window.ezposDesktop && (!reason.trim() || !/^\d{1,8}(\.\d{1,2})?$/.test(price.trim()) || value<=0)){
      toast.add({type:"error",description:"Enter a positive price and a reason."});
      return;
    }
    if (!Number.isFinite(value) || value < 0) {
      toast.add({
        type: "error",
        description: t("pos:enterValidUnitPrice", {
          defaultValue: "Enter a valid unit price.",
        }),
      });
      return;
    }
    setOverride(variantId, lineUnit, {
      unitPrice: Math.round(value * 100) / 100,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(clearance ? { clearance: true } : {}),
    });
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button type="button" variant="outline" size="sm" className="h-7 w-fit px-2 text-xs">
            {current
              ? t("pos:priceSet", {
                  defaultValue: "Price set ৳{{price}}",
                  price: current.unitPrice.toFixed(2),
                })
              : t("pos:overridePrice", { defaultValue: "Override price" })}
          </Button>
        }
      />
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t("pos:overrideTitle", { defaultValue: "Override line price" })}
          </DialogTitle>
          <DialogDescription>
            {t("pos:overrideDescription", {
              defaultValue:
                "Charges this line at your price — the product's selling price is not changed. The server re-checks your permission and the minimum price floors.",
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor={`override-price-${variantId}`}>
              {t("pos:unitPriceLabel", { defaultValue: "Unit price" })}
              {window.ezposDesktop && lineUnit && <> / {item.unitAbbreviation || item.unitName || "pack"} × {item.conversionFactor}</>}
            </Label>
            <Input
              id={`override-price-${variantId}`}
              type="number"
              min="0"
              step="0.01"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`override-reason-${variantId}`}>
              {window.ezposDesktop ? "Reason for price change" : t("pos:reasonBelowMinimum", {
                defaultValue: "Reason (required when below the minimum)",
              })}
            </Label>
            <Input
              id={`override-reason-${variantId}`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t("pos:reasonPlaceholder", {
                defaultValue: "e.g. damaged box, manager approved",
              })}
            />
          </div>
        </div>
        {!window.ezposDesktop && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={clearance} onChange={(event) => setClearance(event.target.checked)} />
          {t("pos:clearancePriceOverride", { defaultValue: "Inventory clearance price" })}
        </label>}
        <DialogFooter className="gap-2">
          {current && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setOverride(variantId, lineUnit, null);
                setOpen(false);
              }}
            >
              {t("pos:resetToListPrice", { defaultValue: "Reset to list price" })}
            </Button>
          )}
          <Button type="button" onClick={commit}>
            {t("common:apply", { defaultValue: "Apply" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------- below-minimum approval reason (Phase 6) ----------
function BelowMinimumReasonInput() {
  const { hasPermission } = usePermissions();
  const { t } = useTranslation();
  const canApprove = hasPermission("pricing.below_minimum_override");
  const reason = useCartStore((s) => s.belowMinimumReason);
  const setReason = useCartStore((s) => s.setBelowMinimumReason);
  if (!canApprove) {
    return (
      <p className="text-warning">
        {t("pos:managerApprovalRequired", {
          defaultValue:
            "A sale below the minimum needs a manager with below-minimum approval.",
        })}
      </p>
    );
  }
  return (
    <Input
      value={reason}
      onChange={(e) => setReason(e.target.value)}
      placeholder={t("pos:belowMinimumReasonPlaceholder", {
        defaultValue: "Reason for selling below the minimum (required)",
      })}
      className="h-8 text-xs"
    />
  );
}

// ---------- per-item discount ----------
type CartItemDiscountProps = {
  variantId: number;
  discount: CartItem["discount"]; // current value from the store
  lineBase: number; // price x qty, the max for a fixed discount
  lineTotal: number;
  hasDiscount: boolean;
  addDiscount: (id: number, value: number, type: DiscountType) => void;
};

export function CartItemDiscount({
  variantId,
  discount,
  lineBase,
  lineTotal,
  hasDiscount,
  addDiscount,
}: CartItemDiscountProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(discount ? String(discount.value) : "");
  const [type, setType] = useState<DiscountType>(
    discount?.type ?? "percentage",
  );

  // keep the input in sync with the store (clear cart, hold/restore, clamped values)
  useEffect(() => {
    setValue(discount ? String(discount.value) : "");
    if (discount) setType(discount.type);
  }, [discount?.value, discount?.type]);

  const commit = (nextValue: string, nextType: DiscountType) => {
    const raw = Number(nextValue);

    // empty / 0 / invalid -> remove the discount
    if (nextValue === "" || !Number.isFinite(raw) || raw <= 0) {
      setValue("");
      addDiscount(variantId, 0, nextType);
      return;
    }

    const max = nextType === "percentage" ? 100 : lineBase;
    const clamped = Math.min(raw, max);
    setValue(String(clamped));
    addDiscount(variantId, clamped, nextType);
  };

  return (
    <div className="flex items-center gap-1">
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => commit(value, type)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault(); // Enter must not submit the cart form
            commit(value, type);
          }
        }}
        className="h-7 w-16 text-xs"
        type="number"
        min={0}
        placeholder={
          type === "percentage"
            ? t("pos:percentOff", { defaultValue: "% off" })
            : t("pos:fixedOff", { defaultValue: "৳ off" })
        }
        aria-label={t("pos:itemDiscountAria", { defaultValue: "Item discount" })}
      />
      <Switch
        checked={type === "fixed"}
        onCheckedChange={(checked) => {
          const nextType: DiscountType = checked ? "fixed" : "percentage";
          setType(nextType);
          if (value) commit(value, nextType);
        }}
        id={`discount-mode-${variantId}`}
        aria-label={t("pos:fixedAmountDiscountAria", {
          defaultValue: "Fixed amount discount",
        })}
      />
      {hasDiscount && (
        <span className="text-xs font-medium text-green-600">
          = {tk(lineTotal)}
        </span>
      )}
    </div>
  );
}

// ---------- quantity input ----------
interface CartQuantityInputProps {
  itemId: number;
  /** Scopes the store readback to THIS unit line (null = base) — a product
   *  can have a Box line and a Pcs line with the same id. */
  uomConversionId?: number | null;
  quantity: number; // from the cart store
  /** Sold-by-weight lines accept fractional quantities (up to 3 decimals —
   *  grams); everything else stays integer whole units. */
  allowDecimals?: boolean;
  addCustomCartQuantity: (id: number, qty: number) => void;
}

export function CartQuantityInput({
  itemId,
  uomConversionId = null,
  quantity,
  allowDecimals = false,
  addCustomCartQuantity,
}: CartQuantityInputProps) {
  const { t } = useTranslation();
  const [inputValue, setInputValue] = useState(String(quantity));

  // changes from the +/- buttons or the product grid update the input
  useEffect(() => {
    setInputValue(String(quantity));
  }, [quantity]);

  const commitChange = (val: string) => {
    // Weight lines: keep up to 3 decimals (scale precision); empty, 0,
    // negative, sub-gram or invalid input falls back to the current quantity.
    if (allowDecimals) {
      const parsed = Number(val);
      const rounded =
        Number.isFinite(parsed) && parsed > 0
          ? Math.round(parsed * 1000) / 1000
          : 0;
      const newQty = rounded >= 0.001 ? rounded : quantity;

      if (newQty !== quantity) {
        addCustomCartQuantity(itemId, newQty);
      }
    } else {
      const parsed = Math.floor(Number(val));
      // empty, 0, negative or invalid -> go back to the current quantity
      const newQty = Number.isFinite(parsed) && parsed >= 1 ? parsed : quantity;

      if (newQty !== quantity) {
        addCustomCartQuantity(itemId, newQty);
      }
    }

    // Show what the store really holds (it may clamp to available stock).
    // Zustand updates synchronously, so this reads the new value — matched
    // by (product, unit) so it can't sync to the other unit's line.
    const stored =
      useCartStore
        .getState()
        .cart.find(
          (i) =>
            i.id === itemId &&
            (i.uomConversionId ?? null) === uomConversionId,
        )?.quantity ?? quantity;
    setInputValue(String(stored));
  };

  return (
    <Input
      className="h-8 w-15 text-center"
      type="number"
      min={allowDecimals ? 0.001 : 1}
      step={allowDecimals ? 0.001 : 1}
      value={inputValue}
      aria-label={t("common:quantity", { defaultValue: "Quantity" })}
      onChange={(e) => setInputValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => commitChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitChange(e.currentTarget.value);
          e.currentTarget.blur();
        }
      }}
    />
  );
}
