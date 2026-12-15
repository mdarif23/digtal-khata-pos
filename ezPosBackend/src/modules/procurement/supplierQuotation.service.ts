import { and, desc, eq, exists, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { businesses } from "../../db/schema/businesses.js";
import { db } from "../../db/schema/index.js";
import { productUnitConversions } from "../../db/schema/productUnitConversions.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { purchases } from "../../db/schema/purchases.js";
import { supplierServiceLocations } from "../../db/schema/supplierCatalog.js";
import { supplierScoreSnapshots } from "../../db/schema/supplierPerformance.js";
import {
  supplierQuotationRequests as requests, supplierQuotations as quotations,
  supplierQuotationRevisions as revisions, supplierQuotationCommunications as communications,
  type QuotationTerms, type RequestedItem,
} from "../../db/schema/supplierQuotations.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { calculatePurchaseFinancials } from "../purchases/purchaseFinancials.service.js";
import { assertProcurementPurchaseTotals } from "../purchases/purchasePrecision.js";
import { createPurchaseInTx } from "../purchases/purchases.service.js";
import { createPurchaseSchema } from "../purchases/schemas/purchase.schema.js";
import { resolveUomContext } from "../uom/uom.service.js";
import { amountToMicros } from "../landed-cost/landed-cost.money.js";
import { getQuotedBaseQuantity, quoteLinePayable, summarizeQuote } from "./supplierQuotation.calculations.js";
import type { decisionInput, requestInput, revisionInput } from "./supplierQuotation.schema.js";

export type Scope = { businessId: number; locationId: number; actorUserId: number };
type Executor = typeof db | Tx;
type Quotation = typeof quotations.$inferSelect;
type Rfq = typeof requests.$inferSelect;

function requestScope(scope: Scope) {
  return and(eq(requests.businessId, scope.businessId), eq(requests.locationId, scope.locationId));
}

function quotationScope(scope: Scope, id: number) {
  return and(eq(quotations.businessId, scope.businessId), eq(quotations.locationId, scope.locationId), eq(quotations.id, id));
}

export async function scopedQuotation(tx: Executor, scope: Scope, id: number, lock = false) {
  const query = tx.select({ quotation: quotations, request: requests }).from(quotations)
    .innerJoin(requests, and(eq(requests.id, quotations.requestId),
      eq(requests.locationId, quotations.locationId), eq(requests.businessId, quotations.businessId)))
    .where(quotationScope(scope, id));
  const [row] = await (lock ? query.for("update", { of: quotations }) : query);
  if (!row) throw new NotFoundError("Supplier quotation not found at this location.");
  return row;
}

async function getBusinessTerms(tx: Executor, scope: Scope) {
  const [business] = await tx.select({
    currency: businesses.currency,
    today: sql<string>`(statement_timestamp() AT TIME ZONE ${businesses.timezone})::date::text`,
  }).from(businesses).where(eq(businesses.id, scope.businessId));
  if (!business?.currency) throw new BadRequestError("Set a business currency before using supplier quotations.");
  return business;
}

function eligibleSuppliers(tx: Executor, scope: Scope) {
  const locations = tx.select({ id: supplierServiceLocations.locationId }).from(supplierServiceLocations)
    .where(and(eq(supplierServiceLocations.businessId, scope.businessId), eq(supplierServiceLocations.supplierId, suppliers.id)));
  const atLocation = tx.select({ id: supplierServiceLocations.locationId }).from(supplierServiceLocations)
    .where(and(eq(supplierServiceLocations.businessId, scope.businessId), eq(supplierServiceLocations.supplierId, suppliers.id),
      eq(supplierServiceLocations.locationId, scope.locationId)));
  return and(eq(suppliers.businessId, scope.businessId), eq(suppliers.status, "active"),
    sql`(NOT ${exists(locations)} OR ${exists(atLocation)})`);
}

export async function getRfqSupplier(tx: Executor, scope: Scope, supplierId: number, lock = false) {
  const query = tx.select().from(suppliers).where(and(eligibleSuppliers(tx, scope), eq(suppliers.id, supplierId)));
  const [supplier] = await (lock ? query.for("share") : query);
  if (!supplier) throw new NotFoundError("Active supplier is unavailable at this location.");
  return supplier;
}

export function listRfqSuppliers(scope: Scope, search: string) {
  return db.select({ id: suppliers.id, name: suppliers.name }).from(suppliers)
    .where(and(eligibleSuppliers(db, scope), sql`strpos(lower(${suppliers.name}), lower(${search})) > 0`))
    .orderBy(suppliers.name, suppliers.id).limit(25);
}

async function loadVariants(tx: Tx, scope: Scope, ids: number[]) {
  const rows = await tx.select({
    id: productVariants.id, sku: productVariants.sku, productId: products.id, name: products.name,
  }).from(productVariants)
    .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, scope.businessId)))
    .where(and(eq(productVariants.businessId, scope.businessId), eq(productVariants.status, "active"), inArray(productVariants.id, ids)))
    .orderBy(productVariants.id).for("share", { of: [productVariants, products] });
  if (rows.length !== ids.length) throw new NotFoundError("An active variant was not found in this business.");
  return new Map(rows.map((row) => [row.id, row]));
}

