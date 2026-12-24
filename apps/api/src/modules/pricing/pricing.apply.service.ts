import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import {
  priceChangeProposals,
  productPriceHistory,
} from "../../db/schema/pricing.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../utils/handleError.js";
import { recordAuditInTx } from "../../services/audit.js";
import { materializePrice } from "./pricing.history.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { notifyInTx } from "../../services/notifications.js";
import { roundMoney } from "../../utils/roundMoney.js";
import {
  computeRecommendedPrice,
  evaluateMinimumPrice,
  finalizeRecommendedPrice,
} from "./pricing.engine.js";
import { loadResolutionContext, resolveFromContext, resolveVariantPricing } from "./pricing.resolution.js";
import { resolveVariantCost, resolveVariantCosts, type CostResolution } from "./pricing.costProvider.js";
import { getPricingSettingsView } from "./pricing.service.js";
import type { DbTransaction } from "../../config/db.js";
import type { BulkUpdateInput } from "./pricing.validation.js";
import { grossMarginAt } from "./pricing.scenario.js";
import { applyFinalRounding, divRoundHalfUp, HUNDRED_PERCENT_MILLI, microsToMoney,
  moneyToMicros, parseNumericToMicros, percentToMilliUnits } from "./pricing.money.js";
import { resolveTaxRulesForSale } from "../sales/sales.service.js";

/**
 * Phase 8 — bulk materialization, Mode A proposals, Mode B auto-update.
 * Everything here funnels through the ONE sanctioned write to
 * `product_variants.selling_price`: engine recommendation → final-stage
 * rounding → minimum-floor check → transactional write + product_price_history
 * + audit. Previews never persist; every applied change is traceable.
 */

interface Recommendation {
  variantId: number;
  oldPrice: number;
  recommended: number | null;
  cost: number | null;
  ruleId: number | null;
  method: string;
  sourceLabel: string;
  isFixedSource: boolean;
  blockedReason: string | null;
  currentMargin?: number | null;
  proposedMargin?: number | null;
  taxFactor?: number;
}

function finalizeFixed(amount: number, settings: Awaited<ReturnType<typeof getPricingSettingsView>>, up = false) {
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000_000) return null;
  return microsToMoney(applyFinalRounding(parseNumericToMicros(amount.toFixed(6)),
    settings.roundingIncrement, up ? "up" : settings.roundingDirection));
}

export async function validateCatalogPrice(
  tx: DbTransaction, businessId: number, variantId: number, price: number, floor: number | null,
  cost: number | null, locationId: number | null, asOf = new Date(),
) {
  const { settings, taxFactor } = await loadCatalogValidation(tx, businessId, [variantId], locationId, asOf);
  return checkCatalogPrice(price, floor, cost, settings.minMarginPercent, taxFactor(variantId));
}

export async function loadCatalogValidation(
  tx: DbTransaction, businessId: number, variantIds: number[], locationId: number | null, asOf = new Date(),
) {
  const settings = await getPricingSettingsView(businessId, tx);
  const taxes = await resolveTaxRulesForSale(tx, businessId, locationId, asOf, variantIds);
  return { settings, taxFactor: (variantId: number) => 1 +
    (taxes.get(variantId) ?? []).reduce((sum, tax) => sum + (tax.isInclusive ? tax.rate : 0), 0) / 100 };
}

export function checkCatalogPrice(price: number, floor: number | null, cost: number | null,
  minMarginPercent: number | null, taxFactor: number,
) {
  const net = price / taxFactor;
  const margin = cost == null ? null : grossMarginAt(net, cost);
  const invalid = !Number.isFinite(price) || price < 0 || price > 9_999_999_999.99;
  const blockedReason = invalid ? "Price is outside the supported range."
    : floor != null && price < floor ? "Minimum selling price violated."
      : cost == null && minMarginPercent != null ? "Cost unavailable for margin validation."
        : cost != null && (net + 1e-9 < cost || (margin != null && margin + 1e-9 < (minMarginPercent ?? 0)))
          ? "Minimum margin or cost floor violated." : null;
  return { blockedReason, margin, taxFactor };
}

/**
 * Pure recommendation for one variant (no writes). `blockedReason` carries an
 * explicit failure (cost unavailable / margin ≥ 100 / floor violation) — a
 * blocked recommendation is NEVER silently priced from nothing.
 */
