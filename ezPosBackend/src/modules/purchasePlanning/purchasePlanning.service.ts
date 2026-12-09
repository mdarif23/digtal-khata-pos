import { createHash, createHmac, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { createPurchaseInTx } from "../purchases/purchases.service.js";
import { loadReplenishmentContext, projectForSupplier, type ProjectionOptions } from "../replenishment/replenishment.service.js";
import { buildScenarios, groupPurchaseLines, type OrderChoice } from "./purchasePlanning.calculations.js";
import { readPlanningCatalog, readSupplierEvidence, type SupplierEvidence } from "./purchasePlanning.query.js";
import { draftInput, type ComparisonInput, type DraftInput } from "./purchasePlanning.schema.js";

interface PlanningScope { businessId: number; locationId: number; actorUserId: number }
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
const addDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

function priceEstimate(evidence: SupplierEvidence, factor: number) {
  const quote = evidence.quotePrice !== null && (evidence.receiptDate === null || evidence.quoteDate! >= evidence.receiptDate);
  const price = quote ? evidence.quotePrice! / (evidence.quotedPackage ?? 1) : evidence.receiptCost;
  return {
    unitPrice: price === null ? null : roundMoney(price * factor),
    priceSource: price === null ? null : quote ? "observed_quote" as const : "accepted_receipt" as const,
    priceDate: quote ? evidence.quoteDate : evidence.receiptDate,
    receiptBaseCost: evidence.receiptCost,
    landedBaseCost: evidence.landedCost,
  };
}

async function compareVariant(
  tx: Tx, scope: PlanningScope, variant: Awaited<ReturnType<typeof readPlanningCatalog>>[number],
  offers: SupplierEvidence[], input: Pick<ComparisonInput, "window" | "horizon">,
) {
  const { businessId, locationId } = scope;
  const { variantId } = variant;
  const context = await loadReplenishmentContext(tx, businessId, locationId, variantId, input);
  const { demand, stock, purchaseUnits } = context;
  const unit = purchaseUnits.units.find(({ isDefaultPurchase }) => isDefaultPurchase) ?? purchaseUnits.units[0]!;
  const conversionId = unit.uomConversionId;
  const factor = unit.conversionFactor;
  const multiple = conversionId === null && stock.soldByWeight ? 0.001 : 1;
  const options: ProjectionOptions = {
    ...input, reviewDays: 14, safetyStock: { method: "unconfigured" }, packConversionId: conversionId ?? undefined,
    minimumOrderQuantity: 0, maximumOrderQuantity: null,
  };
  const alternatives = [];
  for (const evidence of offers) {
    const plan = await projectForSupplier(tx, context, options, evidence);
    const { leadTime, stockout, recommendation } = plan;
    const by = recommendation.protectionDays === null ? null : addDays(plan.projectionStart, recommendation.protectionDays);
    // Pending branch POs are purchasing commitments even when their dates/acceptance
    // are too uncertain to be usable supply in a stockout projection.
    const pendingUnits = plan.inbound.reduce((sum, line) => sum + (line.kind === "purchase" && line.supplierResponse !== "rejected" &&
      !(line.timing === "scheduled" && line.expectedDate && by && line.expectedDate < by) ? line.quantity : 0), 0);
    const remainingNeed = Math.max(0, (recommendation.targetGap ?? 0) - pendingUnits);
    const suggestedQuantity = recommendation.purchaseUnits === null || remainingNeed <= 1e-8
      ? null : Math.min(recommendation.purchaseUnits, Math.ceil((remainingNeed / factor - 1e-8) / multiple) * multiple);
    const estimate = priceEstimate(evidence, factor);
    alternatives.push({
      supplierId: evidence.supplierId, supplierName: evidence.supplierName,
      minimumOrderValue: evidence.minimumOrderValue, targetOrderValue: evidence.targetOrderValue,
      ...estimate, suggestedQuantity: suggestedQuantity && suggestedQuantity > 0 ? Number(suggestedQuantity.toFixed(3)) : null,
      pendingUnits, leadDays: leadTime.days, leadSource: leadTime.source,
      onTimeRate: leadTime.lateRate === null ? null : 1 - leadTime.lateRate, deliverySamples: leadTime.full.samples,
      estimatedArrival: leadTime.days === null ? null : addDays(plan.projectionStart, leadTime.days),
      daysToStockout: stockout?.daysRemaining ?? null, stockoutDate: stockout?.date ?? null,
      stockoutBeforeReceipt: recommendation.stockoutBeforeNewReceipt, urgency: plan.urgency,
      orderBy: recommendation.orderBy, reason: recommendation.reason ??
        (suggestedQuantity === null && pendingUnits > 0 ? "pending_orders_cover_need" : null),
    });
  }
  const stockFingerprint = digest({ stock, forecast: demand.forecast.selected, today: demand.forecastStart });
  return {
    ...variant,
    onHand: stock.onHand, forecastDemand: demand.forecast.selected?.horizonUnits ?? null,
    today: demand.forecastStart, unit: { conversionId, factor, label: unit.unitName, multiple },
    alternatives, stockFingerprint,
  };
}

type ComparedVariant = Awaited<ReturnType<typeof compareVariant>>;
type Alternative = ComparedVariant["alternatives"][number];

function pickSupplier(alternatives: Alternative[]) {
  const eligible = alternatives.filter((offer) => offer.suggestedQuantity !== null && offer.unitPrice !== null);
  return [...eligible].sort((a, b) => Number(a.stockoutBeforeReceipt) - Number(b.stockoutBeforeReceipt) ||
    (a.stockoutBeforeReceipt && b.stockoutBeforeReceipt ? (a.leadDays ?? Infinity) - (b.leadDays ?? Infinity) : 0) ||
    a.unitPrice! - b.unitPrice! || (a.leadDays ?? Infinity) - (b.leadDays ?? Infinity) || a.supplierId - b.supplierId)[0];
}

async function compareInTx(
  tx: Tx, scope: PlanningScope, variantIds: number[], input: Pick<ComparisonInput, "window" | "horizon">,
  suppliersByVariant?: Map<number, number>,
) {
  const variants = await readPlanningCatalog(tx, scope.businessId, variantIds);
  if (variants.length !== variantIds.length) throw new NotFoundError("An active variant in this plan could not be found.");
  const offers = await readSupplierEvidence(tx, scope.businessId, scope.locationId, variantIds);
  const results = [];
  for (const variant of variants) {
    const supplier = suppliersByVariant?.get(variant.variantId);
    results.push(await compareVariant(tx, scope, variant, offers.filter((offer) =>
      offer.variantId === variant.variantId && (supplier === undefined || offer.supplierId === supplier)), input));
  }
  return results;
}

export async function comparePurchaseSuppliers(scope: PlanningScope, input: ComparisonInput) {
  return db.transaction(async (tx) => {
    const variants = await compareInTx(tx, scope, input.variantIds, input);
    const defaults: OrderChoice[] = [];
    const results = variants.map(({ stockFingerprint: _fingerprint, ...variant }) => {
      const supplier = pickSupplier(variant.alternatives);
      if (supplier) defaults.push({
        ...supplier, variantId: variant.variantId, unitPrice: supplier.unitPrice!, quantity: supplier.suggestedQuantity!,
      });
      return { ...variant, recommendedSupplierId: supplier?.supplierId ?? null };
    });
    const { rows } = await tx.execute<{currency: string}>(sql`SELECT currency FROM businesses WHERE id = ${scope.businessId}`);
    const scenarios = buildScenarios(defaults, input.budget).map((scenario) => {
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

async function reviewInTx(tx: Tx, scope: PlanningScope, input: DraftInput) {
  const variants = await compareInTx(tx, scope, input.lines.map(({ variantId }) => variantId), input,
    new Map(input.lines.map(({ variantId, supplierId }) => [variantId, supplierId])));
  const lines = variants.map((variant) => {
    const chosen = input.lines.find(({ variantId }) => variantId === variant.variantId)!;
    const offer = variant.alternatives[0];
    if (!offer || offer.suggestedQuantity === null) throw new BadRequestError(`No orderable recommendation is available for ${variant.name} with that supplier.`);
    const quantity = chosen.quantity ?? offer.suggestedQuantity;
    const baseQuantity = quantity * variant.unit.factor;
    if (quantity > offer.suggestedQuantity + 1e-8 || quantity < variant.unit.multiple ||
      (variant.unit.multiple === 1 && !Number.isInteger(quantity)) ||
      baseQuantity > 999_999_999.999 ||
      Math.abs(Math.round(baseQuantity * 1000) / 1000 - baseQuantity) > 1e-8) {
      throw new BadRequestError(`Choose an orderable quantity for ${variant.name} within its current recommendation.`);
    }
    const unitPrice = chosen.unitPrice ?? offer.unitPrice;
    if (unitPrice === null) throw new BadRequestError(`Enter a reviewed unit price for ${variant.name}.`);
    return {
      ...offer, variantId: variant.variantId, name: variant.name, sku: variant.sku, unit: variant.unit,
      forecastDemand: variant.forecastDemand, onHand: variant.onHand, quantity, unitPrice,
      priceSource: chosen.unitPrice === undefined ? offer.priceSource : "manual" as const,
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
          purchases.push(await createPurchaseInTx(tx, scope.businessId, {
            supplierId: group.supplierId,
            purchaseDate: new Date(reviewed.purchaseDate),
            notes: "Approved from Inventory Intelligence purchase planning",
            discount: 0, discountBasis: "fixed", tax: 0, shippingCost: 0,
            items: group.items.map((line) => ({
              variantId: line.variantId, quantity: line.quantity, purchasePrice: line.unitPrice,
              uomConversionId: line.unit.conversionId, discount: 0, tax: 0,
            })),
          }, { locationId: scope.locationId, expectedDeliveryDate: group.estimatedArrival }));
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