export function listRfq(scope: Scope, before: number | undefined) {
  return db.select({
    id: requests.id, title: requests.title, currency: requests.currency, createdAt: requests.createdAt,
  }).from(requests).where(and(requestScope(scope), before === undefined ? undefined : sql`${requests.id} < ${before}`))
    .orderBy(desc(requests.id)).limit(25);
}

export function createRfq(scope: Scope, input: z.output<typeof requestInput>) {
  return db.transaction(async (tx) => {
    const { currency } = await getBusinessTerms(tx, scope);
    const variants = await loadVariants(tx, scope, input.items.map((item) => item.variantId));
    const supplierRows = await tx.select({ id: suppliers.id, name: suppliers.name }).from(suppliers)
      .where(and(eligibleSuppliers(tx, scope), inArray(suppliers.id, input.supplierIds)));
    if (supplierRows.length !== input.supplierIds.length) throw new NotFoundError("An active supplier is unavailable at this location.");
    const items: RequestedItem[] = [];
    for (const item of input.items) {
      const variant = variants.get(item.variantId)!;
      const uom = await resolveUomContext(tx, scope.businessId, variant.productId, variant.id, null);
      items.push({ ...item, label: `${variant.name} (${variant.sku})`, baseUnit: uom.unit.name, baseUnitId: uom.baseUnit?.id ?? null });
    }
    const [request] = await tx.insert(requests).values({
      businessId: scope.businessId, locationId: scope.locationId, createdBy: scope.actorUserId,
      title: input.title, notes: input.notes, currency, items,
    }).returning();
    await tx.insert(quotations).values(supplierRows.map((supplier) => ({
      businessId: scope.businessId, locationId: scope.locationId, requestId: request!.id,
      supplierId: supplier.id, supplierName: supplier.name,
    })));
    await recordAuditInTx(tx, {
      ...scope, action: "supplier_quotation_request.created", entityType: "supplier_quotation_request",
      entityId: request!.id, metadata: { supplierIds: input.supplierIds },
    });
    return request!;
  });
}

function live(terms: QuotationTerms, today: string) {
  return terms.quotedOn <= today && today <= terms.validThrough;
}