async function recommendForVariant(
  tx: DbTransaction,
  businessId: number,
  variantId: number,
): Promise<Recommendation> {
  const [variant] = await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      sellingPrice: productVariants.sellingPrice,
      minSellingPrice: productVariants.minSellingPrice,
    })
    .from(productVariants)
    .where(
      and(
        eq(productVariants.id, variantId),
        eq(productVariants.businessId, businessId),
      ),
    )
    .limit(1);
  if (!variant) throw new NotFoundError(`Variant ${variantId} not found.`);
  const [productRow] = await tx
    .select({ categoryId: products.categoryId })
    .from(products)
    .where(eq(products.id, variant.productId))
    .limit(1);
  if (!productRow) {
    throw new NotFoundError(`Product for variant ${variantId} not found.`);
  }

  const resolved = await resolveVariantPricing(tx, businessId, variantId, {
    id: variant.id,
    productId: variant.productId,
    categoryId: productRow.categoryId,
  });

  const needsCost = resolved.config.method !== "fixed";
  const cost = needsCost ? await resolveVariantCost(tx, businessId, variantId) : null;
  const settings = await getPricingSettingsView(businessId, tx);
  return computeVariantRecommendation(variant, resolved, cost, settings);
}

function computeVariantRecommendation(
  variant: { id: number; sellingPrice: number; minSellingPrice: number | null },
  resolved: ReturnType<typeof resolveFromContext>,
  costResolution: CostResolution | null,
  settings: Awaited<ReturnType<typeof getPricingSettingsView>>,
  operation?: BulkUpdateInput["operation"],
  taxFactor = 1,
): Recommendation {
  const variantId = variant.id;
  const cost = costResolution?.status === "available" ? costResolution.cost : null;
  const costMicros = costResolution?.status === "available" ? costResolution.costMicros : null;
  const basePrice = Number(variant.sellingPrice);
  const config = operation?.method === "markup" || operation?.method === "margin"
    ? { method: operation.method, percentage: operation.value, fixedPrice: null } : resolved.config;
  const engineResult = computeRecommendedPrice(config, costMicros);
  const finalized = finalizeRecommendedPrice(
    engineResult,
    settings.roundingIncrement,
    settings.roundingDirection,
  );

  const base = {
    variantId,
    oldPrice: basePrice,
    cost,
    ruleId: !operation || operation.method === "rule" ? resolved.source.ruleId : null,
    method: !operation || operation.method === "rule" ? resolved.config.method : operation.method,
    sourceLabel: !operation || operation.method === "rule" ? resolved.source.label : "Bulk adjustment",
    isFixedSource: !operation && resolved.config.method === "fixed",
  };

  if (operation) {
    const checkPrice = (price: number) =>
      checkCatalogPrice(price, variant.minSellingPrice, cost, settings.minMarginPercent, taxFactor);
    const initial = checkPrice(basePrice);
    let price = finalized.status === "ok" ? finalized.price : null;
    if (operation?.method === "amount" || operation?.method === "percentage") {
      const baseMicros = moneyToMicros(basePrice);
      const adjusted = operation.method === "amount" ? baseMicros + moneyToMicros(operation.value)
        : divRoundHalfUp(baseMicros * (HUNDRED_PERCENT_MILLI + percentToMilliUnits(operation.value)), HUNDRED_PERCENT_MILLI);
      price = adjusted < 0n ? null
        : microsToMoney(applyFinalRounding(adjusted, settings.roundingIncrement, settings.roundingDirection));
    } else if (operation?.method === "markup" || operation?.method === "margin") {
      const exactNet = engineResult.status === "ok" ? Number(engineResult.priceMicros) / 1_000_000 : null;
      price = exactNet == null ? null : finalizeFixed(exactNet * initial.taxFactor, settings, operation.method === "margin");
    }
    const check = price == null ? null : checkPrice(price);
    return { ...base, recommended: price, currentMargin: initial.margin, proposedMargin: check?.margin ?? null,
      taxFactor: initial.taxFactor,
      blockedReason: price == null ? (cost == null ? "Cost unavailable." : "Calculated price is invalid.")
        : cost == null && operation?.method !== "rule" ? "Cost unavailable for margin validation."
          : check?.blockedReason ?? null };
  }

  if (finalized.status !== "ok") {
    return {
      ...base,
      recommended: null,
      blockedReason:
        finalized.status === "cost_unavailable"
          ? "Cost unavailable — no priced inventory batches on hand."
          : finalized.reason,
    };
  }

  const check = evaluateMinimumPrice({
    price: finalized.price,
    cost: cost == null ? null : Math.round(cost * 100) / 100,
    minSellingPrice:
      variant.minSellingPrice == null ? null : Number(variant.minSellingPrice),
    minMarginPercent: settings.minMarginPercent,
  });
  if (check.violated) {
    return {
      ...base,
      recommended: finalized.price,
      blockedReason: `Minimum floor violated (${check.violations.join(", ")}).`,
    };
  }

  return { ...base, recommended: finalized.price, blockedReason: null };
}

// ---------------------------------------------------------------------------
// Bulk update (Phase 8) — filter → dryRun preview | apply.
// ---------------------------------------------------------------------------

