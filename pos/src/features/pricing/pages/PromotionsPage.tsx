import { useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { useState } from "react";
import { Megaphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { EmptyState } from "@/components/common/EmptyState";
import { ConfirmDeleteDialog } from "@/components/common/ConfirmDeleteDialog";
import { formatCurrency } from "@/lib/format";
import { usePermissions } from "@/hooks/usePermissions";
import { toast } from "@/components/ui/toast";
import axios from "@/api/axios";
import { extractApiError } from "../components/RuleDialog";
import { PromotionProfitabilityDialog } from "../components/PromotionProfitabilityDialog";
import {
  buildBundleRule,
  bundleComponentPayload,
  bundleNormalTotalOf,
  validateBundleForm,
} from "../bundleForm";
import { useProductsQuery } from "@/features/products/hooks/useProducts";
import {
  useCampaigns,
  useCreatePromotion,
  useDeletePromotion,
  usePromotions,
  useUpdatePromotion,
} from "../hooks/usePricing";
import type { Promotion } from "../pricing.types";

/**
 * Auto-applied promotions (Phase 5): store configuration that discounts by
 * itself at checkout — stacking with the group layer and coupons is decided
 * per promotion, and the backend re-verifies every rule server-side.
 */
export function PromotionsPage() {
  const [params] = useSearchParams();
  const locations = useSessionStore((state) => state.locations);
  const businessId = useSessionStore((state) => state.businessId);
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const draftVariantId = Number(params.get("clearanceVariant"));
  const draftLocationId = Number(params.get("locationId"));
  const draftDiscount = Number(params.get("discountPercent"));
  const { hasPermission } = usePermissions();
  // H3-1: the buy_x_get_y pickers need the product catalog.
  const products = useProductsQuery().data ?? [];
  const canManage = hasPermission("promotions.manage");
  const promotionsQuery = usePromotions();
  const campaignsQuery = useCampaigns();
  const campaigns = campaignsQuery.data ?? [];
  const createPromotion = useCreatePromotion();
  const updatePromotion = useUpdatePromotion();
  const deletePromotion = useDeletePromotion();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Promotion | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Promotion | null>(null);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"whole" | "category" | "product" | "variant">("whole");
  const [scopeId, setScopeId] = useState("");
  const [discountType, setDiscountType] = useState<"percentage" | "fixed">("percentage");
  const [discountValue, setDiscountValue] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [minOrderValue, setMinOrderValue] = useState("");
  const [minQuantity, setMinQuantity] = useState("");
  const [maxDiscountAmount, setMaxDiscountAmount] = useState("");
  const [stackGroup, setStackGroup] = useState(false);
  const [stackCoupons, setStackCoupons] = useState(false);
  // ---- Phase 3 (Feature 8) ----
  const [promoKind, setPromoKind] = useState<
    "discount" | "bogo" | "buy_x_get_y" | "mix_match" | "quantity_tier" | "bundle" | "spend_get"
  >("discount");
  const [ruleBuyQty, setRuleBuyQty] = useState("1");
  const [ruleGetQty, setRuleGetQty] = useState("1");
  // H3-1: buy_x_get_y needs concrete buy/get targets — the kind used to be
  // offered with NO rule inputs, so the engine silently skipped it forever.
  const [ruleBuyProductId, setRuleBuyProductId] = useState("");
  const [ruleGetProductId, setRuleGetProductId] = useState("");
  const [ruleComboSize, setRuleComboSize] = useState("2");
  const [ruleDiscountPercent, setRuleDiscountPercent] = useState("20");
  const [ruleTierMinQty, setRuleTierMinQty] = useState("3");
  const [ruleTierPercent, setRuleTierPercent] = useState("10");
  // ---- Bundle & Combo Phase 3: reward pricing + spend-qualified rewards ----
  const [ruleRewardMode, setRuleRewardMode] = useState<"free" | "percent" | "price">("free");
  const [ruleRewardPrice, setRuleRewardPrice] = useState("");
  const [ruleSpendAmount, setRuleSpendAmount] = useState("");
  // ---- Bundle & Combo Phase 1: fixed bundles ----
  const [bundleComponents, setBundleComponents] = useState<
    { variantId: string; quantity: string }[]
  >([]);
  const [bundlePriceMode, setBundlePriceMode] = useState<"price" | "percent">("price");
  const [bundlePriceValue, setBundlePriceValue] = useState("");
  const [bundlePercentValue, setBundlePercentValue] = useState("10");
  const [bundleMaxApps, setBundleMaxApps] = useState("");
  const [flashDays, setFlashDays] = useState<number[]>([]);
  const [flashStart, setFlashStart] = useState("");
  const [flashEnd, setFlashEnd] = useState("");
  const [usageLimit, setUsageLimit] = useState("");
  const [perCustomerLimit, setPerCustomerLimit] = useState("");
  const [priority, setPriority] = useState("0");
  const [locationId, setLocationId] = useState("");
  const [campaignId, setCampaignId] = useState("");
  const [isActive, setIsActive] = useState(true);

  async function openCreate() {
    setEditing(null);
    resetForm();
    setDialogOpen(true);
  }

  function openEdit(promo: Promotion) {
    setLocationId(String(promo.locationId ?? ""));
    setEditing(promo);
    setName(promo.name);
    setScope(
      promo.variantId != null
        ? "variant"
        : promo.productId != null
          ? "product"
          : promo.categoryId != null
            ? "category"
            : "whole",
    );
    setScopeId(
      String(promo.variantId ?? promo.productId ?? promo.categoryId ?? ""),
    );
    setDiscountType(promo.discountType);
    setDiscountValue(String(promo.discountValue));
    setStartsAt(promo.startsAt ? promo.startsAt.slice(0, 10) : "");
    setEndsAt(promo.endsAt ? promo.endsAt.slice(0, 10) : "");
    setMinOrderValue(promo.minOrderValue ? String(promo.minOrderValue) : "");
    setMinQuantity(promo.minQuantity != null ? String(promo.minQuantity) : "");
    setMaxDiscountAmount(
      promo.maxDiscountAmount != null ? String(promo.maxDiscountAmount) : "",
    );
    setStackGroup(promo.canStackWithGroupDiscount);
    setStackCoupons(promo.canStackWithCoupons);
    setIsActive(promo.isActive);
    // Phase 3 state must round-trip on edit — save() always emits these
    // fields, and the backend merges them over the row (H1-01: an edit used
    // to convert every BOGO/mix-match/tier promotion into a plain discount
    // with priority 0).
    setPromoKind(promo.promoKind);
    const rule = (promo.rule ?? {}) as Record<string, unknown>;
    setRuleBuyQty(String(rule.buyQty ?? 1));
    setRuleGetQty(String(rule.getQty ?? 1));
    setRuleBuyProductId(rule.buyProductId != null ? String(rule.buyProductId) : "");
    setRuleGetProductId(rule.getProductId != null ? String(rule.getProductId) : "");
    setRuleComboSize(String(rule.comboSize ?? 2));
    setRuleDiscountPercent(String(rule.discountPercent ?? 20));
    const tier = Array.isArray(rule.tiers)
      ? (rule.tiers[0] as Record<string, unknown> | undefined)
      : undefined;
    setRuleTierMinQty(String(tier?.minQty ?? 3));
    setRuleTierPercent(String(tier?.discountPercent ?? 10));
    // Phase 3 reward pricing round-trip (buy_x_get_y + spend_get).
    if (rule.getPrice != null) {
      setRuleRewardMode("price");
      setRuleRewardPrice(String(rule.getPrice));
    } else if (rule.getDiscountPercent != null) {
      setRuleRewardMode("percent");
      setRuleRewardPrice("");
    } else {
      setRuleRewardMode("free");
      setRuleRewardPrice("");
    }
    setRuleSpendAmount(
      rule.spendAmount != null ? String(rule.spendAmount) : "",
    );
    if (promo.promoKind === "bundle") {
      setBundleComponents(
        promo.components.map((c) => ({
          variantId: String(c.variantId),
          quantity: String(c.quantity),
        })),
      );
      if (rule.bundlePrice != null) {
        setBundlePriceMode("price");
        setBundlePriceValue(String(rule.bundlePrice));
        setBundlePercentValue("10");
      } else {
        setBundlePriceMode("percent");
        setBundlePriceValue("");
        setBundlePercentValue(String(rule.discountPercent ?? 10));
      }
      setBundleMaxApps(
        rule.maxApplications != null ? String(rule.maxApplications) : "",
      );
    } else {
      setBundleComponents([]);
      setBundlePriceMode("price");
      setBundlePriceValue("");
      setBundlePercentValue("10");
      setBundleMaxApps("");
    }
    setFlashDays(promo.daysOfWeek ?? []);
    setFlashStart(promo.startTime ?? "");
    setFlashEnd(promo.endTime ?? "");
    setUsageLimit(promo.usageLimit != null ? String(promo.usageLimit) : "");
    setPerCustomerLimit(
      promo.perCustomerLimit != null ? String(promo.perCustomerLimit) : "",
    );
    setPriority(String(promo.priority ?? 0));
    setCampaignId(promo.campaignId != null ? String(promo.campaignId) : "");
    setDialogOpen(true);
  }

  function resetForm() {
    setName("");
    setLocationId("");
    setScope("whole");
    setScopeId("");
    setDiscountType("percentage");
    setDiscountValue("");
    setStartsAt("");
    setEndsAt("");
    setMinOrderValue("");
    setMinQuantity("");
    setMaxDiscountAmount("");
    setStackGroup(false);
    setStackCoupons(false);
    setIsActive(true);
    setPromoKind("discount");
    setRuleBuyQty("1");
    setRuleGetQty("1");
    setRuleComboSize("2");
    setRuleDiscountPercent("20");
    setRuleTierMinQty("3");
    setRuleTierPercent("10");
    setRuleRewardMode("free");
    setRuleRewardPrice("");
    setRuleSpendAmount("");
    setBundleComponents([]);
    setBundlePriceMode("price");
    setBundlePriceValue("");
    setBundlePercentValue("10");
    setBundleMaxApps("");
    setFlashDays([]);
    setFlashStart("");
    setFlashEnd("");
    setUsageLimit("");
    setPerCustomerLimit("");
    setPriority("0");
    setCampaignId("");
  }

  async function save() {
    const isBundle = promoKind === "bundle";
    // Rule-target kinds price themselves in `rule` (backend normalizes too).
    const isRewardTargetKind = isBundle || promoKind === "spend_get";
    if (!name.trim() || (!isRewardTargetKind && discountValue === "")) {
      toast.add({
        type: "error",
        description: "Name and discount value are required.",
        priority: "high",
      });
      return;
    }
    // H3-1: an incomplete buy_x_get_y rule would be saved and then silently
    // skipped by the engine forever — refuse at the door.
    if (
      promoKind === "buy_x_get_y" &&
      (ruleBuyProductId === "" || ruleGetProductId === "")
    ) {
      toast.add({
        type: "error",
        description:
          "Buy X get Y needs both a buy product and a free product.",
        priority: "high",
      });
      return;
    }
    if (promoKind === "buy_x_get_y" || promoKind === "spend_get") {
      const percent = Number(ruleDiscountPercent);
      if (ruleRewardMode === "percent" && !(percent > 0 && percent <= 100)) {
        toast.add({
          type: "error",
          description: "Reward percent must be between 1 and 100.",
          priority: "high",
        });
        return;
      }
      if (ruleRewardMode === "price" && !(Number(ruleRewardPrice) >= 0)) {
        toast.add({
          type: "error",
          description: "Reward price cannot be negative.",
          priority: "high",
        });
        return;
      }
    }
    if (
      promoKind === "spend_get" &&
      (!(Number(ruleSpendAmount) > 0) || ruleGetProductId === "")
    ) {
      toast.add({
        type: "error",
        description:
          "Spend-and-get needs a minimum spend amount and a reward product.",
        priority: "high",
      });
      return;
    }
    // Bundle & Combo Phase 1: the same refuse-at-the-door discipline for
    // bundles — components and price mode are validated before the POST.
    const bundlePayloadComponents = bundleComponentPayload(bundleComponents);
    if (isBundle) {
      const bundleError = validateBundleForm(
        bundleComponents,
        bundlePriceMode,
        bundlePriceValue,
        bundlePercentValue,
      );
      if (bundleError) {
        toast.add({ type: "error", description: bundleError, priority: "high" });
        return;
      }
    }
    const scopeIdNum = scopeId === "" ? null : Number(scopeId);
    if (!isBundle && scope !== "whole" && (scopeIdNum == null || !Number.isInteger(scopeIdNum) || scopeIdNum <= 0)) {
      toast.add({ type: "error", description: "Pick a valid scope target.", priority: "high" });
      return;
    }
    const payload = {
      name: name.trim(),
      // Rule-target kinds (bundle, spend_get) define everything in their
      // rule/components — scope fields stay empty.
      categoryId: !isRewardTargetKind && scope === "category" ? scopeIdNum : null,
      productId: !isRewardTargetKind && scope === "product" ? scopeIdNum : null,
      variantId: !isRewardTargetKind && scope === "variant" ? scopeIdNum : null,
      // The generic discount columns are vestigial for rule-target kinds;
      // the price lives in `rule` (backend normalizes them too).
      discountType: isRewardTargetKind ? ("fixed" as const) : discountType,
      discountValue: isRewardTargetKind ? 0 : Number(discountValue),
      // I3-6: date-only boundaries are interpreted on the BUSINESS calendar
      // by the backend — a browser-local midnight excluded late-evening
      // sales for staff in a different timezone than the business.
      startsAt: startsAt || null,
      endsAt: endsAt || null,
      minOrderValue: minOrderValue === "" ? 0 : Number(minOrderValue),
      minQuantity: minQuantity === "" ? null : Number(minQuantity),
      maxDiscountAmount: maxDiscountAmount === "" ? null : Number(maxDiscountAmount),
      canStackWithGroupDiscount: stackGroup,
      canStackWithCoupons: stackCoupons,
      promoKind,
      rule:
        isBundle
          ? buildBundleRule(bundlePriceMode, bundlePriceValue, bundlePercentValue, bundleMaxApps)
          : promoKind === "bogo"
          ? { buyQty: Number(ruleBuyQty) || 1, getQty: Number(ruleGetQty) || 1 }
          : promoKind === "buy_x_get_y"
            ? {
                buyQty: Number(ruleBuyQty) || 1,
                getQty: Number(ruleGetQty) || 1,
                ...(ruleBuyProductId !== ""
                  ? { buyProductId: Number(ruleBuyProductId) }
                  : {}),
                ...(ruleGetProductId !== ""
                  ? { getProductId: Number(ruleGetProductId) }
                  : {}),
                ...(ruleRewardMode === "percent"
                  ? { getDiscountPercent: Number(ruleDiscountPercent) }
                  : {}),
                ...(ruleRewardMode === "price"
                  ? { getPrice: Number(ruleRewardPrice) }
                  : {}),
              }
            : promoKind === "spend_get"
              ? {
                  spendAmount: Number(ruleSpendAmount),
                  getQty: Number(ruleGetQty) || 1,
                  ...(ruleGetProductId !== ""
                    ? { getProductId: Number(ruleGetProductId) }
                    : {}),
                  ...(ruleRewardMode === "percent"
                    ? { getDiscountPercent: Number(ruleDiscountPercent) }
                    : {}),
                  ...(ruleRewardMode === "price"
                    ? { getPrice: Number(ruleRewardPrice) }
                    : {}),
                  ...(bundleMaxApps !== "" && Number(bundleMaxApps) > 0
                    ? { maxApplications: Number(bundleMaxApps) }
                    : {}),
                }
            : promoKind === "mix_match"
            ? {
                comboSize: Number(ruleComboSize) || 2,
                discountPercent: Number(ruleDiscountPercent) || 0,
              }
            : promoKind === "quantity_tier"
              ? {
                  tiers: [
                    {
                      minQty: Number(ruleTierMinQty) || 3,
                      discountPercent: Number(ruleTierPercent) || 0,
                    },
                  ],
                }
              : null,
      ...(isBundle ? { components: bundlePayloadComponents } : {}),
      daysOfWeek: flashDays.length > 0 ? flashDays : null,
      startTime: flashStart === "" ? null : flashStart,
      endTime: flashEnd === "" ? null : flashEnd,
      usageLimit: usageLimit === "" ? null : Number(usageLimit),
      perCustomerLimit: perCustomerLimit === "" ? null : Number(perCustomerLimit),
      priority: Number(priority) || 0,
      locationId: locationId ? Number(locationId) : null,
      campaignId: campaignId === "" ? null : Number(campaignId),
      isActive,
    };
    try {
      if (editing) {
        await updatePromotion.mutateAsync({ id: editing.id, payload });
        toast.add({ type: "success", description: "Promotion updated." });
      } else {
        await createPromotion.mutateAsync(payload);
        toast.add({ type: "success", description: "Promotion created." });
      }
      setDialogOpen(false);
    } catch (err) {
      toast.add({
        type: "error",
        description: extractApiError(err, "Could not save the promotion."),
        priority: "high",
      });
    }
  }

  async function toggleActive(promo: Promotion) {
    try {
      await updatePromotion.mutateAsync({
        id: promo.id,
        payload: { isActive: !promo.isActive },
      });
    } catch (err) {
      toast.add({
        type: "error",
        description: extractApiError(err, "Could not update the promotion."),
        priority: "high",
      });
    }
  }

  const rows = promotionsQuery.data ?? [];

  // Bundle editor inputs: every catalog variant with a display label and a
  // price, so the savings preview can be computed client-side (display only —
  // the engine prices from live cart lines at sale time).
  const variantOptions = products.flatMap((product) =>
    (product.variants ?? [])
      .filter((v) => v.id != null)
      .map((v) => ({
        id: v.id as number,
        label: `${product.name}${v.sku ? ` — ${v.sku}` : ""} (${formatCurrency(Number(v.sellingPrice))})`,
        price: Number(v.sellingPrice),
      })),
  );
  const draftVariant = variantOptions.find((row) => row.id === draftVariantId);
  const draftLocation = locations.find((row) => row.id === draftLocationId && row.status === "active");

  function openClearance() {
    if (!draftVariant || !draftLocation) return;
    resetForm();
    setEditing(null);
    setName("Clearance");
    setScope("variant");
    setScopeId(String(draftVariant.id));
    setLocationId(String(draftLocation.id));
    if (draftDiscount > 0 && draftDiscount <= 100) setDiscountValue(draftDiscount.toFixed(2));
    setIsActive(false);
    setDialogOpen(true);
  }
  const variantPriceById = new Map(variantOptions.map((v) => [v.id, v.price]));
  const bundleNormalTotal = bundleNormalTotalOf(bundleComponents, variantPriceById);

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Promotions"
        description="Auto-applied at checkout — no code needed. Stacking order: group pricing → promotions → manual discounts → VAT. A promotion stacks with a customer-group discount or a coupon only when its stacking switches allow it."
        actions={
          (canManage || hasPermission("products.view_cost")) ? (
            <div className="flex flex-wrap gap-2">
              {hasPermission("products.view_cost") && <PromotionProfitabilityDialog
                key={`${businessId}-${activeLocationId}`} variants={variantOptions} />}
              {canManage && draftVariant && draftLocation && <Button variant="outline" onClick={openClearance}>Review clearance promotion</Button>}
              {canManage && <Button onClick={() => void openCreate()}>New promotion</Button>}
            </div>
          ) : undefined
        }
      />
      <Card>
        <CardContent>
          {promotionsQuery.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (
            <div className="overflow-hidden rounded-md border">
              <Table>
                <TableHeader className="bg-muted/50">
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Scope</TableHead>
                    <TableHead className="text-right">Discount</TableHead>
                    <TableHead>Window / minimums</TableHead>
                    <TableHead>Stacking</TableHead>
                    <TableHead>Status</TableHead>
                    {canManage && <TableHead className="text-right" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={canManage ? 7 : 6}>
                        <EmptyState
                          icon={Megaphone}
                          title="No promotions yet"
                          description="Create a promotion to discount baskets automatically at checkout."
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    rows.map((promo) => (
                      <TableRow key={promo.id}>
                        <TableCell className="font-medium">
                          {promo.name}
                          {promo.campaignName && (
                            <Badge variant="outline" className="ml-1.5 font-normal">
                              {promo.campaignName}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{promo.scopeLabel}
                          {promo.locationId != null && <span className="block text-xs">{locations.find((row) => row.id === promo.locationId)?.name ?? "Specific location"}</span>}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {promo.promoKind === "bundle" ? (
                            <>
                              {typeof promo.rule?.bundlePrice === "number"
                                ? `Bundle ${formatCurrency(promo.rule.bundlePrice)}`
                                : `${promo.rule?.discountPercent ?? 0}% off`}
                              <span className="ml-1 text-xs text-muted-foreground">
                                {promo.components.length} item
                                {promo.components.length === 1 ? "" : "s"}
                              </span>
                            </>
                          ) : promo.promoKind === "spend_get" ? (
                            <>
                              Spend {formatCurrency(Number(promo.rule?.spendAmount ?? 0))} →{" "}
                              {Number(promo.rule?.getQty ?? 1)}{" "}
                              {promo.rule?.getPrice != null
                                ? `@ ${formatCurrency(Number(promo.rule.getPrice))}`
                                : promo.rule?.getDiscountPercent != null
                                  ? `${promo.rule.getDiscountPercent}% off`
                                  : "free"}
                            </>
                          ) : promo.discountType === "percentage"
                            ? `${promo.discountValue}%`
                            : formatCurrency(promo.discountValue)}
                          {promo.maxDiscountAmount != null && (
                            <span className="ml-1 text-xs text-muted-foreground">
                              cap {formatCurrency(promo.maxDiscountAmount)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {promo.startsAt || promo.endsAt
                            ? `${promo.startsAt?.slice(0, 10) ?? "…"} → ${promo.endsAt?.slice(0, 10) ?? "…"}`
                            : "Always"}
                          {promo.minOrderValue > 0 && ` · min ${formatCurrency(promo.minOrderValue)}`}
                          {promo.minQuantity != null && ` · min qty ${promo.minQuantity}`}
                        </TableCell>
                        <TableCell className="text-xs">
                          {promo.canStackWithGroupDiscount && <Badge variant="outline" className="mr-1">+groups</Badge>}
                          {promo.canStackWithCoupons && <Badge variant="outline">+coupons</Badge>}
                          {!promo.canStackWithGroupDiscount && !promo.canStackWithCoupons && (
                            <span className="text-muted-foreground">solo</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {promo.isActive ? (
                            <StatusBadge tone="success">Active</StatusBadge>
                          ) : (
                            <StatusBadge tone="neutral">Inactive</StatusBadge>
                          )}
                        </TableCell>
                        {canManage && (
                          <TableCell className="text-right">
                            <div className="flex justify-end gap-1.5">
                              <Button variant="outline" size="sm" onClick={() => openEdit(promo)}>
                                Edit
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={updatePromotion.isPending}
                                onClick={() => void toggleActive(promo)}
                              >
                                {promo.isActive ? "Deactivate" : "Activate"}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={deletePromotion.isPending}
                                onClick={() => setDeleteTarget(promo)}
                              >
                                Delete
                              </Button>
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit promotion" : "New promotion"}</DialogTitle>
            <DialogDescription>
              Applies automatically at checkout when every condition matches.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="promo-name">Name</Label>
              <Input id="promo-name" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            {/* Scope + generic discount do not apply to bundles — the
                component list IS the scope and the price lives in the rule. */}
            {promoKind !== "bundle" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="promo-scope">Scope</Label>
                    <select
                      id="promo-scope"
                      className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                      value={scope}
                      onChange={(e) => {
                        setScope(e.target.value as typeof scope);
                        setScopeId("");
                      }}
                    >
                      <option value="whole">Whole business</option>
                      <option value="category">Category</option>
                      <option value="product">Product</option>
                      <option value="variant">Variant</option>
                    </select>
                  </div>
                  {scope !== "whole" && (
                    <div className="space-y-1.5">
                      <Label htmlFor="promo-scope-id">{scope} id</Label>
                      <Input
                        id="promo-scope-id"
                        type="number"
                        min="1"
                        value={scopeId}
                        onChange={(e) => setScopeId(e.target.value)}
                      />
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="promo-type">Discount type</Label>
                    <select
                      id="promo-type"
                      className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                      value={discountType}
                      onChange={(e) => setDiscountType(e.target.value as typeof discountType)}
                    >
                      <option value="percentage">Percentage</option>
                      <option value="fixed">Fixed amount</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="promo-value">Value {discountType === "percentage" ? "(%)" : "(৳)"}</Label>
                    <Input
                      id="promo-value"
                      type="number"
                      min="0"
                      step="0.01"
                      value={discountValue}
                      onChange={(e) => setDiscountValue(e.target.value)}
                    />
                  </div>
                </div>
              </>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="promo-start">Starts at</Label>
                <Input id="promo-start" type="date" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="promo-end">Ends at</Label>
                <Input id="promo-end" type="date" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="promo-min-order">Min order (৳)</Label>
                <Input id="promo-min-order" type="number" min="0" value={minOrderValue} onChange={(e) => setMinOrderValue(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="promo-min-qty">Min quantity</Label>
                <Input id="promo-min-qty" type="number" min="1" value={minQuantity} onChange={(e) => setMinQuantity(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="promo-max">Max discount (৳)</Label>
                <Input id="promo-max" type="number" min="0" value={maxDiscountAmount} onChange={(e) => setMaxDiscountAmount(e.target.value)} />
              </div>
            </div>
            <div className="flex items-center justify-between rounded-md border p-2">
              <span className="text-sm">Stacks with customer-group pricing</span>
              <Switch checked={stackGroup} onCheckedChange={setStackGroup} />
            </div>
            <div className="flex items-center justify-between rounded-md border p-2">
              <span className="text-sm">Stacks with coupons</span>
              <Switch checked={stackCoupons} onCheckedChange={setStackCoupons} />
            </div>
            <div className="flex items-center justify-between rounded-md border p-2">
              <span className="text-sm">Active</span>
              <Switch checked={isActive} onCheckedChange={setIsActive} />
            </div>

            {/* ---- Phase 3: promo kind + rule + windows + limits ---- */}
            <div className="grid gap-1.5">
              <span className="text-sm font-medium">Promotion type</span>
              <select
                className="rounded-md border bg-background p-2 text-sm"
                value={promoKind}
                onChange={(e) =>
                  setPromoKind(
                    e.target.value as
                      | "discount"
                      | "bogo"
                      | "buy_x_get_y"
                      | "mix_match"
                      | "quantity_tier"
                      | "bundle"
                      | "spend_get",
                  )
                }
              >
                <option value="discount">Percentage / fixed discount</option>
                <option value="bogo">BOGO (buy X get Y free, same item)</option>
                <option value="buy_x_get_y">Buy X get Y (across items)</option>
                <option value="mix_match">Mix &amp; match (N units, % off)</option>
                <option value="quantity_tier">Quantity tier discount</option>
                <option value="bundle">Fixed bundle (specific items, special price)</option>
                <option value="spend_get">Spend ৳X, get Y (free / discounted)</option>
              </select>
            </div>
            {promoKind === "bogo" ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Buy (qty)</span>
                  <Input type="number" min={1} value={ruleBuyQty} onChange={(e) => setRuleBuyQty(e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Get free (qty)</span>
                  <Input type="number" min={1} value={ruleGetQty} onChange={(e) => setRuleGetQty(e.target.value)} />
                </div>
              </div>
            ) : null}
            {promoKind === "buy_x_get_y" ? (
              <div className="grid gap-2">
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">
                      Buy X — product
                    </span>
                    <select
                      className="rounded-md border bg-background px-2 py-1.5 text-sm"
                      value={ruleBuyProductId}
                      onChange={(e) => setRuleBuyProductId(e.target.value)}
                    >
                      <option value="">Select product…</option>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">
                      Get Y free — product
                    </span>
                    <select
                      className="rounded-md border bg-background px-2 py-1.5 text-sm"
                      value={ruleGetProductId}
                      onChange={(e) => setRuleGetProductId(e.target.value)}
                    >
                      <option value="">Select product…</option>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Buy (qty)</span>
                    <Input type="number" min={1} value={ruleBuyQty} onChange={(e) => setRuleBuyQty(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Get (qty)</span>
                    <Input type="number" min={1} value={ruleGetQty} onChange={(e) => setRuleGetQty(e.target.value)} />
                  </div>
                </div>
                {/* Phase 3: reward pricing — free, percent off, or fixed price. */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Reward pricing</span>
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm"
                      value={ruleRewardMode}
                      onChange={(e) =>
                        setRuleRewardMode(e.target.value as typeof ruleRewardMode)
                      }
                    >
                      <option value="free">Free</option>
                      <option value="percent">Percent off</option>
                      <option value="price">Fixed price (৳)</option>
                    </select>
                  </div>
                  {ruleRewardMode === "percent" ? (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Reward %</span>
                      <Input type="number" min={1} max={100} value={ruleDiscountPercent} onChange={(e) => setRuleDiscountPercent(e.target.value)} />
                    </div>
                  ) : ruleRewardMode === "price" ? (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Reward price (৳)</span>
                      <Input type="number" min={0} step="0.01" value={ruleRewardPrice} onChange={(e) => setRuleRewardPrice(e.target.value)} />
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
            {promoKind === "spend_get" ? (
              <div className="grid gap-2 rounded-md border border-dashed p-2">
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Spend at least (৳)</span>
                    <Input type="number" min={0} step="0.01" value={ruleSpendAmount} onChange={(e) => setRuleSpendAmount(e.target.value)} />
                  </div>
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Get (qty)</span>
                    <Input type="number" min={1} value={ruleGetQty} onChange={(e) => setRuleGetQty(e.target.value)} />
                  </div>
                </div>
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Reward product</span>
                  <select
                    className="rounded-md border bg-background px-2 py-1.5 text-sm"
                    value={ruleGetProductId}
                    onChange={(e) => setRuleGetProductId(e.target.value)}
                  >
                    <option value="">Select product…</option>
                    {products.map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Reward pricing</span>
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm"
                      value={ruleRewardMode}
                      onChange={(e) =>
                        setRuleRewardMode(e.target.value as typeof ruleRewardMode)
                      }
                    >
                      <option value="free">Free</option>
                      <option value="percent">Percent off</option>
                      <option value="price">Fixed price (৳)</option>
                    </select>
                  </div>
                  {ruleRewardMode === "percent" ? (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Reward %</span>
                      <Input type="number" min={1} max={100} value={ruleDiscountPercent} onChange={(e) => setRuleDiscountPercent(e.target.value)} />
                    </div>
                  ) : ruleRewardMode === "price" ? (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Reward price (৳)</span>
                      <Input type="number" min={0} step="0.01" value={ruleRewardPrice} onChange={(e) => setRuleRewardPrice(e.target.value)} />
                    </div>
                  ) : null}
                </div>
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Max rewards per cart</span>
                  <Input
                    type="number"
                    min={1}
                    placeholder="∞"
                    className="w-32"
                    value={bundleMaxApps}
                    onChange={(e) => setBundleMaxApps(e.target.value)}
                  />
                </div>
              </div>
            ) : null}
            {promoKind === "mix_match" ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Combo size (units)</span>
                  <Input type="number" min={2} value={ruleComboSize} onChange={(e) => setRuleComboSize(e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Discount %</span>
                  <Input type="number" min={1} max={100} value={ruleDiscountPercent} onChange={(e) => setRuleDiscountPercent(e.target.value)} />
                </div>
              </div>
            ) : null}
            {promoKind === "quantity_tier" ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Min quantity</span>
                  <Input type="number" min={2} value={ruleTierMinQty} onChange={(e) => setRuleTierMinQty(e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <span className="text-xs text-muted-foreground">Discount %</span>
                  <Input type="number" min={1} max={100} value={ruleTierPercent} onChange={(e) => setRuleTierPercent(e.target.value)} />
                </div>
              </div>
            ) : null}
            {promoKind === "bundle" ? (
              <div className="grid gap-2 rounded-md border border-dashed p-2">
                <span className="text-xs font-medium text-muted-foreground">
                  Bundle components — the customer buys exactly these; stock,
                  batches and serials follow each item as usual
                </span>
                {bundleComponents.map((comp, idx) => (
                  <div key={idx} className="grid grid-cols-[1fr_5.5rem_auto] items-center gap-2">
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm"
                      value={comp.variantId}
                      onChange={(e) =>
                        setBundleComponents(
                          bundleComponents.map((c, i) =>
                            i === idx ? { ...c, variantId: e.target.value } : c,
                          ),
                        )
                      }
                    >
                      <option value="">Select product…</option>
                      {variantOptions.map((v) => (
                        <option key={v.id} value={String(v.id)}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <Input
                      type="number"
                      min="0"
                      step="0.001"
                      aria-label="Quantity"
                      value={comp.quantity}
                      onChange={(e) =>
                        setBundleComponents(
                          bundleComponents.map((c, i) =>
                            i === idx ? { ...c, quantity: e.target.value } : c,
                          ),
                        )
                      }
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setBundleComponents(bundleComponents.filter((_, i) => i !== idx))
                      }
                    >
                      ✕
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="justify-self-start"
                  onClick={() =>
                    setBundleComponents([...bundleComponents, { variantId: "", quantity: "1" }])
                  }
                >
                  Add component
                </Button>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Pricing</span>
                    <select
                      className="h-9 rounded-md border bg-background px-2 text-sm"
                      value={bundlePriceMode}
                      onChange={(e) =>
                        setBundlePriceMode(e.target.value as typeof bundlePriceMode)
                      }
                    >
                      <option value="price">Special package price (৳)</option>
                      <option value="percent">Percent off the components</option>
                    </select>
                  </div>
                  {bundlePriceMode === "price" ? (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Bundle price (৳)</span>
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        value={bundlePriceValue}
                        onChange={(e) => setBundlePriceValue(e.target.value)}
                      />
                    </div>
                  ) : (
                    <div className="grid gap-1">
                      <span className="text-xs text-muted-foreground">Discount %</span>
                      <Input
                        type="number"
                        min={1}
                        max={100}
                        value={bundlePercentValue}
                        onChange={(e) => setBundlePercentValue(e.target.value)}
                      />
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">Max bundles per cart</span>
                    <Input
                      type="number"
                      min={1}
                      placeholder="∞"
                      value={bundleMaxApps}
                      onChange={(e) => setBundleMaxApps(e.target.value)}
                    />
                  </div>
                  {bundleNormalTotal > 0 && (
                    <div className="self-end pb-2 text-xs text-muted-foreground">
                      Normal total {formatCurrency(bundleNormalTotal)}
                      {bundlePriceMode === "price" && Number(bundlePriceValue) > 0 && (
                        <>
                          {" "}· Bundle {formatCurrency(Number(bundlePriceValue))} · Save{" "}
                          {formatCurrency(
                            Math.max(0, bundleNormalTotal - Number(bundlePriceValue)),
                          )}
                        </>
                      )}
                      {bundlePriceMode === "percent" && Number(bundlePercentValue) > 0 && (
                        <>
                          {" "}· After{" "}
                          {formatCurrency(
                            bundleNormalTotal *
                              (1 - Math.min(100, Number(bundlePercentValue)) / 100),
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
            <label className="grid gap-1.5 text-sm font-medium">Location
              <select className="rounded-md border bg-background p-2 text-sm" value={locationId}
                onChange={(event) => setLocationId(event.target.value)}>
                <option value="">All locations</option>
                {locationId && !locations.some((row) => String(row.id) === locationId) &&
                  <option value={locationId}>Existing location</option>}
                {locations.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
            </label>
            <div className="grid gap-1.5">
              <span className="text-sm font-medium">Campaign</span>
              <select
                className="rounded-md border bg-background p-2 text-sm"
                value={campaignId}
                onChange={(e) => setCampaignId(e.target.value)}
              >
                <option value="">No campaign (standalone)</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name}
                    {c.isActive ? "" : " (inactive)"}
                  </option>
                ))}
              </select>
              <span className="text-xs text-muted-foreground">
                An inactive or expired campaign suppresses this promotion.
              </span>
            </div>
            <div className="grid gap-1.5 rounded-md border border-dashed p-2">
              <span className="text-xs font-medium text-muted-foreground">
                Flash window (Asia/Dhaka time)
              </span>
              <div className="flex flex-wrap gap-1">
                {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day, idx) => (
                  <Button
                    key={day}
                    type="button"
                    size="sm"
                    variant={flashDays.includes(idx) ? "default" : "outline"}
                    onClick={() =>
                      setFlashDays(
                        flashDays.includes(idx)
                          ? flashDays.filter((d) => d !== idx)
                          : [...flashDays, idx].sort((a, b) => a - b),
                      )
                    }
                  >
                    {day}
                  </Button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Input type="time" value={flashStart} onChange={(e) => setFlashStart(e.target.value)} />
                <Input type="time" value={flashEnd} onChange={(e) => setFlashEnd(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div className="grid gap-1">
                <span className="text-xs text-muted-foreground">Total usage limit</span>
                <Input type="number" min={1} placeholder="∞" value={usageLimit} onChange={(e) => setUsageLimit(e.target.value)} />
              </div>
              <div className="grid gap-1">
                <span className="text-xs text-muted-foreground">Per customer</span>
                <Input type="number" min={1} placeholder="∞" value={perCustomerLimit} onChange={(e) => setPerCustomerLimit(e.target.value)} />
              </div>
              <div className="grid gap-1">
                <span className="text-xs text-muted-foreground">Priority</span>
                <Input type="number" min={0} value={priority} onChange={(e) => setPriority(e.target.value)} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => void save()}
              disabled={createPromotion.isPending || updatePromotion.isPending}
            >
              {editing ? "Save changes" : "Create promotion"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDeleteDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={`Delete the promotion "${deleteTarget?.name ?? ""}"?`}
        description="The promotion stops applying at checkout; sale snapshots keep their attribution."
        entityName="promotion"
        onConfirm={async () => {
          if (!deleteTarget) return;
          await deletePromotion.mutateAsync(deleteTarget.id);
        }}
      />
    </PageContainer>
  );
}
