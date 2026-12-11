import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import {
  customerGroups,
  pricingPromotions,
  promotionBundleComponents,
  promotionCampaigns,
  promotionCustomerGroups,
  promotionUsage,
} from "../../db/schema/pricing.js";
import { roundMoney } from "../../utils/roundMoney.js";
import type { DiscountInput } from "../sales/utils/cartPricing.js";
import {
  allocateProRata,
  EMPTY_PROMOTION_INPUT,
  type CartGroupAmount,
  type CartPromotionInput,
} from "../sales/utils/cartPricing.js";
import type { SaleGroupPricing } from "./pricing.salePricing.js";

/**
 * Auto-applied promotion evaluation at SALE TIME. Server-side only — quote
 * and createSale share identical rules (the coupons and group-pricing
 * engine pattern). Promotions are NEVER permission-gated: they are store
 * configuration that applies by itself.
 *
 * STACKING POLICY (approved §12.2, deterministic):
 * - Application order: base price → group discount → promotions (priority
 *   DESC, id ASC) → manual discounts → VAT. Amounts are computed on the
 *   POST-GROUP bases.
 * - A promotion stacks with an applied GROUP discount only when BOTH sides
 *   consent; a promotion stacks with a COUPON only when it consents.
 * - Walk-in customers get promotions with NO group restriction.
 *
 * PHASE 3 (master prompt Feature 8): promo kinds discount (legacy) | bogo |
 * buy_x_get_y | mix_match | quantity_tier with per-kind rule jsonb; flash
 * windows (day-of-week + time-of-day, Asia/Dhaka UTC+6); location scope;
 * usage limits (total + per-customer, idempotent per sale via
 * promotion_usage); near-miss discovery for the POS offer strip.
 */

export interface AppliedPromotion {
  id: number;
  name: string;
  amount: number;
}

export interface PromotionNearMiss {
  id: number;
  name: string;
  reason: string;
}

export interface SalePromotionResult {
  /** Whole-cart amounts (engine allocates pro-rata on post-group totals). */
  cartAmounts: CartGroupAmount[];
  /** Line-scoped amounts, INDEX-ALIGNED with the items array. */
  lineAdjustments: (CartGroupAmount | null)[];
  /** What actually applied, for the quote response and snapshots. */
  applied: AppliedPromotion[];
  /** Total promotion discount (roundMoney'd). */
  total: number;
  /** Promotions the cart ALMOST qualifies for — POS offer strip. */
  nearMisses: PromotionNearMiss[];
}

const NONE: SalePromotionResult = {
  cartAmounts: [],
  lineAdjustments: [],
  applied: [],
  total: 0,
  nearMisses: [],
};

type PromoKind =
  | "discount"
  | "bogo"
  | "buy_x_get_y"
  | "mix_match"
  | "quantity_tier"
  | "bundle"
  | "spend_get";

interface PromoRow {
  id: number;
  name: string;
  scopeCategoryId: number | null;
  scopeProductId: number | null;
  scopeVariantId: number | null;
  discountType: string;
  discountValue: number;
  startsAt: Date | null;
  endsAt: Date | null;
  minQuantity: number | null;
  minOrderValue: number;
  maxDiscountAmount: number | null;
  canStackWithGroupDiscount: boolean;
  canStackWithCoupons: boolean;
  promoKind: PromoKind;
  rule: Record<string, unknown> | null;
  daysOfWeek: number[] | null;
  startTime: string | null;
  endTime: string | null;
  locationId: number | null;
  usageLimit: number | null;
  perCustomerLimit: number | null;
  priority: number;
  /** Owning campaign (Phase 4) — gates application and breaks priority ties. */
  campaignId: number | null;
}

interface EvalItem {
  variantId: number;
  quantity: number;
  unitPrice: number;
  discount: DiscountInput;
}

/** Asia/Dhaka wall-clock (fixed UTC+6, no DST) for flash windows. */
export function dhakaNow(now: Date): { dayOfWeek: number; hhmm: string } {
  const shifted = new Date(now.getTime() + 6 * 3_600_000);
  const dayOfWeek = shifted.getUTCDay();
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return { dayOfWeek, hhmm: `${hh}:${mm}` };
}