export interface BulkRow {
  variantId: number;
  variantName: string;
  sku: string | null;
  currentPrice: number;
  recommended: number | null;
  changed: boolean;
  cost: number | null;
  currentMargin: number | null;
  proposedMargin: number | null;
  estimatedRevenueChange: number | null;
  estimatedProfitChange: number | null;
  method: string;
  sourceLabel: string;
  applied: boolean;
  submitted: boolean;
  blockedReason: string | null;
}

export async function bulkUpdatePrices(
  businessId: number,
  actorUserId: number,
  activeLocationId: number,
  input: BulkUpdateInput,
) {
  const locationId = input.stockedAtLocation ? activeLocationId : null;
  return db.transaction(async (tx) => {
    const found = await tx.select({
      id: productVariants.id, sku: productVariants.sku, productName: products.name,
      productId: products.id, categoryId: products.categoryId, sellingPrice: productVariants.sellingPrice,
      minSellingPrice: productVariants.minSellingPrice,
      revision: sql<string>`${productVariants.updatedAt}::text`,
    }).from(productVariants)
      .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
      .where(and(
        eq(productVariants.businessId, businessId),
        eq(productVariants.status, "active"), eq(products.status, "active"),
        input.variantIds?.length ? inArray(productVariants.id, input.variantIds) : undefined,
        input.productIds?.length ? inArray(products.id, input.productIds) : undefined,
        input.categoryIds?.length ? inArray(products.categoryId, input.categoryIds) : undefined,
        input.brandIds?.length ? inArray(products.brandId, input.brandIds) : undefined,
        input.search ? sql`(strpos(lower(${products.name}), lower(${input.search})) > 0
          OR strpos(lower(${productVariants.sku}), lower(${input.search})) > 0)` : undefined,
        locationId != null ? sql`EXISTS (SELECT 1 FROM inventory_batches ib
          WHERE ib.business_id = ${businessId} AND ib.variant_id = ${productVariants.id}
            AND ib.location_id = ${locationId} AND ib.quantity_remaining > 0)` : undefined,
        input.supplierIds?.length ? sql`EXISTS (SELECT 1 FROM purchase_items pi JOIN purchases p
          ON p.id = pi.purchase_id AND p.business_id = pi.business_id
          WHERE pi.business_id = ${businessId} AND pi.variant_id = ${productVariants.id} AND pi.received_quantity > 0
            AND p.status IN ('received', 'partially_received')
            AND p.supplier_id IN (${sql.join(input.supplierIds.map((id) => sql`${id}`), sql`, `)})
            ${locationId == null ? sql`` : sql`AND p.location_id = ${locationId}`})` : undefined,
      )).orderBy(asc(productVariants.id)).limit(501).for(input.dryRun ? "share" : "update", { of: productVariants });

    if (found.length > 500) throw new BadRequestError("More than 500 variants match. Narrow the filters and preview again.");
    const ids = found.map(({ id }) => id);
    const context = await loadResolutionContext(tx, businessId);
    const costs = await resolveVariantCosts(tx, businessId, ids, locationId);
    const validation = await loadCatalogValidation(tx, businessId, ids, locationId);
    const entries: { row: BulkRow; ruleId: number | null }[] = [];
    for (const variant of found) {
      const rec = computeVariantRecommendation(variant, resolveFromContext(context, variant),
        costs.get(variant.id) ?? null, validation.settings, input.operation, validation.taxFactor(variant.id));
      const estimatedChange = rec.recommended == null || rec.blockedReason || !input.quantityPerVariant ? null
        : roundMoney((rec.recommended - rec.oldPrice) / (rec.taxFactor ?? 1) * input.quantityPerVariant);
      entries.push({ ruleId: rec.ruleId, row: {
        variantId: variant.id, variantName: variant.productName, sku: variant.sku,
        currentPrice: rec.oldPrice, recommended: rec.recommended, cost: rec.cost,
        changed: rec.recommended != null && rec.recommended !== rec.oldPrice,
        currentMargin: rec.currentMargin ?? null, proposedMargin: rec.proposedMargin ?? null,
        estimatedRevenueChange: estimatedChange,
        estimatedProfitChange: rec.cost == null ? null : estimatedChange,
        method: rec.method, sourceLabel: rec.sourceLabel, applied: false, submitted: false, blockedReason: rec.blockedReason,
      } });
    }
    const rows = entries.map(({ row }) => row);
    const eligible = entries.filter(({ row }) => row.changed && !row.blockedReason);
    const nonce = input.dryRun ? randomUUID().replaceAll("-", "") : input.previewToken!.slice(0, 32);
    const signature = createHmac("sha256", env.jwtSecret).update(JSON.stringify([
      "pricing.bulk.preview", nonce, businessId, actorUserId, locationId, input.operation, input.quantityPerVariant,
      found.map(({ id, revision }) => [id, revision]), entries,
    ])).digest("hex");
    const previewToken = `${nonce}.${signature}`;
    if (input.dryRun) return { rows, previewToken, appliedCount: 0, submittedCount: 0 };
    if (!timingSafeEqual(Buffer.from(input.previewToken!.slice(33), "hex"), Buffer.from(signature, "hex"))) {
      throw new ConflictError("Pricing or the matched catalog changed. Preview the update again.");
    }
    if (!eligible.length) throw new BadRequestError("There are no eligible price changes in this preview.");

    const batchToken = `bulk-${nonce}`;
    if (input.requestApproval) {
      const [pending] = await tx.select({ id: priceChangeProposals.id }).from(priceChangeProposals).where(and(
        eq(priceChangeProposals.businessId, businessId),
        sql`(${priceChangeProposals.batchToken} = ${batchToken} OR (${priceChangeProposals.status} = 'pending'
          AND ${priceChangeProposals.batchToken} LIKE 'bulk-%'
          AND ${inArray(priceChangeProposals.variantId, eligible.map(({ row }) => row.variantId))}))`)).limit(1);
      if (pending) throw new ConflictError("A bulk approval has already been requested for this preview or a matching variant.");
    }
    for (const { row, ruleId } of eligible) {
      if (input.requestApproval) {
        const [proposal] = await tx.insert(priceChangeProposals).values({
          businessId, variantId: row.variantId, batchToken, oldPrice: row.currentPrice, recommendedPrice: row.recommended!,
          oldCost: row.cost, newCost: row.cost, ruleId,
        }).returning({ id: priceChangeProposals.id });
        await recordAuditInTx(tx, {
          businessId, actorUserId, locationId, entityType: "price_change_proposal", entityId: proposal!.id,
          action: "pricing.proposal.requested",
          metadata: { batchToken, reason: input.reason, method: row.method, revision: found.find((item) => item.id === row.variantId)!.revision },
        });
        row.submitted = true;
      } else {
        await materializePrice(tx, {
          businessId, actorUserId, locationId, variantId: row.variantId, oldPrice: row.currentPrice,
          newPrice: row.recommended!, cost: row.cost, ruleId, source: "bulk", reason: input.reason ?? null,
          auditAction: "pricing.price.bulk_applied", auditMetadata: { batchToken, method: row.method },
        });
        row.applied = true;
      }
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, locationId,
      action: input.requestApproval ? "pricing.bulk_submitted" : "pricing.bulk_update", entityType: "pricing",
      metadata: { batchToken, requested: rows.length, eligible: eligible.length, reason: input.reason,
        blocked: rows.filter((r) => r.blockedReason).length },
    });
    if (input.requestApproval) await notifyPricingApproval(tx, businessId, batchToken, eligible.length, locationId);
    return {
      rows, previewToken: null, appliedCount: input.requestApproval ? 0 : eligible.length,
      submittedCount: input.requestApproval ? eligible.length : 0,
    };
  });
}

