import { createHash, createHmac, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { loadInventoryHealth, type LoadedHealth } from "../inventoryHealth/inventoryHealth.service.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { amountToMicros } from "../landed-cost/landed-cost.money.js";
import { lineNetValue } from "../purchases/purchaseFinancials.service.js";
import { assertProcurementPurchaseTotals } from "../purchases/purchasePrecision.js";
import { createPurchaseInTx } from "../purchases/purchases.service.js";
import { loadReplenishmentContext, projectForSupplier, type ProjectionOptions } from "../replenishment/replenishment.service.js";
import { buildScenarios, groupPurchaseLines, type OrderChoice } from "./purchasePlanning.calculations.js";
import { readCurrentRfqLinks, readDemandSignals, readPlanningCatalog, readSupplierEvidence, type SupplierEvidence } from "./purchasePlanning.query.js";
import { addDays, chooseOrderUnit, estimatedFreight, priceForQuantity, quantityFitsUnit, type PlanningUnit } from "./purchasePlanning.sourcing.js";
import { draftInput, type ComparisonInput, type DraftInput } from "./purchasePlanning.schema.js";

interface PlanningScope { businessId: number; locationId: number; actorUserId: number; canReadDemand?: boolean }
const audience = "ezpos-purchase-plan";
const approvedAction = "purchase_plan.approved";
const tokenType = "ezpos-purchase-plan+jwt";
const key = createHmac("sha256", env.jwtSecret).update(audience).digest();
const draftClaims = z.object({
  businessId: z.number(), locationId: z.number(), preparedBy: z.number(),
  jti: z.uuid(), fingerprint: z.string(), intent: draftInput,
});
const createdOrders = z.array(z.object({ id: z.number(), purchaseOrderNumber: z.string() })).min(1);

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type PlanningOptions = Omit<ComparisonInput, "variantIds">;
type StockHealth = LoadedHealth["rows"][number];

async function compareVariant(
  tx: Tx, scope: PlanningScope, variant: Awaited<ReturnType<typeof readPlanningCatalog>>[number],
  offers: SupplierEvidence[], input: PlanningOptions, health: StockHealth | undefined,
) {
  const { businessId, locationId } = scope;
  const { variantId } = variant;
  const context = await loadReplenishmentContext(tx, businessId, locationId, variantId, input);
  const { demand, stock, purchaseUnits } = context;
  const defaultPurchaseUnit = purchaseUnits.units.find(({ isDefaultPurchase }) => isDefaultPurchase) ?? purchaseUnits.units[0]!;
  const asPlanningUnit = ({ uomConversionId, conversionFactor, unitName }: typeof defaultPurchaseUnit): PlanningUnit => ({
    conversionId: uomConversionId, factor: conversionFactor, label: unitName,
    multiple: uomConversionId === null && stock.soldByWeight ? 0.001 : 1,
  });
  const units = purchaseUnits.units.map(asPlanningUnit);
  const unit = asPlanningUnit(defaultPurchaseUnit);
  const today = demand.forecastStart;
  const options: ProjectionOptions = {
    ...input, reviewDays: 14, safetyStock: input.safetyUnits === undefined ? { method: "unconfigured" } : { method: "fixed", units: input.safetyUnits },
    packConversionId: unit.conversionId ?? undefined, minimumOrderQuantity: 0, maximumOrderQuantity: null,
  };
  const alternatives = [];
  for (const evidence of offers) {
    const plan = await projectForSupplier(tx, context, options, evidence);
    const { leadTime, stockout, recommendation } = plan;
    const by = recommendation.protectionDays === null ? null : addDays(plan.projectionStart, recommendation.protectionDays);
    // Unconfirmed purchase orders can still be commitments. Count each commitment once against additional purchasing.
    const pendingUnits = plan.inbound.reduce((sum, line) => sum + (line.kind === "purchase" && line.supplierResponse !== "rejected" &&
      !(line.timing === "scheduled" && line.expectedDate && by && line.expectedDate < by) ? line.quantity : 0), 0);
    const remainingNeed = Math.max(0, (recommendation.targetGap ?? 0) - pendingUnits);
    const sourced = chooseOrderUnit(units, unit, evidence, today, remainingNeed, recommendation.purchaseUnits !== null);
    const estimatedArrival = leadTime.days === null ? null : addDays(today, leadTime.days);
    const availabilityRecent = evidence.availability === "available" && evidence.availabilityCheckedOn !== null &&
      evidence.availabilityCheckedOn <= today && evidence.availabilityCheckedOn >= addDays(today, -7);
    const exclusions = [];
    if (!evidence.active) exclusions.push("supplier_inactive");
    if (!evidence.locationEligible) exclusions.push("supplier_location_restricted");
    if (evidence.availability === "unavailable" || evidence.availability === "discontinued") exclusions.push("catalog_unavailable");
    if (input.requireAvailable && !availabilityRecent) exclusions.push("availability_unverified");
    if (input.deliveryDeadline && (!estimatedArrival || estimatedArrival > input.deliveryDeadline)) exclusions.push("misses_delivery_deadline");
    if (sourced.unitIssue) exclusions.push(sourced.unitIssue);
    const dailyDemand = demand.forecast.selected?.dailyUnits ?? 0;
    const projectedCoverage = dailyDemand > 0 && sourced.suggestedQuantity !== null && recommendation.position !== null
      ? Math.round((recommendation.position + pendingUnits + sourced.suggestedQuantity * sourced.unit.factor) / dailyDemand * 10) / 10 : null;
    const expiringSoon = stock.lots.some((lot) => lot.expiryDate !== null && lot.expiryDate <= addDays(today, 14));
    const deadOrUnsold = health?.classification === "dead_stock" || health?.classification === "never_sold";
    // Retain the expiry-aware projection as the authority. Avoid buying into stale stock when it still covers the review period.
    if (deadOrUnsold && !expiringSoon && plan.coverageDays !== null && plan.coverageDays >= options.reviewDays) {
      exclusions.push("existing_slow_stock_covers_review");
    }
    const termsCurrent = evidence.termsCurrency === evidence.currency;
    const standardDeliveryFee = termsCurrent ? evidence.standardDeliveryFee : null;
    const freeDeliveryMinimum = termsCurrent ? evidence.freeDeliveryMinimum : null;
    const suggestedQuantity = exclusions.length ? null : sourced.suggestedQuantity;
    const merchandise = suggestedQuantity === null || sourced.unitPrice === null ? null
      : roundMoney(suggestedQuantity * sourced.unitPrice);
    const deliveryEstimate = merchandise === null ? null : estimatedFreight(merchandise, standardDeliveryFee, freeDeliveryMinimum);
    const estimatedTotal = merchandise === null || deliveryEstimate === null ? null : roundMoney(merchandise + deliveryEstimate);
    alternatives.push({
      supplierId: evidence.supplierId, supplierName: evidence.supplierName,
      minimumOrderValue: evidence.minimumOrderValue, targetOrderValue: evidence.targetOrderValue,
      paymentTermDays: evidence.paymentTermDays, advancePaymentPercent: evidence.advancePaymentPercent,
      qualityScore: evidence.qualityScore, qualitySamples: evidence.qualitySamples,
      standardDeliveryFee, freeDeliveryMinimum, estimatedTotal,
      suggestedQuantity, unit: sourced.unit, unitPrice: sourced.unitPrice, minimumQuantity: sourced.minimumQuantity,
      priceSource: sourced.priceSource, priceDate: sourced.priceDate, landedBaseCost: evidence.landedCost,
      receiptBaseCost: evidence.receiptCost, availability: evidence.availability, availabilityCheckedOn: evidence.availabilityCheckedOn,
      availabilityRecent, exclusions, projectedCoverage,
      quoteValidThrough: sourced.priceSource === "catalog_quote" ? sourced.catalog?.validThrough ?? null : null,
      hasExpiredCatalogQuote: evidence.offers.some((offer) => offer.validThrough !== null && offer.validThrough < today),
      pendingUnits, leadDays: leadTime.days, leadSource: leadTime.source,
      onTimeRate: leadTime.lateRate === null ? null : 1 - leadTime.lateRate, deliverySamples: leadTime.full.samples,
      estimatedArrival, daysToStockout: stockout?.daysRemaining ?? null, stockoutDate: stockout?.date ?? null,
      stockoutBeforeReceipt: recommendation.stockoutBeforeNewReceipt, urgency: plan.urgency,
      orderBy: recommendation.orderBy, reason: recommendation.reason ??
        (suggestedQuantity === null && pendingUnits > 0 && !exclusions.length ? "pending_orders_cover_need" : null),
      pricing: { evidence, catalog: sourced.catalog, unit: sourced.unit, today },
      supply: plan.projectedInventory,
    });
  }
  const stockFingerprint = digest({ stock, forecast: demand.forecast.selected, today,
    health: health && { classification: health.classification, available: health.metrics.available, coverage: health.metrics.coverageDays } });
  return {
    ...variant, onHand: stock.onHand, forecastDemand: demand.forecast.selected?.horizonUnits ?? null,
    forecastConfidence: demand.forecast.confidence.level,
    health: health ? { classification: health.classification, reason: health.reason, coverageDays: health.metrics.coverageDays } : null,
    expiringUnits: stock.lots.filter((lot) => lot.expiryDate !== null && lot.expiryDate <= addDays(today, 14)).reduce((sum, lot) => sum + lot.quantity, 0),
    available: health && !health.metrics.mismatched ? health.metrics.available : null,
    today, unit, alternatives, stockFingerprint,
  };
}

type ComparedVariant = Awaited<ReturnType<typeof compareVariant>>;
type Alternative = ComparedVariant["alternatives"][number];

function rankSuppliers(alternatives: Alternative[], priority: PlanningOptions["priority"]) {
  const eligible = alternatives.filter((offer) => offer.suggestedQuantity !== null && offer.unitPrice !== null);
  const lead = (offer: Alternative) => offer.leadDays ?? Infinity;
  const reliability = (offer: Alternative) => offer.deliverySamples >= 3 && offer.onTimeRate !== null ? offer.onTimeRate : -1;
  const unitCost = (offer: Alternative) => (offer.estimatedTotal === null
    ? offer.unitPrice! : offer.estimatedTotal / offer.suggestedQuantity!) / offer.unit.factor;
  return eligible.sort((a, b) => Number(a.stockoutBeforeReceipt) - Number(b.stockoutBeforeReceipt) ||
    (a.stockoutBeforeReceipt && b.stockoutBeforeReceipt ? lead(a) - lead(b) : 0) ||
    (priority === "reliability" ? reliability(b) - reliability(a) || (b.qualityScore ?? -1) - (a.qualityScore ?? -1) : 0) ||
    (priority === "balanced" ? Number(b.availabilityRecent) - Number(a.availabilityRecent) : 0) ||
    unitCost(a) - unitCost(b) || reliability(b) - reliability(a) || lead(a) - lead(b) || a.supplierId - b.supplierId);
}

async function compareInTx(
  tx: Tx, scope: PlanningScope, variantIds: number[], input: PlanningOptions,
  suppliersByVariant?: Map<number, number>,
) {
  const variants = await readPlanningCatalog(tx, scope.businessId, variantIds);
  if (variants.length !== variantIds.length) throw new NotFoundError("An active variant in this plan could not be found.");
  const rfqs = await readCurrentRfqLinks(tx, scope.businessId, scope.locationId, variantIds);
  const offers = await readSupplierEvidence(tx, scope.businessId, scope.locationId, variantIds, rfqs);
  const health = await loadInventoryHealth(scope.businessId, [scope.locationId], new Date(), undefined, variantIds, tx);
  const healthByVariant = new Map(health.rows.map((row) => [row.fact.variantId, row]));
  const results = [];
  for (const variant of variants) {
    const supplier = suppliersByVariant?.get(variant.variantId);
    results.push(await compareVariant(tx, scope, variant, offers.filter((offer) =>
      offer.variantId === variant.variantId && (supplier === undefined || offer.supplierId === supplier)), input, healthByVariant.get(variant.variantId)));
  }
  return { results, rfqs };
}

function orderChoice(variantId: number, offer: Alternative, quantity: number, unitPrice: number): OrderChoice {
  return {
    variantId, quantity, unitPrice, supplierId: offer.supplierId, supplierName: offer.supplierName,
    minimumOrderValue: offer.minimumOrderValue, targetOrderValue: offer.targetOrderValue,
    advancePaymentPercent: offer.advancePaymentPercent,
    standardDeliveryFee: offer.standardDeliveryFee, freeDeliveryMinimum: offer.freeDeliveryMinimum,
    estimatedArrival: offer.estimatedArrival, daysToStockout: offer.daysToStockout, urgency: offer.urgency,
  };
}

function splitAdvice(variantId: number, alternatives: Alternative[], budget: number | null) {
  const fast = alternatives.find((offer) => !offer.stockoutBeforeReceipt && offer.estimatedArrival !== null);
  if (!fast || fast.daysToStockout === null) return null;
  const costFor = (offer: Alternative, baseUnits: number) => {
    const quantity = Number((baseUnits / offer.unit.factor).toFixed(3));
    if (quantity * offer.unit.factor !== baseUnits || quantity < (offer.minimumQuantity ?? 0) ||
      quantity > offer.suggestedQuantity! || !quantityFitsUnit(quantity, offer.unit)) return null;
    const { unitPrice } = priceForQuantity(offer.pricing, quantity);
    if (unitPrice === null) return null;
    const group = groupPurchaseLines([orderChoice(variantId, offer, quantity, unitPrice)])[0]!;
    return group.meetsMinimum && group.freight !== null ? group : null;
  };
  const fastOnly = costFor(fast, fast.suggestedQuantity! * fast.unit.factor);
  if (!fastOnly) return null;
  for (const later of alternatives) {
    if (later.supplierId === fast.supplierId || !later.stockoutBeforeReceipt || !later.estimatedArrival ||
      later.estimatedArrival <= fast.estimatedArrival!) continue;
    const bridge = fast.supply.filter((day) => day.day >= fast.estimatedArrival! && day.day < later.estimatedArrival!)
      .reduce((sum, day) => sum + day.unmet, 0);
    if (bridge <= 0) continue;
    const packageSize = fast.unit.factor * fast.unit.multiple;
    const immediate = Number((Math.ceil(bridge / packageSize - 1e-8) * packageSize).toFixed(3));
    const cap = Math.min(fast.suggestedQuantity! * fast.unit.factor, later.suggestedQuantity! * later.unit.factor);
    const laterPackageSize = later.unit.factor * later.unit.multiple;
    const routine = Number((Math.floor((cap - immediate) / laterPackageSize + 1e-8) * laterPackageSize).toFixed(3));
    if (routine <= 0 || immediate + routine + 1e-8 < cap) continue;
    const first = costFor(fast, immediate);
    const second = costFor(later, routine);
    if (!first || !second) continue;
    const total = roundMoney(first.total + second.total);
    if (total < fastOnly.total && (budget === null || total <= budget)) {
      return {
        total, fastOnlyTotal: fastOnly.total, immediateBaseUnits: immediate, routineBaseUnits: routine,
        fastSupplier: fast.supplierName, routineSupplier: later.supplierName,
        fastArrival: fast.estimatedArrival, routineArrival: later.estimatedArrival,
      };
    }
  }
  return null;
}

export async function comparePurchaseSuppliers(scope: PlanningScope, input: ComparisonInput) {
  return db.transaction(async (tx) => {
    const { results: variants, rfqs } = await compareInTx(tx, scope, input.variantIds, input);
    const demand = scope.canReadDemand ? await readDemandSignals(tx, scope.businessId, scope.locationId, input.variantIds, input.window) : null;
    const defaults: OrderChoice[] = [];
    const budgetAlternatives: OrderChoice[] = [];
    const results = variants.map(({ stockFingerprint: _fingerprint, ...variant }) => {
      const ranked = rankSuppliers(variant.alternatives, input.priority);
      const supplier = ranked[0];
      if (supplier) defaults.push(orderChoice(variant.variantId, supplier, supplier.suggestedQuantity!, supplier.unitPrice!));
      for (const offer of ranked) {
        budgetAlternatives.push({ ...orderChoice(variant.variantId, offer, offer.suggestedQuantity!, offer.unitPrice!),
          urgency: supplier!.urgency, daysToStockout: supplier!.daysToStockout });
      }
      const alternatives = variant.alternatives.map(({ pricing: _pricing, supply: _supply, ...offer }) => ({
        ...offer,
        quotation: rfqs.find((rfq) => rfq.variantId === variant.variantId && rfq.supplierId === offer.supplierId) ?? null,
      }));
      return { ...variant, alternatives, recommendedSupplierId: supplier?.supplierId ?? null,
        demandSignal: demand?.get(variant.variantId) ?? null, split: splitAdvice(variant.variantId, ranked, input.budget),
        recommendationBasis: !supplier ? null : ranked.some((offer) => offer.stockoutBeforeReceipt) && !supplier.stockoutBeforeReceipt
          ? "before_stockout" : supplier.stockoutBeforeReceipt ? "earliest_late_arrival" : input.priority,
      };
    });
    const { rows } = await tx.execute<{currency: string}>(sql`SELECT currency FROM businesses WHERE id = ${scope.businessId}`);
    const scenarios = buildScenarios(defaults, input.budget, budgetAlternatives).map((scenario) => {
      const selected = new Set(scenario.selected.map(({ variantId }) => variantId));
      const deferred = results.filter(({ variantId }) => !selected.has(variantId));
      return {
        ...scenario, deferredVariantIds: deferred.map(({ variantId }) => variantId),
        deferredStockoutRisks: deferred.filter(({ alternatives }) => alternatives.some(({ daysToStockout }) => daysToStockout !== null)).length,
      };
    });
    return { variants: results, scenarios, currency: rows[0]!.currency };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function comparePurchaseAtTransferQuantity(tx: Tx, scope: PlanningScope, variantId: number,
  options: Pick<PlanningOptions, "window" | "horizon" | "safetyUnits">, baseQuantity: number, deadline: string) {
  const { results } = await compareInTx(tx, scope, [variantId], {
    ...options, budget: null, deliveryDeadline: deadline, requireAvailable: false, priority: "balanced",
  });
  return (results[0]?.alternatives ?? []).flatMap((offer) => {
    const entered = Math.round(baseQuantity / offer.unit.factor * 1000) / 1000;
    if (offer.exclusions.length || !offer.estimatedArrival || entered < (offer.minimumQuantity ?? 0) ||
      Math.abs(entered * offer.unit.factor - baseQuantity) > 1e-8 || !quantityFitsUnit(entered, offer.unit)) return [];
    const { unitPrice, priceSource } = priceForQuantity(offer.pricing, entered);
    if (unitPrice === null) return [];
    const subtotal = roundMoney(unitPrice * entered);
    if (subtotal < (offer.minimumOrderValue ?? 0)) return [];
    const freight = estimatedFreight(subtotal, offer.standardDeliveryFee, offer.freeDeliveryMinimum);
    return [{ supplierId: offer.supplierId, supplierName: offer.supplierName, estimatedArrival: offer.estimatedArrival,
      quantity: baseQuantity, estimatedTotal: freight === null ? null : roundMoney(subtotal + freight), priceSource }];
  }).sort((a, b) => (a.estimatedTotal ?? Infinity) - (b.estimatedTotal ?? Infinity) || a.supplierId - b.supplierId);
}

async function reviewInTx(tx: Tx, scope: PlanningScope, input: DraftInput) {
  const { results: variants } = await compareInTx(tx, scope, input.lines.map(({ variantId }) => variantId), input,
    new Map(input.lines.map(({ variantId, supplierId }) => [variantId, supplierId])));
  const lines = variants.map((variant) => {
    const chosen = input.lines.find(({ variantId }) => variantId === variant.variantId)!;
    const offer = variant.alternatives[0];
    if (!offer || offer.suggestedQuantity === null) throw new BadRequestError(`No orderable recommendation is available for ${variant.name} with that supplier.`);
    const quantity = chosen.quantity ?? offer.suggestedQuantity;
    if (quantity > offer.suggestedQuantity + 1e-8 || quantity < (offer.minimumQuantity ?? 0) ||
      !quantityFitsUnit(quantity, offer.unit)) {
      throw new BadRequestError(`Choose a quantity for ${variant.name} within its current recommendation and supplier pack limits.`);
    }
    const estimate = priceForQuantity(offer.pricing, quantity);
    const unitPrice = chosen.unitPrice ?? estimate.unitPrice;
    if (unitPrice === null) throw new BadRequestError(`Enter a reviewed unit price for ${variant.name}.`);
    return {
      ...orderChoice(variant.variantId, offer, quantity, unitPrice),
      ...estimate, unitPrice, name: variant.name, sku: variant.sku, unit: offer.unit,
      forecastDemand: variant.forecastDemand, onHand: variant.onHand,
      suggestedQuantity: offer.suggestedQuantity, orderBy: offer.orderBy,
      priceSource: chosen.unitPrice === undefined ? estimate.priceSource : "manual" as const,
      ...(chosen.freight === undefined ? {} : { freight: chosen.freight }),
    };
  });
  const groups = groupPurchaseLines(lines);
  const invalid = groups.find((group) => !group.meetsMinimum || group.total > 99_999_999.99);
  if (invalid) throw new BadRequestError(`The purchase total for ${invalid.supplierName} is outside its permitted order range.`);
  const total = roundMoney(groups.reduce((sum, group) => sum + group.total, 0));
  if (input.budget !== null && total > input.budget) throw new BadRequestError("The reviewed orders exceed the purchase budget.");
  const fingerprint = digest({
    groups, total, evidence: variants.map(({ stockFingerprint, alternatives }) => ({ stockFingerprint, alternatives })),
  });
  return { groups, total, fingerprint, purchaseDate: variants[0]!.today };
}

export async function previewPurchaseDraft(scope: PlanningScope, intent: DraftInput) {
  const { groups, total, fingerprint } = await db.transaction((tx) => reviewInTx(tx, scope, intent),
    { isolationLevel: "repeatable read", accessMode: "read only" });
  const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;
  const draftToken = await new SignJWT({
    businessId: scope.businessId, locationId: scope.locationId, preparedBy: scope.actorUserId, fingerprint, intent,
  }).setProtectedHeader({ alg: "HS256", typ: tokenType }).setAudience(audience).setJti(randomUUID()).setExpirationTime(expiresAt).sign(key);
  return { draftToken, groups, total, expiresAt: new Date(expiresAt * 1000).toISOString(),
    remainingBudget: intent.budget === null ? null : roundMoney(intent.budget - total) };
}

function retryable(error: unknown): boolean {
  const value = error as { code?: string; cause?: unknown } | null;
  return value?.code === "40001" || value?.code === "40P01" || value?.code === "55P03" || Boolean(value?.cause && retryable(value.cause));
}

export async function approvePurchaseDraft(scope: PlanningScope, token: string) {
  const draft = await jwtVerify(token, key, { audience, typ: tokenType, algorithms: ["HS256"] })
    .then(({ payload }) => draftClaims.parse(payload))
    .catch(() => { throw new ConflictError("This purchase draft has expired or is invalid. Review a new draft."); });
  if (draft.businessId !== scope.businessId || draft.locationId !== scope.locationId) {
    throw new NotFoundError("Purchase draft not found in this location.");
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx.execute(sql`SET LOCAL statement_timeout = '12s'`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(483115, ${scope.businessId})`);
        const [prior] = await tx.select({ metadata: auditLog.metadata }).from(auditLog).where(and(
          eq(auditLog.businessId, scope.businessId), eq(auditLog.locationId, scope.locationId),
          eq(auditLog.action, approvedAction), eq(auditLog.requestId, draft.jti),
        )).limit(1);
        if (prior) return { purchases: createdOrders.parse(prior.metadata["purchases"]), replayed: true };
        const reviewed = await reviewInTx(tx, scope, draft.intent).catch((error: unknown) => {
          if (error instanceof BadRequestError || error instanceof NotFoundError) {
            throw new ConflictError("Purchase planning evidence has changed. Review a new draft before approving.");
          }
          throw error;
        });
        if (reviewed.fingerprint !== draft.fingerprint) {
          throw new ConflictError("Purchase planning evidence has changed. Review a new draft before approving.");
        }
        const purchases = [];
        for (const group of reviewed.groups) {
          const purchase = await createPurchaseInTx(tx, scope.businessId, {
            supplierId: group.supplierId,
            purchaseDate: new Date(reviewed.purchaseDate),
            notes: "Approved from Inventory Intelligence purchase planning",
            discount: 0, discountBasis: "fixed", tax: 0, shippingCost: group.freight ?? 0,
            items: group.items.map((line) => ({
              variantId: line.variantId, quantity: line.quantity, purchasePrice: line.unitPrice,
              uomConversionId: line.unit.conversionId, discount: 0, tax: 0,
            })),
          }, { locationId: scope.locationId, expectedDeliveryDate: group.estimatedArrival });
          await assertProcurementPurchaseTotals(tx, scope, purchase.id, group.total, new Map(group.items.map((line) =>
            [line.variantId, amountToMicros(lineNetValue({ ...line, discount: 0, tax: 0 }))])));
          purchases.push(purchase);
        }
        await recordAuditInTx(tx, {
          businessId: scope.businessId, locationId: scope.locationId, actorUserId: scope.actorUserId,
          action: approvedAction, entityType: "purchase_plan", entityId: purchases[0]!.id, requestId: draft.jti,
          metadata: { preparedBy: draft.preparedBy, total: reviewed.total, budget: draft.intent.budget, purchases },
        });
        return { purchases, replayed: false };
      }, { isolationLevel: "serializable" });
    } catch (error) {
      if (!retryable(error)) throw error;
    }
  }
  throw new ConflictError("Stock or purchasing activity changed concurrently. Review the draft and try again.");
}