function parseRuleNumber(
  rule: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = rule?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function lineTotalOf(item: EvalItem): number {
  const base = roundMoney(item.unitPrice * item.quantity);
  const raw =
    item.discount?.type === "percentage"
      ? (base * Math.min(item.discount.value, 100)) / 100
      : item.discount?.type === "fixed"
        ? item.discount.value
        : 0;
  return roundMoney(Math.max(0, base - roundMoney(Math.min(Math.max(raw, 0), base))));
}

/** Near-miss quantity text: integers plain, weight quantities 2dp. */
function formatMissingQty(qty: number): string {
  if (Math.abs(qty - Math.round(qty)) < 1e-9) return String(Math.round(qty));
  return String(roundMoney(qty));
}

/**
 * Evaluate the promotion layer for a cart. `items` must be the SAME array
 * (same order) passed to the cart engine; `group` is the group evaluation
 * of the same cart so promotion bases are post-group.
 */
export async function evaluateSalePromotions(
  dbe: Pick<typeof db, "select">,
  businessId: number,
  items: EvalItem[],
  group: SaleGroupPricing,
  hasCoupon: boolean,
  context: {
    locationId: number | null;
    customerId: number | null;
  } = { locationId: null, customerId: null },
): Promise<SalePromotionResult> {
  if (items.length === 0) return NONE;

  const preGroupTotals = items.map(lineTotalOf);
  const itemsTotal = roundMoney(preGroupTotals.reduce((sum, t) => sum + t, 0));

  // Post-group line totals: replicate the engine's group allocation exactly
  // (whole-cart rows pro-rata by pre-group line totals + line-scoped verbatim)
  // so evaluator and engine never disagree about a base.
  const groupAllocPerLine = new Array<number>(items.length).fill(0);
  for (const cartRow of group.cartAmounts) {
    const allocs = allocateProRata(preGroupTotals, roundMoney(cartRow.amount));
    allocs.forEach((a, idx) => {
      groupAllocPerLine[idx] = roundMoney(groupAllocPerLine[idx]! + a);
    });
  }
  group.lineAdjustments.forEach((adj, idx) => {
    if (adj && adj.amount > 0) {
      groupAllocPerLine[idx] = roundMoney(groupAllocPerLine[idx]! + adj.amount);
    }
  });
  const postGroupTotals = preGroupTotals.map((total, idx) =>
    Math.max(0, roundMoney(total - groupAllocPerLine[idx]!)),
  );
  const postGroupCartTotal = roundMoney(
    postGroupTotals.reduce((sum, t) => sum + t, 0),
  );
  const groupApplied = group.total > 0;

  // --- Load active promotions (one query) ---------------------------------
  const now = new Date();
  const rows = (await dbe
    .select()
    .from(pricingPromotions)
    .where(
      and(
        eq(pricingPromotions.businessId, businessId),
        eq(pricingPromotions.isActive, true),
        sql`(NOT ${pricingPromotions.crmAudienceRequired} OR (
          ${pricingPromotions.promoKind} = 'discount' AND EXISTS (
            SELECT 1 FROM crm_offer_audience a WHERE a.business_id=${businessId}
              AND a.promotion_id="pricing_promotions"."id" AND a.customer_id=${context.customerId}
          )
        ))`,
      ),
    )) as unknown as (typeof pricingPromotions.$inferSelect)[];
  if (rows.length === 0) return NONE;

  const promoIds = rows.map((r) => r.id);
  const restrictionRows = await dbe
    .select({
      promotionId: promotionCustomerGroups.promotionId,
      groupId: promotionCustomerGroups.groupId,
      groupIsActive: customerGroups.isActive,
    })
    .from(promotionCustomerGroups)
    .innerJoin(
      customerGroups,
      and(
        eq(
          promotionCustomerGroups.groupId,
          customerGroups.id,
        ),
        eq(promotionCustomerGroups.businessId, customerGroups.businessId),
      ),
    )
    .where(inArray(promotionCustomerGroups.promotionId, promoIds));
  const restrictionsByPromo = new Map<number, Set<number>>();
  for (const row of restrictionRows) {
    if (!row.groupIsActive) continue;
    const set = restrictionsByPromo.get(row.promotionId) ?? new Set<number>();
    set.add(row.groupId);
    restrictionsByPromo.set(row.promotionId, set);
  }

  // Usage counters (one grouped query; per-customer counts via CASE sum).
  const usageTotals = new Map<number, number>();
  const usageByCustomer = new Map<number, number>();
  const usageRows = await dbe
    .select({
      promotionId: promotionUsage.promotionId,
      total: sql<string>`COUNT(*)`,
      forCustomer: sql<string>`SUM(CASE WHEN ${promotionUsage.customerId} = ${context.customerId ?? -1} THEN 1 ELSE 0 END)`,
    })
    .from(promotionUsage)
    .where(
      and(
        eq(promotionUsage.businessId, businessId),
        inArray(promotionUsage.promotionId, promoIds),
      ),
    )
    .groupBy(promotionUsage.promotionId);
  for (const row of usageRows) {
    usageTotals.set(row.promotionId, Number(row.total));
    usageByCustomer.set(row.promotionId, Number(row.forCustomer));
  }

  // --- Variant → product/category map for scoped matching ------------------
  // Perf fix: only the CART's variants (was: every business variant on
  // every checkout — O(catalog)).
  const variantIds = [...new Set(items.map((i) => i.variantId))];
  const variantRows = await dbe
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      categoryId: products.categoryId,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(productVariants.businessId, businessId),
        inArray(productVariants.id, variantIds),
      ),
    );
  const scopeById = new Map(
    variantRows.map(
      (v) => [v.id, { productId: v.productId, categoryId: v.categoryId }] as const,
    ),
  );

  const itemsQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const dhaka = dhakaNow(now);

  const nearMisses: PromotionNearMiss[] = [];

  // Campaign gating + tie-break (Phase 4): one query for the campaigns the
  // rows reference.
  const campaignsByPromo = new Map<
    number,
    {
      isActive: boolean;
      startsAt: Date | null;
      endsAt: Date | null;
      locationId: number | null;
      priority: number;
    }
  >();
  const rowCampaignIds = [
    ...new Set(
      rows
        .map((r) => r.campaignId)
        .filter((id): id is number => typeof id === "number"),
    ),
  ];
  if (rowCampaignIds.length > 0) {
    const campaignRows = await dbe
      .select({
        id: promotionCampaigns.id,
        isActive: promotionCampaigns.isActive,
        startsAt: promotionCampaigns.startsAt,
        endsAt: promotionCampaigns.endsAt,
        locationId: promotionCampaigns.locationId,
        priority: promotionCampaigns.priority,
      })
      .from(promotionCampaigns)
      .where(
        and(
          eq(promotionCampaigns.businessId, businessId),
          inArray(promotionCampaigns.id, rowCampaignIds),
        ),
      );
    for (const c of campaignRows) {
      campaignsByPromo.set(c.id, {
        isActive: c.isActive,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        locationId: c.locationId ?? null,
        priority: c.priority ?? 0,
      });
    }
  }

  const eligible = rows
    .map(
      (row): PromoRow => ({
        id: row.id,
        name: row.name,
        scopeCategoryId: row.categoryId,
        scopeProductId: row.productId,
        scopeVariantId: row.variantId,
        discountType: row.discountType,
        discountValue: Number(row.discountValue),
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        minQuantity: row.minQuantity,
        minOrderValue: Number(row.minOrderValue),
        maxDiscountAmount:
          row.maxDiscountAmount == null ? null : Number(row.maxDiscountAmount),
        canStackWithGroupDiscount: row.canStackWithGroupDiscount,
        canStackWithCoupons: row.canStackWithCoupons,
        promoKind: (
          [
            "discount",
            "bogo",
            "buy_x_get_y",
            "mix_match",
            "quantity_tier",
            "bundle",
            "spend_get",
          ].includes(row.promoKind)
            ? row.promoKind
            : "discount"
        ) as PromoKind,
        rule: (row.rule ?? null) as Record<string, unknown> | null,
        daysOfWeek: (row.daysOfWeek ?? null) as number[] | null,
        startTime: row.startTime ?? null,
        endTime: row.endTime ?? null,
        locationId: row.locationId ?? null,
        usageLimit: row.usageLimit ?? null,
        perCustomerLimit: row.perCustomerLimit ?? null,
        priority: row.priority ?? 0,
        campaignId: row.campaignId ?? null,
      }),
    )
    .filter((row) => {
      // Campaign gating (Phase 4): a promotion attached to an inactive,
      // out-of-window or out-of-location campaign does not apply — the
      // campaign organizes (and gates) its rules.
      if (row.campaignId != null) {
        const campaign = campaignsByPromo.get(row.campaignId);
        if (
          !campaign ||
          !campaign.isActive ||
          (campaign.startsAt && campaign.startsAt > now) ||
          (campaign.endsAt && campaign.endsAt < now) ||
          (campaign.locationId != null && campaign.locationId !== context.locationId)
        ) {
          return false; // campaign-dead — not a near miss worth showing
        }
      }
      // Server-side window + minimums (min order measured POST-group).
      if (row.startsAt && row.startsAt > now) {
        nearMisses.push({ id: row.id, name: row.name, reason: "Starts later" });
        return false;
      }
      if (row.endsAt && row.endsAt < now) return false; // quietly ended
      if (
        row.daysOfWeek != null &&
        Array.isArray(row.daysOfWeek) &&
        row.daysOfWeek.length > 0 &&
        !row.daysOfWeek.includes(dhaka.dayOfWeek)
      ) {
        return false; // different day — not a near miss worth showing
      }
      if (row.startTime != null && row.endTime != null) {
        const inWindow =
          row.startTime <= row.endTime
            ? dhaka.hhmm >= row.startTime && dhaka.hhmm <= row.endTime
            : dhaka.hhmm >= row.startTime || dhaka.hhmm <= row.endTime; // overnight
        if (!inWindow) return false;
      }
      if (row.locationId != null && row.locationId !== context.locationId) {
        return false;
      }
      if (row.minOrderValue > postGroupCartTotal) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: `Add ৳${roundMoney(row.minOrderValue - postGroupCartTotal)} more to qualify`,
        });
        return false;
      }
      if (row.minQuantity != null && row.minQuantity > itemsQuantity) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: `Add ${row.minQuantity - itemsQuantity} more item(s)`,
        });
        return false;
      }
      if (row.usageLimit != null && (usageTotals.get(row.id) ?? 0) >= row.usageLimit) {
        return false; // fully redeemed
      }
      if (
        row.perCustomerLimit != null &&
        context.customerId != null &&
        (usageByCustomer.get(row.id) ?? 0) >= row.perCustomerLimit
      ) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: "You already used this offer",
        });
        return false;
      }
      // Stacking consent with the applied group layer.
      if (groupApplied) {
        if (!row.canStackWithGroupDiscount || !group.stacksWithPromotions) {
          return false; // group layer wins — not surfaced as a near miss
        }
      }
      if (hasCoupon && !row.canStackWithCoupons) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: "Not combinable with the coupon",
        });
        return false;
      }
      // Customer-group restriction: rows = listed (active) groups only.
      const restrictions = restrictionsByPromo.get(row.id);
      if (restrictions && restrictions.size > 0) {
        if (group.groupId == null || !restrictions.has(group.groupId)) {
          return false;
        }
      }
      return true;
    })
    // Deterministic, priority-aware application order. Campaign priority
    // (Phase 4) breaks ties between same-priority promotions; id settles
    // what is left.
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        (campaignsByPromo.get(b.campaignId ?? -1)?.priority ?? 0) -
          (campaignsByPromo.get(a.campaignId ?? -1)?.priority ?? 0) ||
        a.id - b.id,
    );
  if (eligible.length === 0) {
    return { ...NONE, nearMisses };
  }

  // Bundle components (Bundle & Combo Phase 1): one query for bundle-kind
  // rows only, with a human label per component for near-miss guidance.
  const bundleComponentMap = new Map<
    number,
    { variantId: number; quantity: number; label: string }[]
  >();
  const bundleRowIds = eligible
    .filter((r) => r.promoKind === "bundle")
    .map((r) => r.id);
  if (bundleRowIds.length > 0) {
    const componentRows = await dbe
      .select({
        promotionId: promotionBundleComponents.promotionId,
        variantId: promotionBundleComponents.variantId,
        quantity: promotionBundleComponents.quantity,
        productName: products.name,
        sku: productVariants.sku,
      })
      .from(promotionBundleComponents)
      .innerJoin(
        productVariants,
        and(
          eq(productVariants.id, promotionBundleComponents.variantId),
          eq(productVariants.businessId, promotionBundleComponents.businessId),
        ),
      )
      .innerJoin(
        products,
        and(
          eq(products.id, productVariants.productId),
          eq(products.businessId, productVariants.businessId),
        ),
      )
      .where(
        and(
          eq(promotionBundleComponents.businessId, businessId),
          inArray(promotionBundleComponents.promotionId, bundleRowIds),
        ),
      );
    for (const c of componentRows) {
      const list = bundleComponentMap.get(c.promotionId) ?? [];
      list.push({
        variantId: c.variantId,
        quantity: Number(c.quantity),
        label: c.productName ?? c.sku ?? `Variant ${c.variantId}`,
      });
      bundleComponentMap.set(c.promotionId, list);
    }
  }

  const computeAmount = (
    row: { discountType: string; discountValue: number; maxDiscountAmount: number | null },
    base: number,
  ): number => {
    let amount =
      row.discountType === "percentage"
        ? roundMoney((base * Math.min(row.discountValue, 100)) / 100)
        : roundMoney(row.discountValue);
    amount = Math.min(amount, base);
    if (row.maxDiscountAmount != null) {
      amount = Math.min(amount, roundMoney(row.maxDiscountAmount));
    }
    return roundMoney(Math.max(0, amount));
  };

  /**
   * Reward units at a percent or a fixed price (Bundle & Combo Phase 3):
   * walk the target lines cheapest-unit-first, take up to `freeUnits` whole
   * units, and record each taken unit's discount — its unit price at 100%
   * (free), unit price × percent, or unit price − reward price, floored at
   * 0 (a reward price at or above the unit price discounts nothing). Shared
   * by buy_x_get_y and spend_get so both kinds reward identically.
   */
  const takeRewardUnits = (
    targetVariantId: number | null,
    targetProductId: number | null,
    freeUnits: number,
    reward: { percent: number; price: number | null },
  ): Map<number, number> => {
    const amountsByLine = new Map<number, number>();
    const lines = items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (targetVariantId != null) return item.variantId === targetVariantId;
        const scope = scopeById.get(item.variantId);
        return targetProductId != null && scope?.productId === targetProductId;
      })
      .sort((a, b) => a.item.unitPrice - b.item.unitPrice);
    let remaining = freeUnits;
    for (const { item, idx } of lines) {
      if (remaining <= 0) break;
      const take = Math.min(Math.floor(item.quantity), remaining);
      remaining -= take;
      const perUnit =
        reward.price != null
          ? Math.max(0, item.unitPrice - reward.price)
          : item.unitPrice * (reward.percent / 100);
      if (perUnit <= 0) continue;
      amountsByLine.set(
        idx,
        roundMoney((amountsByLine.get(idx) ?? 0) + perUnit * take),
      );
    }
    return amountsByLine;
  };

  /** Whether a cart line matches the row's scope (variant > product > category > cart). */
  const lineMatches = (row: PromoRow, item: EvalItem): boolean => {
    if (
      row.scopeVariantId == null &&
      row.scopeProductId == null &&
      row.scopeCategoryId == null
    ) {
      return true; // whole-cart kind
    }
    const scope = scopeById.get(item.variantId);
    if (!scope) return false;
    if (row.scopeVariantId != null) return row.scopeVariantId === item.variantId;
    if (row.scopeProductId != null) return row.scopeProductId === scope.productId;
    return row.scopeCategoryId != null && row.scopeCategoryId === scope.categoryId;
  };

  const cartAmounts: CartGroupAmount[] = [];
  const lineAdjustments: (CartGroupAmount | null)[] = items.map(() => null);
  const applied: AppliedPromotion[] = [];
  let total = 0;

  const applyLineScoped = (row: PromoRow, amountsByLine: Map<number, number>): void => {
    let rowApplied = 0;
    const entries = [...amountsByLine.entries()].sort((a, b) => a[0] - b[0]);
    for (const [idx, amount] of entries) {
      if (amount <= 0) continue;
      // Never over-discount a line beyond its post-group total.
      const capped = Math.min(amount, postGroupTotals[idx]!);
      if (capped <= 0) continue;
      const existing = lineAdjustments[idx];
      lineAdjustments[idx] = {
        refId: row.id,
        amount: roundMoney((existing?.amount ?? 0) + capped),
      };
      rowApplied = roundMoney(rowApplied + capped);
    }
    if (rowApplied > 0) {
      total = roundMoney(total + rowApplied);
      applied.push({ id: row.id, name: row.name, amount: rowApplied });
    }
  };

  for (const row of eligible) {
    if (row.promoKind === "discount") {
      // Legacy behavior: whole-cart rows price the cart; scoped rows price
      // their matching lines with aggregate max-discount scaling.
      const isWholeCart =
        row.scopeCategoryId == null &&
        row.scopeProductId == null &&
        row.scopeVariantId == null;
      if (isWholeCart) {
        const amount = computeAmount(row, postGroupCartTotal);
        if (amount > 0) {
          cartAmounts.push({ refId: row.id, amount });
          total = roundMoney(total + amount);
          applied.push({ id: row.id, name: row.name, amount });
        }
        continue;
      }
      const amountsByLine = new Map<number, number>();
      const matches: number[] = [];
      items.forEach((item, idx) => {
        if (lineMatches(row, item)) matches.push(idx);
      });
      if (matches.length === 0) continue;
      const raw = matches.map((idx) => ({
        idx,
        amount: computeAmount(row, postGroupTotals[idx]!),
      }));
      const rawTotal = roundMoney(raw.reduce((sum, r) => sum + r.amount, 0));
      const cap = row.maxDiscountAmount;
      if (cap != null && rawTotal > roundMoney(cap)) {
        const scale = cap / rawTotal;
        const scaledTotal = roundMoney(
          raw.reduce((s, r) => s + roundMoney(r.amount * scale), 0),
        );
        raw.forEach((r, i) => {
          let amount = roundMoney(r.amount * scale);
          if (i === raw.length - 1) {
            amount = roundMoney(amount + (roundMoney(cap) - scaledTotal));
          }
          amountsByLine.set(r.idx, amount);
        });
      } else {
        raw.forEach((r) => amountsByLine.set(r.idx, r.amount));
      }
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "bogo") {
      // Buy X get Y free WITHIN each variant group of the scope:
      // freeUnits = floor(qty / (buyQty + getQty)) × getQty, cheapest first.
      const buyQty = parseRuleNumber(row.rule, "buyQty") ?? 1;
      const getQty = parseRuleNumber(row.rule, "getQty") ?? 1;
      const cycle = buyQty + getQty;
      const groups = new Map<number, { idx: number; quantity: number; unitPrice: number }[]>();
      items.forEach((item, idx) => {
        if (!lineMatches(row, item)) return;
        const list = groups.get(item.variantId) ?? [];
        list.push({ idx, quantity: item.quantity, unitPrice: item.unitPrice });
        groups.set(item.variantId, list);
      });
      const amountsByLine = new Map<number, number>();
      for (const [, lines] of groups) {
        const qty = lines.reduce((sum, l) => sum + l.quantity, 0);
        const freeUnits = Math.floor(qty / cycle) * getQty;
        if (freeUnits <= 0) {
          nearMisses.push({
            id: row.id,
            name: row.name,
            reason: `Add ${cycle - (qty % cycle)} more for the deal`,
          });
          continue;
        }
        const units: { idx: number; price: number }[] = [];
        for (const line of lines) {
          for (let u = 0; u < Math.floor(line.quantity); u++) {
            units.push({ idx: line.idx, price: line.unitPrice });
          }
        }
        units.sort((a, b) => a.price - b.price);
        let remaining = freeUnits;
        for (const unit of units) {
          if (remaining <= 0) break;
          amountsByLine.set(
            unit.idx,
            roundMoney((amountsByLine.get(unit.idx) ?? 0) + unit.price),
          );
          remaining -= 1;
        }
      }
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "buy_x_get_y") {
      const buyQty = parseRuleNumber(row.rule, "buyQty") ?? 1;
      const getQty = parseRuleNumber(row.rule, "getQty") ?? 1;
      // Reward pricing (Phase 3): fixed price (getPrice) wins over the
      // legacy percent; absent both = free (getPercent 100).
      const getPercent =
        typeof row.rule?.getDiscountPercent === "number"
          ? Math.min(100, Math.max(0, row.rule.getDiscountPercent))
          : 100;
      const getPrice =
        typeof row.rule?.getPrice === "number"
          ? Math.max(0, row.rule.getPrice)
          : null;
      const buyVariantId = parseRuleNumber(row.rule, "buyVariantId");
      const buyProductId = parseRuleNumber(row.rule, "buyProductId");
      const getVariantId = parseRuleNumber(row.rule, "getVariantId");
      const getProductId = parseRuleNumber(row.rule, "getProductId");
      if (
        (buyVariantId == null && buyProductId == null) ||
        (getVariantId == null && getProductId == null)
      ) {
        continue; // malformed rule — skip silently (configuration error)
      }
      const buyUnits = items
        .filter((item) => {
          const scope = scopeById.get(item.variantId);
          return buyVariantId != null
            ? item.variantId === buyVariantId
            : scope?.productId === buyProductId;
        })
        .reduce((sum, item) => sum + item.quantity, 0);
      const repetitions = Math.floor(buyUnits / buyQty + 1e-9);
      if (repetitions <= 0) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: `Buy ${buyQty} to get the deal`,
        });
        continue;
      }
      const freeUnits = repetitions * getQty;
      const amountsByLine = takeRewardUnits(
        getVariantId,
        getProductId,
        freeUnits,
        { percent: getPercent, price: getPrice },
      );
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "mix_match") {
      const comboSize = parseRuleNumber(row.rule, "comboSize") ?? 2;
      const percent =
        typeof row.rule?.discountPercent === "number"
          ? Math.min(100, Math.max(0, row.rule.discountPercent))
          : 0;
      if (percent <= 0) continue;
      const units: { idx: number; price: number }[] = [];
      items.forEach((item, idx) => {
        if (!lineMatches(row, item)) return;
        for (let u = 0; u < Math.floor(item.quantity); u++) {
          units.push({ idx, price: item.unitPrice });
        }
      });
      const combos = Math.floor(units.length / comboSize);
      if (combos <= 0) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: `Pick ${comboSize - units.length} more for the combo`,
        });
        continue;
      }
      units.sort((a, b) => a.price - b.price);
      const amountsByLine = new Map<number, number>();
      let remaining = combos * comboSize;
      for (const unit of units) {
        if (remaining <= 0) break;
        amountsByLine.set(
          unit.idx,
          roundMoney((amountsByLine.get(unit.idx) ?? 0) + unit.price * (percent / 100)),
        );
        remaining -= 1;
      }
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "quantity_tier") {
      const tiers = Array.isArray(row.rule?.tiers)
        ? (row.rule.tiers as { minQty?: unknown; discountPercent?: unknown }[])
            .map((t) => ({
              minQty: typeof t.minQty === "number" ? t.minQty : 0,
              discountPercent:
                typeof t.discountPercent === "number"
                  ? Math.min(100, Math.max(0, t.discountPercent))
                  : 0,
            }))
            .filter((t) => t.minQty > 0 && t.discountPercent > 0)
            .sort((a, b) => b.minQty - a.minQty)
        : [];
      if (tiers.length === 0) continue;
      const amountsByLine = new Map<number, number>();
      items.forEach((item, idx) => {
        if (!lineMatches(row, item)) return;
        const tier = tiers.find((t) => item.quantity >= t.minQty);
        if (!tier) {
          nearMisses.push({
            id: row.id,
            name: row.name,
            reason: `Buy ${tiers[tiers.length - 1]!.minQty}+ for tiered savings`,
          });
          return;
        }
        amountsByLine.set(
          idx,
          roundMoney(postGroupTotals[idx]! * (tier.discountPercent / 100)),
        );
      });
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "bundle") {
      // Fixed bundle (Bundle & Combo Phase 1): an explicit component
      // multiset at a special package price (or % off the covered total).
      // Components are ordinary cart lines — the bundle only prices them;
      // stock/batches/serials flow through the normal sale paths.
      const components = bundleComponentMap.get(row.id) ?? [];
      if (components.length === 0) continue; // malformed config — skip silently
      // How many complete bundles does the cart form? The first listed
      // short component names the near-miss (documented formation order).
      let reps = Number.POSITIVE_INFINITY;
      let missingLabel: string | null = null;
      let missingQty = 0;
      for (const component of components) {
        const available = items.reduce(
          (sum, item) =>
            item.variantId === component.variantId && lineMatches(row, item)
              ? sum + item.quantity
              : sum,
          0,
        );
        reps = Math.min(reps, Math.floor(available / component.quantity + 1e-9));
        if (available + 1e-9 < component.quantity && missingLabel == null) {
          missingLabel = component.label;
          missingQty = component.quantity - available;
        }
      }
      const maxApplications = parseRuleNumber(row.rule, "maxApplications");
      if (maxApplications != null) reps = Math.min(reps, maxApplications);
      if (!Number.isFinite(reps) || reps < 1) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: missingLabel
            ? `Add ${formatMissingQty(missingQty)} more ${missingLabel} to complete ${row.name}`
            : `Cart does not meet the ${row.name} bundle yet`,
        });
        continue;
      }
      // Cover the bundle units cheapest-effective-unit-first per component
      // and price them on POST-GROUP per-unit values — same base discipline
      // as the other kinds, so quote == checkout.
      const coveredValueByLine = new Map<number, number>();
      let bundleValue = 0;
      for (const component of components) {
        let remaining = component.quantity * reps;
        const lines = items
          .map((item, idx) => ({ item, idx }))
          .filter(
            ({ item }) =>
              item.variantId === component.variantId && lineMatches(row, item),
          )
          .map(({ item, idx }) => ({
            idx,
            effUnit:
              item.quantity > 0 ? postGroupTotals[idx]! / item.quantity : 0,
            quantity: item.quantity,
          }))
          .sort((a, b) => a.effUnit - b.effUnit);
        for (const line of lines) {
          if (remaining <= 1e-9) break;
          const take = Math.min(line.quantity, remaining);
          remaining -= take;
          const value = roundMoney(line.effUnit * take);
          coveredValueByLine.set(
            line.idx,
            roundMoney((coveredValueByLine.get(line.idx) ?? 0) + value),
          );
          bundleValue = roundMoney(bundleValue + value);
        }
      }
      const bundlePrice = parseRuleNumber(row.rule, "bundlePrice");
      const bundlePercent =
        typeof row.rule?.discountPercent === "number"
          ? Math.min(100, Math.max(0, row.rule.discountPercent))
          : null;
      const discountTotal =
        bundlePrice != null
          ? roundMoney(bundleValue - roundMoney(bundlePrice * reps))
          : bundlePercent != null && bundlePercent > 0
            ? roundMoney(bundleValue * (bundlePercent / 100))
            : 0;
      if (discountTotal <= 0) continue; // bundle not beneficial — nothing to give
      // Allocate across the COVERED lines only (pro-rata by covered value;
      // the last covered line absorbs the rounding remainder).
      const covered = [...coveredValueByLine.entries()].sort((a, b) => a[0] - b[0]);
      const allocs = allocateProRata(covered.map(([, v]) => v), discountTotal);
      const amountsByLine = new Map<number, number>();
      covered.forEach(([idx], i) => amountsByLine.set(idx, allocs[i]!));
      applyLineScoped(row, amountsByLine);
      continue;
    }

    if (row.promoKind === "spend_get") {
      // Spend-qualified reward (Bundle & Combo Phase 3, master prompt §3F):
      // "buy products worth ৳X, get a selected product free / at a percent /
      // at a fixed price." Qualification is the post-group cart total; each
      // full spendAmount earns one reward cycle, capped by maxApplications.
      const spendAmount = parseRuleNumber(row.rule, "spendAmount");
      const getQty = parseRuleNumber(row.rule, "getQty") ?? 1;
      const getVariantId = parseRuleNumber(row.rule, "getVariantId");
      const getProductId = parseRuleNumber(row.rule, "getProductId");
      if (spendAmount == null || (getVariantId == null && getProductId == null)) {
        continue; // malformed rule — skip silently (configuration error)
      }
      const percent =
        typeof row.rule?.getDiscountPercent === "number"
          ? Math.min(100, Math.max(0, row.rule.getDiscountPercent))
          : 100;
      const getPrice =
        typeof row.rule?.getPrice === "number"
          ? Math.max(0, row.rule.getPrice)
          : null;
      const earned = Math.floor(postGroupCartTotal / spendAmount + 1e-9);
      const maxApplications = parseRuleNumber(row.rule, "maxApplications");
      const repetitions =
        maxApplications != null ? Math.min(earned, maxApplications) : earned;
      if (repetitions < 1) {
        nearMisses.push({
          id: row.id,
          name: row.name,
          reason: `Spend ৳${formatMissingQty(roundMoney(spendAmount - postGroupCartTotal))} more for ${row.name}`,
        });
        continue;
      }
      const amountsByLine = takeRewardUnits(
        getVariantId,
        getProductId,
        repetitions * getQty,
        { percent, price: getPrice },
      );
      applyLineScoped(row, amountsByLine);
      continue;
    }
  }

  // The promotion layer can never exceed the post-group cart itself.
  if (total > postGroupCartTotal) {
    const scale = postGroupCartTotal / total;
    for (const a of cartAmounts) a.amount = roundMoney(a.amount * scale);
    for (let i = 0; i < lineAdjustments.length; i++) {
      const a = lineAdjustments[i];
      if (a) lineAdjustments[i] = { ...a, amount: roundMoney(a.amount * scale) };
    }
    for (const a of applied) a.amount = roundMoney(a.amount * scale);
    total = postGroupCartTotal;
  }

  if (total <= 0 && applied.length === 0) {
    return { ...NONE, nearMisses };
  }
  return { cartAmounts, lineAdjustments, applied, total, nearMisses };
}

export { EMPTY_PROMOTION_INPUT };

/** Converts the evaluation into the cart engine's promotion input. */
export function toCartPromotionInput(
  evaluation: SalePromotionResult,
): CartPromotionInput {
  if (evaluation.applied.length === 0) return EMPTY_PROMOTION_INPUT;
  return {
    cartAmounts: evaluation.cartAmounts,
    lineAdjustments: evaluation.lineAdjustments,
  };
}