export async function notifyPricingApproval(tx: DbTransaction, businessId: number, key: string, count: number, locationId: number | null = null) {
  await notifyInTx(tx, {
    businessId, kind: "pricing_approval_requested", title: "Pricing approval requested",
    body: `${count} price change${count === 1 ? "" : "s"} awaiting review.`,
    payload: { locationId },
    dedupeKey: `pricing:approval:${key}`, dedupeWindow: "exact",
  }, false);
}

export async function restoreHistoricalPrice(businessId: number, actorUserId: number, historyId: number, reason: string,
  accessibleLocations?: number[],
) {
  return db.transaction(async (tx) => {
    const [history] = await tx.select().from(productPriceHistory).where(and(
      eq(productPriceHistory.businessId, businessId), eq(productPriceHistory.id, historyId)));
    if (!history) throw new NotFoundError("Price history entry not found.");
    const [variant] = await tx.select({ price: productVariants.sellingPrice, floor: productVariants.minSellingPrice })
      .from(productVariants).where(and(eq(productVariants.businessId, businessId),
        eq(productVariants.id, history.variantId), eq(productVariants.status, "active"))).for("update");
    const [latest] = await tx.select({ id: productPriceHistory.id }).from(productPriceHistory).where(and(
      eq(productPriceHistory.businessId, businessId), eq(productPriceHistory.variantId, history.variantId)))
      .orderBy(desc(productPriceHistory.id)).limit(1);
    const [change] = await tx.select({ locationId: auditLog.locationId,
      scoped: sql<boolean>`coalesce(${auditLog.metadata}->>'scoped' = 'true', false)` }).from(auditLog).where(and(eq(auditLog.businessId, businessId),
      eq(auditLog.entityType, "product_variant"), eq(auditLog.entityId, history.variantId),
      sql`${auditLog.metadata}->>'historyId' = ${String(historyId)}`)).orderBy(desc(auditLog.id)).limit(1);
    if (change?.locationId != null && accessibleLocations && !accessibleLocations.includes(change.locationId)) {
      throw new NotFoundError("Price history entry not found.");
    }
    if (change?.scoped || !variant || latest?.id !== history.id || variant.price !== history.newPrice ||
        history.oldPrice == null || history.oldPrice === variant.price) {
      throw new ConflictError("This price change cannot be restored because it was scoped or superseded.");
    }
    const cost = await resolveVariantCost(tx, businessId, history.variantId, null);
    if (cost.status !== "available") throw new BadRequestError("The old price cannot be revalidated without current cost.");
    const check = await validateCatalogPrice(tx, businessId, history.variantId, history.oldPrice, variant.floor, cost.cost, null);
    if (check.blockedReason) throw new BadRequestError(check.blockedReason);
    return { historyId: await materializePrice(tx, {
      businessId, actorUserId, variantId: history.variantId, oldPrice: variant.price, newPrice: history.oldPrice,
      cost: cost.cost, ruleId: null, source: "manual", reason, locationId: change?.locationId ?? null,
      auditAction: "pricing.price.restored",
      auditMetadata: { reversesHistoryId: history.id },
    }) };
  });
}