export function getRfq(scope: Scope, requestId: number) {
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(requests).where(and(requestScope(scope), eq(requests.id, requestId)));
    if (!request) throw new NotFoundError("Quotation request not found at this location.");
    const { today, currency } = await getBusinessTerms(tx, scope);
    const currentRevision = tx.select({ terms: revisions.terms }).from(revisions)
      .where(and(eq(revisions.quotationId, quotations.id), eq(revisions.version, quotations.version),
        eq(revisions.businessId, quotations.businessId), eq(revisions.locationId, quotations.locationId))).as("current_revision");
    const latestScore = tx.select({ capturedOn: supplierScoreSnapshots.capturedOn,
      score: sql<unknown>`${supplierScoreSnapshots.evidence}->'score'`.as("score"),
    }).from(supplierScoreSnapshots).where(and(eq(supplierScoreSnapshots.businessId, scope.businessId),
      eq(supplierScoreSnapshots.locationId, scope.locationId), eq(supplierScoreSnapshots.supplierId, quotations.supplierId)))
      .orderBy(desc(supplierScoreSnapshots.id)).limit(1).as("latest_score");
    const eligible = tx.select({ id: suppliers.id }).from(suppliers)
      .where(and(eligibleSuppliers(tx, scope), eq(suppliers.id, quotations.supplierId))).as("eligible_supplier");
    const rows = await tx.select({ quotation: quotations, terms: currentRevision.terms, scorecardCapturedOn: latestScore.capturedOn,
      scorecardScore: latestScore.score, eligible: eligible.id })
      .from(quotations).leftJoinLateral(currentRevision, sql`true`).leftJoinLateral(latestScore, sql`true`).leftJoinLateral(eligible, sql`true`)
      .where(and(eq(quotations.requestId, requestId), eq(quotations.businessId, scope.businessId), eq(quotations.locationId, scope.locationId)))
      .orderBy(quotations.id);
    const offers = rows.map(({ quotation, terms, scorecardCapturedOn, scorecardScore, eligible: supplierEligible }) => {
      const summary = terms ? summarizeQuote(terms, request.items) : null;
      const valid = terms !== null && live(terms, today);
      const comparable = valid && summary!.basketMatches && currency === request.currency && supplierEligible !== null
        && quotation.status !== "rejected" && quotation.status !== "converted";
      const expired = terms !== null && terms.validThrough < today && !["rejected", "converted"].includes(quotation.status);
      const scorecard = scorecardCapturedOn === null ? null : { capturedOn: scorecardCapturedOn, score: scorecardScore };
      const canRevise = currency === request.currency && quotation.status !== "accepted" && quotation.status !== "converted";
      return { ...quotation, status: expired ? "expired" : quotation.status, terms, summary, scorecard, comparable, canRevise };
    });
    const comparison = offers.filter((offer) => offer.comparable)
      .sort((a, b) => a.summary!.estimatedLandedCost - b.summary!.estimatedLandedCost || a.id - b.id).map((offer) => offer.id);
    return { request, today, offers, comparison, currencyChanged: currency !== request.currency };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function listQuotationHistory(scope: Scope, id: number, before?: number) {
  await scopedQuotation(db, scope, id);
  const [versions, messages] = await Promise.all([
    db.select().from(revisions).where(and(eq(revisions.quotationId, id), eq(revisions.businessId, scope.businessId),
      eq(revisions.locationId, scope.locationId), before === undefined ? undefined : sql`${revisions.version} < ${before}`))
      .orderBy(desc(revisions.version)).limit(20),
    db.select().from(communications).where(and(eq(communications.quotationId, id), eq(communications.businessId, scope.businessId),
      eq(communications.locationId, scope.locationId)))
      .orderBy(desc(communications.id)).limit(25),
  ]);
  return { versions, messages };
}

function checkVersion(quotation: Quotation, expected: number) {
  if (quotation.version !== expected) throw new ConflictError("The quotation was revised. Reload its current version.");
}

export function saveRevision(scope: Scope, id: number, input: z.output<typeof revisionInput>) {
  return db.transaction(async (tx) => {
    const { quotation, request } = await scopedQuotation(tx, scope, id, true);
    checkVersion(quotation, input.version);
    if (["accepted", "converted"].includes(quotation.status)) throw new ConflictError("An accepted or converted quotation cannot be revised.");
    const { today, currency } = await getBusinessTerms(tx, scope);
    if (currency !== request.currency || input.quotedOn > today) throw new BadRequestError("Use the request currency and a quotation date on or before today.");
    const requested = new Map(request.items.map((item) => [item.variantId, item]));
    const variants = await loadVariants(tx, scope, input.items.map((item) => item.variantId));
    const items: QuotationTerms["items"] = [];
    for (const item of input.items) {
      const required = requested.get(item.variantId);
      if (!required) throw new BadRequestError("Include only variants from this request.");
      const variant = variants.get(item.variantId)!;
      const context = await resolveUomContext(tx, scope.businessId, variant.productId, variant.id, item.uomConversionId);
      if (context.conversion && !context.conversion.isPurchaseEnabled) throw new BadRequestError("The selected unit is disabled for purchases.");
      const baseUnitId = context.baseUnit?.id ?? null;
      if (baseUnitId !== required.baseUnitId) throw new ConflictError("A requested variant changed its base unit. Create a new request.");
      const tiers = item.tiers.toSorted((a, b) => a.minimumQuantity - b.minimumQuantity);
      const appliedUnitPrice = tiers.findLast((tier) => tier.minimumQuantity <= item.quantity)?.unitPrice ?? item.unitPrice;
      items.push({
        ...item, label: required.label, unitName: context.unit.name, unitId: context.unit.id,
        baseUnitId, factor: context.factor, baseQuantity: getQuotedBaseQuantity(item.quantity, context.factor), tiers, appliedUnitPrice,
      });
    }
    const { version: expectedVersion, ...values } = input;
    const terms = { ...values, items };
    const summary = summarizeQuote(terms, request.items);
    const version = expectedVersion + 1;
    await tx.insert(revisions).values({
      quotationId: id, version, terms, businessId: scope.businessId, locationId: scope.locationId, createdBy: scope.actorUserId,
    });
    await tx.update(quotations).set({ version, status: "received" }).where(quotationScope(scope, id));
    await recordAuditInTx(tx, { ...scope, action: "supplier_quotation.revision_recorded",
      entityType: "supplier_quotation", entityId: id, metadata: { version } });
    return { id, version, terms, summary };
  });
}

async function currentTerms(tx: Tx, quotation: Quotation) {
  const [record] = await tx.select({ terms: revisions.terms }).from(revisions)
    .where(and(eq(revisions.quotationId, quotation.id), eq(revisions.version, quotation.version),
      eq(revisions.businessId, quotation.businessId), eq(revisions.locationId, quotation.locationId)));
  if (!record) throw new ConflictError("Record a supplier quotation first.");
  return record.terms;
}

async function checkCurrent(tx: Tx, scope: Scope, request: Rfq, quotation: Quotation, terms: QuotationTerms) {
  const business = await getBusinessTerms(tx, scope);
  if (!live(terms, business.today) || business.currency !== request.currency) {
    throw new ConflictError("The quotation is expired or its currency is no longer current.");
  }
  const supplier = await getRfqSupplier(tx, scope, quotation.supplierId, true);
  return { ...business, supplier };
}

export function decideQuotation(scope: Scope, id: number, input: z.output<typeof decisionInput>) {
  return db.transaction(async (tx) => {
    const { quotation, request } = await scopedQuotation(tx, scope, id, true);
    checkVersion(quotation, input.version);
    const terms = await currentTerms(tx, quotation);
    if (quotation.status === input.decision) return { id, status: input.decision };
    const reviewable = ["received", "under_review"].includes(quotation.status);
    if (!reviewable && !(quotation.status === "accepted" && input.decision === "rejected")) {
      throw new ConflictError("This quotation cannot move to the requested status.");
    }
    if (input.decision !== "rejected") await checkCurrent(tx, scope, request, quotation, terms);
    await tx.update(quotations).set({ status: input.decision, draftPreparedAt: null }).where(quotationScope(scope, id));
    await recordAuditInTx(tx, { ...scope, action: `supplier_quotation.${input.decision}`, entityType: "supplier_quotation",
      entityId: id, metadata: { version: input.version } });
    return { id, status: input.decision };
  });
}

async function buildPurchaseInput(tx: Tx, scope: Scope, request: Rfq, quotation: Quotation, terms: QuotationTerms) {
  const { today, supplier } = await checkCurrent(tx, scope, request, quotation, terms);
  const summary = summarizeQuote(terms, request.items);
  if (terms.recoverableOrderTax !== terms.orderTax || terms.items.some((line) => line.recoverableTax !== line.tax)) {
    throw new ConflictError("The purchase workflow cannot carry this non-recoverable tax classification. Review tax treatment before ordering.");
  }
  const variants = await loadVariants(tx, scope, terms.items.map((item) => item.variantId));
  const purchaseItemsInput = [];
  for (const line of terms.items) {
    const variant = variants.get(line.variantId)!;
    if (line.uomConversionId !== null) {
      await tx.select({ id: productUnitConversions.id }).from(productUnitConversions)
        .where(and(eq(productUnitConversions.id, line.uomConversionId), eq(productUnitConversions.businessId, scope.businessId))).for("share");
    }
    const context = await resolveUomContext(tx, scope.businessId, variant.productId, variant.id, line.uomConversionId);
    if ((context.conversion && !context.conversion.isPurchaseEnabled) || context.factor !== line.factor || context.unit.id !== line.unitId || (context.baseUnit?.id ?? null) !== line.baseUnitId) {
      throw new ConflictError("A quoted purchase unit changed. Record a new quotation with the current unit.");
    }
    purchaseItemsInput.push({
      variantId: line.variantId, quantity: line.quantity, uomConversionId: line.uomConversionId,
      purchasePrice: line.appliedUnitPrice, tax: line.tax, discount: line.discount,
    });
  }
  const input = createPurchaseSchema.safeParse({
    supplierId: quotation.supplierId, purchaseDate: `${today}T00:00:00.000Z`,
    notes: terms.notes ?? undefined, discount: terms.orderDiscount, tax: terms.orderTax,
    shippingCost: terms.shipping, items: purchaseItemsInput,
  });
  if (!input.success) throw new BadRequestError(input.error.issues[0]?.message ?? "The quotation did not pass purchase validation.");
  const financials = calculatePurchaseFinancials({
    lines: purchaseItemsInput.map((item) => ({ ...item, unitPrice: item.purchasePrice })),
    orderDiscount: terms.orderDiscount, orderTax: terms.orderTax, supplierShipping: terms.shipping,
  });
  if (financials.grandTotal !== summary.payable) throw new ConflictError("Quoted amount does not reconcile with purchase rounding.");
  if (supplier.orderSettingsEnabled && supplier.minimumOrderValue !== null &&
      amountToMicros(financials.itemsSubtotal) - amountToMicros(financials.orderDiscount) - amountToMicros(financials.lineTaxTotal) <
        amountToMicros(supplier.minimumOrderValue)) {
    throw new ConflictError("The quotation is below the supplier's current minimum merchandise order value.");
  }
  return { input: input.data, total: financials.grandTotal };
}

export function prepareQuotationDraft(scope: Scope, id: number, version: number) {
  return db.transaction(async (tx) => {
    const { quotation, request } = await scopedQuotation(tx, scope, id, true);
    checkVersion(quotation, version);
    if (quotation.status !== "accepted") throw new ConflictError("Accept this quotation before preparing a purchase draft.");
    const terms = await currentTerms(tx, quotation);
    const draft = await buildPurchaseInput(tx, scope, request, quotation, terms);
    if (!quotation.draftPreparedAt) {
      await tx.update(quotations).set({ draftPreparedAt: new Date() }).where(quotationScope(scope, id));
      await recordAuditInTx(tx, { ...scope, action: "supplier_quotation.draft_prepared", entityType: "supplier_quotation",
        entityId: id, metadata: { version, payable: draft.total } });
    }
    return { version, reference: terms.reference, terms, total: draft.total };
  });
}

export function approveQuotationDraft(scope: Scope, id: number, version: number) {
  return db.transaction(async (tx) => {
    const { quotation, request } = await scopedQuotation(tx, scope, id, true);
    checkVersion(quotation, version);
    if (quotation.purchaseId !== null) {
      const [purchase] = await tx.select({ id: purchases.id, purchaseOrderNumber: purchases.purchaseOrderNumber })
        .from(purchases).where(and(eq(purchases.id, quotation.purchaseId), eq(purchases.businessId, scope.businessId),
          eq(purchases.locationId, scope.locationId)));
      if (!purchase) throw new ConflictError("The linked purchase is no longer available at this location.");
      return { purchase, replayed: true };
    }
    if (quotation.status !== "accepted" || !quotation.draftPreparedAt) throw new ConflictError("Prepare and review the accepted quote as a purchase draft first.");
    const terms = await currentTerms(tx, quotation);
    const draft = await buildPurchaseInput(tx, scope, request, quotation, terms);
    const purchase = await createPurchaseInTx(tx, scope.businessId, draft.input, {
      locationId: scope.locationId, expectedDeliveryDate: terms.expectedDeliveryDate,
    });
    await assertProcurementPurchaseTotals(tx, scope, purchase.id, draft.total,
      new Map(terms.items.map((item) => [item.variantId, quoteLinePayable(item)])));
    await tx.update(quotations).set({ status: "converted", purchaseId: purchase.id }).where(quotationScope(scope, id));
    await recordAuditInTx(tx, { ...scope, action: "purchase.created", entityType: "purchase", entityId: purchase.id,
      metadata: { quotationId: id, version } });
    return { purchase, replayed: false };
  });
}