// ---------------------------------------------------------------------------
// Mode A proposals — cost/rule changes become reviewable rows; approval is
// the sanctioned write. batchToken groups one sweep run.
// ---------------------------------------------------------------------------

function newBatchToken(): string {
  return `sweep-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Every variant an ACTIVE rule can reach, mirroring the resolution
 * precedence (variant > product > nearest category ancestor > global):
 * variant-scoped rules contribute themselves, product rules their variants,
 * category rules their subtree's variants, and a global rule the whole
 * catalog (capped). Both the Mode A generator and the Mode B sweep scan
 * exactly this set.
 */
async function ruleCoveredVariantIds(
  tx: DbTransaction,
  businessId: number,
): Promise<number[]> {
  const result = await tx.execute(sql`
    WITH RECURSIVE
    active_rules AS (
      SELECT category_id, product_id, variant_id
      FROM pricing_rules
      WHERE business_id = ${businessId} AND is_active = true
    ),
    cat_tree AS (
      SELECT r.category_id AS id
      FROM active_rules r
      WHERE r.category_id IS NOT NULL
      UNION
      SELECT c.id
      FROM categories c
      INNER JOIN cat_tree t ON c.parent_id = t.id
      WHERE c.business_id = ${businessId}
    ),
    covered AS (
      SELECT r.variant_id AS vid
      FROM active_rules r
      WHERE r.variant_id IS NOT NULL
      UNION
      SELECT pv.id
      FROM product_variants pv
      INNER JOIN active_rules r ON r.product_id = pv.product_id
      UNION
      SELECT pv.id
      FROM product_variants pv
      INNER JOIN products p ON p.id = pv.product_id
      WHERE p.business_id = ${businessId}
        AND p.category_id IN (SELECT id FROM cat_tree)
      UNION
      SELECT pv.id
      FROM product_variants pv
      WHERE pv.business_id = ${businessId}
        AND EXISTS (
          SELECT 1 FROM active_rules r
          WHERE r.category_id IS NULL AND r.product_id IS NULL AND r.variant_id IS NULL
        )
    )
    SELECT DISTINCT vid FROM covered LIMIT 1000
  `);
  return (result.rows as { vid: number }[]).map((r) => Number(r.vid));
}

export async function generateProposals(
  businessId: number,
  actorUserId: number | null,
): Promise<{
  batchToken: string;
  created: number;
  staled: number;
  unchanged: number;
}> {
  return db.transaction(async (tx) => {
    // Advisory lock: two concurrent sweeps would double-stale/create.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pricing-proposals:${businessId}`}))`);

    const variantIds = await ruleCoveredVariantIds(tx, businessId);

    const batchToken = newBatchToken();
    let created = 0;
    let staled = 0;
    let unchanged = 0;

    for (const variantId of variantIds) {
      const rec = await recommendForVariant(tx, businessId, variantId);
      if (rec.recommended == null || rec.blockedReason) {
        unchanged++;
        continue;
      }
      // Fixed-price protection (mirrors the auto-update sweep default): a
      // fixed rule is a deliberate price — the engine never proposes around it.
      if (rec.isFixedSource) {
        unchanged++;
        continue;
      }
      const pending = await tx
        .select()
        .from(priceChangeProposals)
        .where(
          and(
            eq(priceChangeProposals.businessId, businessId),
            eq(priceChangeProposals.variantId, variantId),
            eq(priceChangeProposals.status, "pending"),
            sql`${priceChangeProposals.batchToken} NOT LIKE 'bulk-%'`,
          ),
        );
      // Only a MOVED recommendation warrants a proposal — a recommendation
      // equal to the current price creates no proposal. If older pendings
      // exist, the recommendation moved BACK to the current price and those
      // pendings are obsolete.
      if (rec.recommended === rec.oldPrice) {
        if (pending.length > 0) {
          await tx
            .update(priceChangeProposals)
            .set({ status: "stale", updatedAt: new Date() })
            .where(
              and(
                eq(priceChangeProposals.businessId, businessId),
                eq(priceChangeProposals.variantId, variantId),
                eq(priceChangeProposals.status, "pending"),
                sql`${priceChangeProposals.batchToken} NOT LIKE 'bulk-%'`,
              ),
            );
          staled += pending.length;
        }
        unchanged++;
        continue;
      }
      const matching = pending.find(
        (p) =>
          p.oldPrice === rec.oldPrice &&
          Number(p.recommendedPrice) === rec.recommended &&
          (p.newCost == null
            ? rec.cost == null
            : rec.cost != null && Number(p.newCost) === rec.cost),
      );
      if (matching) {
        unchanged++;
        continue;
      }
      // Cost/price moved: stale the old pending rows, create fresh ones.
      if (pending.length > 0) {
        await tx
          .update(priceChangeProposals)
          .set({ status: "stale", updatedAt: new Date() })
          .where(
            and(
              eq(priceChangeProposals.businessId, businessId),
              eq(priceChangeProposals.variantId, variantId),
              eq(priceChangeProposals.status, "pending"),
              sql`${priceChangeProposals.batchToken} NOT LIKE 'bulk-%'`,
            ),
          );
        staled += pending.length;
      }
      const percentChange =
        rec.oldPrice > 0
          ? Math.round(((rec.recommended - rec.oldPrice) / rec.oldPrice) * 10000) / 100
          : null;
      await tx.insert(priceChangeProposals).values({
        businessId,
        variantId,
        batchToken,
        oldCost: rec.cost,
        newCost: rec.cost,
        oldPrice: rec.oldPrice,
        recommendedPrice: rec.recommended,
        percentChange: percentChange != null && Math.abs(percentChange) < 10_000 ? percentChange : null,
        status: "pending",
        ruleId: rec.ruleId,
      });
      created++;
    }

    await recordAuditInTx(tx as never, {
      businessId,
      actorUserId,
      action: "pricing.proposals.generated",
      entityType: "pricing",
      entityId: null,
      metadata: { batchToken, created, staled, unchanged, scanned: variantIds.length },
    });
    if (created) await notifyPricingApproval(tx, businessId, batchToken, created);
    return { batchToken, created, staled, unchanged };
  });
}

export async function listProposals(
  businessId: number,
  status: string | undefined,
  page: number,
  pageSize: number,
  allowedLocations: number[],
) {
  const conditions = [eq(priceChangeProposals.businessId, businessId)];
  conditions.push(sql`NOT EXISTS (SELECT 1 FROM audit_log a
    WHERE a.business_id = ${priceChangeProposals.businessId} AND a.entity_type = 'price_change_proposal'
      AND a.entity_id = ${priceChangeProposals.id} AND a.action = 'pricing.proposal.requested'
      AND a.location_id IS NOT NULL ${allowedLocations.length
        ? sql`AND a.location_id NOT IN (${sql.join(allowedLocations.map((id) => sql`${id}`), sql`, `)})`
        : sql``})`);
  if (status) {
    conditions.push(
      eq(
        priceChangeProposals.status,
        status as typeof priceChangeProposals.$inferSelect["status"],
      ),
    );
  }
  const where = and(...conditions);
  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(priceChangeProposals)
    .where(where);
  const count = countRows[0]?.count ?? 0;
  const rows = await db
    .select({
      proposal: priceChangeProposals,
      sku: productVariants.sku,
      productName: products.name,
      approval: sql<{ requesterId: number | null; requestReason: string | null } | null>`(
        SELECT jsonb_build_object('requesterId', a.actor_user_id, 'requestReason', a.metadata->>'reason')
        FROM audit_log a WHERE a.business_id = ${priceChangeProposals.businessId}
          AND a.entity_type = 'price_change_proposal' AND a.entity_id = ${priceChangeProposals.id}
          AND a.action = 'pricing.proposal.requested' LIMIT 1
      )`,
      rejectionReason: sql<string | null>`(
        SELECT a.metadata->>'reason' FROM audit_log a WHERE a.business_id = ${priceChangeProposals.businessId}
          AND a.entity_type = 'price_change_proposal' AND a.entity_id = ${priceChangeProposals.id}
          AND a.action = 'pricing.proposal.rejected' LIMIT 1
      )`,
    })
    .from(priceChangeProposals)
    .innerJoin(
      productVariants,
      and(
        eq(productVariants.id, priceChangeProposals.variantId),
        eq(productVariants.businessId, priceChangeProposals.businessId),
      ),
    )
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(where)
    .orderBy(desc(priceChangeProposals.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return {
    rows: rows.map(({ proposal, sku, productName, approval, rejectionReason }) => ({
      ...proposal,
      recommendedPrice: Number(proposal.recommendedPrice),
      oldPrice: proposal.oldPrice == null ? null : Number(proposal.oldPrice),
      oldCost: proposal.oldCost == null ? null : Number(proposal.oldCost),
      newCost: proposal.newCost == null ? null : Number(proposal.newCost),
      percentChange:
        proposal.percentChange == null ? null : Number(proposal.percentChange),
      sku,
      productName,
      requesterId: approval?.requesterId ?? null,
      requestReason: approval?.requestReason ?? null,
      rejectionReason,
    })),
    meta: {
      page,
      pageSize,
      total: count,
      totalPages: Math.max(1, Math.ceil(count / pageSize)),
    },
  };
}

export async function decideProposal(
  businessId: number,
  actorUserId: number | null,
  proposalId: number,
  decision: "approve" | "reject",
  reason: string | null,
  allowedLocations: number[],
) {
  const result = await db.transaction(async (tx) => {
    const [proposal] = await tx
      .select()
      .from(priceChangeProposals)
      .where(
        and(
          eq(priceChangeProposals.id, proposalId),
          eq(priceChangeProposals.businessId, businessId),
        ),
      )
      .for("update");
    if (!proposal) throw new NotFoundError("Proposal not found.");
    if (proposal.status !== "pending") {
      throw new ConflictError(`Proposal is ${proposal.status}, not pending.`);
    }
    const [request] = !proposal.batchToken.startsWith("bulk-") ? [] : await tx.select().from(auditLog)
      .where(and(eq(auditLog.businessId, businessId), eq(auditLog.entityType, "price_change_proposal"),
        eq(auditLog.entityId, proposalId), eq(auditLog.action, "pricing.proposal.requested"))).limit(1);
    const locationId = request?.locationId ?? null;
    if (locationId != null && !allowedLocations.includes(locationId)) {
      throw new ForbiddenError("You do not have access to this proposal's location.");
    }

    if (decision === "reject") {
      const [updated] = await tx
        .update(priceChangeProposals)
        .set({
          status: "rejected",
          decidedBy: actorUserId,
          decidedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(priceChangeProposals.id, proposalId))
        .returning();
      await recordAuditInTx(tx as never, {
        businessId,
        actorUserId,
        locationId,
        action: "pricing.proposal.rejected",
        entityType: "price_change_proposal",
        entityId: proposalId,
        metadata: { variantId: proposal.variantId, reason: reason ?? null },
      });
      return updated;
    }

    const [variant] = await tx.select({
      price: productVariants.sellingPrice, floor: productVariants.minSellingPrice,
      revision: sql<string>`${productVariants.updatedAt}::text`, status: productVariants.status,
    }).from(productVariants).where(and(eq(productVariants.businessId, businessId),
      eq(productVariants.id, proposal.variantId))).for("update");
    if (!variant) throw new NotFoundError("Variant not found.");
    if (request && request.actorUserId === actorUserId) {
      throw new ForbiddenError("Another authorized user must approve this bulk proposal.");
    }
    const price = Number(proposal.recommendedPrice);
    const costResolution = await resolveVariantCost(tx, businessId, proposal.variantId, locationId);
    const cost = costResolution.status === "available" ? costResolution.cost : null;
    const check = await validateCatalogPrice(tx, businessId, proposal.variantId, price, variant.floor, cost, locationId);
    const ruleRecommendation = request ? null : await recommendForVariant(tx, businessId, proposal.variantId);
    const altered = request
      ? request.metadata?.revision !== variant.revision
      : ruleRecommendation?.recommended !== price || Boolean(ruleRecommendation?.blockedReason);
    if (altered || Number(proposal.oldPrice) !== variant.price || cost !== proposal.newCost || check.blockedReason ||
        variant.status !== "active" || (proposal.batchToken.startsWith("bulk-") && !request)) {
      await tx
        .update(priceChangeProposals)
        .set({ status: "stale", updatedAt: new Date() })
        .where(eq(priceChangeProposals.id, proposalId));
      await recordAuditInTx(tx, {
        businessId, actorUserId, locationId, action: "pricing.proposal.stale", entityType: "price_change_proposal",
        entityId: proposalId, metadata: { variantId: proposal.variantId, reason: check.blockedReason },
      });
      return null;
    }

    await materializePrice(tx, {
      businessId,
      actorUserId,
      variantId: proposal.variantId,
      locationId,
      oldPrice: variant.price,
      newPrice: price,
      cost,
      ruleId: proposal.ruleId,
      source: "proposal",
      proposalId,
      reason: reason ?? (typeof request?.metadata?.reason === "string" ? request.metadata.reason : null),
      auditAction: "pricing.price.proposal_applied",
      auditMetadata: { approvedBy: actorUserId, requestedBy: request?.actorUserId ?? null, batchToken: proposal.batchToken },
    });
    const [updated] = await tx
      .update(priceChangeProposals)
      .set({
        status: "applied",
        decidedBy: actorUserId,
        decidedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(priceChangeProposals.id, proposalId))
      .returning();
    return updated;
  });
  if (!result) throw new ConflictError("The price, cost, or policy changed. Submit a fresh proposal for review.");
  return result;
}

export async function bulkApproveProposals(
  businessId: number,
  actorUserId: number | null,
  ids: number[],
  allowedLocations: number[],
): Promise<{ applied: number[]; failed: { id: number; error: string }[] }> {
  const applied: number[] = [];
  const failed: { id: number; error: string }[] = [];
  for (const id of new Set(ids)) {
    try {
      await decideProposal(businessId, actorUserId, id, "approve", null, allowedLocations);
      applied.push(id);
    } catch (err) {
      failed.push({
        id,
        error: err instanceof ConflictError || err instanceof ForbiddenError || err instanceof BadRequestError || err instanceof NotFoundError
          ? err.message : "Could not apply this proposal.",
      });
    }
  }
  return { applied, failed };
}

// ---------------------------------------------------------------------------
// Mode B auto-update sweep — opt-in (pricing_settings.auto_update_enabled),
// advisory-lock deduped, fixed-price protected, floor-respecting.
// ---------------------------------------------------------------------------

export async function runAutoUpdateSweep(
  businessId: number,
  actorUserId: number | null,
): Promise<{
  applied: number;
  skipped: number;
  blocked: { variantId: number; reason: string }[];
  unchanged: number;
}> {
  const settings = await getPricingSettingsView(businessId);
  if (!settings.autoUpdateEnabled) {
    throw new ConflictError(
      "Auto-update is disabled — enable it in Pricing Settings first.",
    );
  }

  return db.transaction(async (tx) => {
    // Dedupe: a second concurrent sweep is REJECTED, not queued (report §12.8).
    const lock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtext(${`pricing-auto-update:${businessId}`})) AS acquired`,
    );
    const acquired = (lock.rows[0] as { acquired: boolean } | undefined)?.acquired;
    if (!acquired) {
      throw new ConflictError("An auto-update sweep is already running.");
    }

    const variantIds = await ruleCoveredVariantIds(tx, businessId);

    let applied = 0;
    let skipped = 0;
    let unchanged = 0;
    const blocked: { variantId: number; reason: string }[] = [];

    for (const variantId of variantIds) {
      await tx.select({ id: productVariants.id }).from(productVariants)
        .where(and(eq(productVariants.businessId, businessId), eq(productVariants.id, variantId))).for("update");
      const rec = await recommendForVariant(tx, businessId, variantId);
      // Fixed-price protection: manually-managed fixed prices are never
      // swept unless the business explicitly enabled it.
      if (rec.isFixedSource && !settings.autoUpdateFixedPrices) {
        skipped++;
        continue;
      }
      if (rec.recommended == null) {
        if (rec.blockedReason) {
          blocked.push({ variantId, reason: rec.blockedReason });
        } else {
          unchanged++;
        }
        continue;
      }
      if (rec.blockedReason) {
        blocked.push({ variantId, reason: rec.blockedReason });
        continue;
      }
      if (rec.recommended === rec.oldPrice) {
        unchanged++;
        continue;
      }
      await materializePrice(tx, {
        businessId,
        actorUserId,
        variantId,
        oldPrice: rec.oldPrice,
        newPrice: rec.recommended,
        cost: rec.cost,
        ruleId: rec.ruleId,
        source: "auto_update",
        reason: null,
        auditAction: "pricing.price.auto_updated",
      });
      applied++;
    }

    await recordAuditInTx(tx as never, {
      businessId,
      actorUserId,
      action: "pricing.auto_update.run",
      entityType: "pricing",
      entityId: null,
      metadata: { scanned: variantIds.length, applied, skipped, blocked: blocked.length, unchanged },
    });
    return { applied, skipped, blocked, unchanged };
  });
}
